import type { VoiceAudioCaptureFinal, VoiceAudioEpochAdvance, VoiceAudioHeader } from './voice-audio';
import type { VoiceAudioCursor } from './voice-audio-framing';

const session = {
  voiceChatRef: {
    instanceId: '11111111-1111-4111-8111-111111111111',
    voiceChatId: '22222222-2222-4222-8222-222222222222',
  },
  sessionId: '33333333-3333-4333-8333-333333333333',
  generation: 7,
};
const negotiation = {
  framingVersion: 1,
  format: {
    formatVersion: 1,
    codec: 'pcm16le',
    sampleRateHz: 24_000,
    channels: 1,
    captureBlockSamples: 480,
    playbackMaxSamples: 2400,
  },
  directions: 'duplex',
} as const;
const grantBinding = {
  session,
  principalId: 'local-desktop',
  surfaceId: 'surface-a',
  origin: 'app://pi-kit',
  endpoint: 'ws://127.0.0.1:8012/audio',
  negotiation,
  issuedAtMs: 1000,
  expiresAtMs: 31_000,
};
const processStartId = '44444444-4444-4444-8444-444444444444';
const pairingBinding = {
  processStartId,
  endpoint: 'ws://127.0.0.1:8013/control',
  issuedAtMs: 1000,
  expiresAtMs: 61_000,
};
const backendConnectionId = '55555555-5555-4555-8555-555555555555';
const connectionIdentity = {
  session,
  negotiation,
  connectionId: '66666666-6666-4666-8666-666666666666',
};
const connection = {
  ...connectionIdentity,
  captureEpoch: 0,
  playbackEpoch: 0,
};
const paired = { processStartId, endpoint: pairingBinding.endpoint, backendConnectionId };
const sidecarAudio = { paired, audio: connection };
// Public test bytes only. They are not generated credentials.
const grant = 'a1'.repeat(32);
const code = 'bc'.repeat(32);
const bindAudio = { kind: 'bindAudio', binding: sidecarAudio, handshake: { kind: 'redeemAudioGrant', grant } };
const retireAudio = { kind: 'retireAudio', connectionId: connection.connectionId };
const playbackReady = { kind: 'playbackEpochReady', streamEpoch: 1 };
const captureReady = { kind: 'captureEpochReady', streamEpoch: 1 };

const playbackEnd = { kind: 'playbackEnd', version: 1, streamEpoch: 0, sequence: 3, sampleOffset: '1440' };

