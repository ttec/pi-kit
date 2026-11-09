import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { build, type Plugin } from 'esbuild';
import { expect, it } from 'vitest';
import { workDeliveryFixture } from '../db/work-deliveries.fixture';

it('reopens the actual SQLite and SDK transcript across every process loss boundary', async () => {
  const workspace = resolve(__dirname, '../../../..');
  const packaged = process.env['T18_TEST_BUNDLED_SDK'] === '1';
  const artifacts = workDeliveryFixture();
  const output = join(artifacts.root, 'work-sdk-crash.cjs');
  const require = createRequire(output);
  const { workSdkBundlePlugin } = require(join(workspace, 'apps/backend-runtime/work-sdk-build.cjs')) as {
    workSdkBundlePlugin: Plugin;
  };
  await build({
    entryPoints: [join(__dirname, 'runner-work-delivery-process.fixture.ts')],
    outfile: output,
    bundle: true,
    platform: 'node',
    packages: 'external',
    alias: { '@pi-kit/protocol': join(workspace, 'libs/shared/protocol/src/index.ts') },
    tsconfig: join(workspace, 'apps/backend/tsconfig.app.json'),
    plugins: packaged ? [workSdkBundlePlugin] : [],
  });
  cpSync(join(__dirname, '../db/migrations'), join(artifacts.root, 'migrations'), { recursive: true });
  // The production resolver requires a bundled candidate even when the exact test SDK is selected by override.
  const bundled = join(artifacts.root, 'assets/pi');
  if (packaged) {
    cpSync(join(workspace, 'dist/apps/backend-runtime/assets/pi'), bundled, { recursive: true });
    // Runtime verification reads only the host-embedded artifact map.
    writeFileSync(join(bundled, 'work-sdk-attestation.json'), '{}');
  } else {
    mkdirSync(bundled, { recursive: true });
    writeFileSync(
      join(bundled, 'package.json'),
      JSON.stringify({ name: '@earendil-works/pi-coding-agent', version: '1.4.0' }),
    );
  }

  const createChild = (text: string) => {
    const f = workDeliveryFixture();
    const envelope = {
      ...f.envelope,
      threadRef: { ...f.envelope.threadRef, threadId: randomUUID() },
      images: [],
      chips: [],
      fileRefs: [],
      text,
    };
    f.repository.receive(envelope);
    f.repository.queue(envelope.requestId, 0);
    f.close();
    const agentDir = join(f.root, 'agent');
    mkdirSync(agentDir);
    const env = {
      PATH: process.env['PATH'],
      SystemRoot: process.env['SystemRoot'],
      TEMP: process.env['TEMP'],
      TMP: process.env['TMP'],
      HOME: f.root,
      USERPROFILE: f.root,
      NODE_PATH: join(workspace, 'node_modules'),
      PI_CODING_AGENT_DIR: agentDir,
      PI_KIT_DATA_DIR: f.dataDir,
      PI_KIT_PI_DIR: packaged ? undefined : join(workspace, 'node_modules/@earendil-works/pi-coding-agent'),
      PI_OFFLINE: '1',
    };
    const run = (phase: string) =>
      spawnSync(process.execPath, [output, f.root, phase, JSON.stringify(envelope)], {
        env,
        encoding: 'utf8',
        timeout: 30_000,
      });
    return { f, envelope, run };
  };

  const saved = (root: string) => {
    const path = readFileSync(join(root, 'session-path.txt'), 'utf8');
    const entries = readFileSync(path, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    return { path, users: entries.filter((entry) => entry.type === 'message' && entry.message.role === 'user') };
  };

  for (const [boundary, replacementAttempt, beforeReplayHandoffs] of [
    ['queue-before-exclusion', null, 1],
    ['queue-after-exclusion', null, 1],
    ['queue-witness-split', null, 1],
    ['queue-after-commit', null, 1],
    ['queue-before-replacement-sdk', 'invoking', 1],
    ['queue-after-replacement-handoff', 'sdkAccepted', 2],
  ] as const) {
    const { f, envelope, run } = createChild('original queue process fixture');
    const handoffs = () => readFileSync(join(f.root, 'queue-handoffs.txt'), 'utf8').trim().split('\n');
    const crashed = run(boundary);
    expect(crashed.status, `${boundary}\n${crashed.stdout}\n${crashed.stderr}`).toBe(73);
    expect(handoffs()).toHaveLength(beforeReplayHandoffs);
    expect(handoffs()[0]).toBe(envelope.requestId);
    f.open();
    const link = f.database.db.prepare('SELECT * FROM work_queue_predecessors').get() as
      { predecessor_request_id: string; replacement_request_id: string; ordinal: number } | undefined;
    const attempt = (id: string) =>
      f.database.db.prepare('SELECT state FROM work_delivery_attempts WHERE request_id = ?').get(id) as
        { state: string } | undefined;
    const durableEdit = boundary === 'queue-after-commit' || replacementAttempt !== null;
    expect(attempt(envelope.requestId)?.state).toBe(durableEdit ? 'closed' : 'sdkAccepted');
    if (durableEdit) {
      expect(link).toMatchObject({ predecessor_request_id: envelope.requestId, ordinal: 0 });
      expect(attempt(link!.replacement_request_id)?.state ?? null).toBe(replacementAttempt);
    } else expect(link).toBeUndefined();
    f.close();

    const replay = run('queue-replay');
    expect(replay.status, `${boundary}\n${replay.stdout}\n${replay.stderr}`).toBe(
      boundary === 'queue-witness-split' ? 1 : 0,
    );
    f.open();
    if (boundary === 'queue-witness-split') {
      expect(() => f.repository.recover()).toThrow('REGISTER_UNAVAILABLE');
    } else {
      expect(f.repository.status(envelope.requestId, envelope.threadRef)).toMatchObject({
        delivery: durableEdit ? { status: 'failed', reason: 'SUPERSEDED' } : { status: 'unknown' },
      });
      if (link)
        expect(f.repository.status(link.replacement_request_id, envelope.threadRef)).toMatchObject({
          delivery: { status: boundary === 'queue-after-commit' ? 'visible' : 'unknown' },
        });
    }
    f.close();
    const texts = saved(f.root).users.map((entry) => entry.message.content[0].text);
    expect(texts).toEqual([
      envelope.text,
      'untracked busy fixture',
      ...(boundary === 'queue-after-commit' ? ['new process replacement'] : []),
    ]);
    const expectedHandoffs =
      boundary === 'queue-after-commit'
        ? [envelope.requestId, link!.replacement_request_id]
        : beforeReplayHandoffs === 2
          ? [envelope.requestId, link!.replacement_request_id]
          : [envelope.requestId];
    expect(handoffs()).toEqual(expectedHandoffs);
    if (boundary !== 'queue-witness-split') {
      const repeated = run('queue-replay');
      expect(repeated.status, repeated.stderr).toBe(0);
      expect(handoffs()).toEqual(expectedHandoffs);
    }
  }

  for (const [boundary, attemptState, users, recovered] of [
    ['before-claim', null, 1, 'queued'],
    ['after-claim', 'claimed', 1, 'unknown'],
    ['before-sdk', 'invoking', 1, 'unknown'],
    ['accepted-queue', 'sdkAccepted', 2, 'unknown'],
    ['before-append', 'invoking', 1, 'unknown'],
    ['after-append', 'invoking', 2, 'unknown'],
    ...(packaged ? ([['probe-tool-fence', 'visible', 2, 'visible']] as const) : []),
    ['after-receipt', 'visible', 2, 'visible'],
  ] as const) {
    const { f, envelope, run } = createChild('identical process fixture');
    const lost = run(boundary);
    if (boundary === 'probe-tool-fence') {
      expect(lost.status, lost.stdout + '\n' + lost.stderr).toBe(0);
      expect(lost.stdout).toContain('minified SDK denied the late tool and preserved the committed receipt');
      continue;
    }
    expect(lost.status, boundary + '\n' + lost.stdout + '\n' + lost.stderr).toBe(73);
    const { path, users: savedUsers } = saved(f.root);
    expect(savedUsers).toHaveLength(users);
    f.open();
    const row = f.database.db.prepare('SELECT attempt_id, state, proof_json FROM work_delivery_attempts').get() as
      { attempt_id: string; state: string; proof_json: string | null } | undefined;
    expect(row?.state ?? null).toBe(attemptState);
    if (attemptState === 'visible') {
      expect(JSON.parse(row!.proof_json!)).toMatchObject({
        messageId: savedUsers[1].id,
        sessionId: envelope.threadRef.threadId,
        sessionFile: path,
      });
    } else {
      expect(row?.proof_json ?? null).toBeNull();
    }
    f.repository.recover();
    expect(f.repository.status(envelope.requestId, envelope.threadRef)).toMatchObject({
      delivery: { status: recovered },
    });
    f.close();
    if (attemptState !== null) {
      const replay = run('replay');
      expect(replay.status, replay.stdout + '\n' + replay.stderr).toBe(0);
      f.open();
      expect(f.database.db.prepare('SELECT attempt_id FROM work_delivery_attempts').all()).toEqual([
        { attempt_id: row!.attempt_id },
      ]);
    }
    if (packaged && boundary === 'after-receipt') {
      f.close();
      appendFileSync(join(bundled, 'dist/index.js'), '\n');
      const probe = run('probe-unsupported');
      expect(probe.status, probe.stdout + '\n' + probe.stderr).toBe(0);
      expect(probe.stdout).toContain('unverified bundle remains usable by the ordinary SDK');
    }
  }
}, 180_000);
