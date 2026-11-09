import { TestBed } from '@angular/core/testing';
import { createTypedClient, type VoiceConfigOpened as GeneratedVoiceConfigOpened } from '@pi-kit/api';
import { VoiceConfigOpenedSchema } from '@pi-kit/protocol';
import { VoiceSettingsDialogStore } from './voice-settings-dialog.store';
import { bindVoiceSettingsSource } from './voice-settings-source';

const opened = () =>
  VoiceConfigOpenedSchema.parse({
    handle: 'a'.repeat(64),
    resourceId: 'fake-editor',
    expiresAt: Date.now() + 60_000,
    init: {
      pluginId: 'fake-plugin',
      uiLanguage: 'en',
      configSchemaVersion: 1,
      immutablePaths: [],
      secretStatus: { key: 'missing' },
      capabilities: ['secretChanges'],
      scope: 'voiceChat',
      mode: 'create',
      values: { profileId: 'fake' },
    },
  });
const candidate = () => ({
  config: { profileId: 'fake', fixedConfig: { model: 'one' }, mutableConfig: {} },
  secretChanges: { key: { action: 'replace' as const, value: 'private-value' } },
});
const saved = (operationId: string) => ({
  operationId,
  result: {
    type: 'saved',
    payload: {
      revision: 0,
      canonicalValues: { profileId: 'fake', fixedConfig: { model: 'one' }, mutableConfig: {} },
      secretStatus: { key: 'present' },
    },
  },
});
const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
async function body(init?: RequestInit) {
  return JSON.parse(await new Response(init?.body).text()) as Record<string, unknown>;
}

