import {
  VOICE_AUDIO_DIRECTIONS,
  VOICE_AUDIO_LIMITS,
  type VoiceAudioCaptureFinal,
  type VoiceAudioEpochAdvance,
  type VoiceAudioHeader,
  VoiceAudioHeaderSchema,
} from './voice-audio';

const { captureBlockSamples, headerBytes, maxFrameBytes, sampleBytes } = VOICE_AUDIO_LIMITS;
const maxU32 = 0xffffffff;
const maxOffset = 0xffffffffffffffffn;
const magic = 0x504b4155; // PKAU in byte order.

export interface VoiceAudioFrame {
  header: VoiceAudioHeader;
  /** A view into the supplied frame. The caller owns the backing buffer. */
  pcm: Uint8Array;
}

/** Validate one already-bounded binary message. Connection admission and stream order are separate checks. */
export function decodeVoiceAudioFrame(frame: Uint8Array): VoiceAudioFrame {
  if (frame.byteLength < headerBytes || frame.byteLength > maxFrameBytes)
    throw new RangeError('Invalid audio frame size.');

  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  if (view.getUint32(0) !== magic || view.getUint16(6, true) !== 0) throw new Error('Invalid audio frame prefix.');
  const directionByte = view.getUint8(5);
  const direction =
    directionByte === VOICE_AUDIO_DIRECTIONS.capture
      ? 'capture'
      : directionByte === VOICE_AUDIO_DIRECTIONS.playback
        ? 'playback'
        : undefined;
  const header = VoiceAudioHeaderSchema.parse({
    framingVersion: view.getUint8(4),
    direction,
    sequence: view.getUint32(8, true),
    streamEpoch: view.getUint32(12, true),
    sampleCount: view.getUint32(16, true),
    sampleOffset: view.getBigUint64(20, true).toString(),
  });
  if (frame.byteLength !== headerBytes + header.sampleCount * sampleBytes)
    throw new RangeError('Invalid PCM payload size.');
  return { header, pcm: frame.subarray(headerBytes) };
}

/** Encode a structurally valid frame. A sender must still honor the negotiated direction and final capture state. */
export function encodeVoiceAudioFrame(header: VoiceAudioHeader, pcm: Uint8Array): Uint8Array {
  const checked = VoiceAudioHeaderSchema.parse(header);
  if (pcm.byteLength !== checked.sampleCount * sampleBytes) throw new RangeError('Invalid PCM payload size.');

  const frame = new Uint8Array(headerBytes + pcm.byteLength);
  const view = new DataView(frame.buffer);
  view.setUint32(0, magic);
  view.setUint8(4, checked.framingVersion);
  view.setUint8(5, VOICE_AUDIO_DIRECTIONS[checked.direction]);
  view.setUint32(8, checked.sequence, true);
  view.setUint32(12, checked.streamEpoch, true);
  view.setUint32(16, checked.sampleCount, true);
  view.setBigUint64(20, BigInt(checked.sampleOffset), true);
  frame.set(pcm, headerBytes);
  return frame;
}

/** Receiver-owned position for one negotiated direction on one authenticated connection. */
export interface VoiceAudioCursor {
  direction: VoiceAudioHeader['direction'];
  sequence: number;
  streamEpoch: number;
  sampleOffset: string;
  closed?: true;
}

/** Supply only a capture-final marker admitted from ordered control on this same connection. */
export function advanceVoiceAudioCursor(
  cursor: VoiceAudioCursor,
  header: VoiceAudioHeader,
  finalCapture?: VoiceAudioCaptureFinal,
): VoiceAudioCursor | null {
  const checked = VoiceAudioHeaderSchema.parse(header);
  if (
    cursor.closed ||
    checked.direction !== cursor.direction ||
    checked.streamEpoch !== cursor.streamEpoch ||
    checked.sequence !== cursor.sequence ||
    checked.sampleOffset !== cursor.sampleOffset
  )
    throw new Error('Unexpected audio frame position.');

  const shortCapture = checked.direction === 'capture' && checked.sampleCount < captureBlockSamples;
  if (
    shortCapture !== (finalCapture !== undefined) ||
    (finalCapture &&
      (finalCapture.kind !== 'captureFinal' ||
        finalCapture.streamEpoch !== checked.streamEpoch ||
        finalCapture.sequence !== checked.sequence ||
        finalCapture.sampleOffset !== checked.sampleOffset ||
        finalCapture.sampleCount !== checked.sampleCount))
  )
    throw new Error('Capture remainder does not match ordered control.');

  const nextOffset = BigInt(checked.sampleOffset) + BigInt(checked.sampleCount);
  if (nextOffset - 1n > maxOffset) throw new RangeError('Audio samples exceed the offset range.');
  // The last representable packet can be used. Require a fresh connection before accepting any more.
  if (checked.sequence === maxU32 || nextOffset > maxOffset) return null;
  return {
    direction: cursor.direction,
    sequence: checked.sequence + 1,
    streamEpoch: checked.streamEpoch,
    sampleOffset: nextOffset.toString(),
    ...(shortCapture ? { closed: true } : {}),
  };
}

/** Apply an admitted control epoch transition. Clear old queued output before accepting the new epoch. */
export function advanceVoiceAudioEpoch(cursor: VoiceAudioCursor, control: VoiceAudioEpochAdvance): VoiceAudioCursor {
  if (
    control.kind !== 'advanceEpoch' ||
    control.direction !== cursor.direction ||
    cursor.streamEpoch === maxU32 ||
    control.streamEpoch !== cursor.streamEpoch + 1
  ) {
    throw new RangeError('Unexpected audio epoch transition.');
  }
  return {
    direction: cursor.direction,
    sequence: cursor.sequence,
    streamEpoch: control.streamEpoch,
    sampleOffset: '0',
  };
}