export const VOICE_AUDIO_CONTRACT_FIXTURES = [
  {
    name: 'playback-end-v1',
    schema: 'VoiceAudioStreamControl',
    valid: true,
    input: playbackEnd,
    expected: playbackEnd,
  },
  {
    name: 'playback-end-offset-overflow',
    schema: 'VoiceAudioStreamControl',
    valid: false,
    input: { ...playbackEnd, sampleOffset: '18446744073709551616' },
  },
  {
    name: 'audio-format-v1',
    schema: 'VoiceAudioFormat',
    valid: true,
    input: negotiation.format,
    expected: negotiation.format,
  },
  {
    name: 'audio-format-fixed-rate',
    schema: 'VoiceAudioFormat',
    valid: false,
    input: { ...negotiation.format, sampleRateHz: 48_000 },
  },
  {
    name: 'audio-framing-version-distinct',
    schema: 'VoiceAudioNegotiation',
    valid: false,
    input: { ...negotiation, framingVersion: 2 },
  },
  {
    name: 'audio-grant-binding',
    schema: 'VoiceAudioGrantBinding',
    valid: true,
    input: grantBinding,
    expected: grantBinding,
  },
  {
    name: 'audio-grant-valid-dev-origin',
    schema: 'VoiceAudioGrantBinding',
    valid: true,
    input: { ...grantBinding, origin: 'http://localhost:4200' },
    expected: { ...grantBinding, origin: 'http://localhost:4200' },
  },
  {
    name: 'audio-grant-expiry-bound',
    schema: 'VoiceAudioGrantBinding',
    valid: false,
    input: { ...grantBinding, expiresAtMs: 31_001 },
  },
  {
    name: 'audio-grant-no-wildcard-origin',
    schema: 'VoiceAudioGrantBinding',
    valid: false,
    input: { ...grantBinding, origin: 'https://*.example.test' },
  },
  {
    name: 'audio-grant-no-null-origin',
    schema: 'VoiceAudioGrantBinding',
    valid: false,
    input: { ...grantBinding, origin: 'null' },
  },
  {
    name: 'audio-grant-endpoint-no-query',
    schema: 'VoiceAudioGrantBinding',
    valid: false,
    input: { ...grantBinding, endpoint: `${grantBinding.endpoint}?token=opaque` },
  },
  {
    name: 'audio-grant-endpoint-invalid-port',
    schema: 'VoiceAudioGrantBinding',
    valid: false,
    input: { ...grantBinding, endpoint: 'ws://127.0.0.1:65536/audio' },
  },
  {
    name: 'audio-grant-canonical-handshake',
    schema: 'VoiceAudioHandshake',
    valid: true,
    input: { kind: 'redeemAudioGrant', grant },
    expected: { kind: 'redeemAudioGrant', grant },
  },
  {
    name: 'audio-grant-no-client-surface-assertion',
    schema: 'VoiceAudioHandshake',
    valid: false,
    input: { kind: 'redeemAudioGrant', grant, surfaceId: 'surface-a' },
  },
  {
    name: 'audio-connection-initial-epochs',
    schema: 'VoiceAudioConnection',
    valid: true,
    input: connection,
    expected: connection,
  },
  {
    name: 'audio-connection-rejects-unnegotiated-epoch',
    schema: 'VoiceAudioConnection',
    valid: false,
    input: { ...connection, negotiation: { ...negotiation, directions: 'capture' } },
  },
  {
    name: 'audio-connection-missing-capture-epoch',
    schema: 'VoiceAudioConnection',
    valid: false,
    input: { ...connectionIdentity, playbackEpoch: 0 },
  },
  {
    name: 'audio-connection-missing-playback-epoch',
    schema: 'VoiceAudioConnection',
    valid: false,
    input: { ...connectionIdentity, captureEpoch: 0 },
  },
  {
    name: 'audio-connection-rejects-unnegotiated-capture-epoch',
    schema: 'VoiceAudioConnection',
    valid: false,
    input: { ...connection, negotiation: { ...negotiation, directions: 'playback' } },
  },
  {
    name: 'audio-pairing-binding',
    schema: 'VoiceSidecarPairingBinding',
    valid: true,
    input: pairingBinding,
    expected: pairingBinding,
  },
  {
    name: 'audio-pairing-expiry-bound',
    schema: 'VoiceSidecarPairingBinding',
    valid: false,
    input: { ...pairingBinding, expiresAtMs: 61_001 },
  },
  {
    name: 'audio-pairing-canonical-handshake',
    schema: 'VoiceSidecarPairingHandshake',
    valid: true,
    input: { kind: 'redeemPairingCode', processStartId, code },
    expected: { kind: 'redeemPairingCode', processStartId, code },
  },
  {
    name: 'audio-pairing-no-client-connection-assertion',
    schema: 'VoiceSidecarPairingHandshake',
    valid: false,
    input: { kind: 'redeemPairingCode', processStartId, code, backendConnectionId },
  },
  {
    name: 'audio-sidecar-scoped-audio-binding',
    schema: 'VoiceSidecarAudioBinding',
    valid: true,
    input: sidecarAudio,
    expected: sidecarAudio,
  },
  {
    name: 'audio-sidecar-connection-missing-epoch',
    schema: 'VoiceSidecarAudioBinding',
    valid: false,
    input: { paired, audio: { ...connectionIdentity, playbackEpoch: 0 } },
  },
  {
    name: 'audio-sidecar-connection-unnegotiated-epoch',
    schema: 'VoiceSidecarAudioBinding',
    valid: false,
    input: { paired, audio: { ...connection, negotiation: { ...negotiation, directions: 'playback' } } },
  },
  {
    name: 'audio-unsigned-offset-max',
    schema: 'VoiceAudioSampleOffset',
    valid: true,
    input: '18446744073709551615',
    expected: '18446744073709551615',
  },
  {
    name: 'audio-unsigned-offset-overflow',
    schema: 'VoiceAudioSampleOffset',
    valid: false,
    input: '18446744073709551616',
  },
  {
    name: 'audio-unsigned-offset-no-json-number',
    schema: 'VoiceAudioSampleOffset',
    valid: false,
    input: 9007199254740992,
  },
  { name: 'audio-unsigned-offset-no-leading-zero', schema: 'VoiceAudioSampleOffset', valid: false, input: '01' },
  {
    name: 'sidecar-bind-audio',
    schema: 'VoiceSidecarAudioControl',
    valid: true,
    input: bindAudio,
    expected: bindAudio,
  },
  {
    name: 'sidecar-bind-rejects-non-audio-handshake',
    schema: 'VoiceSidecarAudioControl',
    valid: false,
    input: { ...bindAudio, handshake: { kind: 'redeemPairingCode', processStartId, code } },
  },
  {
    name: 'sidecar-retire-audio',
    schema: 'VoiceSidecarAudioControl',
    valid: true,
    input: retireAudio,
    expected: retireAudio,
  },
  {
    name: 'sidecar-retire-rejects-grant',
    schema: 'VoiceSidecarAudioControl',
    valid: false,
    input: { ...retireAudio, grant },
  },
  {
    name: 'sidecar-playback-epoch-ready',
    schema: 'VoiceSidecarPlaybackEpochReady',
    valid: true,
    input: playbackReady,
    expected: playbackReady,
  },
  {
    name: 'sidecar-playback-ready-cannot-assign-epoch',
    schema: 'VoiceSidecarPlaybackEpochReady',
    valid: false,
    input: { ...playbackReady, kind: 'advanceEpoch', direction: 'playback' },
  },
  {
    name: 'sidecar-capture-epoch-ready',
    schema: 'VoiceSidecarCaptureEpochReady',
    valid: true,
    input: captureReady,
    expected: captureReady,
  },
  {
    name: 'sidecar-capture-ready-is-direction-specific',
    schema: 'VoiceSidecarCaptureEpochReady',
    valid: false,
    input: playbackReady,
  },
  {
    name: 'sidecar-capture-ready-rejects-extra-direction',
    schema: 'VoiceSidecarCaptureEpochReady',
    valid: false,
    input: { ...captureReady, direction: 'capture' },
  },
  {
    name: 'sidecar-capture-ready-rejects-initial-epoch',
    schema: 'VoiceSidecarCaptureEpochReady',
    valid: false,
    input: { ...captureReady, streamEpoch: 0 },
  },
] as const;

