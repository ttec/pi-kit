import { randomUUID } from 'node:crypto';
import {
  VoiceProfileHostMessageSchema,
  VoiceProfileSidecarMessageSchema,
  VOICE_PROFILE_LIMITS,
  type GetChatHistoryReply,
  type VoiceHostSessionEvent,
  type VoiceProfileHostMessage,
  type VoiceProfileWorkContext,
  type VoiceSessionBootstrap,
} from '@pi-kit/protocol';
import type { AudioSessionService } from './audio-session.service';
import { AudioCredit, audioText, type AudioSocket } from './audio-socket';
import type { VoiceLiveAdapter, VoiceLiveHost } from './voice-live-plugin.service';

type Pending = {
  kind: 'applied' | 'flushed';
  accept(message: unknown): void;
  refuse(): void;
};

export class PipecatLiveAdapter implements VoiceLiveAdapter {
  private readonly lifetime = new AbortController();
  private readonly pending = new Map<string, Pending>();
  private readonly readBudget = new AudioCredit(
    VOICE_PROFILE_LIMITS.historyCallBurst,
    VOICE_PROFILE_LIMITS.historyCallsPerSecond,
  );
  private readonly receiveBudget = new AudioCredit(40, 20);
  private writes = Promise.resolve();
  private receives = Promise.resolve();
  private queued = 0;
  private readCalls = 0;
  private socket?: AudioSocket;
  private bootstrap?: VoiceSessionBootstrap;
  private ending = false;
  private checkpointTimer?: ReturnType<typeof setTimeout>;
  private confirmedHistorySeq = 0;
  private checkpointRevision = 0;
  private checkpointHistorySeq = 0;

  constructor(
    private readonly host: VoiceLiveHost,
    private readonly audio: AudioSessionService,
    private readonly credentialSlot: string,
  ) {}

  async start(bootstrap: VoiceSessionBootstrap): Promise<void> {
    this.bootstrap = bootstrap;
    this.checkpointRevision = bootstrap.state?.revision ?? 0;
    this.checkpointHistorySeq = bootstrap.state?.throughHistorySeq ?? 0;
    const credential = await this.host.credential(this.credentialSlot);
    this.host.assertCurrent();
    const socket = await this.audio.connectProfile(bootstrap.session, this.lifetime.signal, () =>
      this.host.assertCurrent(),
    );
    this.socket = socket;
    socket.signal.addEventListener(
      'abort',
      () => {
        for (const call of this.pending.values()) call.refuse();
        if (!this.lifetime.signal.aborted) void Promise.resolve(this.host.failed()).catch(() => undefined);
      },
      { once: true },
    );
    socket.listen((raw, binary) => {
      if (!this.receiveBudget.spend(1)) throw new Error('Profile receive limit exceeded.');
      const message = audioText(raw, binary, VOICE_PROFILE_LIMITS.frameBytes);
      this.receives = this.receives.then(() => this.receive(message)).catch(() => socket.close());
    });
    const { historySnapshot, state, ...metadata } = bootstrap;
    await this.send({ v: 2, kind: 'historySnapshot', page: historySnapshot });
    if (state) await this.send({ v: 2, kind: 'checkpointSnapshot', checkpoint: state });
    await this.send({
      v: 2,
      kind: 'start',
      ...metadata,
      credential,
      ...(this.host.voiceDebug ? { voiceDebug: true } : {}),
    });
  }

  onHostEvent(event: VoiceHostSessionEvent): void {
    if (event.type === 'sessionEnding') {
      this.ending = true;
      clearTimeout(this.checkpointTimer);
    }
  }

  input(input: Parameters<VoiceLiveAdapter['input']>[0]): Promise<unknown> {
    return this.request({ v: 2, kind: 'input', callId: randomUUID(), input }, 'applied');
  }

  workEvent(
    event: Parameters<NonNullable<VoiceLiveAdapter['workEvent']>>[0],
    context: VoiceProfileWorkContext,
  ): Promise<void> {
    if (this.ending) return Promise.resolve();
    return this.send({ v: 2, kind: 'workEvent', event, context });
  }

