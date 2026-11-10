import { z } from 'zod';
import { SessionRefSchema, VoiceIdSchema } from './voice-contract-core';

const sampleRateHz = 24_000;
const sampleBytes = 2;
const headerBytes = 28;
const captureBlockSamples = 480;
const playbackMaxSamples = 2400;
const queueMs = 200;
const queueSamples = (sampleRateHz * queueMs) / 1000;
const maxWireBytesPerSample = sampleBytes + headerBytes;
const audioControlMaxBytes = 4096;

export const VOICE_AUDIO_FORMAT_VERSION = 1;
export const VOICE_AUDIO_FRAMING_VERSION = 1;
export const VOICE_AUDIO_DIRECTIONS = { capture: 1, playback: 2 } as const;
export const VOICE_AUDIO_LIMITS = {
  grantBytes: 32,
  grantLifetimeMs: 30_000,
  pairingLifetimeMs: 60_000,
  pairingControlConnectionsPerProcess: 1,
  nativeControl: {
    messagesPerSecond: 4,
    messageBurst: 8,
    pendingWireBytes: 8192,
    readChunkBytes: 4096,
    fragmentsPerMessage: 64,
  },
  pairingProof: { header: 'x-pi-voice-pairing-proof', domain: 'pi-kit:voice-sidecar-pairing:v1' },
  sidecarAudio: { pendingLifetimeMs: 5000, concurrentConnections: 64, identitiesPerProcess: 4096 },
  profile: {
    connections: 4,
    proofHeader: 'x-pi-voice-profile-proof',
    proofDomain: 'pi-kit:voice-sidecar-profile:v1',
  },
  firstControlDeadlineMs: 5000,
  firstControlBytes: audioControlMaxBytes,
  firstControlMessages: 1,
  streamControl: { maxBytes: audioControlMaxBytes, messagesPerSecond: 20, messageBurst: 40 },
  headerBytes,
  sampleBytes,
  maxFrameBytes: headerBytes + playbackMaxSamples * sampleBytes,
  captureBlockSamples,
  captureBlockMs: 20,
  captureNormalFramesPerSecond: sampleRateHz / captureBlockSamples,
  captureQueueBlocks: queueSamples / captureBlockSamples,
  captureQueueMs: queueMs,
  relayQueueMsPerDirection: queueMs,
  playbackQueueMs: queueMs,
  reframingRemainderMs: 100,
  playbackStartMs: 60,
  playbackTargetMs: { min: 40, max: 100 },
  overflowLimit: 3,
  overflowWindowMs: 10_000,
  ratePerDirection: {
    samplesPerSecond: sampleRateHz,
    payloadBytesPerSecond: sampleRateHz * sampleBytes,
    sampleBurst: queueSamples,
    wireBytesPerSecond: sampleRateHz * maxWireBytesPerSample,
    wireByteBurst: queueSamples * maxWireBytesPerSample,
  },
} as const;

const u32 = z.number().int().min(0).max(0xffffffff);
const clockMs = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const issuance = { issuedAtMs: clockMs, expiresAtMs: clockMs };
const sessionPosition = { sequence: u32, streamEpoch: u32 };
const audioDirection = z.enum(['capture', 'playback']);
const maxOffset = '18446744073709551615';

export const VoiceAudioSampleOffsetSchema = z
  .string()
  .regex(/^(?:0|[1-9][0-9]{0,19})(?![\s\S])/)
  .refine((offset) => offset.length < maxOffset.length || offset <= maxOffset, 'Use an unsigned 64-bit sample offset.')
  .meta({ id: 'VoiceAudioSampleOffset' });

export const VoiceAudioFormatSchema = z
  .strictObject({
    formatVersion: z.literal(VOICE_AUDIO_FORMAT_VERSION),
    codec: z.literal('pcm16le'),
    sampleRateHz: z.literal(sampleRateHz),
    channels: z.literal(1),
    captureBlockSamples: z.literal(captureBlockSamples),
    playbackMaxSamples: z.literal(playbackMaxSamples),
  })
  .meta({ id: 'VoiceAudioFormat' });

export const VoiceAudioNegotiationSchema = z
  .strictObject({
    framingVersion: z.literal(VOICE_AUDIO_FRAMING_VERSION),
    format: VoiceAudioFormatSchema,
    directions: z.enum(['capture', 'playback', 'duplex']),
  })
  .meta({ id: 'VoiceAudioNegotiation' });

const loopbackEndpoint = /^wss?:\/\/(?:127\.0\.0\.1|\[::1\]):([1-9][0-9]{0,4})(?:\/[a-zA-Z0-9_-]+)+(?![\s\S])/;
const endpointSchema = z
  .string()
  .max(256)
  .regex(loopbackEndpoint)
  .refine((endpoint) => Number(loopbackEndpoint.exec(endpoint)?.[1]) <= 65535, 'Use a valid loopback port.');