const captureHeader = {
  framingVersion: 1,
  direction: 'capture',
  sequence: 0,
  streamEpoch: 0,
  sampleCount: 480,
  sampleOffset: '0',
} as const;
const playbackHeader = { ...captureHeader, direction: 'playback', sampleCount: 1 } as const;
const remainderHeader = { ...captureHeader, sequence: 1, sampleCount: 479, sampleOffset: '480' } as const;
const maxOffsetHeader = { ...playbackHeader, sampleOffset: '18446744073709551615' } as const;
const maxSequenceHeader = { ...playbackHeader, sequence: 0xffffffff } as const;

export const VOICE_AUDIO_BINARY_FIXTURES: readonly {
  kind: 'binary';
  name: string;
  hex: string;
  trailingZeroBytes: number;
  expectedHeader: VoiceAudioHeader | null;
}[] = [
  {
    kind: 'binary',
    name: 'capture-normal',
    hex: '504b4155010100000000000000000000e001000000000000000000007f80',
    trailingZeroBytes: 958,
    expectedHeader: captureHeader,
  },
  {
    kind: 'binary',
    name: 'capture-remainder',
    hex: '504b4155010100000100000000000000df010000e001000000000000',
    trailingZeroBytes: 958,
    expectedHeader: remainderHeader,
  },
  {
    kind: 'binary',
    name: 'playback-frame-maximum',
    hex: '504b4155010200000000000000000000600900000000000000000000',
    trailingZeroBytes: 4800,
    expectedHeader: { ...playbackHeader, sampleCount: 2400 },
  },
  {
    kind: 'binary',
    name: 'playback-offset-above-53-bits',
    hex: '504b41550102000078563412efcdab8901000000010000000000200001fe',
    trailingZeroBytes: 0,
    expectedHeader: {
      ...playbackHeader,
      sequence: 0x12345678,
      streamEpoch: 0x89abcdef,
      sampleOffset: '9007199254740993',
    },
  },
  {
    kind: 'binary',
    name: 'playback-offset-maximum',
    hex: '504b415501020000000000000000000001000000ffffffffffffffff01fe',
    trailingZeroBytes: 0,
    expectedHeader: maxOffsetHeader,
  },
  {
    kind: 'binary',
    name: 'reject-bad-magic',
    hex: '004b41550102000000000000000000000100000000000000000000000000',
    trailingZeroBytes: 0,
    expectedHeader: null,
  },
  {
    kind: 'binary',
    name: 'reject-reserved',
    hex: '504b41550102010000000000000000000100000000000000000000000000',
    trailingZeroBytes: 0,
    expectedHeader: null,
  },
  {
    kind: 'binary',
    name: 'reject-framing-version',
    hex: '504b41550202000000000000000000000100000000000000000000000000',
    trailingZeroBytes: 0,
    expectedHeader: null,
  },
  {
    kind: 'binary',
    name: 'reject-direction',
    hex: '504b41550103000000000000000000000100000000000000000000000000',
    trailingZeroBytes: 0,
    expectedHeader: null,
  },
  {
    kind: 'binary',
    name: 'reject-zero-samples',
    hex: '504b4155010200000000000000000000000000000000000000000000',
    trailingZeroBytes: 0,
    expectedHeader: null,
  },
  {
    kind: 'binary',
    name: 'reject-truncated-payload',
    hex: '504b415501020000000000000000000001000000000000000000000000',
    trailingZeroBytes: 0,
    expectedHeader: null,
  },
  {
    kind: 'binary',
    name: 'reject-overlong-payload',
    hex: '504b4155010200000000000000000000010000000000000000000000000000',
    trailingZeroBytes: 0,
    expectedHeader: null,
  },
  {
    kind: 'binary',
    name: 'reject-frame-over-maximum',
    hex: '504b4155010200000000000000000000600900000000000000000000',
    trailingZeroBytes: 4801,
    expectedHeader: null,
  },
  {
    kind: 'binary',
    name: 'reject-capture-over-block-size',
    hex: '504b4155010100000000000000000000e10100000000000000000000',
    trailingZeroBytes: 962,
    expectedHeader: null,
  },
  {
    kind: 'binary',
    name: 'reject-playback-over-block-size',
    hex: '504b4155010200000000000000000000610900000000000000000000',
    trailingZeroBytes: 4800,
    expectedHeader: null,
  },
];