  workTargetChanged(target: Parameters<NonNullable<VoiceLiveAdapter['workTargetChanged']>>[0]): Promise<void> {
    return this.send({ v: 2, kind: 'workTargetChanged', target });
  }

  flush(input: Parameters<VoiceLiveAdapter['flush']>[0]): Promise<unknown> {
    this.ending = true;
    return this.request({ v: 2, kind: 'flush', callId: randomUUID(), ...input }, 'flushed');
  }

  async close(): Promise<void> {
    clearTimeout(this.checkpointTimer);
    this.lifetime.abort();
    this.socket?.close();
    await Promise.all([this.socket?.closed, this.writes, this.receives]);
  }

  private request(message: Extract<VoiceProfileHostMessage, { callId: string }>, kind: Pending['kind']) {
    if (this.pending.size >= VOICE_PROFILE_LIMITS.pendingCalls)
      return Promise.reject(new Error('The Pipecat profile is busy.'));
    const { callId } = message;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(refuse, 8_000);
      const clear = () => {
        clearTimeout(timer);
        this.pending.delete(callId);
      };
      function refuse() {
        clear();
        reject(new Error('The Pipecat profile did not confirm the operation.'));
      }
      this.pending.set(callId, {
        kind,
        refuse,
        accept: (value) => {
          clear();
          resolve(value);
        },
      });
      void this.send(message).catch(refuse);
    });
  }

  private async receive(value: unknown): Promise<void> {
    this.lifetime.signal.throwIfAborted();
    const message = VoiceProfileSidecarMessageSchema.parse(value);
    if (message.kind === 'caption') {
      this.host.caption?.(message.session, message.update);
      return;
    }
    if (message.kind === 'debugStep') {
      this.host.debugStep?.(message.session, message.turn, message.step);
      return;
    }
    this.host.assertCurrent(true);
    switch (message.kind) {
      case 'workEvents': {
        const result = (await this.host.workEvents?.(message.request)) ?? { accepted: false };
        await this.send({ v: 2, kind: 'workEventsReply', callId: message.callId, result });
        return;
      }
      case 'microphoneFinal':
      case 'event': {
        if (message.event.type === 'inputApplied') throw new Error('Unsolicited profile input receipt.');
        const receipt =
          message.kind === 'microphoneFinal' && this.host.microphoneFinal
            ? await this.host.microphoneFinal(message.event)
            : await this.host.event(message.event);
        if (
          message.event.type === 'transcriptUpdated' &&
          message.event.payload.phase === 'final' &&
          receipt &&
          typeof receipt === 'object' &&
          'historySeq' in receipt &&
          typeof receipt.historySeq === 'number'
        ) {
          this.scheduleCheckpoint(receipt.historySeq);
        }
        return;
      }
      case 'readHistory':
      case 'readCurrentWorkHistory':
        this.readHistory(
          message.kind === 'readHistory'
            ? () => this.host.history(message.call)
            : () => this.host.currentWorkHistory({ callId: message.callId, count: message.count }),
        );
        return;
      case 'workRead':
        this.read(
          () => this.host.readWork(message.call),
          async (publish) => ({
            v: 2,
            kind: 'workReadReply',
            reply: await publish(),
          }),
          {
            v: 2,
            kind: 'workReadReply',
            reply: {
              v: 1,
              callId: message.call.callId,
              ok: false,
              error: {
                code: 'INSTANCE_UNAVAILABLE',
                message: 'Work lookup is busy. Try again shortly.',
                recovery: 'retryRead',
              },
            },
          },
        );
        return;
      case 'workAction':
        this.read(
          () =>
            this.host.workAction?.(message.turn, message.action) ?? Promise.resolve({ status: 'unavailable' } as const),
          (result) => ({ v: 2, kind: 'workActionReply', callId: message.callId, result }),
          { v: 2, kind: 'workActionReply', callId: message.callId, result: { status: 'unavailable' } },
        );
        return;
      case 'workActionInterrupted':
        this.host.interruptWorkTurn?.(message.turn);
        return;
      case 'interrupt':
        if (!this.ending && this.bootstrap) this.audio.interruptProfile(this.bootstrap.session);
        return;
      case 'applied':
      case 'notApplied':
      case 'flushed': {
        const call = this.pending.get(message.callId);
        if (!call || call.kind !== (message.kind === 'notApplied' ? 'applied' : message.kind))
          throw new Error('Unexpected profile reply.');
        if (message.kind === 'notApplied') call.refuse();
        else if (message.kind === 'applied') call.accept(message.event);
        else call.accept({ checkpoint: message.checkpoint, finish: message.finish });
      }
    }
  }

  private readHistory(
    prepare: () => Promise<GetChatHistoryReply | (() => GetChatHistoryReply | Promise<GetChatHistoryReply>)>,
  ): void {
    this.read(prepare, async (result) => ({
      v: 2,
      kind: 'historyReply',
      reply: typeof result === 'function' ? await result() : result,
    }));
  }

  private read<Result>(
    prepare: () => Promise<Result>,
    reply: (result: Result) => VoiceProfileHostMessage | Promise<VoiceProfileHostMessage>,
    busyReply?: VoiceProfileHostMessage,
  ): void {
    if (this.ending || this.lifetime.signal.aborted) return;
    if (this.readCalls >= VOICE_PROFILE_LIMITS.pendingCalls || !this.readBudget.spend(1)) {
      if (busyReply) {
        // If the transport itself is saturated, the lookup can time out without taking down the profile.
        void this.send(busyReply).catch(() => undefined);
        return;
      }
      throw new Error('Profile read limit exceeded.');
    }
    this.readCalls++;
    void prepare()
      .then((result) => {
        if (this.ending || this.lifetime.signal.aborted) return;
        return this.send(() => reply(result));
      })
      .catch(() => {
        if (!this.ending && !this.lifetime.signal.aborted) this.socket?.close();
      })
      .finally(() => this.readCalls--);
  }

  private scheduleCheckpoint(position: number): void {
    if (this.ending) return;
    this.confirmedHistorySeq = Math.max(this.confirmedHistorySeq, position);
    if (this.checkpointTimer || this.confirmedHistorySeq <= this.checkpointHistorySeq) return;
    this.checkpointTimer = setTimeout(async () => {
      this.checkpointTimer = undefined;
      const profileId = this.bootstrap?.effectiveConfig.profileId;
      if (this.ending || this.lifetime.signal.aborted || !profileId) return;
      const writeId = randomUUID();
      const throughHistorySeq = this.confirmedHistorySeq;
      try {
        const save = await this.host.beginCheckpoint(writeId);
        const receipt = await save({
          writeId,
          expectedRevision: this.checkpointRevision,
          throughHistorySeq,
          formatVersion: 1,
          state: { profileId, historyHeadSeq: throughHistorySeq },
        });
        if (receipt.writeId !== writeId || receipt.throughHistorySeq !== throughHistorySeq)
          throw new Error('Unexpected checkpoint receipt.');
        this.checkpointRevision = receipt.revision;
        this.checkpointHistorySeq = receipt.throughHistorySeq;
      } catch {
        // The last confirmed checkpoint remains usable. Finish has its own admitted write.
      }
    }, 1_000);
    this.checkpointTimer.unref();
  }

  private async send(
    value: VoiceProfileHostMessage | (() => VoiceProfileHostMessage | Promise<VoiceProfileHostMessage>),
  ): Promise<void> {
    const socket = this.socket;
    if (!socket || this.queued >= VOICE_PROFILE_LIMITS.pendingCalls) throw new Error('Profile write limit exceeded.');
    this.queued++;
    const write = this.writes.then(async () => {
      this.lifetime.signal.throwIfAborted();
      this.host.assertCurrent(typeof value !== 'function' && value.kind === 'flush');
      const message = typeof value === 'function' ? await value() : value;
      this.lifetime.signal.throwIfAborted();
      this.host.assertCurrent(message.kind === 'flush');
      const text = JSON.stringify(VoiceProfileHostMessageSchema.parse(message));
      if (Buffer.byteLength(text) > VOICE_PROFILE_LIMITS.frameBytes)
        throw new Error('Profile message exceeds its limit.');
      return socket.write([text], () => {
        this.lifetime.signal.throwIfAborted();
        this.host.assertCurrent(message.kind === 'flush');
      });
    });
    this.writes = write.catch(() => undefined).finally(() => this.queued--);
    return write;
  }
}
