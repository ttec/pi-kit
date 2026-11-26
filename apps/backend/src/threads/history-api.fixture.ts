import { ThreadProtectionTesting } from '../pi/thread-protection.testing';
import 'reflect-metadata';
import { Global, Module } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { request } from 'node:http';
import { calculateJwkThumbprint, SignJWT } from 'jose';
import { vi } from 'vitest';
import type { PiSessionEntry } from '@pi-kit/pi-adapter';
import { InstanceKeyInfoSchema, type PeerIdentity, type PeerProofClaims, type ThreadState } from '@pi-kit/protocol';
import { createRemoteAccessGateway } from '@pi-kit/service-host';
import { BearerTokenGuard } from '../app/auth.guard';
import { InstanceController } from '../app/instance.controller';
import { CONFIG } from '../app/config.token';
import type { BackendConfig } from '../app/config';
import { ContractModule } from '../contract';
import { DatabaseService } from '../db/database.service';
import { InstanceRepository } from '../db/instance.repository';
import { MetaRepository } from '../db/meta.repository';
import { ThreadsRepository } from '../db/threads.repository';
import { HistoryMetadataRepository } from '../db/history-metadata.repository';
import { PeersRepository } from '../db/peers.repository';
import { PeerHttp } from '../peers/peer-http';
import { PeerProofs } from '../peers/peer-proofs';
import { PeerSessions } from '../peers/peer-sessions';
import { PeerProxy } from '../peers/peer-proxy';
import { PeersService } from '../peers/peers.service';
import { PeersController } from '../peers/peers.controller';
import { HistoryAccessService } from '../peers/history-access.service';
import { ProjectFoldersController } from '../peers/project-folders.controller';
import {
  IncomingPeerProxyController,
  OutgoingPeerProxyController,
  PeerTransportController,
} from '../peers/peer-transport.controller';
import { PiSessionService } from '../pi/pi-session.service';
import type { DesktopBridge } from '../desktop/desktop-bridge';
import type { EventLogRepository } from '../db/event-log.repository';
import { ThreadStatusService } from './thread-status.service';
import type { WorktreeService } from '../worktree/worktree.service';
import type { OutcomesService } from './outcomes.service';
import { ThreadsService } from './threads.service';
import { ThreadsController } from './threads.controller';
import { FeedbackRepository } from '../db/feedback.repository';
import { HistorySnapshots } from './history-snapshots';
import { HistoryCursorStore } from './history-cursors';
import { ChatHistoryService } from './chat-history.service';
import { StoredToolOutputService } from './stored-tool-output.service';
import { WorkHistorySource } from './work-history-source.service';
import { HISTORY_APPLICATION_READER, HistoryReaderService } from './history-reader.service';
import { HistoryController } from '../voice/history.controller';
import { VoiceChatsRepository } from '../db/voice-chats.repository';
import { VoiceHistoryRepository } from '../db/voice-history.repository';
import { VoiceSessionWriteGuard } from '../db/voice-session-write-guard';
import { VoiceChatsService } from '../voice/voice-chats.service';
import { VoiceHistorySource } from '../voice/voice-history-source.service';
import { VoiceHistoryReaderService } from '../voice/voice-history-reader.service';