const captureStart = { direction: 'capture', sequence: 0, streamEpoch: 0, sampleOffset: '0' } as const;
const playbackStart = { ...captureStart, direction: 'playback' } as const;
const afterCapture = { ...captureStart, sequence: 1, sampleOffset: '480' };
const final = { kind: 'captureFinal', sequence: 1, streamEpoch: 0, sampleCount: 479, sampleOffset: '480' } as const;

export const VOICE_AUDIO_STREAM_FIXTURES: readonly {
  kind: 'stream';
  name: string;
  cursor: VoiceAudioCursor;
  header: VoiceAudioHeader;
  final?: VoiceAudioCaptureFinal;
  expected: VoiceAudioCursor | 'reconnect' | 'reject';
}[] = [
  {
    kind: 'stream',
    name: 'capture-starts-at-zero',
    cursor: captureStart,
    header: captureHeader,
    expected: afterCapture,
  },
  { kind: 'stream', name: 'reject-replay-sequence', cursor: afterCapture, header: captureHeader, expected: 'reject' },
  {
    kind: 'stream',
    name: 'reject-sequence-gap',
    cursor: captureStart,
    header: { ...captureHeader, sequence: 1 },
    expected: 'reject',
  },
  {
    kind: 'stream',
    name: 'reject-offset-gap',
    cursor: captureStart,
    header: { ...captureHeader, sampleOffset: '1' },
    expected: 'reject',
  },
  {
    kind: 'stream',
    name: 'reject-direction-outside-cursor',
    cursor: captureStart,
    header: playbackHeader,
    expected: 'reject',
  },
  {
    kind: 'stream',
    name: 'reject-unannounced-epoch',
    cursor: playbackStart,
    header: { ...playbackHeader, streamEpoch: 1 },
    expected: 'reject',
  },
  {
    kind: 'stream',
    name: 'reject-stale-epoch',
    cursor: { ...playbackStart, streamEpoch: 1 },
    header: playbackHeader,
    expected: 'reject',
  },
  {
    kind: 'stream',
    name: 'reject-unannounced-remainder',
    cursor: afterCapture,
    header: remainderHeader,
    expected: 'reject',
  },
  {
    kind: 'stream',
    name: 'reject-remainder-count-mismatch',
    cursor: afterCapture,
    header: remainderHeader,
    final: { ...final, sampleCount: 478 },
    expected: 'reject',
  },
  {
    kind: 'stream',
    name: 'reject-remainder-position-mismatch',
    cursor: afterCapture,
    header: remainderHeader,
    final: { ...final, sequence: 2 },
    expected: 'reject',
  },
  {
    kind: 'stream',
    name: 'capture-final-consumes-epoch',
    cursor: afterCapture,
    header: remainderHeader,
    final,
    expected: { ...afterCapture, sequence: 2, sampleOffset: '959', closed: true },
  },
  {
    kind: 'stream',
    name: 'reject-frame-after-final',
    cursor: { ...afterCapture, closed: true },
    header: remainderHeader,
    final,
    expected: 'reject',
  },
  {
    kind: 'stream',
    name: 'offset-exhausts-without-wrap',
    cursor: { ...playbackStart, sampleOffset: maxOffsetHeader.sampleOffset },
    header: maxOffsetHeader,
    expected: 'reconnect',
  },
  {
    kind: 'stream',
    name: 'reject-block-past-u64',
    cursor: { ...playbackStart, sampleOffset: maxOffsetHeader.sampleOffset },
    header: { ...maxOffsetHeader, sampleCount: 2 },
    expected: 'reject',
  },
  {
    kind: 'stream',
    name: 'sequence-exhausts-without-wrap',
    cursor: { ...playbackStart, sequence: maxSequenceHeader.sequence },
    header: maxSequenceHeader,
    expected: 'reconnect',
  },
];

