import { describe, expect, it } from 'vitest';
import {
  VOICE_AUDIO_BINARY_FIXTURES,
  VOICE_AUDIO_EPOCH_FIXTURES,
  VOICE_AUDIO_STREAM_FIXTURES,
} from './voice-audio-fixtures';
import {
  VoiceAudioGrantBindingSchema,
  VoiceAudioHandshakeSchema,
  VoiceAudioHeaderSchema,
  VoiceSidecarPairingBindingSchema,
} from './voice-audio';
import {
  advanceVoiceAudioCursor,
  advanceVoiceAudioEpoch,
  decodeVoiceAudioFrame,
  encodeVoiceAudioFrame,
} from './voice-audio-framing';

const session = {
  voiceChatRef: {
    instanceId: '11111111-1111-4111-8111-111111111111',
    voiceChatId: '22222222-2222-4222-8222-222222222222',
  },
  sessionId: '33333333-3333-4333-8333-333333333333',
  generation: 1,
};
const negotiation = {
  framingVersion: 1,
  directions: 'duplex',
  format: {
    formatVersion: 1,
    codec: 'pcm16le',
    sampleRateHz: 24000,
    channels: 1,
    captureBlockSamples: 480,
    playbackMaxSamples: 2400,
  },
};
const grantBinding = {
  session,
  principalId: 'local-desktop',
  surfaceId: 'window-1',
  endpoint: 'ws://127.0.0.1:8012/audio',
  origin: 'app://pi-kit',
  negotiation,
  issuedAtMs: 1000,
  expiresAtMs: 31000,
};
const pairingBinding = {
  endpoint: 'ws://127.0.0.1:8013/control',
  processStartId: '44444444-4444-4444-8444-444444444444',
  issuedAtMs: 1000,
  expiresAtMs: 61000,
};
const capture = {
  framingVersion: 1,
  direction: 'capture',
  sequence: 0,
  streamEpoch: 0,
  sampleCount: 480,
  sampleOffset: '0',
} as const;
const cursor = { direction: 'capture', sequence: 0, streamEpoch: 0, sampleOffset: '0' } as const;