const desktopOrigin = z
  .string()
  .max(256)
  .refine((origin) => {
    // Electron registers this custom scheme as a standard secure scheme. URL.origin reports null for it.
    if (origin === 'app://pi-kit') return true;
    if (!/^https?:\/\//.test(origin) || origin.includes('*')) return false;
    try {
      return new URL(origin).origin === origin;
    } catch {
      return false;
    }
  }, 'Use an exact serialized desktop origin.');

const audioGrant = z
  .string()
  .length(VOICE_AUDIO_LIMITS.grantBytes * 2)
  .regex(/^[a-f0-9]{64}$/)
  .meta({ id: 'VoiceAudioGrant', secret: true });
const pairingCode = audioGrant.meta({ id: 'VoiceSidecarPairingCode', secret: true, writeOnly: true });

/** Private issuer record. Check live ownership and consume the corresponding opaque value atomically. */
export const VoiceAudioGrantBindingSchema = z
  .strictObject({
    session: SessionRefSchema,
    principalId: VoiceIdSchema,
    surfaceId: VoiceIdSchema,
    endpoint: endpointSchema,
    origin: desktopOrigin,
    negotiation: VoiceAudioNegotiationSchema,
    ...issuance,
  })
  .refine(
    ({ issuedAtMs, expiresAtMs }) =>
      expiresAtMs > issuedAtMs && expiresAtMs - issuedAtMs <= VOICE_AUDIO_LIMITS.grantLifetimeMs,
  )
  .meta({ id: 'VoiceAudioGrantBinding' });

/** Authenticated desktop HTTP result. Keep the grant in memory through first control only. */
export const VoiceAudioGrantResultSchema = z
  .strictObject({
    grant: audioGrant,
    endpoint: endpointSchema,
    negotiation: VoiceAudioNegotiationSchema,
    expiresAtMs: clockMs,
  })
  .meta({ id: 'VoiceAudioGrantResult' });

export const VoiceAudioHandshakeSchema = z
  .strictObject({ kind: z.literal('redeemAudioGrant'), grant: audioGrant })
  .meta({ id: 'VoiceAudioHandshake' });

const audioConnection = z.strictObject({
  connectionId: z.uuid(),
  session: SessionRefSchema,
  negotiation: VoiceAudioNegotiationSchema,
  captureEpoch: z.literal(0).optional(),
  playbackEpoch: z.literal(0).optional(),
});

/** New connection metadata from the accepting runtime, with epochs for the negotiated directions. */
export const VoiceAudioConnectionSchema = audioConnection
  .refine(
    ({ negotiation: { directions }, captureEpoch, playbackEpoch }) =>
      (directions !== 'playback') === (captureEpoch !== undefined) &&
      (directions !== 'capture') === (playbackEpoch !== undefined),
  )
  .meta({ id: 'VoiceAudioConnection' });

const sidecarProcess = { processStartId: z.uuid(), endpoint: endpointSchema };

/** Private issuance record from the sidecar, before it has a paired backend connection. */
export const VoiceSidecarPairingBindingSchema = z
  .strictObject({ ...sidecarProcess, ...issuance })
  .refine(
    ({ issuedAtMs, expiresAtMs }) =>
      expiresAtMs > issuedAtMs && expiresAtMs - issuedAtMs <= VOICE_AUDIO_LIMITS.pairingLifetimeMs,
  )
  .meta({ id: 'VoiceSidecarPairingBinding' });

export const VoiceSidecarPairingHandshakeSchema = z
  .strictObject({
    kind: z.literal('redeemPairingCode'),
    processStartId: sidecarProcess.processStartId,
    code: pairingCode,
  })
  .meta({ id: 'VoiceSidecarPairingHandshake' });

/** The sidecar captures the backend connection ID at successful pairing. */
export const VoiceSidecarPairedConnectionSchema = z
  .strictObject({ ...sidecarProcess, backendConnectionId: z.uuid() })
  .meta({ id: 'VoiceSidecarPairedConnection' });

export const VoiceSidecarAudioBindingSchema = z
  .strictObject({ paired: VoiceSidecarPairedConnectionSchema, audio: VoiceAudioConnectionSchema })
  .meta({ id: 'VoiceSidecarAudioBinding' });

export const VoiceSidecarProfileBindingSchema = z
  .strictObject({
    paired: VoiceSidecarPairedConnectionSchema,
    session: SessionRefSchema,
    profileConnectionId: z.uuid(),
  })
  .meta({ id: 'VoiceSidecarProfileBinding' });

/** Ordered commands on the paired backend control socket carry no standalone authority. */
export const VoiceSidecarAudioControlSchema = z
  .discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('bindAudio'),
      binding: VoiceSidecarAudioBindingSchema,
      handshake: VoiceAudioHandshakeSchema,
    }),
    z.strictObject({ kind: z.literal('retireAudio'), connectionId: z.uuid() }),
    z.strictObject({
      kind: z.literal('bindProfile'),
      binding: VoiceSidecarProfileBindingSchema,
      handshake: VoiceAudioHandshakeSchema,
    }),
    z.strictObject({ kind: z.literal('retireProfile'), profileConnectionId: z.uuid() }),
  ])
  .meta({ id: 'VoiceSidecarAudioControl' });

