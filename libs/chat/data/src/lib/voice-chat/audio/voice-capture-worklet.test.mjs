import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const asset = new URL('../../../../../../../apps/renderer/public/audio/voice-capture-worklet.js', import.meta.url);

function worklet(inputRate, { sampleRateHz = 24_000, blockSamples = 480, capacitySamples = 4800 } = {}) {
  const messages = [];
  const port = { postMessage: (message) => messages.push(message) };
  let Processor;
  runInNewContext(readFileSync(asset, 'utf8'), {
    sampleRate: inputRate,
    AudioWorkletProcessor: class {
      port = port;
    },
    registerProcessor: (_name, processor) => {
      Processor = processor;
    },
  });
  const processor = new Processor({ processorOptions: { sampleRateHz, blockSamples, capacitySamples } });
  return {
    messages,
    process: (...channels) => processor.process([channels]),
    ack: (through) => port.onmessage({ data: { kind: 'ack', through } }),
    finish: () => port.onmessage({ data: { kind: 'finish' } }),
  };
}

function runSignal(rate, callbackSize) {
  const tap = worklet(rate);
  const length = Math.floor(rate * 0.076);
  const left = Float32Array.from({ length }, (_, index) => Math.sin(index / 19));
  const right = Float32Array.from({ length }, (_, index) => Math.cos(index / 37));
  for (let start = 0; start < length; start += callbackSize) {
    tap.process(left.subarray(start, start + callbackSize), right.subarray(start, start + callbackSize));
  }
  tap.finish();
  return tap.messages.map(({ kind, samples }) => ({ kind, samples: Array.from(samples ?? []) }));
}

for (const rate of [44_100, 48_000]) {
  test(`resamples ${rate} Hz across uneven callbacks and sends an ordered final remainder`, () => {
    const messages = runSignal(rate, 128);
    assert.deepEqual(messages, runSignal(rate, 113));
    assert.deepEqual(
      messages.slice(0, -1).map(({ kind, samples }) => [kind, samples.length]),
      [
        ['block', 480],
        ['block', 480],
        ['block', 480],
      ],
    );
    assert.equal(messages.at(-1).kind, 'finished');
    assert.equal(messages.at(-1).samples.length, Math.floor((Math.floor(rate * 0.076) * 24_000) / rate) - 1440);
    assert.ok(messages[0].samples[0] > 0.5 && messages[0].samples[0] < 0.55);
  });
}

test('keeps the worklet port bounded when the consumer pauses, even while the microphone is silent', () => {
  const tap = worklet(24_000);
  const silence = new Float32Array(480);
  for (let i = 0; i < 10; i++) tap.process(silence);
  assert.equal(tap.messages.length, 10);
  assert.ok(tap.messages.every(({ kind, samples }) => kind === 'block' && samples.every((value) => value === 0)));
  tap.ack(480);
  tap.process(silence);
  tap.ack(480);
  tap.ack(6000);
  for (let i = 0; i < 20; i++) tap.process(silence);
  assert.deepEqual(
    tap.messages.map(({ kind }) => kind),
    [...Array(11).fill('block'), 'overflow'],
  );
});

test('missing input never produces silent frames and finishing a regular block adds no short block', () => {
  const tap = worklet(24_000);
  tap.process();
  tap.process(new Float32Array(0));
  assert.equal(tap.messages.length, 0);
  tap.process(new Float32Array(480));
  tap.finish();
  assert.equal(tap.messages[1].kind, 'finished');
  assert.equal(tap.messages[1].samples, undefined);
});