describe('C-A audio contract', () => {
  it('bounds independent grant and pairing issuance windows and rejects untrusted endpoint syntax', () => {
    expect(VoiceAudioGrantBindingSchema.safeParse(grantBinding).success).toBe(true);
    for (const defect of [
      { expiresAtMs: 31001 },
      { expiresAtMs: 1000 },
      { origin: 'null' },
      { endpoint: 'ws://127.0.0.1:8012/audio?grant=token' },
      { endpoint: 'ws://example.com:8012/audio' },
      { negotiation: { ...negotiation, format: { ...negotiation.format, formatVersion: 2 } } },
    ]) {
      expect(VoiceAudioGrantBindingSchema.safeParse({ ...grantBinding, ...defect }).success).toBe(false);
    }
    expect(VoiceSidecarPairingBindingSchema.safeParse(pairingBinding).success).toBe(true);
    expect(VoiceSidecarPairingBindingSchema.safeParse({ ...pairingBinding, expiresAtMs: 61001 }).success).toBe(false);
  });

  it('accepts only a canonical opaque value in the first desktop control', () => {
    const redemption = { kind: 'redeemAudioGrant', grant: 'a'.repeat(64) };
    expect(VoiceAudioHandshakeSchema.safeParse(redemption).success).toBe(true);
    expect(VoiceAudioHandshakeSchema.safeParse({ ...redemption, session }).success).toBe(false);
    expect(VoiceAudioHandshakeSchema.safeParse({ ...redemption, grant: 'a'.repeat(63) }).success).toBe(false);
    expect(VoiceAudioHandshakeSchema.safeParse({ ...redemption, grant: `${redemption.grant}\n` }).success).toBe(false);
  });

  it('preserves the complete u64 range and emits the canonical little-endian header', () => {
    const header = { ...capture, direction: 'playback', sampleCount: 1, sampleOffset: '18446744073709551615' } as const;
    const frame = encodeVoiceAudioFrame(header, new Uint8Array([0x01, 0xfe]));
    expect(Buffer.from(frame).toString('hex')).toBe('504b415501020000000000000000000001000000ffffffffffffffff01fe');
    expect(decodeVoiceAudioFrame(frame).header).toEqual(header);
    for (const sampleOffset of ['18446744073709551616', '00', '+1', '1\n', 9007199254740992]) {
      expect(VoiceAudioHeaderSchema.safeParse({ ...header, sampleOffset }).success).toBe(false);
    }
    const wideHeader = { ...header, sampleOffset: '9007199254740993' };
    expect(decodeVoiceAudioFrame(encodeVoiceAudioFrame(wideHeader, new Uint8Array(2))).header).toEqual(wideHeader);
  });

  it('checks actual binary length and keeps sequence, epoch and final capture context out of the binary header', () => {
    const bytes = encodeVoiceAudioFrame(capture, new Uint8Array(960));
    expect(bytes.byteLength).toBe(988);
    expect(decodeVoiceAudioFrame(bytes).header).toEqual(capture);
    expect(() => decodeVoiceAudioFrame(bytes.subarray(0, -1))).toThrow();
    expect(() => decodeVoiceAudioFrame(new Uint8Array(4829))).toThrow();
    expect(advanceVoiceAudioCursor(cursor, capture)).toEqual({ ...cursor, sequence: 1, sampleOffset: '480' });
    expect(() => advanceVoiceAudioCursor(cursor, { ...capture, sequence: 1 })).toThrow();
    expect(() => advanceVoiceAudioCursor(cursor, { ...capture, streamEpoch: 1 })).toThrow();
    const remainder = { ...capture, sampleCount: 479 };
    expect(() => advanceVoiceAudioCursor(cursor, remainder)).toThrow();
    const final = { kind: 'captureFinal', sequence: 0, streamEpoch: 0, sampleOffset: '0', sampleCount: 479 } as const;
    expect(advanceVoiceAudioCursor(cursor, remainder, final)).toMatchObject({ closed: true });
    expect(() => advanceVoiceAudioCursor(cursor, capture, final)).toThrow();
  });
});

describe('published binary and stream conformance vectors', () => {
  for (const fixture of VOICE_AUDIO_BINARY_FIXTURES) {
    it(fixture.name, () => {
      expect(fixture.hex).toMatch(/^(?:[a-f0-9]{2})+$/);
      // Exercise exact byte views, including a nonzero buffer offset.
      const pcmFrame = Buffer.concat([
        Buffer.from([0xff]),
        Buffer.from(fixture.hex, 'hex'),
        Buffer.alloc(fixture.trailingZeroBytes),
      ]).subarray(1);
      if (fixture.expectedHeader === null) {
        expect(() => decodeVoiceAudioFrame(pcmFrame)).toThrow();
        return;
      }
      const { header, pcm } = decodeVoiceAudioFrame(pcmFrame);
      expect(header).toEqual(fixture.expectedHeader);
      expect(Buffer.from(encodeVoiceAudioFrame(header, pcm))).toEqual(pcmFrame);
    });
  }

  for (const fixture of VOICE_AUDIO_STREAM_FIXTURES) {
    it(fixture.name, () => {
      const advance = () => advanceVoiceAudioCursor(fixture.cursor, fixture.header, fixture.final);
      if (fixture.expected === 'reject') expect(advance).toThrow();
      else expect(advance()).toEqual(fixture.expected === 'reconnect' ? null : fixture.expected);
    });
  }

  for (const fixture of VOICE_AUDIO_EPOCH_FIXTURES) {
    it(fixture.name, () => {
      const advance = () => advanceVoiceAudioEpoch(fixture.cursor, fixture.control);
      if (fixture.expected === 'reject') expect(advance).toThrow();
      else expect(advance()).toEqual(fixture.expected);
    });
  }
});
