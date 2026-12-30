import { Readable } from 'node:stream';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { SandboxInstanceRepoToken } from '@fastgpt/dal/db/repos/sandboxInstance/repo';
import type { SandboxInstanceRepository } from '@fastgpt/dal/db/repos/sandboxInstance/repo.type';
import { createDefaultInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import {
  ensureSandboxInstanceTestIndexes,
  getSandboxInstanceCollection
} from '@test/utils/sandboxInstanceFixture';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { SandboxErrEnum } from '@fastgpt/global/common/error/code/sandbox';
import { SkillErrEnum } from '@fastgpt/global/common/error/code/skill';
import { UserError } from '@fastgpt/global/common/error/utils';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { SandboxApiException } from '@alibaba-group/opensandbox';
import {
  ConnectionError,
  SandboxNotFoundError,
  SandboxStateError
} from '@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/errors';
import { archiveSandboxResourceWithinLease } from '@fastgpt/service/core/ai/sandbox/application/archive';
import { getSandboxClient } from '@fastgpt/service/core/ai/sandbox/application/runtime/client';
import { ensureSandboxRuntime } from '@fastgpt/service/core/ai/sandbox/application/runtime/service';
import {
  buildVolumeConfig,
  VolumeManagerError
} from '@fastgpt/service/core/ai/sandbox/infrastructure/volume/service';
import { SANDBOX_LOG_MESSAGES } from '@fastgpt/service/core/ai/sandbox/observability/events';

const dalMockState = vi.hoisted(() => ({
  overrides: {} as Partial<SandboxInstanceRepository>,
  actualInjectRepo: undefined as typeof injectRepo | undefined
}));

const mocks = vi.hoisted(() => ({
  source: vi.fn(),
  active: vi.fn(),
  checkVolumeExists: vi.fn(),
  ensureVolume: vi.fn(),
  volume: vi.fn(),
  deleteVolume: vi.fn(),
  runtimeConfig: vi.fn(),
  runtimeClient: vi.fn(),
  resourceClient: vi.fn(),
  lease: vi.fn(),
  downloadArchiveStream: vi.fn(),
  ensure: vi.fn(),
  execute: vi.fn<() => Promise<unknown>>(),
  close: vi.fn(),
  log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() }
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  dalMockState.actualInjectRepo = actual.injectRepo;
  return createDalRepoContainerMock({
    actual,
    tokenName: 'SandboxInstanceRepository',
    overrides: dalMockState.overrides
  });
});

vi.mock('@fastgpt/service/core/ai/sandbox/application/sourceGuard', () => ({
  resolveSandboxSourceTeamId: mocks.source,
  assertSandboxSourceActive: mocks.active
}));
vi.mock('@fastgpt/service/core/ai/sandbox/application/lease', () => ({
  withSandboxLease: mocks.lease
}));
vi.mock('@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/config', () => ({
  getOpenSandboxRuntimeConfig: mocks.runtimeConfig
}));
vi.mock('@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/opensandbox', () => ({
  createRuntimeOpenSandboxClient: mocks.runtimeClient,
  createOpenSandboxResourceClient: mocks.resourceClient,
  disconnectSandbox: (opensandbox: { close: () => Promise<void> }) => opensandbox.close()
}));
vi.mock('@fastgpt/service/core/ai/sandbox/infrastructure/volume/config', () => ({
  getVolumeManagerEnvConfig: () => ({ volumeNamePrefix: 'test', enable: true })
}));
vi.mock(
  '@fastgpt/service/core/ai/sandbox/infrastructure/volume/service',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@fastgpt/service/core/ai/sandbox/infrastructure/volume/service')
    >()),
    checkSessionVolumeExists: mocks.checkVolumeExists,
    ensureSessionVolume: mocks.ensureVolume,
    getSessionVolumeConfig: mocks.volume,
    deleteSessionVolume: mocks.deleteVolume
  })
);
vi.mock('@fastgpt/service/core/ai/sandbox/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/ai/sandbox/config')>()),
  getAgentSandboxCommonConfig: () => ({ maxEditDebug: 100, maxPerTeam: 1 }),
  isAgentSandboxDynamicPvcResizeEnabled: () => false
}));
vi.mock('@fastgpt/service/common/s3/sources/sandbox', () => ({
  buildSandboxArchiveObjectKey: (sandboxId: string, generation: string) =>
    `sandbox/${sandboxId}/${generation}.tar.zst`,
  getS3SandboxSource: () => ({
    downloadArchiveStream: mocks.downloadArchiveStream,
    uploadArchiveStream: vi.fn()
  })
}));
vi.mock('@fastgpt/service/common/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/common/logger')>();
  return {
    ...actual,
    getLogger: () => mocks.log
  };
});

const originalFetch = globalThis.fetch;

const drainWebStream = async (body: RequestInit['body']) => {
  if (!body || typeof (body as ReadableStream<Uint8Array>).getReader !== 'function') return;
  const reader = (body as ReadableStream<Uint8Array>).getReader();
  while (!(await reader.read()).done) {
    // consume stream
  }
};

const query = {
  sandboxId: 'runtime-orchestration-test',
  sourceType: ChatSourceTypeEnum.app,
  sourceId: 'runtime-app',
  userId: 'user'
};
const teamId = 'runtime-orchestration-team';
const storage = buildVolumeConfig('test-existing-generation').storage;
const defaultArchive = {
  objectKey: `sandbox/${query.sandboxId}/gen1.tar.zst`,
  generation: 'gen1',
  format: 'tar.zst' as const,
  sizeBytes: 64,
  archivedAt: new Date('2026-07-01T00:00:00Z')
};
const lease = { signal: new AbortController().signal, assertValid: vi.fn() };
let remoteRunning = false;
const events: string[] = [];
let leaseDepth = 0;

const read = () =>
  injectRepo(SandboxInstanceRepoToken).findBySandboxId({ sandboxId: query.sandboxId });

const create = async (
  status: 'running' | 'stopped' | 'archived' | 'provisioning' | 'restoring',
  overrides: {
    instanceId?: string;
    image?: string;
    versionId?: string;
    sourceType?: ChatSourceTypeEnum;
    userId?: string;
    storage?: Record<string, unknown>;
    lastActiveAt?: Date;
    previousStatus?: 'stopped' | 'archived';
  } = {}
) => {
  const defaultStorage = status === 'archived' ? { archive: defaultArchive } : storage;
  const now = new Date();
  await getSandboxInstanceCollection().insertOne({
    ...query,
    ...(overrides.sourceType !== undefined ? { sourceType: overrides.sourceType } : {}),
    ...(overrides.userId !== undefined ? { userId: overrides.userId } : {}),
    teamId,
    provider: 'opensandbox',
    ...(overrides.instanceId !== undefined ? { instanceId: overrides.instanceId } : {}),
    ...(overrides.versionId !== undefined ? { versionId: overrides.versionId } : {}),
    status,
    storage: overrides.storage ?? defaultStorage,
    image: overrides.image ?? 'target:v2',
    createdAt: now,
    lastActiveAt: overrides.lastActiveAt ?? now,
    ...(status === 'provisioning' || status === 'restoring'
      ? {
          operation: {
            id: 'old-operation',
            type: status === 'restoring' ? 'restore' : 'provision',
            phase: 'claimed',
            ...(overrides.previousStatus ? { previousStatus: overrides.previousStatus } : {}),
            startedAt: new Date(0),
            heartbeatAt: new Date(0),
            error: 'old failure'
          }
        }
      : {})
  });
};

