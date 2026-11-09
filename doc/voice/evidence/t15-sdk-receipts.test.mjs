import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawnSync } from 'node:child_process';
import { closeSync, fsyncSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const dependencyRoot = process.env.T15_DEPENDENCY_ROOT ?? fileURLToPath(new URL('../../../', import.meta.url));
const sdkDir = resolve(dependencyRoot, 'node_modules/@earendil-works/pi-coding-agent');
const sdkPackage = JSON.parse(readFileSync(join(sdkDir, 'package.json'), 'utf8'));
assert.equal(sdkPackage.version, '1.4.0');
process.env.PI_OFFLINE = '1';
const pi = await import(pathToFileURL(resolve(sdkDir, sdkPackage.exports['.'].import)).href);
const linkType = 'pi-kit.t15-spike-receipt';

function entries(file) {
  try {
    return readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return [];
    throw error;
  }
}

function verify(file, { threadId, requestId, attemptId }) {
  const saved = entries(file);
  if (!threadId || !requestId || !attemptId || saved[0]?.type !== 'session' || saved[0].id !== threadId)
    return undefined;
  const links = saved.filter(
    (entry) =>
      entry?.type === 'custom' &&
      entry.customType === linkType &&
      entry.data?.threadId === threadId &&
      entry.data.requestId === requestId &&
      entry.data.attemptId === attemptId,
  );
  if (links.length !== 1) return undefined;
  const [link] = links;
  if (typeof link.data.messageId !== 'string' || !link.data.messageId) return undefined;
  const linked = saved.filter((entry) => entry?.id === link.data.messageId);
  if (linked.length !== 1 || linked[0].type !== 'message' || linked[0].message?.role !== 'user') return undefined;
  if (saved.indexOf(linked[0]) >= saved.indexOf(link) || link.parentId !== linked[0].id) return undefined;
  return linked[0];
}

function flush(file) {
  const fd = openSync(file, 'r+');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

async function open(dir, inputHandler, respond) {
  const settingsManager = pi.SettingsManager.inMemory({ cacheWarming: 'off' });
  const resourceLoader = new pi.DefaultResourceLoader({
    cwd: dir,
    agentDir: dir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    extensionFactories: inputHandler ? [(api) => api.on('input', (event) => inputHandler(event, api))] : [],
  });
  await resourceLoader.reload();
  const modelRuntime = await pi.ModelRuntime.create({
    authPath: join(dir, 'auth.json'),
    modelsPath: join(dir, 'models.json'),
  });
  const model = modelRuntime.getModels().find((candidate) => candidate.provider === 'openai');
  assert.ok(model);
  modelRuntime.hasConfiguredAuth = () => true;
  modelRuntime.checkAuth = async () => 'offline-test-key';
  modelRuntime.streamSimple = async () => {
    await respond?.();
    const message = {
      role: 'assistant',
      content: [{ type: 'text', text: 'fixture reply' }],
      provider: model.provider,
      model: model.id,
      api: model.api,
      stopReason: 'stop',
      timestamp: Date.now(),
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: 'done', reason: 'stop', message };
      },
      async result() {
        return message;
      },
    };
  };
  const sessionManager = pi.SessionManager.create(dir, dir);
  const { session } = await pi.createAgentSession({
    cwd: dir,
    agentDir: dir,
    model,
    modelRuntime,
    resourceLoader,
    sessionManager,
    settingsManager,
    noTools: 'all',
  });
  return { session, sessionManager, file: sessionManager.getSessionFile() };
}

