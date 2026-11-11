export type VoiceSessionCue = 'ready' | 'end' | 'mute' | 'unmute';

const sounds = {
  ready: { duration: 0.11, frequency: (time: number) => (time < 0.045 ? 660 : 880) },
  end: { duration: 0.14, frequency: (time: number) => 170 + 230 * Math.exp(-40 * time) },
  mute: { duration: 0.09, frequency: (time: number) => (time < 0.035 ? 500 : 330) },
  unmute: { duration: 0.09, frequency: (time: number) => (time < 0.035 ? 480 : 720) },
};

export function playVoiceSessionCue(
  context: AudioContext,
  cue: VoiceSessionCue,
  finished: () => void = () => undefined,
): () => void {
  const { duration, frequency } = sounds[cue];
  const buffer = context.createBuffer(1, Math.ceil(context.sampleRate * duration), context.sampleRate);
  const samples = buffer.getChannelData(0);
  let angle = 0;
  for (let index = 0; index < samples.length; index++) {
    const time = index / context.sampleRate;
    angle += (2 * Math.PI * frequency(time)) / context.sampleRate;
    const attack = Math.min(1, time / 0.008);
    const release = Math.min(1, (duration - time) / 0.035);
    samples[index] = 0.12 * attack * release * Math.sin(angle);
  }

  const node = context.createBufferSource();
  node.buffer = buffer;
  const cleanup = () => {
    clearTimeout(timer);
    node.onended = null;
    node.disconnect();
    finished();
  };
  const stop = () => {
    node.stop();
    cleanup();
  };
  const timer = setTimeout(stop, 500);
  node.onended = cleanup;
  try {
    node.connect(context.destination);
    node.start();
  } catch {
    cleanup();
    return () => undefined;
  }
  return () => {
    if (node.onended) stop();
  };
}