const advancePlayback = { kind: 'advanceEpoch', direction: 'playback', streamEpoch: 1 } as const;
export const VOICE_AUDIO_EPOCH_FIXTURES: readonly {
  kind: 'epoch';
  name: string;
  cursor: VoiceAudioCursor;
  control: VoiceAudioEpochAdvance;
  expected: VoiceAudioCursor | 'reject';
}[] = [
  {
    kind: 'epoch',
    name: 'epoch-clears-position-keeps-sequence',
    cursor: { ...playbackStart, sequence: 1, sampleOffset: '2400' },
    control: advancePlayback,
    expected: { ...playbackStart, sequence: 1, streamEpoch: 1 },
  },
  {
    kind: 'epoch',
    name: 'epoch-rejects-replay',
    cursor: { ...playbackStart, streamEpoch: 1 },
    control: advancePlayback,
    expected: 'reject',
  },
  {
    kind: 'epoch',
    name: 'epoch-rejects-skip',
    cursor: playbackStart,
    control: { ...advancePlayback, streamEpoch: 2 },
    expected: 'reject',
  },
  {
    kind: 'epoch',
    name: 'epoch-rejects-wrong-direction',
    cursor: captureStart,
    control: advancePlayback,
    expected: 'reject',
  },
  {
    kind: 'epoch',
    name: 'epoch-rejects-wrap',
    cursor: { ...playbackStart, streamEpoch: 0xffffffff },
    control: { ...advancePlayback, streamEpoch: 0 },
    expected: 'reject',
  },
];

// Conformance observations for the future authenticated runtime, not inbound assertion DTOs.
const grantObservation = {
  session,
  principalId: grantBinding.principalId,
  surfaceId: grantBinding.surfaceId,
  origin: grantBinding.origin,
  endpoint: grantBinding.endpoint,
  negotiation,
  receivedAtMs: 30_999,
  priorRedemptions: 0,
  ownerState: 'connected',
  ingress: 'desktop',
};
const desktopCases = [
  { name: 'desktop-grant-valid-last-ms', observed: grantObservation, expected: 'redeem' },
  { name: 'desktop-grant-expired', observed: { ...grantObservation, receivedAtMs: 31_000 }, expected: 'reject' },
  { name: 'desktop-grant-reused', observed: { ...grantObservation, priorRedemptions: 1 }, expected: 'reject' },
  {
    name: 'desktop-grant-foreign-origin',
    observed: { ...grantObservation, origin: 'http://localhost:4200' },
    expected: 'reject',
  },
  { name: 'desktop-grant-null-origin', observed: { ...grantObservation, origin: 'null' }, expected: 'reject' },
  {
    name: 'desktop-grant-unverified-upgrade',
    observed: { ...grantObservation, ingress: 'unverifiedDesktop' },
    expected: 'reject',
  },
  {
    name: 'desktop-grant-wrong-principal',
    observed: { ...grantObservation, principalId: 'someone-else' },
    expected: 'reject',
  },
  {
    name: 'desktop-grant-wrong-surface',
    observed: { ...grantObservation, surfaceId: 'surface-b' },
    expected: 'reject',
  },
  {
    name: 'desktop-grant-wrong-instance',
    observed: {
      ...grantObservation,
      session: {
        ...session,
        voiceChatRef: { ...session.voiceChatRef, instanceId: '77777777-7777-4777-8777-777777777777' },
      },
    },
    expected: 'reject',
  },
  {
    name: 'desktop-grant-wrong-chat',
    observed: {
      ...grantObservation,
      session: {
        ...session,
        voiceChatRef: { ...session.voiceChatRef, voiceChatId: '77777777-7777-4777-8777-777777777777' },
      },
    },
    expected: 'reject',
  },
  {
    name: 'desktop-grant-wrong-session',
    observed: { ...grantObservation, session: { ...session, sessionId: '77777777-7777-4777-8777-777777777777' } },
    expected: 'reject',
  },
  {
    name: 'desktop-grant-stale-generation',
    observed: { ...grantObservation, session: { ...session, generation: 8 } },
    expected: 'reject',
  },
  {
    name: 'desktop-grant-wrong-endpoint',
    observed: { ...grantObservation, endpoint: `${grantBinding.endpoint}/other` },
    expected: 'reject',
  },
  {
    name: 'desktop-grant-wrong-direction-scope',
    observed: { ...grantObservation, negotiation: { ...negotiation, directions: 'capture' } },
    expected: 'reject',
  },
  {
    name: 'desktop-grant-wrong-format-version',
    observed: {
      ...grantObservation,
      negotiation: { ...negotiation, format: { ...negotiation.format, formatVersion: 2 } },
    },
    expected: 'reject',
  },
  { name: 'desktop-grant-ending-revoked', observed: { ...grantObservation, ownerState: 'ending' }, expected: 'reject' },
  {
    name: 'desktop-grant-paired-phone-denied',
    observed: { ...grantObservation, ingress: 'pairedDevice' },
    expected: 'reject',
  },
] as const;