// Disposable instrumentation of the pinned SDK. Attach identity only to the exact user object
// handed to Agent, then find it by reference at the real SessionManager.appendMessage call.
function instrument({ session, sessionManager, file }, boundary = () => undefined) {
  const current = new AsyncLocalStorage();
  const attempts = new WeakMap();
  const originalCalls = new Map();
  for (const method of ['prompt', 'steer', 'followUp']) {
    originalCalls.set(method, session[method].bind(session));
    // A nested SDK call (for example pi.sendUserMessage from an input handler) has no trusted attempt.
    session[method] = (...args) => current.run(undefined, () => originalCalls.get(method)(...args));
    const submit = session.agent[method].bind(session.agent);
    session.agent[method] = (input, ...args) => {
      const attempt = current.getStore();
      let bound;
      if (
        attempt &&
        !attempt.captured &&
        (method === attempt.method || (attempt.method === 'prompt' && method === attempt.streamingBehavior))
      ) {
        const users = (Array.isArray(input) ? input : [input]).filter((message) => message.role === 'user');
        if (users.length === 1) {
          [bound] = users;
          attempts.set(bound, attempt.identity);
        }
        attempt.captured = true;
      }
      const result = submit(input, ...args);
      if (bound && method !== 'prompt') boundary('after-enqueue', attempt.identity, bound);
      return result;
    };
  }

  const append = sessionManager.appendMessage.bind(sessionManager);
  sessionManager.appendMessage = (message) => {
    const identity = attempts.get(message);
    if (identity) boundary('before-append', identity);
    const messageId = append(message);
    if (!identity) return messageId;
    attempts.delete(message);
    boundary('after-append', identity);
    const saved = entries(file).filter((entry) => entry.id === messageId);
    if (saved.length === 1 && saved[0].type === 'message' && saved[0].message.role === 'user') {
      sessionManager.appendCustomEntry(linkType, { ...identity, messageId });
      flush(file);
      const verified = verify(file, identity);
      if (verified) boundary('after-link', identity, verified.id);
    }
    return messageId;
  };

  return (identity, method, text, options) => {
    const args = method === 'prompt' ? [text, options] : [text, undefined, options];
    return current.run({ identity, method, streamingBehavior: options?.streamingBehavior }, () =>
      originalCalls.get(method)(...args),
    );
  };
}

function identity(sessionManager, label) {
  return { threadId: sessionManager.getSessionId(), requestId: `request-${label}`, attemptId: `attempt-${label}` };
}

function text(entry) {
  return entry?.message.content.map((part) => part.text).join('');
}