const makeClientMock = () => ({
  id: 'remote-1',
  provider: 'opensandbox',
  connectRunning: vi.fn(async () => {
    if (!remoteRunning) throw new SandboxNotFoundError('missing');
  }),
  ensureRunning: (opts?: { signal?: AbortSignal; operationId?: string }) => mocks.ensure(opts),
  getEndpoint: vi.fn(async (port = 1319) => ({
    host: 'sandbox.internal',
    port,
    protocol: 'http' as const,
    url: `http://sandbox.internal:${port}`,
    headers: { 'x-opensandbox-token': 'dp-token' }
  })),
  close: mocks.close,
  execute: mocks.execute,
  stop: vi.fn(async () => {
    events.push('stop:opensandbox');
    remoteRunning = false;
  }),
  delete: vi.fn(async () => {
    events.push('delete:opensandbox');
    remoteRunning = false;
  }),
  getInfo: vi.fn(async () =>
    remoteRunning ? { id: 'remote-1', status: { state: 'Running' } } : null
  ),
  readFiles: vi.fn(async (paths: string[]) =>
    paths.map((path) => ({
      path,
      content: Buffer.from('test-ide-agent-token\n'),
      error: undefined
    }))
  )
});

beforeAll(async () => {
  await ensureSandboxInstanceTestIndexes();
});

afterAll(async () => {
  await getSandboxInstanceCollection().deleteMany({ teamId });
});

beforeEach(async () => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  resetDalRepoOverrides(dalMockState.overrides);
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith('http://sandbox.internal:1319/archive/pack')) {
      return new Response(Readable.toWeb(Readable.from([Buffer.from('zstd')])) as BodyInit, {
        status: 200
      });
    }
    if (url.startsWith('http://sandbox.internal:1319/archive/extract')) {
      await drainWebStream(init?.body);
      return new Response(null, { status: 204 });
    }
    return originalFetch(input, init);
  });
  await getSandboxInstanceCollection().deleteMany({ teamId });
  lease.assertValid.mockReset();
  remoteRunning = false;
  events.length = 0;
  leaseDepth = 0;

  mocks.runtimeConfig.mockReturnValue({
    clientConfig: {
      baseUrl: 'https://sb.example.com',
      apiKey: 'key',
      runtime: 'kubernetes',
      useServerProxy: true
    },
    image: 'target:v2',
    createConfig: { image: 'target:v2' }
  });
  mocks.source.mockResolvedValue(teamId);
  mocks.active.mockResolvedValue(undefined);
  mocks.lease.mockImplementation(async ({ fn }) => {
    leaseDepth++;
    try {
      return await fn(lease);
    } finally {
      leaseDepth--;
    }
  });
  mocks.checkVolumeExists.mockResolvedValue(true);
  mocks.ensureVolume.mockImplementation(async (claimName) => {
    events.push(`volume:${claimName}`);
    return claimName;
  });
  mocks.volume.mockImplementation(async (claimName) => {
    events.push(`volume:${claimName}`);
    return buildVolumeConfig(claimName);
  });
  mocks.deleteVolume.mockImplementation(async (claimName) => {
    events.push(`delete-volume:${claimName}`);
  });
  mocks.ensure.mockImplementation(async () => {
    if (!remoteRunning) {
      expect(leaseDepth).toBe(1);
      events.push('create:opensandbox');
      remoteRunning = true;
    }
  });
  mocks.runtimeClient.mockImplementation(() => makeClientMock());
  mocks.resourceClient.mockImplementation(() => makeClientMock());
  mocks.close.mockResolvedValue(undefined);
  mocks.downloadArchiveStream.mockImplementation(async () =>
    (await import('node:stream')).Readable.from([Buffer.from('zstd')])
  );
});