const activeDesktopAudio = { connectionId: connection.connectionId, session, ownerState: 'connected' };
const desktopConnectionCases = [
  {
    name: 'desktop-audio-remains-live-after-redemption-window',
    observed: { ...activeDesktopAudio, receivedAtMs: 31_001 },
    expected: 'admit',
  },
  {
    name: 'desktop-audio-ending-fences-active-connection',
    observed: { ...activeDesktopAudio, ownerState: 'ending' },
    expected: 'reject',
  },
  {
    name: 'desktop-audio-takeover-fences-active-connection',
    observed: { ...activeDesktopAudio, session: { ...session, generation: 8 } },
    expected: 'reject',
  },
  {
    name: 'desktop-audio-reconnect-fences-physical-connection',
    observed: { ...activeDesktopAudio, connectionId: '77777777-7777-4777-8777-777777777777' },
    expected: 'reject',
  },
] as const;

const pairingObservation = {
  processStartId,
  backendConnectionId,
  endpoint: pairingBinding.endpoint,
  peerAddress: '127.0.0.1',
  receivedAtMs: 60_999,
  priorRedemptions: 0,
  activeControlConnections: 0,
};
const pairingCases = [
  { name: 'sidecar-pairing-valid-last-ms', observed: pairingObservation, expected: 'redeem' },
  {
    name: 'sidecar-pairing-expired',
    observed: { ...pairingObservation, receivedAtMs: 61_000 },
    expected: 'PLUGIN_UNAVAILABLE',
  },
  { name: 'sidecar-pairing-reused', observed: { ...pairingObservation, priorRedemptions: 1 }, expected: 'reject' },
  {
    name: 'sidecar-pairing-replayed-across-connections',
    observed: {
      ...pairingObservation,
      priorRedemptions: 1,
      backendConnectionId: '77777777-7777-4777-8777-777777777777',
    },
    expected: 'reject',
  },
  {
    name: 'sidecar-pairing-browser-origin',
    observed: { ...pairingObservation, originHeader: 'app://pi-kit' },
    expected: 'reject',
  },
  {
    name: 'sidecar-pairing-opaque-browser-origin',
    observed: { ...pairingObservation, originHeader: 'null' },
    expected: 'reject',
  },
  {
    name: 'sidecar-pairing-nonloopback',
    observed: { ...pairingObservation, peerAddress: '192.0.2.1' },
    expected: 'reject',
  },
  {
    name: 'sidecar-pairing-restarted',
    observed: { ...pairingObservation, processStartId: '77777777-7777-4777-8777-777777777777' },
    expected: 'PLUGIN_UNAVAILABLE',
  },
  {
    name: 'sidecar-pairing-second-control-connection',
    observed: { ...pairingObservation, activeControlConnections: 1 },
    expected: 'reject',
  },
] as const;