async function inTemp(run) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-t15-'));
  try {
    await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function register(dir) {
  const db = new DatabaseSync(join(dir, 'delivery.sqlite'));
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS delivery (
      requestId TEXT PRIMARY KEY, attemptId TEXT, threadId TEXT NOT NULL, state TEXT NOT NULL, messageId TEXT
    )`);
  return db;
}

function claim(db, id) {
  return db
    .prepare(
      `UPDATE delivery SET state = 'dispatching', attemptId = ?
    WHERE requestId = ? AND threadId = ? AND state = 'queued'`,
    )
    .run(id.attemptId, id.requestId, id.threadId).changes;
}

async function crashChild(dir, point) {
  const fixture = await open(dir);
  const id = identity(fixture.sessionManager, 'crash');
  const db = register(dir);
  // Prove the wrong message can already be on disk with exactly the same text.
  await fixture.session.prompt('same');
  db.prepare(`INSERT INTO delivery (requestId, threadId, state) VALUES (?, ?, 'queued')`).run(
    id.requestId,
    id.threadId,
  );
  if (point === 'before-claim') process.exit(73);
  assert.equal(claim(db, id), 1);
  assert.equal(claim(db, { ...id, attemptId: 'duplicate-attempt' }), 0);
  if (point === 'after-claim') process.exit(73);
  let acceptedObject;
  const send = instrument(fixture, (boundary, attempt, value) => {
    assert.deepEqual(attempt, id);
    if (boundary === point) process.exit(73);
    if (boundary === 'after-enqueue') acceptedObject = value;
    if (boundary === 'after-link') {
      const receipt = db
        .prepare(
          `UPDATE delivery SET state = 'visible', messageId = ?
          WHERE requestId = ? AND attemptId = ? AND state IN ('dispatching', 'sdkQueued')`,
        )
        .run(value, id.requestId, id.attemptId);
      assert.equal(receipt.changes, 1);
      if (point === 'after-receipt') process.exit(73);
    }
  });
  if (point === 'sdk-queued') {
    assert.equal(await send(id, 'followUp', 'same'), 'queued');
    assert.ok(acceptedObject);
    assert.equal(fixture.session.agent.peekQueuedMessages()[0], acceptedObject);
    const queued = db
      .prepare(
        `UPDATE delivery SET state = 'sdkQueued'
        WHERE requestId = ? AND attemptId = ? AND state = 'dispatching'`,
      )
      .run(id.requestId, id.attemptId);
    assert.equal(queued.changes, 1);
    process.exit(73);
  }
  await send(id, 'prompt', 'same');
  throw new Error(`Did not hit crash point ${point}`);
}

if (process.argv[2] === '--crash-child') {
  await crashChild(process.argv[3], process.argv[4]);
} else {
  test('idle input transform reaches the saved entry; public message_end fires before append', () =>
    inTemp(async (dir) => {
      const fixture = await open(dir, () => ({ action: 'transform', text: 'rewritten by extension' }));
      const id = identity(fixture.sessionManager, 'idle');
      let observedBeforeAppend = false;
      fixture.session.subscribe((event) => {
        if (event.type === 'message_end' && event.message.role === 'user') {
          observedBeforeAppend = !entries(fixture.file).some((entry) => entry.message?.role === 'user');
        }
      });
      try {
        await instrument(fixture)(id, 'prompt', 'original');
        assert.ok(observedBeforeAppend);
        const stored = verify(fixture.file, id);
        assert.equal(text(stored), 'rewritten by extension');
        const reopened = pi.SessionManager.open(fixture.file, dir);
        assert.equal(reopened.getEntry(stored.id).message.role, 'user');
        assert.ok(!JSON.stringify(stored.message).includes(id.requestId));
      } finally {
        fixture.session.dispose();
      }
    }));

  test('equal queued inputs retain separate identities through steer, busy prompt and follow-up', () =>
    inTemp(async (dir) => {
      const firstResponse = Promise.withResolvers();
      const release = Promise.withResolvers();
      const fixture = await open(
        dir,
        (event) => (event.text === 'transform' ? { action: 'transform', text: 'same' } : undefined),
        async () => {
          firstResponse.resolve();
          await release.promise;
        },
      );
      const steer = identity(fixture.sessionManager, 'steer');
      const busyPrompt = identity(fixture.sessionManager, 'busy-prompt');
      const follow = identity(fixture.sessionManager, 'follow');
      const send = instrument(fixture);
      const running = fixture.session.prompt('hold open');
      try {
        await firstResponse.promise;
        assert.equal(await send(follow, 'followUp', 'same'), 'queued');
        assert.equal(await send(steer, 'steer', 'transform'), 'queued');
        const preflight = [];
        await send(busyPrompt, 'prompt', 'same', {
          streamingBehavior: 'steer',
          preflightResult: (result) => preflight.push(result),
        });
        assert.deepEqual(preflight, ['queued']);
        assert.equal(verify(fixture.file, follow), undefined);
        assert.equal(verify(fixture.file, steer), undefined);
        assert.equal(verify(fixture.file, busyPrompt), undefined);
        release.resolve();
        await running;
        const first = verify(fixture.file, steer);
        const second = verify(fixture.file, busyPrompt);
        const third = verify(fixture.file, follow);
        assert.equal(text(first), 'same');
        assert.equal(text(second), 'same');
        assert.equal(text(third), 'same');
        const order = entries(fixture.file).map((entry) => entry.id);
        assert.ok(order.indexOf(first.id) < order.indexOf(second.id));
        assert.ok(order.indexOf(second.id) < order.indexOf(third.id));
      } finally {
        release.resolve();
        await running;
        fixture.session.dispose();
      }
    }));

  test('handled input can have a side effect without giving the outer attempt a receipt', () =>
    inTemp(async (dir) => {
      const fixture = await open(dir, (event, api) => {
        if (event.source === 'extension') return;
        api.sendUserMessage(event.text);
        return { action: 'handled' };
      });
      const id = identity(fixture.sessionManager, 'handled');
      try {
        const preflight = [];
        const settled = Promise.withResolvers();
        fixture.session.subscribe((event) => {
          if (event.type === 'agent_settled') settled.resolve();
        });
        await instrument(fixture)(id, 'prompt', 'same', { preflightResult: (result) => preflight.push(result) });
        assert.deepEqual(preflight, ['handled']);
        await settled.promise;
        assert.equal(entries(fixture.file).filter((entry) => entry.message?.role === 'user').length, 1);
        assert.equal(verify(fixture.file, id), undefined);
      } finally {
        fixture.session.dispose();
      }
    }));

  test('clear/requeue constructs a new user object and can rerun input transformation', () =>
    inTemp(async (dir) => {
      const fixture = await open(dir, (event) =>
        event.source === 'extension' ? { action: 'transform', text: 'changed on rebuild' } : undefined,
      );
      const id = identity(fixture.sessionManager, 'requeue');
      try {
        const send = instrument(fixture);
        assert.equal(await send(id, 'followUp', 'queued once'), 'queued');
        const [original] = fixture.session.agent.peekQueuedMessages();
        const cleared = fixture.session.clearQueue();
        assert.deepEqual(cleared, { steering: [], followUp: ['queued once'] });
        assert.equal(await fixture.session.steer(cleared.followUp[0], undefined, { source: 'extension' }), 'queued');
        const [rebuilt] = fixture.session.agent.peekQueuedMessages();
        assert.notEqual(original, rebuilt);
        await fixture.session.prompt('drain queue');
        assert.ok(
          entries(fixture.file).some((entry) => entry.message?.role === 'user' && text(entry) === 'changed on rebuild'),
        );
        assert.equal(verify(fixture.file, id), undefined);
      } finally {
        fixture.session.dispose();
      }
    }));

  test('clearQueue cannot exclude an item that has been dequeued but has not been appended', () =>
    inTemp(async (dir) => {
      const fixture = await open(dir);
      const id = identity(fixture.sessionManager, 'already-dequeued');
      const send = instrument(fixture);
      let stateAtClear;
      try {
        await send(id, 'steer', 'draining');
        const [queued] = fixture.session.agent.peekQueuedMessages();
        assert.ok(queued);
        fixture.session.subscribe((event) => {
          if (event.type !== 'message_start' || event.message !== queued) return;
          stateAtClear = { cleared: fixture.session.clearQueue(), saved: verify(fixture.file, id) };
        });
        await fixture.session.prompt('drain queue');
        assert.deepEqual(stateAtClear, { cleared: { steering: [], followUp: [] }, saved: undefined });
        assert.equal(text(verify(fixture.file, id)), 'draining');
      } finally {
        fixture.session.dispose();
      }
    }));

  const crashes = [
    ['before-claim', 'queued', 'queued', 1],
    ['after-claim', 'dispatching', 'unknown', 1],
    ['sdk-queued', 'sdkQueued', 'unknown', 1],
    ['before-append', 'dispatching', 'unknown', 1],
    ['after-append', 'dispatching', 'unknown', 2],
    ['after-link', 'dispatching', 'visible', 2],
    ['after-receipt', 'visible', 'visible', 2],
  ];
  for (const [point, rawState, outcome, userCount] of crashes) {
    test(`process loss at ${point} recovers as ${outcome}`, () =>
      inTemp(async (dir) => {
        const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--crash-child', dir, point], {
          encoding: 'utf8',
          timeout: 20_000,
        });
        assert.equal(child.status, 73, child.stderr || child.error?.message);
        const db = register(dir);
        try {
          const row = db.prepare('SELECT * FROM delivery').get();
          const [name] = readdirSync(dir).filter((entry) => entry.endsWith('.jsonl'));
          const file = join(dir, name);
          const sessionEntries = entries(file);
          const saved = sessionEntries.filter((entry) => entry.message?.role === 'user');
          assert.equal(saved.length, userCount);
          assert.deepEqual(
            { ...row },
            {
              requestId: 'request-crash',
              attemptId: rawState === 'queued' ? null : 'attempt-crash',
              threadId: sessionEntries[0].id,
              state: rawState,
              messageId: rawState === 'visible' ? saved[1].id : null,
            },
          );
          const linked = verify(file, row);
          const recovered = row.state === 'queued' ? 'queued' : linked ? 'visible' : 'unknown';
          assert.equal(recovered, outcome);
          if (linked) {
            assert.equal(linked.id, saved[1].id);
            assert.equal(verify(file, { ...row, attemptId: 'wrong-attempt' }), undefined);
            assert.equal(verify(file, { ...row, threadId: 'wrong-thread' }), undefined);
            // A link left on disk without its exact user entry cannot recover a visible status.
            writeFileSync(
              file,
              entries(file)
                .filter((entry) => entry.id !== linked.id)
                .map((entry) => JSON.stringify(entry))
                .join('\n'),
            );
            assert.equal(verify(file, row), undefined);
          }
          assert.equal(claim(db, { ...row, attemptId: 'second-attempt' }), point === 'before-claim' ? 1 : 0);
        } finally {
          db.close();
        }
      }));
  }
}
