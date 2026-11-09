import 'reflect-metadata';
import { Body, Controller, Post } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { request } from 'node:http';
import { configureJsonBody } from './http-body';

@Controller('api/copilotkit/agent/pi')
class ChatBodyController {
  @Post('run')
  run(@Body() body: { messages: { content: string }[] }): { length: number } {
    return { length: body.messages[0].content.length };
  }
}

const entered = vi.fn();
@Controller('api/voice-audio')
class AudioBodyController {
  @Post('pair')
  pair(@Body() body: unknown): unknown {
    entered();
    return body;
  }
}

let app: NestExpressApplication | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
  entered.mockClear();
});

async function start(): Promise<string> {
  const module = await Test.createTestingModule({ controllers: [ChatBodyController, AudioBodyController] }).compile();
  app = module.createNestApplication<NestExpressApplication>({ logger: false });
  configureJsonBody(app);
  await app.listen(0, '127.0.0.1');
  return app.getUrl();
}

describe('chat JSON request bodies', () => {
  it.each([588_607, 24 * 1024 * 1024])('accepts a %i-byte message in an existing thread', async (length) => {
    const url = await start();
    const response = await fetch(`${url}/api/copilotkit/agent/pi/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ threadId: 'existing-thread', messages: [{ role: 'user', content: 'x'.repeat(length) }] }),
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ length });
  });

  it('still rejects malformed JSON', async () => {
    const url = await start();
    const response = await fetch(`${url}/api/copilotkit/agent/pi/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"messages":',
    });
    expect(response.status).toBe(400);
  });
});

it('caps exact audio JSON bodies before handlers, including chunked bodies', async () => {
  const url = `${await start()}/api/voice-audio/pair`;
  for (const length of [4096, 4097]) {
    const body = JSON.stringify({ padding: 'x'.repeat(length - 14) });
    expect(Buffer.byteLength(body)).toBe(length);
    const sent = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
    expect(sent.status).toBe(length === 4096 ? 201 : 413);
    const streamed = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('error', reject);
      req.write(body.slice(0, 2048));
      req.end(body.slice(2048));
    });
    expect(streamed).toBe(sent.status);
  }
  expect(entered).toHaveBeenCalledTimes(2);
});
