// Same-origin AudioWorklet asset. Its format and queue capacity come from the admitted connection.
class VoiceCaptureProcessor extends AudioWorkletProcessor {
  constructor({ processorOptions: { sampleRateHz, blockSamples, capacitySamples } }) {
    super();
    this.targetRate = sampleRateHz;
    this.capacity = capacitySamples;
    this.block = new Float32Array(blockSamples);
    this.held = 0;
    this.sent = 0;
    this.acknowledged = 0;
    this.closed = false;
    this.remaining = sampleRate;
    this.sum = 0;
    this.port.onmessage = ({ data }) => {
      if (this.closed) return;
      if (
        data.kind === 'ack' &&
        Number.isSafeInteger(data.through) &&
        data.through > this.acknowledged &&
        data.through <= this.sent
      ) {
        this.acknowledged = data.through;
      }
      if (data.kind === 'finish') this.finish();
    };
  }

  emit(kind, samples) {
    this.sent += samples.length;
    this.port.postMessage({ kind, samples, through: this.sent }, [samples.buffer]);
  }

  finish() {
    this.closed = true;
    if (this.held) this.emit('finished', this.block.subarray(0, this.held));
    else this.port.postMessage({ kind: 'finished' });
  }

  process(inputs) {
    if (this.closed) return false;
    const channels = inputs[0];
    const length = channels?.[0]?.length ?? 0;
    for (let frame = 0; frame < length; frame++) {
      let mono = 0;
      for (const channel of channels) mono += channel[frame];
      mono /= channels.length;

      // Treat each input sample as a constant over its time interval. Integrating over an
      // output interval averages when downsampling and needs only one partial interval
      // across callbacks. Integer rate units keep phase bounded without cumulative drift.
      let width = this.targetRate;
      while (width > 0) {
        if (this.sent - this.acknowledged + this.held >= this.capacity) {
          this.closed = true;
          this.port.postMessage({ kind: 'overflow' });
          return false;
        }
        const overlap = Math.min(width, this.remaining);
        this.sum += mono * overlap;
        width -= overlap;
        this.remaining -= overlap;
        if (this.remaining === 0) {
          this.block[this.held++] = this.sum / sampleRate;
          this.remaining = sampleRate;
          this.sum = 0;
          if (this.held === this.block.length) {
            const length = this.block.length;
            this.emit('block', this.block);
            this.block = new Float32Array(length);
            this.held = 0;
          }
        }
      }
    }
    return true;
  }
}

registerProcessor('pk-voice-capture', VoiceCaptureProcessor);