/** Real owner pipeline, with only the Pi file boundary and tailnet socket address substituted. */
export async function historyApiFixture(
  label: string,
  addresses = new Map<string, string>(),
  includeVoice = false,
  options: { workbench?: true } = {},
) {
  const directory = mkdtempSync(join(tmpdir(), 'pi-kit-history-api-'));
  const database = await DatabaseService.create({ dataDir: directory });
  const instances = new InstanceRepository(database);
  const projects = new MetaRepository(database, instances);
  const records = new ThreadsRepository(database);
  const peerRecords = new PeersRepository(database);
  const config = { dev: false, token: randomUUID(), port: 0, defaultCwd: directory } as BackendConfig;
  await projects.touchWorkspace(directory);
  await records.insertDraft({ id: 'thread', sessionPath: join(directory, 'selected.jsonl'), cwd: directory });
  const entries: PiSessionEntry[] = Array.from({ length: 60 }, (_, index) => ({
    type: 'message',
    id: `entry-${index}`,
    parentId: index ? `entry-${index - 1}` : null,
    message: { role: 'user', content: `selected ${index}` },
  }));
  entries.push({
    type: 'message',
    id: 'stored',
    parentId: 'entry-59',
    message: {
      role: 'bashExecution',
      command: 'never-execute',
      output: 'stored output',
      exitCode: 0,
      truncated: false,
    },
  });
  entries.push({
    type: 'message',
    id: 'other-branch',
    parentId: 'entry-0',
    message: { role: 'user', content: 'excluded other branch' },
  });
  const pi = {
    isNavigatingTree: () => false,
    treeSource: vi.fn(async () => ({ sessionId: 'thread', entries, leafId: 'stored' })),
  } as unknown as PiSessionService;
  const threads = new ThreadsService(
    records,
    {} as EventLogRepository,
    projects,
    pi,
    {
      lookups: () => ({}),
      stateOf: (): ThreadState => ({
        activity: 'idle',
        context: null,
        unread: false,
        unseen: false,
        cli: false,
        lastRun: null,
        question: null,
        summary: null,
        suggestions: [],
        outcome: null,
        draft: null,
      }),
    } as unknown as ThreadStatusService,
    { describe: () => undefined } as unknown as WorktreeService,
    {} as OutcomesService,
    config,
    ThreadProtectionTesting.bypass(),
  );
  const metadata = new HistoryMetadataRepository(database);
  const source = new WorkHistorySource(threads, pi, metadata);
  const clock = { now: 0 };
  const snapshots = new HistorySnapshots(
    new HistoryCursorStore(await metadata.cursorSigningKey(), () => clock.now),
    () => ({
      identity: 'policy',
      patterns: [],
    }),
  );
  const history = new ChatHistoryService(snapshots, source);
  const tools = new StoredToolOutputService(snapshots, source);
  // Production HTTPS/signature policy is unchanged; fixture transport only resolves known fixture origins to their real local gateways.
  class FixtureNetwork extends PeerHttp {
    override open(...[origin, path, method, headers = {}, body, stream, signal]: Parameters<PeerHttp['open']>) {
      const address = addresses.get(origin);
      if (!address) return Promise.reject(new Error('Unknown fixture owner'));
      return new Promise<Awaited<ReturnType<PeerHttp['open']>>>((accept, reject) => {
        const outgoing = request(
          address + path,
          {
            method,
            headers: {
              ...headers,
              host: new URL(origin).host,
              ...(body ? { 'content-length': String(body.length) } : {}),
            },
            signal,
          },
          accept,
        );
        outgoing.on('error', reject);
        if (stream) stream.pipe(outgoing);
        else outgoing.end(body);
      });
    }
  }
  const network = new FixtureNetwork();
  const keys = generateKeyPairSync('ed25519');
  const publicKey = keys.publicKey.export({ format: 'jwk' });
  const info = InstanceKeyInfoSchema.parse({ publicKey, fingerprint: await calculateJwkThumbprint(publicKey) });
  const signer = {
    instanceSign: async (_id: string, claims: PeerProofClaims) =>
      new SignJWT(claims)
        .setProtectedHeader({ alg: 'EdDSA', typ: 'JWT' })
        .setIssuer(instances.instanceId)
        .setIssuedAt()
        .setExpirationTime('30s')
        .sign(keys.privateKey),
  } as unknown as DesktopBridge;
  const identity: PeerIdentity = {
    ...(await instances.identity()),
    ...info,
    origin: `https://${label}.fixture.ts.net`,
  };
  const proofs = new PeerProofs(instances, signer, network);
  const sessions = new PeerSessions(instances, peerRecords, network, proofs);
  const peerService = options.workbench
    ? new PeersService(instances, peerRecords, signer, network, proofs, sessions)
    : undefined;
  if (peerService) {
    await peerRecords.bindKey(info);
    await peerRecords.setOrigin(identity.origin);
    Reflect.defineMetadata('design:paramtypes', [InstanceRepository, PeersRepository], InstanceController);
    Reflect.defineMetadata('design:paramtypes', [PeersService, PeersRepository, PeerProxy], PeersController);
    Reflect.defineMetadata(
      'design:paramtypes',
      [ThreadsService, FeedbackRepository, ThreadStatusService],
      ThreadsController,
    );
  }
  const proxy = new PeerProxy(sessions, network, config);
  const access = new HistoryAccessService(instances, sessions);
  const reader = new HistoryReaderService(access, instances, projects, threads, history, tools, proxy);
  const voiceGuard = new VoiceSessionWriteGuard(database, { now: () => Date.now() });
  const voiceRecords = new VoiceHistoryRepository(database, voiceGuard);
  const voiceChats = new VoiceChatsService(new VoiceChatsRepository(database), instances, projects);
  const voiceSource = new VoiceHistorySource(voiceRecords);
  const voiceReader = new VoiceHistoryReaderService(reader, voiceChats, projects, instances, snapshots, voiceSource);
  @Global()
  @Module({ providers: [{ provide: CONFIG, useValue: config }], exports: [CONFIG] })
  class Configuration {}
  // Vitest's TypeScript transform does not emit Nest constructor metadata.
  Reflect.defineMetadata('design:paramtypes', [HistoryReaderService], HistoryController);
  Reflect.defineMetadata('design:paramtypes', [InstanceRepository, Object], ProjectFoldersController);
  Reflect.defineMetadata('design:paramtypes', [PeerProxy], IncomingPeerProxyController);
  Reflect.defineMetadata('design:paramtypes', [PeerProxy, InstanceRepository], OutgoingPeerProxyController);
  Reflect.defineMetadata('design:paramtypes', [PeersService, PeerSessions], PeerTransportController);
  const module = await Test.createTestingModule({
    imports: [Configuration, ContractModule],
    controllers: [
      HistoryController,
      ProjectFoldersController,
      IncomingPeerProxyController,
      OutgoingPeerProxyController,
      PeerTransportController,
      ...(options.workbench ? [InstanceController, PeersController, ThreadsController] : []),
    ],
    providers: [
      { provide: HistoryReaderService, useValue: reader },
      { provide: HISTORY_APPLICATION_READER, useValue: includeVoice ? voiceReader : reader },
      { provide: PeerProxy, useValue: proxy },
      { provide: PeerSessions, useValue: sessions },
      { provide: InstanceRepository, useValue: instances },
      { provide: PeersService, useValue: peerService ?? { metadata: () => ({ identity, bootId: sessions.bootId }) } },
      ...(options.workbench
        ? [
            { provide: PeersRepository, useValue: peerRecords },
            { provide: ThreadsService, useValue: threads },
            { provide: FeedbackRepository, useValue: new FeedbackRepository(database) },
            { provide: ThreadStatusService, useValue: {} },
          ]
        : []),
    ],
  }).compile();
  const app = module.createNestApplication({ logger: false });
  app.setGlobalPrefix('api');
  app.useGlobalGuards(new BearerTokenGuard(new Reflector(), config));
  await app.listen(0, '127.0.0.1');
  const url = await app.getUrl();
  config.port = Number(new URL(url).port);
  writeFileSync(join(directory, 'index.html'), '<html><head></head><body>Fixture</body></html>');
  const gateway = createRemoteAccessGateway({
    rendererRoot: directory,
    publicOrigin: identity.origin,
    backend: () => ({ url, token: config.token }),
    grants: {
      load: async () => await instances.devices(),
      save: async (grant) => await instances.saveDevice(grant),
      revoke: async (id) => await instances.revokeDevice(id),
    },
  });
  const gatewayUrl = await gateway.listen();
  addresses.set(identity.origin, gatewayUrl);
  const chatRef = { type: 'work', instanceId: instances.instanceId, threadId: 'thread' } as const;
  const readCall = (cursor?: string) => ({
    v: 1 as const,
    callId: randomUUID(),
    op: 'getChatHistory' as const,
    params: { chatRef, selection: { kind: 'all' as const }, ...(cursor ? { cursor } : {}) },
  });
  const post = async (path: string, body: unknown, headers: Record<string, string> = {}) =>
    await fetch(url + path, {
      method: 'POST',
      headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  return {
    database,
    directory,
    voiceGuard,
    voiceRecords,
    voiceChats,
    voiceReader,
    voiceSource,
    app,
    url,
    config,
    instances,
    projects,
    records,
    peerRecords,
    source,
    history,
    tools,
    entries,
    clock,
    sessions,
    proofs,
    proxy,
    reader,
    gateway,
    gatewayUrl,
    identity,
    readCall,
    post,
    chatRef,
    async close() {
      await gateway.close();
      await app.close();
      sessions.onModuleDestroy();
      await database.onApplicationShutdown();
      if (!resolve(directory).startsWith(resolve(tmpdir()) + sep)) throw new Error('Unexpected fixture cleanup path');
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

export async function pairHistoryFixtures(
  a: Awaited<ReturnType<typeof historyApiFixture>>,
  b: Awaited<ReturnType<typeof historyApiFixture>>,
) {
  const pairId = randomUUID();
  await a.peerRecords.remember(b.identity, pairId, true, true, 'active', true, 'inviter');
  await b.peerRecords.remember(a.identity, pairId, true, true, 'active', true, 'joiner');
}
