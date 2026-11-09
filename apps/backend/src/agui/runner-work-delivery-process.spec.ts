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
    const f = workDeliveryFixture();
    const envelope = {
      ...f.envelope,
      threadRef: { ...f.envelope.threadRef, threadId: randomUUID() },
      images: [],
      chips: [],
      fileRefs: [],
      text: 'identical process fixture',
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
    const lost = run(boundary);
    if (boundary === 'probe-tool-fence') {
      expect(lost.status, lost.stdout + '\n' + lost.stderr).toBe(0);
      expect(lost.stdout).toContain('minified SDK denied the late tool and preserved the committed receipt');
      continue;
    }
    expect(lost.status, boundary + '\n' + lost.stdout + '\n' + lost.stderr).toBe(73);
    const path = readFileSync(join(f.root, 'session-path.txt'), 'utf8');
    const entries = readFileSync(path, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const savedUsers = entries.filter((entry) => entry.type === 'message' && entry.message.role === 'user');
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
}, 90_000);