/** The sidecar acknowledges a backend-issued playback transition on that same audio socket. */
export const VoiceSidecarPlaybackEpochReadySchema = z
  .strictObject({ kind: z.literal('playbackEpochReady'), streamEpoch: u32.min(1) })
  .meta({ id: 'VoiceSidecarPlaybackEpochReady' });

export const VoiceSidecarCaptureEpochReadySchema = z
  .strictObject({ kind: z.literal('captureEpochReady'), streamEpoch: u32.min(1) })
  .meta({ id: 'VoiceSidecarCaptureEpochReady' });

const sampleCount = z.number().int().min(1);
const sampleOffset = VoiceAudioSampleOffsetSchema;
const headerFields = { framingVersion: z.literal(VOICE_AUDIO_FRAMING_VERSION), ...sessionPosition, sampleOffset };

/** JSON view of a structurally decoded header. A short capture frame needs matching ordered control. */
export const VoiceAudioHeaderSchema = z
  .discriminatedUnion('direction', [
    z.strictObject({
      ...headerFields,
      direction: z.literal('capture'),
      sampleCount: sampleCount.max(captureBlockSamples),
    }),
    z.strictObject({
      ...headerFields,
      direction: z.literal('playback'),
      sampleCount: sampleCount.max(playbackMaxSamples),
    }),
  ])
  .meta({ id: 'VoiceAudioHeader' });

const captureFinal = z.strictObject({
  kind: z.literal('captureFinal'),
  ...sessionPosition,
  sampleOffset,
  sampleCount: sampleCount.max(captureBlockSamples - 1),
});
const playbackEnd = z.strictObject({
  kind: z.literal('playbackEnd'),
  version: z.literal(1),
  ...sessionPosition,
  sampleOffset,
});
const advanceEpoch = z.strictObject({
  kind: z.literal('advanceEpoch'),
  direction: audioDirection,
  streamEpoch: u32.min(1),
});

export const VoiceAudioStreamControlSchema = z
  .discriminatedUnion('kind', [
    captureFinal,
    playbackEnd,
    advanceEpoch,
    z.strictObject({
      kind: z.literal('audioDiscontinuity'),
      code: z.literal('AUDIO_DISCONTINUITY'),
      direction: audioDirection,
      streamEpoch: u32,
    }),
  ])
  .meta({ id: 'VoiceAudioStreamControl' });

export type VoiceAudioFormat = z.infer<typeof VoiceAudioFormatSchema>;
export type VoiceAudioNegotiation = z.infer<typeof VoiceAudioNegotiationSchema>;
export type VoiceAudioGrantBinding = z.infer<typeof VoiceAudioGrantBindingSchema>;
export type VoiceAudioGrantResult = z.infer<typeof VoiceAudioGrantResultSchema>;
export type VoiceAudioHandshake = z.infer<typeof VoiceAudioHandshakeSchema>;
export type VoiceAudioConnection = z.infer<typeof VoiceAudioConnectionSchema>;
export type VoiceSidecarPairingBinding = z.infer<typeof VoiceSidecarPairingBindingSchema>;
export type VoiceSidecarPairingHandshake = z.infer<typeof VoiceSidecarPairingHandshakeSchema>;
export type VoiceSidecarPairedConnection = z.infer<typeof VoiceSidecarPairedConnectionSchema>;
export type VoiceSidecarAudioBinding = z.infer<typeof VoiceSidecarAudioBindingSchema>;
export type VoiceSidecarProfileBinding = z.infer<typeof VoiceSidecarProfileBindingSchema>;
export type VoiceAudioHeader = z.infer<typeof VoiceAudioHeaderSchema>;
export type VoiceAudioCaptureFinal = z.infer<typeof captureFinal>;
export type VoiceAudioPlaybackEnd = z.infer<typeof playbackEnd>;
export type VoiceAudioEpochAdvance = z.infer<typeof advanceEpoch>;
export type VoiceAudioStreamControl = z.infer<typeof VoiceAudioStreamControlSchema>;

export interface VoiceSurfaceCaptureClaim {
  /** Idempotent and scoped to this claim even if another mode has since acquired the surface. */
  release(): void;
}

/** Inject for one authenticated surface. Acquire before device access and release on every cleanup path. */
export interface VoiceSurfaceCapturePort {
  acquire(mode: 'liveVoice' | 'dictation'): VoiceSurfaceCaptureClaim | undefined;
}