const firstControl = { kind: 'firstControl', rawBytes: 4096, elapsedMs: 4999, messageIndex: 1, messageType: 'text' };
const firstPairing = { ...firstControl, channel: 'sidecarPairing', controlKind: 'redeemPairingCode' };
const streamControl = { kind: 'streamControl', control: advancePlayback, rawBytes: 4096, availableMessageTokens: 40 };
const playbackFrameRole = {
  kind: 'senderRole',
  receiver: 'backend',
  negotiation,
  header: playbackHeader,
  cursor: playbackStart,
};
const playbackAdvanceRole = { kind: 'senderRole', negotiation, control: advancePlayback, cursor: playbackStart };
const sidecarAudioObservation = {
  kind: 'sidecarAudio',
  binding: sidecarAudio,
  observed: {
    processStartId,
    backendConnectionId,
    controlState: 'live',
    connectionId: connection.connectionId,
    session,
  },
  header: playbackHeader,
  cursor: playbackStart,
  queuedSamples: 480,
};
const burst = { kind: 'rate', availableSamples: 4800, availableWireBytes: 144_000, sampleCount: 1, wireBytes: 30 };
export const VOICE_AUDIO_SEMANTIC_FIXTURES = [
  ...VOICE_AUDIO_BINARY_FIXTURES,
  ...VOICE_AUDIO_STREAM_FIXTURES,
  ...VOICE_AUDIO_EPOCH_FIXTURES,
  {
    kind: 'sendEpoch',
    name: 'discard-stale-produced-block-before-sequence-allocation',
    cursor: { direction: 'playback', sequence: 17, streamEpoch: 3, sampleOffset: '0' },
    produced: { streamEpoch: 2, sampleCount: 480 },
    expected: { action: 'discard', nextSequence: 17, nextSampleOffset: '0' },
  },
  ...desktopCases.map((fixture) => ({ kind: 'desktopGrant', binding: grantBinding, ...fixture })),
  ...desktopConnectionCases.map((fixture) => ({ kind: 'desktopConnection', connection, ...fixture })),
  ...pairingCases.map((fixture) => ({ kind: 'sidecarPairing', binding: pairingBinding, ...fixture })),
  { ...firstControl, name: 'first-control-byte-bound', expected: 'preflight' },
  { ...firstControl, name: 'first-control-too-large-before-decode', rawBytes: 4097, expected: 'reject' },
  { ...firstControl, name: 'first-control-too-late', elapsedMs: 5000, expected: 'reject' },
  { ...firstControl, name: 'first-control-no-second-attempt', messageIndex: 2, expected: 'reject' },
  { ...firstControl, name: 'first-control-no-binary-before-redemption', messageType: 'binary', expected: 'reject' },
  { ...firstPairing, name: 'pairing-first-control-byte-bound', expected: 'preflight' },
  { ...firstPairing, name: 'pairing-first-control-too-large-before-decode', rawBytes: 4097, expected: 'reject' },
  { ...firstPairing, name: 'pairing-first-control-too-late', elapsedMs: 5000, expected: 'reject' },
  { ...firstPairing, name: 'pairing-first-control-no-second-attempt', messageIndex: 2, expected: 'reject' },
  { ...firstPairing, name: 'pairing-first-control-no-binary', messageType: 'binary', expected: 'reject' },
  { ...firstPairing, name: 'pairing-first-control-invalid-utf8', utf8: 'invalid', expected: 'reject' },
  { ...streamControl, name: 'stream-control-byte-bound', expected: 'preflight' },
  { ...streamControl, name: 'stream-control-too-large-before-decode', rawBytes: 4097, expected: 'reject' },
  { ...streamControl, name: 'stream-control-rate-overflow', availableMessageTokens: 0, expected: 'reject' },
  { ...playbackFrameRole, name: 'sidecar-can-send-playback', sender: 'sidecar', expected: 'admit' },
  { ...playbackFrameRole, name: 'desktop-cannot-send-playback', sender: 'desktop', expected: 'reject' },
  {
    ...playbackAdvanceRole,
    name: 'sidecar-cannot-advance-playback-epoch',
    sender: 'sidecar',
    receiver: 'backend',
    expected: 'reject',
  },
  {
    ...playbackAdvanceRole,
    name: 'desktop-cannot-advance-playback-epoch',
    sender: 'desktop',
    receiver: 'backend',
    expected: 'reject',
  },
  {
    ...playbackAdvanceRole,
    name: 'backend-assigns-sidecar-playback-epoch',
    sender: 'backend',
    receiver: 'sidecar',
    expected: 'admit',
  },
  {
    ...playbackAdvanceRole,
    name: 'backend-advances-desktop-playback-epoch',
    sender: 'backend',
    receiver: 'desktop',
    expected: 'admit',
  },
  {
    ...sidecarAudioObservation,
    name: 'sidecar-audio-rejects-stale-control-identity',
    observed: { ...sidecarAudioObservation.observed, backendConnectionId: '77777777-7777-4777-8777-777777777777' },
    expected: 'reject',
    discardQueuedAudio: true,
  },
  {
    ...sidecarAudioObservation,
    name: 'sidecar-audio-fences-on-control-loss',
    observed: { ...sidecarAudioObservation.observed, controlState: 'lost' },
    expected: 'reject',
    discardQueuedAudio: true,
  },
  {
    ...sidecarAudioObservation,
    name: 'sidecar-pending-capability-invalidated-on-control-loss',
    observed: { ...sidecarAudioObservation.observed, controlState: 'lost' },
    capabilityState: 'pending',
    queuedSamples: 0,
    expected: 'reject',
  },
  { ...burst, name: 'one-sample-playback-within-burst', expected: 'admit' },
  { ...burst, name: 'reject-sample-rate-overflow', availableSamples: 0, expected: 'reject' },
  { ...burst, name: 'reject-wire-rate-overflow', availableWireBytes: 29, expected: 'reject' },
  {
    kind: 'queue',
    name: 'queue-counts-incoming-block',
    queuedSamples: 4321,
    incomingSamples: 480,
    expected: 'AUDIO_DISCONTINUITY',
  },
  { kind: 'queue', name: 'queue-at-capacity', queuedSamples: 4320, incomingSamples: 480, expected: 'admit' },
  {
    kind: 'sidecarAudioControl',
    name: 'sidecar-bind-expires-at-exact-deadline',
    command: 'redeem',
    state: 'pending',
    elapsedMs: 5000,
    expected: 'reject',
  },
  {
    kind: 'sidecarAudioControl',
    name: 'sidecar-bind-refuses-used-identity',
    command: 'bindAudio',
    state: 'retired',
    elapsedMs: 1,
    expected: 'reject',
  },
  {
    kind: 'sidecarAudioControl',
    name: 'sidecar-audio-refuses-consumed-secret',
    command: 'redeem',
    state: 'active',
    elapsedMs: 1,
    expected: 'reject',
  },
  {
    kind: 'sidecarAudioControl',
    name: 'sidecar-bind-is-revoked-by-control-loss',
    command: 'redeem',
    state: 'pending',
    controlState: 'lost',
    elapsedMs: 1,
    expected: 'reject',
  },
  {
    kind: 'sidecarAudioControl',
    name: 'sidecar-retire-preserves-independent-audio',
    command: 'retireAudio',
    connectionId: connection.connectionId,
    independentConnectionId: '77777777-7777-4777-8777-777777777777',
    expected: 'retire-exact-connection',
  },
  {
    kind: 'sidecarPlaybackReady',
    name: 'sidecar-playback-ready-matches-pending-epoch',
    control: playbackReady,
    pendingEpoch: 1,
    expected: 'admit',
  },
  {
    kind: 'sidecarPlaybackReady',
    name: 'sidecar-playback-ready-cannot-skip-epoch',
    control: { ...playbackReady, streamEpoch: 2 },
    pendingEpoch: 1,
    expected: 'reject',
  },
  {
    kind: 'sidecarCaptureReady',
    name: 'sidecar-capture-overflow-before-ready',
    sentEpoch: 1,
    readyState: 'not-started',
    reportedEpoch: 0,
    expected: 'translate-to-desktop-epoch',
  },
  {
    kind: 'sidecarCaptureReady',
    name: 'sidecar-capture-overflow-during-ready-drain',
    sentEpoch: 1,
    readyState: 'started',
    reportedEpoch: 1,
    expected: 'ready-before-report',
  },
  {
    kind: 'sidecarCaptureReady',
    name: 'sidecar-capture-ready-cannot-skip-epoch',
    sentEpoch: 1,
    control: { ...captureReady, streamEpoch: 2 },
    expected: 'reject',
  },
  {
    kind: 'sidecarCaptureReady',
    name: 'sidecar-capture-late-ready-after-terminal-report',
    sentEpoch: 1,
    control: captureReady,
    terminal: true,
    expected: 'no-cursor-or-write-commit',
  },
  {
    kind: 'sidecarTerminalDelivery',
    name: 'sidecar-eof-preserves-accepted-desktop-terminal-order',
    desktopWrite: 'in-flight',
    terminalReport: 'accepted',
    sidecarAudio: 'closed',
    admission: 'current',
    expected: 'finish-predecessor-then-one-report',
  },
  {
    kind: 'sidecarPairingProof',
    name: 'sidecar-pairing-proof-binds-physical-nonce',
    code,
    endpoint: pairingBinding.endpoint,
    processStartId,
    websocketKey: 'dGhlIHNhbXBsZSBub25jZQ==',
    proof: '55970276234b81bda081a977ff11899517d2ce3454ac9f9efdc90d3ae5f96f1a',
    expected: 'admit-proof-only',
  },
  {
    kind: 'sidecarPairingProof',
    name: 'sidecar-pairing-proof-rejects-other-physical-nonce',
    code,
    endpoint: pairingBinding.endpoint,
    processStartId,
    websocketKey: 'AAAAAAAAAAAAAAAAAAAAAA==',
    proof: '55970276234b81bda081a977ff11899517d2ce3454ac9f9efdc90d3ae5f96f1a',
    expected: 'reject',
  },
  { kind: 'nativeControl', name: 'native-ping-burst-rejects-next', received: 9, elapsedMs: 0, expected: 'retire' },
  {
    kind: 'nativeControl',
    name: 'native-write-counts-incoming-bytes',
    pendingBytes: 8190,
    incomingBytes: 3,
    expected: 'retire',
  },
  {
    kind: 'sidecarReceiveQueue',
    name: 'coalesced-capture-counts-held-echo',
    inFlightSamples: 480,
    queuedSamples: 4320,
    incomingSamples: 480,
    expected: 'AUDIO_DISCONTINUITY',
  },
  {
    kind: 'sidecarPlaybackReady',
    name: 'desktop-advance-waits-for-ready',
    pendingEpoch: 1,
    ready: false,
    expected: 'no-desktop-advance',
  },
] as const;