describe('ensureSandboxRuntime', () => {
  it('creates one owned record before provider side effects', async () => {
    mocks.ensure.mockImplementationOnce(async () => {
      const current = (await read())!;
      expect(current.status).toBe('provisioning');
      expect(current.teamId).toBe(teamId);
      expect(current.storage?.volumes?.[0].claimName).toBeTruthy();
      remoteRunning = true;
    });
    const result = await ensureSandboxRuntime({ query });
    expect(result.resource.status).toBe('running');
    expect(result.resource.operation).toBeUndefined();
    expect(mocks.checkVolumeExists).not.toHaveBeenCalled();
    expect(mocks.log.warn).not.toHaveBeenCalled();
    expect(mocks.active).toHaveBeenCalledTimes(2);
    expect(mocks.active).toHaveBeenNthCalledWith(1, query);
    expect(mocks.active).toHaveBeenNthCalledWith(2, query);
  });

  it('uses one instance read on the running fast path without acquiring a lease or rechecking quota', async () => {
    await create('running');
    remoteRunning = true;
    const realRepo = dalMockState.actualInjectRepo!(SandboxInstanceRepoToken);
    const find = vi.fn<SandboxInstanceRepository['findBySource']>((params) =>
      realRepo.findBySource(params)
    );
    const count = vi.fn<SandboxInstanceRepository['countActive']>((params) =>
      realRepo.countActive(params)
    );
    dalMockState.overrides.findBySource = find;
    dalMockState.overrides.countActive = count;
    const result = await ensureSandboxRuntime({ query });
    expect(result.resource.status).toBe('running');
    expect(find).toHaveBeenCalledTimes(1);
    expect(count).not.toHaveBeenCalled();
    expect(mocks.lease).not.toHaveBeenCalled();
  });

  it('reuses a connection with source and generation CAS checks, without repeated instance reads', async () => {
    await create('running');
    remoteRunning = true;
    const connection = await ensureSandboxRuntime({ query });
    const realRepo = dalMockState.actualInjectRepo!(SandboxInstanceRepoToken);
    const find = vi.fn<SandboxInstanceRepository['findBySource']>((params) =>
      realRepo.findBySource(params)
    );
    dalMockState.overrides.findBySource = find;
    const result = await ensureSandboxRuntime({ query, connection });
    expect(result.opensandbox).toBe(connection.opensandbox);
    expect(find).not.toHaveBeenCalled();
    expect(mocks.active).toHaveBeenCalledWith(query);
  });

  it('activates a remotely stopped running record on the same PVC under the sandbox lease', async () => {
    await create('running');
    mocks.runtimeClient.mockReturnValueOnce({
      ...makeClientMock(),
      connectRunning: vi.fn(async () => {
        throw new SandboxStateError('stopped', {
          currentState: 'Stopped',
          requiredState: 'Running'
        });
      })
    });
    const result = await ensureSandboxRuntime({ query });
    expect(result.resource.status).toBe('running');
    expect(mocks.lease).toHaveBeenCalledTimes(1);
    expect(events).toContain('stop:opensandbox');
    expect(events).toContain('create:opensandbox');
    expect(result.resource.storage?.volumes?.[0].claimName).toBe('test-existing-generation');
  });

  it('rejects invalid configuration before acquiring lease or mutating container', async () => {
    await create('running');
    mocks.runtimeConfig.mockImplementationOnce(() => {
      throw new Error('target credentials missing');
    });
    await expect(ensureSandboxRuntime({ query })).rejects.toThrow('target credentials missing');
    expect(mocks.lease).not.toHaveBeenCalled();
    expect((await read())?.status).toBe('running');

    // 真实运行配置解析遇到缺少仓库名或残缺 digest 的非法镜像时必须在进入换镜像停机前报错。
    const { buildOpenSandboxCreateConfig } =
      await import('@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/runtimeProfile');
    for (const invalidImage of [':v2', 'repo/img@sha256:']) {
      mocks.runtimeConfig.mockImplementationOnce(() => {
        const createConfig = buildOpenSandboxCreateConfig({
          opensandboxConfig: {
            ...createDefaultInstanceConfig().subservice.agentSandbox.opensandbox,
            image: invalidImage
          }
        });
        return { image: createConfig.image, createConfig };
      });
      await expect(ensureSandboxRuntime({ query })).rejects.toThrow(
        `Invalid OpenSandbox image reference: ${invalidImage}`
      );
      expect(mocks.lease).not.toHaveBeenCalled();
      expect(events).toEqual([]);
      expect((await read())?.status).toBe('running');
    }
  });

  it('silently upgrades image on the same PVC when running image differs and triggers onUpgrade and onUpgradeComplete', async () => {
    await create('running', { image: 'target:v1' });
    remoteRunning = true;
    const eventsOrder: string[] = [];
    const onUpgrade = vi.fn(() => {
      eventsOrder.push('onUpgrade');
    });
    const onUpgradeComplete = vi.fn(() => {
      eventsOrder.push('onUpgradeComplete');
    });

    const result = await ensureSandboxRuntime({
      query,
      options: { onUpgrade, onUpgradeComplete }
    });

    expect(onUpgrade).toHaveBeenCalledTimes(1);
    expect(onUpgradeComplete).toHaveBeenCalledTimes(1);
    expect(eventsOrder).toEqual(['onUpgrade', 'onUpgradeComplete']);
    expect(events).toEqual(['stop:opensandbox', 'create:opensandbox']);
    expect(result.resource.image).toBe('target:v2');
    expect(result.resource.storage?.volumes?.[0].claimName).toBe('test-existing-generation');
  });

  it('reuses legacy { repository, tag } matching records on fast path and overwrites them as string on upgrade', async () => {
    await getSandboxInstanceCollection().insertOne({
      ...query,
      teamId,
      provider: 'opensandbox',
      status: 'running',
      storage,
      image: { repository: 'target', tag: 'v2' },
      createdAt: new Date(),
      lastActiveAt: new Date()
    });
    remoteRunning = true;

    const matched = await ensureSandboxRuntime({ query });
    expect(matched.resource.status).toBe('running');
    expect(mocks.lease).not.toHaveBeenCalled();
    expect(events).toEqual([]);

    await getSandboxInstanceCollection().updateOne(
      { sandboxId: query.sandboxId },
      { $set: { image: { repository: 'target', tag: 'v1' } } }
    );

    const upgraded = await ensureSandboxRuntime({ query });
    expect(events).toEqual(['stop:opensandbox', 'create:opensandbox']);
    expect(upgraded.resource.image).toBe('target:v2');
    expect((await read())?.image).toBe('target:v2');
  });

  it('completes image upgrade stop inside the exclusive lease even when a concurrent keepalive refreshes lastActiveAt', async () => {
    const initialActiveAt = new Date('2026-07-01T00:00:00Z');
    await create('running', {
      image: 'target:v1',
      lastActiveAt: initialActiveAt
    });
    remoteRunning = true;

    const realRepo = dalMockState.actualInjectRepo!(SandboxInstanceRepoToken);
    let findCalls = 0;
    dalMockState.overrides.findBySource = async (params) => {
      const snapshot = await realRepo.findBySource(params);
      findCalls++;
      // 第二次读取位于 lease 内，返回旧快照后模拟并发无锁保活刷新 lastActiveAt。
      if (findCalls === 2) {
        await realRepo.touchRunning(query);
      }
      return snapshot;
    };

    const result = await ensureSandboxRuntime({ query });

    expect(events).toEqual(['stop:opensandbox', 'create:opensandbox']);
    expect(result.resource.status).toBe('running');
    expect(result.resource.image).toBe('target:v2');
  });

  it('completes unhealthy rebuild stop inside the exclusive lease even when a concurrent keepalive refreshes lastActiveAt', async () => {
    await create('running', {
      lastActiveAt: new Date('2026-07-01T00:00:00Z')
    });

    let touchedActiveAt: Date | undefined;
    mocks.runtimeClient
      .mockReturnValueOnce({
        ...makeClientMock(),
        connectRunning: vi.fn(async () => {
          throw new SandboxStateError('stopped', {
            currentState: 'Stopped',
            requiredState: 'Running'
          });
        })
      })
      .mockReturnValueOnce({
        ...makeClientMock(),
        connectRunning: vi.fn(async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          const touched = await injectRepo(SandboxInstanceRepoToken).touchRunning(query);
          touchedActiveAt = touched?.lastActiveAt;
          throw new SandboxStateError('stopped', {
            currentState: 'Stopped',
            requiredState: 'Running'
          });
        })
      });

    const result = await ensureSandboxRuntime({ query });

    expect(events).toEqual(['stop:opensandbox', 'create:opensandbox']);
    expect(result.resource.status).toBe('running');
    expect(touchedActiveAt).toBeDefined();
  });

  it('checks admission again after warm-wakeup rollback releases an active slot', async () => {
    await create('provisioning', { previousStatus: 'stopped' });
    const now = new Date();
    await getSandboxInstanceCollection().insertOne({
      ...query,
      sandboxId: 'competing-runtime',
      sourceId: 'competing-app',
      teamId,
      provider: 'opensandbox',
      status: 'running',
      createdAt: now,
      lastActiveAt: now
    });
    await expect(ensureSandboxRuntime({ query })).rejects.toThrow();
    expect((await read())?.status).toBe('stopped');
    expect(mocks.deleteVolume).not.toHaveBeenCalled();
    expect(mocks.ensure).not.toHaveBeenCalled();
  });

  it('recovers an expired initial provisioning failure by deleting placeholder and empty PVC, then rechecks quota and rebuilds', async () => {
    await create('provisioning');
    remoteRunning = true;
    const realRepo = dalMockState.actualInjectRepo!(SandboxInstanceRepoToken);
    const countActiveSpy = vi.fn<SandboxInstanceRepository['countActive']>((params) =>
      realRepo.countActive(params)
    );
    dalMockState.overrides.countActive = countActiveSpy;

    const result = await ensureSandboxRuntime({ query });

    expect(events).toEqual([
      'delete:opensandbox',
      'delete-volume:test-existing-generation',
      `volume:test-${query.sandboxId}-0`,
      'create:opensandbox'
    ]);
    expect(mocks.deleteVolume).toHaveBeenCalledWith('test-existing-generation', {
      signal: lease.signal
    });
    expect(countActiveSpy).toHaveBeenCalled();
    expect(result.resource.status).toBe('running');
    expect(result.resource.operation).toBeUndefined();
    expect(result.resource.storage?.volumes?.[0].claimName).toBe(`test-${query.sandboxId}-0`);
  });

  it('removes expired initial provisioning placeholder and enforces team quota before recreating', async () => {
    await create('provisioning');
    const now = new Date();
    await getSandboxInstanceCollection().insertOne({
      ...query,
      sandboxId: 'competing-runtime',
      sourceId: 'competing-app',
      teamId,
      provider: 'opensandbox',
      status: 'running',
      createdAt: now,
      lastActiveAt: now
    });

    await expect(ensureSandboxRuntime({ query })).rejects.toThrow(
      SandboxErrEnum.agentSandboxTeamLimitReached
    );
    expect(mocks.deleteVolume).toHaveBeenCalledWith('test-existing-generation', {
      signal: lease.signal
    });
    expect(await read()).toBeNull();
    expect(mocks.ensure).not.toHaveBeenCalled();
  });

  it('restores archived tar.zst record within one lease', async () => {
    await create('archived');
    const result = await ensureSandboxRuntime({ query });
    expect(result.resource.provider).toBe('opensandbox');
    expect(result.resource.status).toBe('running');
    expect(mocks.downloadArchiveStream).toHaveBeenCalledWith({
      key: defaultArchive.objectKey,
      sandboxId: query.sandboxId,
      signal: expect.any(AbortSignal)
    });
    expect(events).toContain('create:opensandbox');
    expect(mocks.lease).toHaveBeenCalledTimes(1);
  });

  it('does not execute restore writes when the lease is lost during archive download', async () => {
    await create('archived');
    mocks.downloadArchiveStream.mockImplementationOnce(async () => {
      lease.assertValid.mockImplementation(() => {
        throw new Error('lease lost');
      });
      throw new Error('download aborted');
    });
    await expect(ensureSandboxRuntime({ query })).rejects.toThrow('lease lost');
    expect((await read())?.operation?.error).toBeUndefined();
  });

  it('rejects activation after source deletion before any provider action', async () => {
    mocks.active.mockRejectedValueOnce(new Error('source deleted'));
    await expect(ensureSandboxRuntime({ query })).rejects.toThrow('source deleted');
    expect(mocks.ensure).not.toHaveBeenCalled();
    expect(await read()).toBeNull();
  });

  it('retracts provisioning placeholder via Store-Load barrier when source is deleted concurrently', async () => {
    mocks.active
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('source soft deleted after placeholder'));

    await expect(ensureSandboxRuntime({ query })).rejects.toThrow(
      'source soft deleted after placeholder'
    );
    expect(mocks.ensure).not.toHaveBeenCalled();
    expect(await read()).toBeNull();
  });

  it('keeps the same generation running and re-verifies health in lease after a transient 502 and concurrent keepalive touch', async () => {
    await create('running', {
      instanceId: 'inst-gen-1',
      lastActiveAt: new Date('2026-07-01T00:00:00Z')
    });
    const slowConnectRunning = vi.fn(async () => {
      await injectRepo(SandboxInstanceRepoToken).touchRunning(query);
    });
    mocks.runtimeClient
      .mockReturnValueOnce({
        ...makeClientMock(),
        id: 'inst-gen-1',
        connectRunning: vi.fn(async () => {
          throw Object.assign(new Error('proxy connect failed'), {
            cause: new SandboxApiException({ message: 'Bad gateway', statusCode: 502 })
          });
        })
      })
      .mockReturnValueOnce({
        ...makeClientMock(),
        id: 'inst-gen-1',
        connectRunning: slowConnectRunning
      });

    const result = await ensureSandboxRuntime({ query });

    expect(slowConnectRunning).toHaveBeenCalledWith({
      verifyHealth: true,
      remoteSandboxId: 'inst-gen-1'
    });
    expect(events).not.toContain('stop:opensandbox');
    expect(events).not.toContain('create:opensandbox');
    expect(result.resource.status).toBe('running');
    expect(result.resource.instanceId).toBe('inst-gen-1');
  });

  it('refuses to stop a newer instance generation when physical instanceId changes concurrently before claim', async () => {
    await create('running', { instanceId: 'inst-gen-1' });
    mocks.runtimeClient
      .mockReturnValueOnce({
        ...makeClientMock(),
        id: 'inst-gen-1',
        connectRunning: vi.fn(async () => {
          throw new SandboxStateError('stopped', {
            currentState: 'Stopped',
            requiredState: 'Running'
          });
        })
      })
      .mockReturnValueOnce({
        ...makeClientMock(),
        id: 'inst-gen-1',
        connectRunning: vi.fn(async () => {
          await getSandboxInstanceCollection().updateOne(
            { sandboxId: query.sandboxId },
            { $set: { instanceId: 'inst-gen-2' } }
          );
          throw new SandboxStateError('stopped', {
            currentState: 'Stopped',
            requiredState: 'Running'
          });
        })
      });

    await expect(ensureSandboxRuntime({ query })).rejects.toThrow(
      SandboxErrEnum.agentSandboxInitializing
    );

    expect(events).not.toContain('stop:opensandbox');
    const latest = await read();
    expect(latest?.status).toBe('running');
    expect(latest?.instanceId).toBe('inst-gen-2');
  });

  it.each([
    { status: 500, bodyText: 'No space left on device (os error 28)' },
    { status: 502, bodyText: 'Bad Gateway' }
  ])(
    'immediately deletes new container/PVC and rolls back to archived when /archive/extract fails with HTTP $status',
    async ({ status, bodyText }) => {
      await create('archived');
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith('http://sandbox.internal:1319/archive/extract')) {
          await drainWebStream(init?.body);
          return new Response(bodyText, { status });
        }
        return originalFetch(input, init);
      });

      await expect(ensureSandboxRuntime({ query })).rejects.toThrow(bodyText);

      expect(events).toContain('create:opensandbox');
      expect(events).toContain('delete:opensandbox');
      expect(mocks.deleteVolume).toHaveBeenCalledTimes(1);

      const rolledBack = await read();
      expect(rolledBack?.status).toBe('archived');
      expect(rolledBack?.storage?.archive).toEqual(defaultArchive);
      expect(rolledBack?.storage?.volumes).toBeUndefined();
      expect(rolledBack?.operation).toBeUndefined();
    }
  );

  it('passes operationId to ensureRunning and keeps restoring isolated for 240s without premature PVC deletion when control-plane create transport outcome is uncertain', async () => {
    await create('archived');
    let capturedOperationId: string | undefined;
    mocks.ensure.mockImplementationOnce(async (opts?: { operationId?: string }) => {
      capturedOperationId = opts?.operationId;
      throw new ConnectionError('Failed to create sandbox', {
        cause: new TypeError('fetch failed')
      });
    });

    await expect(ensureSandboxRuntime({ query })).rejects.toThrow('Failed to create sandbox');

    expect(mocks.deleteVolume).not.toHaveBeenCalled();
    const isolated = await read();
    expect(capturedOperationId).toBe(isolated?.operation?.id);
    expect(isolated?.status).toBe('restoring');
    expect(isolated?.operation?.retryAfter?.getTime()).toBeGreaterThan(Date.now() + 200_000);
  });

  it('preserves a running container across real OpenSandboxClient translation when slow-path readiness times out on 503, and rebuilds only on confirmed non-directory probe', async () => {
    const { Sandbox, SandboxManager, SandboxReadyTimeoutException } =
      await import('@alibaba-group/opensandbox');
    const { OpenSandboxClient } = await vi.importActual<
      typeof import('@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/opensandbox')
    >('@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/opensandbox');

    await create('running', { instanceId: 'inst-real-1' });
    const connectSpy = vi.spyOn(Sandbox, 'connect');
    const managerSpy = vi.spyOn(SandboxManager, 'create');

    type SandboxManagerInstance = ReturnType<typeof SandboxManager.create>;
    type SandboxInfoResult = Awaited<ReturnType<SandboxManagerInstance['getSandboxInfo']>>;
    const mockManager: Partial<SandboxManagerInstance> = {
      getSandboxInfo: vi.fn<SandboxManagerInstance['getSandboxInfo']>(async (id: string) => {
        const info: Partial<SandboxInfoResult> = {
          id,
          metadata: { app: 'fastgpt', sessionId: query.sandboxId },
          status: { state: 'Running' },
          createdAt: new Date()
        };
        return info as SandboxInfoResult;
      }),
      listSandboxInfos: vi.fn<SandboxManagerInstance['listSandboxInfos']>(async () => ({
        items: [],
        pagination: {
          page: 1,
          pageSize: 10,
          totalItems: 0,
          totalPages: 0,
          hasNextPage: false
        }
      })),
      killSandbox: vi.fn<SandboxManagerInstance['killSandbox']>(async () => undefined),
      close: vi.fn<SandboxManagerInstance['close']>(async () => undefined)
    };
    managerSpy.mockReturnValue(mockManager as SandboxManagerInstance);

    // 真实 OpenSandboxClient + 真实 SandboxReadyTimeoutException(cause: SandboxApiException(503))
    connectSpy
      .mockRejectedValueOnce(
        new SandboxApiException({
          message: 'Pod IP not ready',
          statusCode: 404,
          error: { code: 'KUBERNETES::POD_IP_NOT_AVAILABLE' }
        })
      )
      .mockRejectedValueOnce(
        new SandboxReadyTimeoutException({
          message: 'Health check timed out',
          cause: new SandboxApiException({ message: 'Service Unavailable', statusCode: 503 })
        })
      );

    mocks.runtimeClient
      .mockImplementationOnce(
        () =>
          new OpenSandboxClient(
            {
              baseUrl: 'https://sb.example.com',
              apiKey: 'key',
              sessionId: query.sandboxId,
              remoteSandboxId: 'inst-real-1'
            },
            { image: 'target:v2' }
          )
      )
      .mockImplementationOnce(
        () =>
          new OpenSandboxClient(
            {
              baseUrl: 'https://sb.example.com',
              apiKey: 'key',
              sessionId: query.sandboxId,
              remoteSandboxId: 'inst-real-1'
            },
            { image: 'target:v2' }
          )
      );

    await expect(ensureSandboxRuntime({ query })).rejects.toThrow('Failed to verify sandbox');
    expect(events).not.toContain('stop:opensandbox');
    expect(events).not.toContain('create:opensandbox');
    expect((await read())?.status).toBe('running');
    expect((await read())?.instanceId).toBe('inst-real-1');

    // 当快路径遇到瞬时 502 降级到慢路径且真实探针返回 HTTP 200 非目录（false）导致就绪超时时，才会确认坏状态并同 PVC 重建
    connectSpy.mockReset();
    connectSpy
      .mockRejectedValueOnce(new SandboxApiException({ message: 'Bad gateway', statusCode: 502 }))
      .mockImplementationOnce(async (opts: any) => {
        await opts.healthCheck?.({
          files: {
            getFileInfo: async () => ({ '/home/sandbox/workspace': { type: 'file' } })
          }
        });
        throw new SandboxReadyTimeoutException({
          message: 'Health check returned false continuously.'
        });
      });
    mocks.runtimeClient
      .mockImplementationOnce(
        () =>
          new OpenSandboxClient(
            {
              baseUrl: 'https://sb.example.com',
              apiKey: 'key',
              sessionId: query.sandboxId,
              remoteSandboxId: 'inst-real-1'
            },
            { image: 'target:v2' }
          )
      )
      .mockImplementationOnce(
        () =>
          new OpenSandboxClient(
            {
              baseUrl: 'https://sb.example.com',
              apiKey: 'key',
              sessionId: query.sandboxId,
              remoteSandboxId: 'inst-real-1'
            },
            { image: 'target:v2' }
          )
      )
      .mockImplementationOnce(() => makeClientMock());

    const rebuilt = await ensureSandboxRuntime({ query });
    expect(connectSpy).toHaveBeenCalledTimes(2);
    expect(events).toEqual(['stop:opensandbox', 'create:opensandbox']);
    expect(rebuilt.resource.status).toBe('running');
  });

  const freshClaimRe = new RegExp(`^test-${query.sandboxId}-[0-9a-f]{8}$`);
  const archivedStorage = { ...storage, archive: defaultArchive };
  const setDocField = (patch: Record<string, unknown>) =>
    getSandboxInstanceCollection().updateOne({ sandboxId: query.sandboxId }, { $set: patch });
  const podTimeoutErr = () =>
    new SandboxApiException({
      message: 'Pod ready timeout',
      statusCode: 504,
      error: { code: 'KUBERNETES::POD_READY_TIMEOUT', message: 'timeout' }
    });
  const resetCase = async (nextRemoteRunning = false) => {
    await getSandboxInstanceCollection().deleteMany({ teamId });
    vi.clearAllMocks();
    events.length = 0;
    remoteRunning = nextRemoteRunning;
  };

  it('keeps warm PVC without calling ensureSessionVolume and recovers via S3 if PVC vanishes before mount (TOCTOU)', async () => {
    // 1. Warm PVC exists -> mounts existing PVC directly without ensureSessionVolume or S3 read
    await create('stopped', { storage: archivedStorage });
    mocks.checkVolumeExists.mockResolvedValueOnce(true);

    const warm = await ensureSandboxRuntime({ query });
    expect(mocks.checkVolumeExists).toHaveBeenCalledWith('test-existing-generation', {
      signal: lease.signal
    });
    expect(mocks.ensureVolume).not.toHaveBeenCalled();
    expect(mocks.downloadArchiveStream).not.toHaveBeenCalled();
    expect(mocks.volume).not.toHaveBeenCalled();
    expect(warm.resource).toMatchObject({ status: 'running', storage: archivedStorage });

    // 2. TOCTOU: GET 200 then PVC vanishes before mount -> mount fails without ensureSessionVolume; retry detects 404 and restores from S3
    await resetCase();
    await create('stopped', { versionId: 'v2', storage: archivedStorage });
    mocks.checkVolumeExists.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    mocks.ensure.mockRejectedValueOnce(podTimeoutErr());
    await expect(ensureSandboxRuntime({ query })).rejects.toThrow('Pod ready timeout');
    expect(mocks.ensureVolume).not.toHaveBeenCalled();
    expect((await read())?.status).toBe('provisioning');

    const recovered = await ensureSandboxRuntime({ query });
    expect(recovered.resource).toMatchObject({ status: 'running', versionId: 'v2' });
    expect(recovered.resource.storage?.volumes?.[0].claimName).toMatch(freshClaimRe);
    expect(mocks.ensureVolume).not.toHaveBeenCalled();
    expect(mocks.downloadArchiveStream).toHaveBeenCalledTimes(1);
  });

  it('falls back to S3 restore with a fresh 8-hex PVC when stopped, dead-running, or upgrading instance loses its PVC', async () => {
    // 1. stopped + PVC 404 + valid non-empty archive + versionId -> converge archived preserving versionId -> restore onto fresh 8-hex PVC
    await create('stopped', { versionId: 'v2', storage: archivedStorage });
    mocks.checkVolumeExists.mockResolvedValueOnce(false);
    const fromStopped = await ensureSandboxRuntime({ query });
    const restoredClaim = fromStopped.resource.storage?.volumes?.[0].claimName;
    expect(fromStopped.resource).toMatchObject({ status: 'running', versionId: 'v2' });
    expect(restoredClaim).toMatch(freshClaimRe);
    expect(restoredClaim).not.toBe('test-existing-generation');
    expect(mocks.ensureVolume).not.toHaveBeenCalled();
    expect(mocks.volume).toHaveBeenCalledWith(restoredClaim, { storageSize: '1Gi' });
    expect(mocks.downloadArchiveStream).toHaveBeenCalledWith({
      key: defaultArchive.objectKey,
      sandboxId: query.sandboxId,
      signal: lease.signal
    });
    expect(mocks.log.warn).toHaveBeenCalledWith(
      SANDBOX_LOG_MESSAGES.volumeMissingWakeupFallbackArchive,
      expect.objectContaining({
        operation: 'self_heal',
        errorCategory: 'volume_error',
        fallbackAction: 'restore_from_archive',
        previousStatus: 'stopped',
        hasValidArchive: true,
        claimName: 'test-existing-generation',
        archiveObjectKey: defaultArchive.objectKey,
        archiveGeneration: defaultArchive.generation,
        archiveSizeBytes: defaultArchive.sizeBytes
      })
    );

    // 2. running (container 404 self-heal) + PVC 404 + valid archive, even when team quota is occupied
    await resetCase(false);
    await create('running', { instanceId: 'dead-remote-1', storage: archivedStorage });
    const now = new Date();
    await getSandboxInstanceCollection().insertOne({
      ...query,
      sandboxId: 'competing-running-sandbox',
      sourceId: 'competing-app',
      teamId,
      provider: 'opensandbox',
      status: 'running',
      createdAt: now,
      lastActiveAt: now
    });
    mocks.checkVolumeExists.mockResolvedValueOnce(false);
    const fromDeadRunning = await ensureSandboxRuntime({ query });
    expect(fromDeadRunning.resource.status).toBe('running');
    expect(fromDeadRunning.resource.storage?.volumes?.[0].claimName).toMatch(freshClaimRe);
    expect(events).toContain('stop:opensandbox');
    expect(mocks.downloadArchiveStream).toHaveBeenCalledTimes(1);
    expect(mocks.log.warn).toHaveBeenCalledWith(
      SANDBOX_LOG_MESSAGES.volumeMissingWakeupFallbackArchive,
      expect.objectContaining({ previousStatus: 'running', instanceId: 'dead-remote-1' })
    );

    // 3. running (image upgrade v1 -> v2) + PVC 404 + valid archive -> restores with target:v2 and triggers onUpgradeComplete
    await resetCase(true);
    await create('running', {
      image: 'target:v1',
      instanceId: 'old-image-remote',
      storage: archivedStorage
    });
    mocks.checkVolumeExists.mockResolvedValueOnce(false);
    const onUpgrade = vi.fn();
    const onUpgradeComplete = vi.fn();
    const upgraded = await ensureSandboxRuntime({
      query,
      options: { onUpgrade, onUpgradeComplete }
    });
    expect(onUpgrade).toHaveBeenCalledTimes(1);
    expect(onUpgradeComplete).toHaveBeenCalledTimes(1);
    expect(upgraded.resource).toMatchObject({ status: 'running', image: 'target:v2' });
    expect(upgraded.resource.storage?.volumes?.[0].claimName).toMatch(freshClaimRe);
  });

  it('rolls back mid-extract failure to archived and replays full S3 restore onto a brand-new PVC on retry', async () => {
    await create('stopped', { storage: archivedStorage });
    mocks.checkVolumeExists.mockResolvedValueOnce(false);

    let extractAttempt = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('http://sandbox.internal:1319/archive/extract')) {
        await drainWebStream(init?.body);
        extractAttempt += 1;
        return extractAttempt === 1
          ? new Response('corrupted stream mid-extract', { status: 500 })
          : new Response(null, { status: 204 });
      }
      return originalFetch(input, init);
    });

    await expect(ensureSandboxRuntime({ query })).rejects.toThrow('corrupted stream mid-extract');
    const firstAllocatedClaim = mocks.volume.mock.calls[0]?.[0];
    expect(firstAllocatedClaim).toMatch(freshClaimRe);
    expect(mocks.deleteVolume).toHaveBeenCalledWith(firstAllocatedClaim, { signal: lease.signal });
    const afterCrash = await read();
    expect(afterCrash).toMatchObject({ status: 'archived', storage: { archive: defaultArchive } });
    expect(afterCrash?.storage?.volumes).toBeUndefined();

    // Retry starts cleanly from archived, allocates a second fresh PVC, and never treats the half-extracted PVC as warm.
    const retried = await ensureSandboxRuntime({ query });
    const secondAllocatedClaim = retried.resource.storage?.volumes?.[0].claimName;
    expect(retried.resource.status).toBe('running');
    expect(secondAllocatedClaim).toMatch(freshClaimRe);
    expect(secondAllocatedClaim).not.toBe(firstAllocatedClaim);
    expect(mocks.downloadArchiveStream).toHaveBeenCalledTimes(2);
    expect(mocks.ensureVolume).not.toHaveBeenCalled();
  });

  it('recreates empty PVC without archive (rotating 8-hex claimName, clearing versionId & backupState) and restores sizeBytes===0 archive skipping S3 download', async () => {
    // 1. No archive + versionId + stale backupState -> rotates fresh 8-hex claimName, clears versionId & backupState before ensureSessionVolume
    await create('stopped', {
      versionId: 'v1',
      storage: {
        ...storage,
        backupState: {
          lastSnapshotAt: new Date('2026-07-01T00:00:00.000Z'),
          cleanStoppedAt: new Date('2026-07-01T01:00:00.000Z'),
          consecutiveBackupFailures: 4
        }
      }
    });
    let pvcExists = false;
    let allocatedClaim = '';
    mocks.checkVolumeExists
      .mockImplementationOnce(async () => pvcExists)
      .mockImplementationOnce(async () => pvcExists);
    mocks.ensureVolume.mockImplementationOnce(async (claimName: string) => {
      const doc = await read();
      expect(doc?.versionId).toBe('');
      expect(doc?.storage?.backupState).toBeUndefined();
      expect(claimName).toMatch(freshClaimRe);
      expect(claimName).not.toBe('test-existing-generation');
      allocatedClaim = claimName;
      pvcExists = true;
      events.push(`volume:${claimName}`);
      return claimName;
    });
    mocks.ensure.mockRejectedValueOnce(podTimeoutErr());

    await expect(ensureSandboxRuntime({ query })).rejects.toThrow('Pod ready timeout');
    expect(pvcExists).toBe(true);
    expect(await read()).toMatchObject({ status: 'provisioning', versionId: '' });
    expect(mocks.runtimeClient).toHaveBeenCalledWith(
      expect.objectContaining({
        volumes: [
          expect.objectContaining({
            pvc: expect.objectContaining({ claimName: allocatedClaim })
          })
        ]
      })
    );
    expect(mocks.log.warn).toHaveBeenCalledWith(
      SANDBOX_LOG_MESSAGES.volumeMissingWakeupRecreateEmpty,
      expect.objectContaining({
        operation: 'self_heal',
        errorCategory: 'volume_error',
        fallbackAction: 'recreate_empty_volume',
        previousStatus: 'stopped',
        hasValidArchive: false,
        claimName: 'test-existing-generation'
      })
    );

    const retried = await ensureSandboxRuntime({ query });
    expect(retried.resource).toMatchObject({ status: 'running', versionId: '' });
    expect(retried.resource.storage?.volumes?.[0].claimName).toBe(allocatedClaim);
    expect(retried.resource.storage?.backupState).toBeUndefined();
    expect(mocks.ensureVolume).toHaveBeenCalledTimes(1);
    expect(mocks.downloadArchiveStream).not.toHaveBeenCalled();

    // 2. Late unarchived stopped claim after lease loss + lastActiveAt drift is rejected by matchLastActiveAt CAS without clearing versionId
    await resetCase();
    await create('stopped', { versionId: 'v1', storage });
    mocks.checkVolumeExists.mockImplementationOnce(async () => {
      await setDocField({ lastActiveAt: new Date(Date.now() + 60_000) });
      return false;
    });
    await expect(ensureSandboxRuntime({ query })).rejects.toThrow(
      SandboxErrEnum.agentSandboxInitializing
    );
    expect(mocks.ensureVolume).not.toHaveBeenCalled();
    expect(await read()).toMatchObject({ status: 'stopped', versionId: 'v1' });

    // 3. Valid empty tar.zst archive (sizeBytes === 0) + stale versionId -> clears versionId and restores onto fresh 8-hex PVC skipping S3 download
    await resetCase();
    await create('stopped', {
      versionId: 'v2',
      storage: { ...storage, archive: { ...defaultArchive, sizeBytes: 0 } }
    });
    mocks.checkVolumeExists.mockResolvedValueOnce(false);
    const zeroArchive = await ensureSandboxRuntime({ query });
    const zeroArchiveClaim = zeroArchive.resource.storage?.volumes?.[0].claimName;
    expect(zeroArchive.resource).toMatchObject({ status: 'running', versionId: '' });
    expect(zeroArchiveClaim).toMatch(freshClaimRe);
    expect(mocks.ensureVolume).not.toHaveBeenCalled();
    expect(mocks.volume).toHaveBeenCalledWith(zeroArchiveClaim, { storageSize: '1Gi' });
    expect(mocks.downloadArchiveStream).not.toHaveBeenCalled();
    expect(mocks.log.warn).toHaveBeenCalledWith(
      SANDBOX_LOG_MESSAGES.volumeMissingWakeupFallbackArchive,
      expect.objectContaining({ fallbackAction: 'restore_from_archive', archiveSizeBytes: 0 })
    );
  });

  it('fails closed in archived on S3 404 and fails fast leaving stopped untouched on volume-manager 5xx', async () => {
    await create('stopped', { storage: archivedStorage });
    mocks.checkVolumeExists.mockResolvedValueOnce(false);
    mocks.downloadArchiveStream.mockRejectedValueOnce(new Error('NoSuchKey: archive 404'));
    await expect(ensureSandboxRuntime({ query })).rejects.toThrow('NoSuchKey: archive 404');
    expect(mocks.ensureVolume).not.toHaveBeenCalled();
    expect(mocks.deleteVolume).toHaveBeenCalledTimes(1);
    const failed = await read();
    expect(failed).toMatchObject({ status: 'archived', storage: { archive: defaultArchive } });
    expect(failed?.storage?.volumes).toBeUndefined();
    expect(failed?.operation).toBeUndefined();

    await resetCase();
    await create('stopped', { storage: archivedStorage });
    mocks.checkVolumeExists.mockRejectedValueOnce(
      new VolumeManagerError('volume-manager inspect error: 503 unavailable', { statusCode: 503 })
    );
    await expect(ensureSandboxRuntime({ query })).rejects.toBeInstanceOf(VolumeManagerError);
    expect(mocks.ensureVolume).not.toHaveBeenCalled();
    expect(mocks.volume).not.toHaveBeenCalled();
    expect(mocks.downloadArchiveStream).not.toHaveBeenCalled();
    expect(await read()).toMatchObject({ status: 'stopped', storage: archivedStorage });
  });

  it('enforces synced versionId for generic skillEdit clients across activation, recovery, and PVC loss while preserving warm drafts', async () => {
    const skillMeta = {
      sourceType: ChatSourceTypeEnum.skillEdit,
      userId: ChatSourceTypeEnum.skillEdit
    };
    const skillQuery = { ...query, ...skillMeta };
    const unsyncedErr = new UserError(SkillErrEnum.editSandboxNotRunning);

    // 1. running/v2 + non-empty S3 archive + container & PVC 404 -> unified S3 recovery preserves versionId and restores draft directly
    await create('running', {
      ...skillMeta,
      instanceId: 'dead-v2',
      versionId: 'v2',
      storage: archivedStorage
    });
    mocks.checkVolumeExists.mockResolvedValueOnce(false);
    const restoredClient = await getSandboxClient(skillQuery);
    expect(restoredClient.opensandbox.id).toBe('remote-1');
    expect(mocks.downloadArchiveStream).toHaveBeenCalledTimes(1);
    expect(mocks.ensureVolume).not.toHaveBeenCalled();
    const restoredDoc = await read();
    expect(restoredDoc).toMatchObject({ status: 'running', versionId: 'v2' });
    expect(restoredDoc?.storage?.volumes?.[0].claimName).toMatch(freshClaimRe);

    const assertZeroClearedAndResynced = async () => {
      expect(await read()).toMatchObject({ status: 'archived', versionId: '' });
      await expect(getSandboxClient(skillQuery)).rejects.toThrow(unsyncedErr);
      expect(
        (await getSandboxClient(skillQuery, { allowUnsyncedSkillEdit: true })).opensandbox.id
      ).toBe('remote-1');
      expect(await read()).toMatchObject({ status: 'running', versionId: '' });
    };

    // 1b. running/v2 + empty S3 archive (sizeBytes === 0) + container & PVC 404 -> clears versionId & blocks generic client until init
    await resetCase(false);
    await create('running', {
      ...skillMeta,
      instanceId: 'dead-zero',
      versionId: 'v2',
      storage: { ...storage, archive: { ...defaultArchive, sizeBytes: 0 } }
    });
    mocks.checkVolumeExists.mockResolvedValueOnce(false);
    await expect(getSandboxClient(skillQuery)).rejects.toThrow(unsyncedErr);
    expect(mocks.downloadArchiveStream).not.toHaveBeenCalled();
    await assertZeroClearedAndResynced();

    // 1c. clean stopped/v2 + empty S3 archive (sizeBytes === 0) fast-path cold archive -> clears versionId so generic client rejects and init re-deploys
    await resetCase(true);
    await create('stopped', {
      ...skillMeta,
      versionId: 'v2',
      lastActiveAt: new Date(0),
      storage: {
        ...storage,
        archive: { ...defaultArchive, sizeBytes: 0 },
        backupState: { lastSnapshotAt: new Date(0), cleanStoppedAt: new Date(1000) }
      }
    });
    await expect(
      archiveSandboxResourceWithinLease({
        resource: (await read())!,
        lease: { signal: new AbortController().signal, assertValid: () => undefined }
      })
    ).resolves.toMatchObject({ status: 'success' });
    await assertZeroClearedAndResynced();

    // 2. Unarchived running/v2 + container & PVC 404 -> generic client rejects without creating empty PVC; init recreates empty PVC clearing versionId
    await resetCase(false);
    await create('running', { ...skillMeta, instanceId: 'dead-unarchived', versionId: 'v2' });
    mocks.checkVolumeExists.mockResolvedValueOnce(false).mockResolvedValueOnce(false);
    await expect(getSandboxClient(skillQuery)).rejects.toThrow(unsyncedErr);
    expect(mocks.ensureVolume).not.toHaveBeenCalled();
    expect(await read()).toMatchObject({ status: 'stopped', versionId: 'v2' });

    await getSandboxClient(skillQuery, { allowUnsyncedSkillEdit: true });
    expect(mocks.ensureVolume).toHaveBeenCalledTimes(1);
    expect(await read()).toMatchObject({ status: 'running', versionId: '' });

    // 3. Non-existent (!current) or already-unsynced running (versionId: '') -> generic client rejects without creating record, touching active time, or connecting
    await resetCase(true);
    await expect(getSandboxClient(skillQuery)).rejects.toThrow(unsyncedErr);
    expect(await read()).toBeNull();
    await create('running', {
      ...skillMeta,
      instanceId: 'unsynced-1',
      versionId: '',
      lastActiveAt: new Date(0)
    });
    await expect(getSandboxClient(skillQuery)).rejects.toThrow(unsyncedErr);
    expect(mocks.runtimeClient).not.toHaveBeenCalled();
    expect((await read())?.lastActiveAt.getTime()).toBe(0);

    // 4. Warm PVC survives container 404 -> generic client preserves v2 draft; concurrent same-volume versionId clear blocks runWithRecovery write;
    // 5. Mid-flight container+PVC loss rejects runWithRecovery without replaying callback on stale v1
    await resetCase(false);
    await create('running', {
      ...skillMeta,
      instanceId: 'dead-warm',
      versionId: 'v2',
      storage: archivedStorage
    });
    mocks.checkVolumeExists.mockResolvedValueOnce(true);
    const warmClient = await getSandboxClient(skillQuery);
    expect(mocks.ensureVolume).not.toHaveBeenCalled();
    expect(mocks.downloadArchiveStream).not.toHaveBeenCalled();
    expect(await read()).toMatchObject({ status: 'running', versionId: 'v2' });

    await setDocField({ versionId: '' });
    const sameVolWrite = vi.fn(async () => 'written');
    await expect(warmClient.runWithRecovery(sameVolWrite)).rejects.toThrow(unsyncedErr);
    expect(sameVolWrite).not.toHaveBeenCalled();
    await setDocField({ versionId: 'v2' });

    // 5. Mid-flight container+PVC loss with non-empty S3 archive restores draft preserving versionId and replays callback cleanly
    remoteRunning = false;
    mocks.checkVolumeExists.mockResolvedValueOnce(false);
    let attempts = 0;
    const midFlightOp = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) throw new SandboxNotFoundError('container gone mid-flight');
      return 'recovered-ok';
    });
    await expect(
      warmClient.runWithRecovery(midFlightOp, { skipEnsureAvailable: true })
    ).resolves.toBe('recovered-ok');
    expect(midFlightOp).toHaveBeenCalledTimes(2);
    expect(mocks.downloadArchiveStream).toHaveBeenCalledTimes(1);
    expect(await read()).toMatchObject({ status: 'running', versionId: 'v2' });
  });

  it('clears stale cleanStoppedAt and zeroes consecutiveBackupFailures on warm wake-up', async () => {
    const [snap, cleanAt] = [new Date('2026-07-01T00:00:00Z'), new Date('2026-07-01T01:00:00Z')];
    await create('stopped', {
      storage: {
        ...archivedStorage,
        backupState: { lastSnapshotAt: snap, cleanStoppedAt: cleanAt, consecutiveBackupFailures: 5 }
      }
    });
    mocks.checkVolumeExists.mockResolvedValueOnce(true);
    const woken = await ensureSandboxRuntime({ query });
    expect([woken.resource.status, woken.resource.storage?.backupState]).toEqual([
      'running',
      { lastSnapshotAt: snap, consecutiveBackupFailures: 0 }
    ]);
  });
});