describe('the bound generated-client voice settings source', () => {
  it('exposes a required handle in the generated open/restore response model', () => {
    const response: GeneratedVoiceConfigOpened = opened();
    const handle: string = response.handle;
    expect(handle).toBe('a'.repeat(64));
  });
  it('maps an independent frame ID to payload-only host save and delivers the saved result', async () => {
    const requests: { path: string; body: Record<string, unknown> }[] = [];
    const client = createTypedClient(async (path, init) => {
      const request = await body(init);
      requests.push({ path, body: request });
      return json(path.endsWith('/save') ? saved(request['operationId'] as string) : { closed: true });
    });
    const notify = vi.fn();
    const source = bindVoiceSettingsSource(client, opened(), notify);
    TestBed.configureTestingModule({ providers: [VoiceSettingsDialogStore] });
    const store = TestBed.inject(VoiceSettingsDialogStore);
    const messages: unknown[] = [];
    const receive = store.start(source, 'de', (message) => messages.push(message));
    const frameId = store.dialogId();
    await receive({
      v: 1,
      dialogId: frameId,
      messageId: crypto.randomUUID(),
      type: 'ready',
      payload: { supportedVersions: [1] },
    });
    store.collect();
    await receive({ v: 1, dialogId: frameId, messageId: crypto.randomUUID(), type: 'candidate', payload: candidate() });
    expect(store.phase()).toBe('saved');
    expect(requests[0].path).toBe('/api/voice-config/save');
    expect(Object.keys(requests[0].body).sort()).toEqual(['candidate', 'handle', 'operationId']);
    expect(JSON.stringify(requests[0])).not.toContain(frameId);
    expect(JSON.stringify(messages)).not.toContain('private-value');
    expect(notify).toHaveBeenCalledOnce();
    store.close();
    await source.close();
    expect(requests.filter((r) => r.path.endsWith('/close'))).toHaveLength(1);
    await receive({ v: 1, dialogId: frameId, messageId: crypto.randomUUID(), type: 'candidate', payload: candidate() });
    expect(requests.filter((r) => r.path.endsWith('/save'))).toHaveLength(1);
  });

  it('retries one lost response with identical operation identity and replacement bytes', async () => {
    const requests: Record<string, unknown>[] = [];
    const client = createTypedClient(async (_path, init) => {
      const request = await body(init);
      requests.push(request);
      if (requests.length === 1) throw new TypeError('Lost response');
      return json(saved(request['operationId'] as string));
    });
    const source = bindVoiceSettingsSource(client, opened());
    expect((await source.save(candidate(), new AbortController().signal)).type).toBe('saved');
    expect(requests).toHaveLength(2);
    expect(requests[0]).toEqual(requests[1]);
    expect(JSON.stringify(requests[0])).toContain('private-value');
  });

  it('latches an uncertain save without minting a new identity and recovers a committed receipt', async () => {
    let operationId = '';
    let committed = false;
    let saves = 0;
    const client = createTypedClient(async (path, init) => {
      if (path.endsWith('/save')) {
        operationId = (await body(init))['operationId'] as string;
        saves++;
        throw new TypeError('Lost response');
      }
      return json({ ...opened(), ...(committed ? { completed: saved(operationId) } : {}) });
    });
    const source = bindVoiceSettingsSource(client, opened());
    await expect(source.save(candidate(), new AbortController().signal)).rejects.toThrow('unknown');
    await expect(source.save(candidate(), new AbortController().signal)).rejects.toThrow('recover');
    expect(saves).toBe(2);
    committed = true;
    expect((await source.recover())?.operationId).toBe(operationId);
    expect(saves).toBe(2);
  });

  it('correlates automatic and later recovery before publishing a receipt or clearing uncertainty', async () => {
    let pendingId = '';
    let wrongOperation = true;
    let saves = 0;
    const client = createTypedClient(async (path, init) => {
      if (path.endsWith('/save')) {
        pendingId = (await body(init))['operationId'] as string;
        saves++;
        throw new TypeError('Lost response');
      }
      return json({ ...opened(), completed: saved(wrongOperation ? crypto.randomUUID() : pendingId) });
    });
    const notify = vi.fn();
    const source = bindVoiceSettingsSource(client, opened(), notify);
    await expect(source.save(candidate(), new AbortController().signal)).rejects.toThrow();
    expect(notify).not.toHaveBeenCalled();
    await expect(source.recover()).rejects.toThrow();
    expect(notify).not.toHaveBeenCalled();
    await expect(source.save(candidate(), new AbortController().signal)).rejects.toThrow('recover');
    expect(saves).toBe(2);
    wrongOperation = false;
    expect((await source.recover())?.operationId).toBe(pendingId);
    expect(notify).toHaveBeenCalledOnce();
  });

  it('allows deliberate read-only restoration when this source has no pending save', async () => {
    const operationId = crypto.randomUUID();
    const notify = vi.fn();
    const source = bindVoiceSettingsSource(
      createTypedClient(async () => json({ ...opened(), completed: saved(operationId) })),
      opened(),
      notify,
    );
    expect((await source.recover())?.operationId).toBe(operationId);
    expect(notify).toHaveBeenCalledOnce();
  });

  it.each(['matching-first', 'unrelated-first'])(
    'preserves the pending operation across concurrent recovery (%s)',
    async (order) => {
      let operationId = '';
      let deferRestores = false;
      const replies: ((response: Response) => void)[] = [];
      const client = createTypedClient(async (path, init) => {
        if (path.endsWith('/save')) {
          operationId = (await body(init))['operationId'] as string;
          throw new TypeError('Lost response');
        }
        if (deferRestores) return new Promise<Response>((resolve) => replies.push(resolve));
        return json(opened());
      });
      const notify = vi.fn();
      const source = bindVoiceSettingsSource(client, opened(), notify);
      await expect(source.save(candidate(), new AbortController().signal)).rejects.toThrow('unknown');
      deferRestores = true;
      const matching = source.recover();
      const unrelated = source.recover();
      const rejected = expect(unrelated).rejects.toThrow('operation');
      await vi.waitFor(() => expect(replies).toHaveLength(2));
      const accept = async () => {
        replies[0](json({ ...opened(), completed: saved(operationId) }));
        expect((await matching)?.operationId).toBe(operationId);
      };
      const reject = async () => {
        replies[1](json({ ...opened(), completed: saved(crypto.randomUUID()) }));
        await rejected;
      };
      if (order === 'matching-first') {
        await accept();
        await reject();
      } else {
        await reject();
        expect(notify).not.toHaveBeenCalled();
        await accept();
      }
      expect(notify).toHaveBeenCalledExactlyOnceWith(saved(operationId));
      deferRestores = false;
      expect((await source.recover())?.operationId).toBe(operationId);
      expect(notify).toHaveBeenCalledOnce();
    },
  );

  it('keeps the first accepted read-only receipt when overlapping unbound restores disagree', async () => {
    const replies: ((response: Response) => void)[] = [];
    const notify = vi.fn();
    const source = bindVoiceSettingsSource(
      createTypedClient(() => new Promise<Response>((resolve) => replies.push(resolve))),
      opened(),
      notify,
    );
    const operationId = crypto.randomUUID();
    const first = source.recover();
    const second = source.recover();
    const rejected = expect(second).rejects.toThrow('operation');
    await vi.waitFor(() => expect(replies).toHaveLength(2));
    replies[0](json({ ...opened(), completed: saved(operationId) }));
    expect((await first)?.operationId).toBe(operationId);
    replies[1](json({ ...opened(), completed: saved(crypto.randomUUID()) }));
    await rejected;
    expect(notify).toHaveBeenCalledExactlyOnceWith(saved(operationId));
  });

  it('uses an independent close request when the save signal aborts and suppresses late success', async () => {
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let closeSignal: AbortSignal | null | undefined;
    const client = createTypedClient(async (path, init) => {
      const request = await body(init);
      if (path.endsWith('/save')) {
        entered();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return json(saved(request['operationId'] as string));
      }
      closeSignal = init?.signal;
      return json({ closed: true });
    });
    const notify = vi.fn();
    const source = bindVoiceSettingsSource(client, opened(), notify);
    const controller = new AbortController();
    const saving = source.save(candidate(), controller.signal);
    await started;
    controller.abort();
    await source.close();
    expect(closeSignal?.aborted).toBe(false);
    release();
    await expect(saving).rejects.toThrow('closed');
    expect(notify).not.toHaveBeenCalled();
  });

  it('rejects malformed replies, options and candidate metadata at actual consumers', async () => {
    const fetch = vi.fn(async () => json({ invalid: true }));
    const source = bindVoiceSettingsSource(createTypedClient(fetch), opened());
    await expect(source.options({ field: 'voice', dependencies: {} }, new AbortController().signal)).rejects.toThrow();
    await expect(
      source.save({ ...candidate(), extra: 'metadata' } as never, new AbortController().signal),
    ).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
    await expect(source.save(candidate(), new AbortController().signal)).rejects.toThrow();
    await expect(source.save(candidate(), new AbortController().signal)).rejects.toThrow('recover');
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('rejects a canonical reply bound to another profile before notifying the host', async () => {
    const notify = vi.fn();
    const client = createTypedClient(async (_path, init) => {
      const result = saved((await body(init))['operationId'] as string);
      result.result.payload.canonicalValues.profileId = 'other';
      return json(result);
    });
    const source = bindVoiceSettingsSource(client, opened(), notify);
    await expect(source.save(candidate(), new AbortController().signal)).rejects.toThrow('bound');
    expect(notify).not.toHaveBeenCalled();
  });

  it('does not publish a late restored receipt after authoritative close', async () => {
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const client = createTypedClient(async (path) => {
      if (path.endsWith('/close')) return json({ closed: true });
      entered();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return json({ ...opened(), completed: saved(crypto.randomUUID()) });
    });
    const notify = vi.fn();
    const source = bindVoiceSettingsSource(client, opened(), notify);
    const pending = source.recover();
    await started;
    await source.close();
    release();
    await expect(pending).rejects.toThrow('closed');
    expect(notify).not.toHaveBeenCalled();
  });
});
