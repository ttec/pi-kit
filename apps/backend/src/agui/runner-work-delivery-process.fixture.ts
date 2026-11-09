import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent' with { 'resolution-mode': 'import' };
import type { WorkIntakeEnvelope } from '@pi-kit/protocol';
import { DatabaseService } from '../db/database.service';
import { VoiceHistoryRepository } from '../db/voice-history.repository';
import { VoiceSessionWriteGuard } from '../db/voice-session-write-guard';
import { WorkDeliveryContinuityService } from '../db/work-delivery-continuity.service';
import { openWorkWitness } from '../db/work-delivery-witness';
import { WorkDeliveriesRepository } from '../db/work-deliveries.repository';
import { loadPi } from '../pi/load-pi';
import { WorkSdkSession } from '../pi/work-sdk-session';
import { WorkDeliveryService, type WorkDeliveryRuntime } from './work-delivery.service';
import { latch, offlineWorkModel, toolReply } from './work-delivery-runtime.fixture';

const [directory, boundary, raw] = process.argv.slice(2);
const intake = JSON.parse(raw) as WorkIntakeEnvelope;
const database = new DatabaseService({ dataDir: join(directory, 'profile') });
const continuity = new WorkDeliveryContinuityService(database);
const history = new VoiceHistoryRepository(database, new VoiceSessionWriteGuard(database, { now: Date.now }));
const repository = new WorkDeliveriesRepository(database, history, continuity);
const die = (): never => process.exit(73);

async function main() {
  if (boundary === 'replay') {
    let attempted = 0;
    const replay = new WorkDeliveryService(
      repository,
      {
        assertAvailable: () => undefined,
        run: async () => {
          attempted++;
          throw new Error('Recovered claimed work must never reach the SDK.');
        },
      },
      { lookup: async () => undefined },
    );
    replay.recover();
    await replay.drain();
    if (attempted) throw new Error('Recovered work was invoked.');
    console.log(JSON.stringify(replay.receive(intake)));
    return;
  }

  const pi = await loadPi();
  if (boundary === 'probe-unsupported') {
    if (pi.workDeliveryVerified) throw new Error('The altered SDK bundle was accepted.');
    if (typeof pi.createAgentSession !== 'function') throw new Error('The ordinary SDK failed to load.');
    console.log('unverified bundle remains usable by the ordinary SDK');
    return;
  }
  if (!pi.workDeliveryVerified) throw new Error('Actual pinned SDK import failed verification.');
  const agentDir = pi.getAgentDir();
  const settingsManager = pi.SettingsManager.inMemory({ cacheWarming: 'off' });
  const resourceLoader = new pi.DefaultResourceLoader({
    cwd: directory,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
  });
  await resourceLoader.reload();
  let busy: (() => void) | undefined;
  let toolResponse: Parameters<typeof offlineWorkModel>[1] | undefined;
  let toolInvocations = 0;
  const tool: ToolDefinition = {
    name: 'count_only',
    label: 'Count only',
    description: 'Count an offline test tool invocation.',
    parameters: { type: 'object', properties: {} } as ToolDefinition['parameters'],
    async execute() {
      toolInvocations++;
      return { content: [{ type: 'text', text: 'counted' }], details: {} };
    },
  };
  const modelRuntime = await offlineWorkModel(pi, async () => {
    if (toolResponse) return toolResponse();
    if (busy) {
      busy();
      await new Promise(() => undefined);
    }
  });
  const model = modelRuntime.getModels().find((candidate) => candidate.provider === 'openai');
  if (!model) throw new Error('Missing fixture model.');
  const manager = pi.SessionManager.create(directory, agentDir, { id: intake.threadRef.threadId });
  const { session } = await pi.createAgentSession({
    cwd: directory,
    agentDir,
    model,
    modelRuntime,
    resourceLoader,
    sessionManager: manager,
    settingsManager,
    ...(boundary === 'probe-tool-fence' ? { tools: [tool.name], customTools: [tool] } : { noTools: 'all' }),
  });
  const sessionFile = manager.getSessionFile();
  if (!sessionFile) throw new Error('The scratch SDK session has no file.');
  writeFileSync(join(directory, 'session-path.txt'), sessionFile);
  // An identical older user entry is a plausible but invalid text match after process loss.
  await session.prompt(intake.text);

  const append = pi.SessionManager.prototype.appendMessage;
  pi.SessionManager.prototype.appendMessage = function (message) {
    if (message.role === 'user' && boundary === 'before-append') die();
    const id = append.call(this, message);
    if (message.role === 'user' && boundary === 'after-append') die();
    return id;
  };
  const sdk = WorkSdkSession.attach(pi, session, intake.threadRef.threadId);
  if (!sdk) throw new Error('Pinned SDK hook shape changed.');
  const visible = repository.visible.bind(repository);
  repository.visible = (...args) => {
    const result = visible(...args);
    if (boundary === 'after-receipt') die();
    return result;
  };
  if (boundary === 'accepted-queue') {
    const waiting = new Promise<void>((resolve) => {
      busy = resolve;
    });
    void session.prompt('untracked busy fixture');
    await waiting;
  }
  const runtime: WorkDeliveryRuntime = {
    assertAvailable: () => undefined,
    async run(request) {
      if (boundary === 'before-claim') die();
      const invocation = request.claim({ text: intake.text, images: [], options: intake.options });
      if (!invocation) throw new Error('Missing claim.');
      if (boundary === 'after-claim') die();
      if (boundary === 'before-sdk') {
        const enter = invocation.enterSdk;
        invocation.enterSdk = () => {
          enter();
          die();
        };
      }
      if (boundary === 'accepted-queue') {
        const accept = invocation.accepted;
        invocation.accepted = () => {
          accept();
          die();
        };
        await sdk.callQueue('followUp', intake.text, undefined, invocation);
      } else {
        await sdk.callPrompt(intake.text, {}, invocation);
      }
    },
  };
  const service = new WorkDeliveryService(repository, runtime, { lookup: async () => undefined });
  if (boundary === 'probe-tool-fence') {
    assert.ok(session.getActiveToolNames().includes(tool.name));
    const entered = latch();
    const release = latch();
    toolResponse = async () => {
      toolResponse = undefined;
      entered.resolve();
      await release.promise;
      return toolReply(tool.name);
    };
    const witness = openWorkWitness(continuity.path);
    const drain = service.drain();
    try {
      await entered.promise;
      const status = repository.status(intake.requestId, intake.threadRef);
      assert.ok(status.found);
      assert.equal(status.delivery.status, 'visible');
      const receipt = () => database.db.prepare('SELECT * FROM work_delivery_attempts').get();
      const beforeReceipt = receipt();
      const before = readFileSync(sessionFile, 'utf8');
      witness.prepare('DELETE FROM continuity').run();
      release.resolve();
      await drain;
      assert.equal(toolInvocations, 0);
      assert.equal(readFileSync(sessionFile, 'utf8'), before);
      assert.deepEqual(receipt(), beforeReceipt);
      toolResponse = async () => {
        toolResponse = undefined;
        return toolReply(tool.name);
      };
      await session.prompt('ordinary after denied tool');
      assert.equal(toolInvocations, 1);
      assert.ok(readFileSync(sessionFile, 'utf8').includes('ordinary after denied tool'));
      console.log('minified SDK denied the late tool and preserved the committed receipt');
      return;
    } finally {
      release.resolve();
      witness.close();
    }
  }
  await service.drain();
  throw new Error('The child missed its process-loss boundary.');
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
