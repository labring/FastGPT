import { Readable } from 'node:stream';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  RedisLeaseAcquireError,
  RedisLeaseLostError,
  RedisLeaseUnavailableError,
  type WithLeaseOptions
} from '@fastgpt/dal/redis/caches/lease';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDefaultInstanceConfig,
  getTestInstanceConfig
} from '@test/utils/instanceConfigSnapshot';

const mocks = vi.hoisted(() => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
  withSweepLease: vi.fn(),
  withSandboxLease: vi.fn(),
  findSandboxInstanceBySandboxId: vi.fn(),
  claimSandboxOperation: vi.fn(),
  advanceSandboxOperation: vi.fn(),
  completeSandboxOperation: vi.fn(),
  markSandboxOperationFailed: vi.fn(),
  touchSandboxOperationHeartbeat: vi.fn(),
  createSandboxResourcesToArchiveCursor: vi.fn(),
  createOpenSandboxResourceClient: vi.fn(),
  createRuntimeOpenSandboxClient: vi.fn(),
  disconnectSandbox: vi.fn(),
  buildVolumeConfig: vi.fn(),
  createSessionVolumeClaimName: vi.fn(),
  getSessionVolumeClaimName: vi.fn(),
  getSessionVolumeConfig: vi.fn(),
  deleteSessionVolume: vi.fn(),
  getEndpoint: vi.fn(),
  uploadArchiveStream: vi.fn(),
  downloadArchiveStream: vi.fn(),
  deleteArchiveObject: vi.fn(),
  deleteSupersededSandboxArchives: vi.fn(),
  getOpenSandboxRuntimeConfig: vi.fn()
}));

vi.mock('@fastgpt/service/common/logger', () => ({
  getLogger: () => mocks.logger,
  LogCategories: { MODULE: { AI: { SANDBOX: 'sandbox' } } }
}));

vi.mock('@fastgpt/dal/redis/caches', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/redis/caches')>();
  return {
    ...actual,
    LeaseCache: class MockLeaseCache {
      withLease = mocks.withSweepLease;
    }
  };
});

vi.mock('@fastgpt/service/core/ai/sandbox/application/lease', () => ({
  withSandboxLease: mocks.withSandboxLease
}));

vi.mock('@fastgpt/service/core/ai/sandbox/infrastructure/instance/repository', () => ({
  advanceSandboxOperation: mocks.advanceSandboxOperation,
  claimSandboxOperation: mocks.claimSandboxOperation,
  completeSandboxOperation: mocks.completeSandboxOperation,
  createSandboxResourcesToArchiveCursor: mocks.createSandboxResourcesToArchiveCursor,
  findSandboxInstanceBySandboxId: mocks.findSandboxInstanceBySandboxId,
  markSandboxOperationFailed: mocks.markSandboxOperationFailed,
  touchSandboxOperationHeartbeat: mocks.touchSandboxOperationHeartbeat
}));

vi.mock('@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/opensandbox', () => ({
  createOpenSandboxResourceClient: mocks.createOpenSandboxResourceClient,
  createRuntimeOpenSandboxClient: mocks.createRuntimeOpenSandboxClient,
  disconnectSandbox: mocks.disconnectSandbox
}));

vi.mock('@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/runtimeProfile', () => ({
  getSandboxStaticRuntimePaths: () => ({
    workDirectory: '/workspace',
    homeDirectory: '/home/sandbox',
    skillsRootPath: '/workspace/skills',
    builtinSkillsRootPath: '/var/lib/fastgpt-runtime/skills'
  })
}));

vi.mock('@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/config', () => ({
  getOpenSandboxRuntimeConfig: mocks.getOpenSandboxRuntimeConfig
}));

vi.mock('@fastgpt/service/core/ai/sandbox/infrastructure/volume/service', () => ({
  buildVolumeConfig: mocks.buildVolumeConfig,
  createSessionVolumeClaimName: mocks.createSessionVolumeClaimName,
  deleteSessionVolume: mocks.deleteSessionVolume,
  getSessionVolumeClaimName: mocks.getSessionVolumeClaimName,
  getSessionVolumeConfig: mocks.getSessionVolumeConfig
}));

vi.mock('@fastgpt/service/common/s3/sources/sandbox', () => ({
  buildSandboxArchiveObjectKey: (sandboxId: string, generation: string) =>
    `sandbox/${sandboxId}/${generation}.tar.zst`,
  getS3SandboxSource: () => ({
    uploadArchiveStream: mocks.uploadArchiveStream,
    downloadArchiveStream: mocks.downloadArchiveStream,
    deleteArchiveObject: mocks.deleteArchiveObject,
    deleteSupersededSandboxArchives: mocks.deleteSupersededSandboxArchives
  })
}));

import {
  archiveInactiveSandboxes,
  archiveSandboxResource,
  restoreArchivedSandboxWithinLease
} from '@fastgpt/service/core/ai/sandbox/application/archive';
import { invalidateIdeAgentPasswordCache } from '@fastgpt/service/core/ai/sandbox/application/ideAgent';
import * as pvcResizeService from '@fastgpt/service/core/ai/sandbox/application/pvcResize/service';

const createVolumeConfig = (claimName: string) => ({
  volumes: [
    {
      name: 'workspace',
      pvc: {
        claimName,
        createIfNotExists: false,
        deleteOnSandboxTermination: false
      },
      mountPath: '/home/sandbox',
      readOnly: false
    }
  ],
  storage: {
    volumes: [{ name: 'workspace', claimName, mountPath: '/home/sandbox' }],
    mountPath: '/home/sandbox'
  }
});

const defaultArchive = {
  objectKey: 'sandbox/sandbox-1/prevgen.tar.zst',
  generation: 'prevgen',
  format: 'tar.zst' as const,
  sizeBytes: 128,
  archivedAt: new Date('2026-07-01T00:00:00.000Z')
};

const createResource = (status = 'stopped', overrides: Record<string, unknown> = {}) =>
  ({
    provider: 'opensandbox',
    sandboxId: 'sandbox-1',
    sourceType: ChatSourceTypeEnum.app,
    sourceId: 'app-1',
    userId: 'user-1',
    teamId: 'team-1',
    status,
    lastActiveAt: new Date('2026-07-01T00:00:00.000Z'),
    storage: {
      volumes: [
        {
          name: 'workspace',
          claimName: 'fastgpt-session-sandbox-1-old',
          mountPath: '/home/sandbox'
        }
      ],
      mountPath: '/home/sandbox'
    },
    ...overrides
  }) as any;

const createClaimed = (status: 'archiving' | 'restoring', extraStorage?: Record<string, unknown>) =>
  createResource(status, {
    ...(extraStorage ? { storage: extraStorage } : {}),
    operation: {
      id: `${status}-operation`,
      type: status === 'archiving' ? 'archive' : 'restore',
      phase: 'claimed',
      startedAt: new Date(),
      heartbeatAt: new Date()
    }
  });

const createRuntimeSandbox = (workspaceClaimName?: string) => ({
  id: 'remote-sandbox-1',
  provider: 'opensandbox',
  workspaceClaimName,
  ensureRunning: vi.fn(async () => undefined),
  getEndpoint: mocks.getEndpoint,
  readFiles: vi.fn(async () => [
    {
      path: '/var/lib/fastgpt-runtime/.fastgpt-ide-agent-password',
      content: Uint8Array.from(Buffer.from('ide-agent-secret\n')),
      error: null
    }
  ]),
  stop: vi.fn(async () => undefined),
  delete: vi.fn(async () => undefined),
  close: vi.fn(async () => undefined)
});

const originalFetch = globalThis.fetch;
let fetchSpy: ReturnType<typeof vi.spyOn>;

const drainWebStream = async (body: RequestInit['body']) => {
  if (!body || typeof (body as ReadableStream<Uint8Array>).getReader !== 'function') {
    return Buffer.alloc(0);
  }
  const reader = (body as ReadableStream<Uint8Array>).getReader();
  const chunks: Buffer[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
};

const lease = { signal: new AbortController().signal, assertValid: vi.fn() };
const restoreSandbox = () =>
  restoreArchivedSandboxWithinLease({
    resource: createResource('archived', { storage: { archive: defaultArchive } }),
    lease
  });

describe('sandbox archive lifecycle', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    global.systemInstanceConfig = createDefaultInstanceConfig();
    invalidateIdeAgentPasswordCache();
    lease.assertValid.mockReset();
    const heldSweepKeys = new Set<string>();
    mocks.withSweepLease.mockImplementation(
      async ({ key, label, fn }: WithLeaseOptions<unknown>) => {
        if (heldSweepKeys.has(key)) {
          throw new RedisLeaseUnavailableError({ key, label });
        }
        heldSweepKeys.add(key);
        try {
          return await fn({ signal: new AbortController().signal, assertValid: vi.fn() });
        } finally {
          heldSweepKeys.delete(key);
        }
      }
    );
    mocks.withSandboxLease.mockImplementation(async ({ fn }: any) => fn(lease));
    mocks.getOpenSandboxRuntimeConfig.mockReturnValue({
      image: 'fastgpt/sandbox:v2'
    });
    mocks.getSessionVolumeConfig.mockImplementation(async (claimName: string) =>
      createVolumeConfig(claimName)
    );
    mocks.getEndpoint.mockResolvedValue({
      host: 'sandbox.internal',
      port: 1319,
      protocol: 'http' as const,
      url: 'http://sandbox.internal:1319',
      headers: { 'x-opensandbox-token': 'dp-token' }
    });
    mocks.createRuntimeOpenSandboxClient.mockImplementation((props?: any) => {
      const claimName = props?.volumes?.find((v: any) => v.name === 'workspace')?.pvc?.claimName;
      return createRuntimeSandbox(claimName);
    });
    mocks.createOpenSandboxResourceClient.mockImplementation(() => ({
      delete: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined)
    }));
    mocks.disconnectSandbox.mockResolvedValue(undefined);
    mocks.buildVolumeConfig.mockImplementation(createVolumeConfig);
    mocks.createSessionVolumeClaimName.mockReturnValue('fastgpt-session-sandbox-1-new');
    mocks.getSessionVolumeClaimName.mockImplementation(
      (storage: any) =>
        storage?.volumes?.find((volume: any) => volume.name === 'workspace')?.claimName
    );
    mocks.deleteSessionVolume.mockResolvedValue(undefined);
    mocks.uploadArchiveStream.mockImplementation(async ({ body }: { body: Readable }) => {
      const chunks: Buffer[] = [];
      for await (const chunk of body) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      return { sizeBytes: Buffer.concat(chunks).length };
    });
    mocks.downloadArchiveStream.mockImplementation(async () =>
      Readable.from([Buffer.from('compressed-archive')])
    );
    mocks.deleteArchiveObject.mockResolvedValue(undefined);
    mocks.deleteSupersededSandboxArchives.mockResolvedValue(undefined);
    mocks.markSandboxOperationFailed.mockResolvedValue(undefined);
    mocks.advanceSandboxOperation.mockImplementation(async ({ resource, phase, set }) => ({
      ...resource,
      ...set,
      operation: { ...resource.operation, phase }
    }));
    mocks.completeSandboxOperation.mockResolvedValue(
      createResource('archived', { storage: { archive: defaultArchive } })
    );
    mocks.findSandboxInstanceBySandboxId.mockResolvedValue(createResource());
    mocks.claimSandboxOperation.mockImplementation(async ({ resource, status }: any) =>
      createClaimed(status, resource?.storage)
    );

    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('http://sandbox.internal:1319/archive/pack')) {
        return new Response(
          Readable.toWeb(Readable.from([Buffer.from('zstd-archive-bytes')])) as BodyInit,
          { status: 200, headers: { 'content-type': 'application/zstd' } }
        );
      }
      if (url.startsWith('http://sandbox.internal:1319/archive/extract')) {
        await drainWebStream(init?.body);
        return new Response(null, { status: 204 });
      }
      return originalFetch(input, init);
    });
  });

  it('streams tar.zst archive over IDE agent HTTP and publishes archived', async () => {
    const runtimeSandbox = createRuntimeSandbox();
    mocks.createRuntimeOpenSandboxClient.mockReturnValueOnce(runtimeSandbox);

    const result = await archiveSandboxResource(
      createResource(),
      new Date('2026-07-10T00:00:00.000Z')
    );

    expect(result).toMatchObject({ status: 'success' });
    expect(mocks.getEndpoint).toHaveBeenCalledWith(1319);
    expect(fetchSpy).toHaveBeenCalledWith(
      'http://sandbox.internal:1319/archive/pack',
      expect.objectContaining({
        method: 'POST',
        headers: {
          'x-opensandbox-token': 'dp-token',
          'x-fastgpt-agent-token': 'ide-agent-secret',
          'Content-Type': 'application/json'
        }
      })
    );
    const packBody = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body));
    expect(packBody.targetDir).toBeUndefined();
    expect(packBody.excludePatterns).toEqual([]);
    expect(mocks.claimSandboxOperation).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'archiving', type: 'archive', matchLastActiveAt: true })
    );
    expect(mocks.uploadArchiveStream).toHaveBeenCalledWith(
      expect.objectContaining({
        key: expect.stringMatching(/^sandbox\/sandbox-1\/[a-f0-9]+\.tar\.zst$/),
        body: expect.any(Readable)
      })
    );
    expect(mocks.advanceSandboxOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: 'archiveUploaded',
        set: expect.objectContaining({
          instanceId: 'remote-sandbox-1',
          storage: expect.objectContaining({
            archive: expect.objectContaining({
              format: 'tar.zst',
              sizeBytes: Buffer.byteLength('zstd-archive-bytes')
            })
          })
        })
      })
    );
    expect(runtimeSandbox.delete).toHaveBeenCalledTimes(1);
    expect(mocks.advanceSandboxOperation.mock.calls.map((call) => call[0].phase)).toEqual([
      'archiveUploaded',
      'providerDeleted',
      'volumeDeleted'
    ]);
    expect(mocks.deleteSessionVolume).toHaveBeenCalledWith('fastgpt-session-sandbox-1-old');
    expect(mocks.completeSandboxOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        operationId: 'archiving-operation',
        fromStatus: 'archiving',
        status: 'archived',
        unset: ['instanceId']
      })
    );
  });

  it('archives empty workspace with sizeBytes 0 when IDE agent returns 204', async () => {
    fetchSpy.mockImplementationOnce(async () => new Response(null, { status: 204 }));

    const result = await archiveSandboxResource(
      createResource(),
      new Date('2026-07-10T00:00:00.000Z')
    );

    expect(result).toMatchObject({ status: 'success' });
    expect(mocks.uploadArchiveStream).not.toHaveBeenCalled();
    expect(mocks.advanceSandboxOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: 'archiveUploaded',
        set: expect.objectContaining({
          storage: expect.objectContaining({
            archive: expect.objectContaining({
              format: 'tar.zst',
              sizeBytes: 0
            })
          })
        })
      })
    );
  });

  it('rejects empty 200 archive streams, cleans up uploaded object, and preserves source PVC', async () => {
    fetchSpy.mockImplementationOnce(
      async () =>
        new Response(Readable.toWeb(Readable.from([])) as BodyInit, {
          status: 200
        })
    );
    mocks.uploadArchiveStream.mockResolvedValueOnce({ sizeBytes: 0 });

    const result = await archiveSandboxResource(
      createResource(),
      new Date('2026-07-10T00:00:00.000Z')
    );

    expect(result).toMatchObject({ status: 'failed' });
    expect(mocks.deleteArchiveObject).toHaveBeenCalledTimes(1);
    expect(mocks.deleteSessionVolume).not.toHaveBeenCalled();
    expect(mocks.advanceSandboxOperation).not.toHaveBeenCalledWith(
      expect.objectContaining({ phase: 'archiveUploaded' })
    );
  });

  it('retries transient 503 responses from IDE agent port 1319 before streaming archive', async () => {
    fetchSpy
      .mockImplementationOnce(async () => new Response('warming up', { status: 503 }))
      .mockImplementationOnce(
        async () =>
          new Response(
            Readable.toWeb(Readable.from([Buffer.from('zstd-after-retry')])) as BodyInit,
            { status: 200 }
          )
      );

    const result = await archiveSandboxResource(
      createResource(),
      new Date('2026-07-10T00:00:00.000Z')
    );

    expect(result).toMatchObject({ status: 'success' });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(mocks.advanceSandboxOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: 'archiveUploaded',
        set: expect.objectContaining({
          storage: expect.objectContaining({
            archive: expect.objectContaining({
              sizeBytes: Buffer.byteLength('zstd-after-retry')
            })
          })
        })
      })
    );
  });

  it('archives every inactive candidate and closes the cursor', async () => {
    const close = vi.fn(async () => undefined);
    mocks.createSandboxResourcesToArchiveCursor.mockReturnValueOnce({
      async *[Symbol.asyncIterator]() {
        yield createResource();
        yield createResource('stopped', { sandboxId: 'sandbox-2' });
      },
      close
    });
    mocks.withSandboxLease.mockResolvedValue({ status: 'success' });

    await archiveInactiveSandboxes(new Date('2026-07-10T00:00:00.000Z'));

    expect(mocks.withSweepLease).toHaveBeenCalledWith(
      expect.objectContaining({
        key: 'agent-sandbox:archive-sweep',
        label: 'archive-inactive-sandboxes',
        ttlMs: 30_000,
        renewIntervalMs: 5_000,
        fn: expect.any(Function)
      })
    );
    expect(mocks.createSandboxResourcesToArchiveCursor).toHaveBeenCalledWith(
      new Date('2026-07-03T00:00:00.000Z')
    );
    expect(mocks.withSandboxLease).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(1);

    getTestInstanceConfig().subservice.agentSandbox.common.archiveInactiveDays = 3;
    mocks.createSandboxResourcesToArchiveCursor.mockReturnValueOnce({
      async *[Symbol.asyncIterator]() {},
      close
    });
    await archiveInactiveSandboxes(new Date('2026-07-10T00:00:00.000Z'));
    expect(mocks.createSandboxResourcesToArchiveCursor).toHaveBeenLastCalledWith(
      new Date('2026-07-07T00:00:00.000Z')
    );
  });

  it('skips overlapping archive sweep while a previous run is active and keeps concurrency bounded to 2', async () => {
    const close = vi.fn(async () => undefined);
    const candidates = Array.from({ length: 4 }, (_, index) =>
      createResource('stopped', { sandboxId: `sandbox-${index + 1}` })
    );
    mocks.createSandboxResourcesToArchiveCursor
      .mockReturnValueOnce({
        async *[Symbol.asyncIterator]() {
          for (const candidate of candidates) yield candidate;
        },
        close
      })
      .mockReturnValueOnce({
        async *[Symbol.asyncIterator]() {},
        close
      });

    let activeCount = 0;
    let maxConcurrency = 0;
    let notifyFirstBatchFull!: () => void;
    const firstBatchFull = new Promise<void>((resolve) => {
      notifyFirstBatchFull = resolve;
    });
    let releaseFirstBatch!: () => void;
    const firstBatchGate = new Promise<void>((resolve) => {
      releaseFirstBatch = resolve;
    });

    mocks.withSandboxLease.mockImplementation(async ({ sandboxId }: { sandboxId: string }) => {
      activeCount += 1;
      maxConcurrency = Math.max(maxConcurrency, activeCount);
      if (activeCount === 2) notifyFirstBatchFull();
      if (sandboxId === 'sandbox-1' || sandboxId === 'sandbox-2') await firstBatchGate;
      activeCount -= 1;
      return { status: 'success' };
    });

    const firstRun = archiveInactiveSandboxes(new Date('2026-07-10T00:00:00.000Z'));
    await firstBatchFull;

    // 模拟上一轮跨整点未结束时下一整点触发归档：应直接跳过，不叠加并发。
    await expect(
      archiveInactiveSandboxes(new Date('2026-07-10T01:00:00.000Z'))
    ).resolves.toBeUndefined();
    expect(mocks.createSandboxResourcesToArchiveCursor).toHaveBeenCalledTimes(1);
    expect(maxConcurrency).toBe(2);

    releaseFirstBatch();
    await firstRun;
    expect(mocks.withSandboxLease).toHaveBeenCalledTimes(4);
    expect(maxConcurrency).toBe(2);

    // 租约释放后下一整点应恢复正常扫描。
    await archiveInactiveSandboxes(new Date('2026-07-10T02:00:00.000Z'));
    expect(mocks.createSandboxResourcesToArchiveCursor).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(2);
  });

  it('halts sweep dispatch via assertValid before signal aborts and propagates lease failures', async () => {
    const close = vi.fn(async () => undefined);
    const candidates = Array.from({ length: 4 }, (_, index) =>
      createResource('stopped', { sandboxId: `sandbox-${index + 1}` })
    );
    mocks.createSandboxResourcesToArchiveCursor.mockReturnValueOnce({
      async *[Symbol.asyncIterator]() {
        for (const candidate of candidates) yield candidate;
      },
      close
    });

    const signal = new AbortController().signal;
    let lostError: RedisLeaseLostError | undefined;
    mocks.withSweepLease.mockImplementationOnce(async ({ fn }: WithLeaseOptions<unknown>) => {
      const assertValid = () => {
        if (lostError) throw lostError;
      };
      await fn({ signal, assertValid });
      assertValid();
    });

    mocks.withSandboxLease.mockImplementation(async ({ sandboxId }: { sandboxId: string }) => {
      await Promise.resolve();
      // 仅置失租而不触发 signal.abort，模拟 I/O 先于到期定时器恢复的竞态。
      if (sandboxId === 'sandbox-1') {
        lostError = new RedisLeaseLostError({
          key: 'lock:agent-sandbox:archive-sweep',
          label: 'archive-inactive-sandboxes'
        });
      }
      return { status: 'success' };
    });

    await expect(
      archiveInactiveSandboxes(new Date('2026-07-10T00:00:00.000Z'))
    ).rejects.toBeInstanceOf(RedisLeaseLostError);
    expect(signal.aborted).toBe(false);
    expect(mocks.withSandboxLease).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(1);

    mocks.withSweepLease.mockRejectedValueOnce(
      new RedisLeaseAcquireError({
        key: 'lock:agent-sandbox:archive-sweep',
        label: 'archive-inactive-sandboxes',
        cause: new Error('redis unavailable')
      })
    );
    await expect(
      archiveInactiveSandboxes(new Date('2026-07-10T01:00:00.000Z'))
    ).rejects.toBeInstanceOf(RedisLeaseAcquireError);
    expect(mocks.createSandboxResourcesToArchiveCursor).toHaveBeenCalledTimes(1);
  });

  it('rechecks inactivity under the lease before claiming', async () => {
    mocks.findSandboxInstanceBySandboxId.mockResolvedValueOnce(
      createResource('running', { lastActiveAt: new Date('2026-07-11T00:00:00.000Z') })
    );

    await expect(
      archiveSandboxResource(createResource(), new Date('2026-07-10T00:00:00.000Z'))
    ).resolves.toMatchObject({ status: 'skipped' });
    expect(mocks.claimSandboxOperation).not.toHaveBeenCalled();
    expect(mocks.createRuntimeOpenSandboxClient).not.toHaveBeenCalled();
  });

  it('keeps archiving with an operation error when upload fails', async () => {
    mocks.uploadArchiveStream.mockRejectedValueOnce(new Error('upload failed'));

    const result = await archiveSandboxResource(
      createResource(),
      new Date('2026-07-10T00:00:00.000Z')
    );

    expect(result).toEqual({ status: 'failed', error: 'upload failed' });
    expect(mocks.createOpenSandboxResourceClient).not.toHaveBeenCalled();
    expect(mocks.completeSandboxOperation).not.toHaveBeenCalled();
    expect(mocks.markSandboxOperationFailed).toHaveBeenCalledWith(
      expect.objectContaining({
        operationId: 'archiving-operation',
        status: 'archiving',
        error: 'upload failed'
      })
    );
  });

  it('resumes providerDeleted archive phase by completing volume deletion', async () => {
    const providerDeleted = createResource('archiving', {
      storage: {
        ...createResource().storage,
        archive: defaultArchive
      },
      operation: {
        id: 'old-archive',
        type: 'archive',
        phase: 'providerDeleted',
        startedAt: new Date(0),
        heartbeatAt: new Date(0)
      }
    });
    const reclaimed = {
      ...providerDeleted,
      operation: { ...providerDeleted.operation, id: 'resumed-archive' }
    };
    mocks.findSandboxInstanceBySandboxId.mockResolvedValueOnce(providerDeleted);
    mocks.claimSandboxOperation.mockResolvedValueOnce(reclaimed);

    await expect(archiveSandboxResource(providerDeleted)).resolves.toMatchObject({
      status: 'success'
    });

    expect(mocks.createRuntimeOpenSandboxClient).not.toHaveBeenCalled();
    expect(mocks.uploadArchiveStream).not.toHaveBeenCalled();
    expect(mocks.createOpenSandboxResourceClient).not.toHaveBeenCalled();
    expect(mocks.deleteSessionVolume).toHaveBeenCalledWith('fastgpt-session-sandbox-1-old');
    expect(mocks.advanceSandboxOperation).toHaveBeenCalledWith(
      expect.objectContaining({ operationId: 'resumed-archive', phase: 'volumeDeleted' })
    );
    expect(mocks.completeSandboxOperation).toHaveBeenCalledWith(
      expect.objectContaining({ operationId: 'resumed-archive', status: 'archived' })
    );
  });

  it('streams archive directly to IDE agent POST /archive/extract into new generation PVC before publishing restoring -> running', async () => {
    const archived = createResource('archived', { storage: { archive: defaultArchive } });
    const restoreSandboxClient = createRuntimeSandbox();
    mocks.createRuntimeOpenSandboxClient.mockReturnValueOnce(restoreSandboxClient);
    mocks.findSandboxInstanceBySandboxId.mockResolvedValue(archived);
    mocks.completeSandboxOperation.mockResolvedValueOnce(createResource('running'));

    await expect(restoreSandbox()).resolves.toMatchObject({ status: 'running' });

    expect(mocks.getSessionVolumeConfig).toHaveBeenCalledWith('fastgpt-session-sandbox-1-new', {
      storageSize: '1Gi'
    });
    expect(mocks.createRuntimeOpenSandboxClient).toHaveBeenCalledWith(
      expect.objectContaining({
        sandboxId: 'sandbox-1',
        volumes: expect.arrayContaining([
          expect.objectContaining({
            pvc: expect.objectContaining({ claimName: 'fastgpt-session-sandbox-1-new' })
          })
        ])
      })
    );
    expect(mocks.advanceSandboxOperation).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        operationId: 'restoring-operation',
        phase: 'volumeAssigned',
        set: expect.objectContaining({
          storage: expect.objectContaining({
            archive: defaultArchive,
            volumes: [expect.objectContaining({ claimName: 'fastgpt-session-sandbox-1-new' })]
          })
        })
      })
    );
    expect(mocks.getEndpoint).toHaveBeenCalledWith(1319);
    expect(mocks.downloadArchiveStream).toHaveBeenCalledWith({
      key: defaultArchive.objectKey,
      sandboxId: 'sandbox-1',
      signal: lease.signal
    });
    expect(fetchSpy).toHaveBeenCalledWith(
      'http://sandbox.internal:1319/archive/extract',
      expect.objectContaining({
        method: 'POST',
        headers: {
          'x-opensandbox-token': 'dp-token',
          'x-fastgpt-agent-token': 'ide-agent-secret',
          'Content-Type': 'application/zstd'
        },
        duplex: 'half'
      })
    );
    expect(mocks.deleteSessionVolume).not.toHaveBeenCalled();
  });

  it('does not stop restored compute or mark retryable failure after losing its lease', async () => {
    const sandbox = createRuntimeSandbox();
    mocks.createRuntimeOpenSandboxClient.mockReturnValueOnce(sandbox);
    mocks.findSandboxInstanceBySandboxId.mockResolvedValue(
      createResource('archived', { storage: { archive: defaultArchive } })
    );
    mocks.downloadArchiveStream.mockImplementationOnce(async () => {
      lease.assertValid.mockImplementation(() => {
        throw new Error('lease lost');
      });
      throw new Error('download interrupted');
    });

    await expect(restoreSandbox()).rejects.toThrow('lease lost');

    expect(sandbox.stop).not.toHaveBeenCalled();
    expect(mocks.markSandboxOperationFailed).not.toHaveBeenCalled();
    expect(mocks.disconnectSandbox).toHaveBeenCalledWith(sandbox);
  });

  it('restores an empty tar.zst archive (sizeBytes === 0) without calling the IDE agent', async () => {
    const emptyArchive = { ...defaultArchive, sizeBytes: 0 };
    const emptyResource = createResource('archived', { storage: { archive: emptyArchive } });
    mocks.findSandboxInstanceBySandboxId.mockResolvedValue(emptyResource);
    mocks.completeSandboxOperation.mockResolvedValueOnce(createResource('running'));

    await expect(
      restoreArchivedSandboxWithinLease({
        resource: emptyResource as any,
        lease: lease as any
      })
    ).resolves.toMatchObject({ status: 'running' });

    expect(mocks.downloadArchiveStream).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mocks.deleteSessionVolume).not.toHaveBeenCalled();
  });

  it('refreshes cached IDE agent password and retries once on 401 for POST /archive/extract', async () => {
    const restoreSandboxClient = createRuntimeSandbox();
    restoreSandboxClient.readFiles
      .mockResolvedValueOnce([
        {
          path: '/var/lib/fastgpt-runtime/.fastgpt-ide-agent-password',
          content: Uint8Array.from(Buffer.from('stale-secret')),
          error: null
        }
      ])
      .mockResolvedValueOnce([
        {
          path: '/var/lib/fastgpt-runtime/.fastgpt-ide-agent-password',
          content: Uint8Array.from(Buffer.from('fresh-secret\n')),
          error: null
        }
      ]);
    mocks.createRuntimeOpenSandboxClient.mockReturnValueOnce(restoreSandboxClient);
    mocks.findSandboxInstanceBySandboxId.mockResolvedValue(
      createResource('archived', { storage: { archive: defaultArchive } })
    );
    mocks.completeSandboxOperation.mockResolvedValueOnce(createResource('running'));

    fetchSpy
      .mockImplementationOnce(async (_url, init) => {
        await drainWebStream(init?.body);
        return new Response('Unauthorized', { status: 401 });
      })
      .mockImplementationOnce(async (_url, init) => {
        await drainWebStream(init?.body);
        return new Response(null, { status: 204 });
      });

    await expect(restoreSandbox()).resolves.toMatchObject({ status: 'running' });

    expect(restoreSandboxClient.readFiles).toHaveBeenCalledTimes(2);
    expect(mocks.downloadArchiveStream).toHaveBeenCalledTimes(2);
    expect(fetchSpy).toHaveBeenNthCalledWith(
      1,
      'http://sandbox.internal:1319/archive/extract',
      expect.objectContaining({
        headers: expect.objectContaining({
          'x-fastgpt-agent-token': 'stale-secret'
        })
      })
    );
    expect(fetchSpy).toHaveBeenNthCalledWith(
      2,
      'http://sandbox.internal:1319/archive/extract',
      expect.objectContaining({
        headers: expect.objectContaining({
          'x-fastgpt-agent-token': 'fresh-secret'
        })
      })
    );
  });

  it('propagates openBody (S3 downloadArchiveStream) failures immediately without IDE Agent readiness retries', async () => {
    mocks.findSandboxInstanceBySandboxId.mockResolvedValue(
      createResource('archived', { storage: { archive: defaultArchive } })
    );
    mocks.downloadArchiveStream.mockRejectedValueOnce(
      new Error('injected archive download timeout')
    );

    await expect(restoreSandbox()).rejects.toThrow('injected archive download timeout');

    expect(mocks.downloadArchiveStream).toHaveBeenCalledTimes(1);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('awaits superseded archive cleanup inside archiveSandboxWithinLease with lease.signal', async () => {
    let cleanupFinished = false;
    mocks.deleteSupersededSandboxArchives.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      cleanupFinished = true;
    });

    const result = await archiveSandboxResource(
      createResource(),
      new Date('2026-07-10T00:00:00.000Z')
    );

    expect(result).toMatchObject({ status: 'success' });
    expect(cleanupFinished).toBe(true);
    expect(mocks.deleteSupersededSandboxArchives).toHaveBeenCalledWith({
      sandboxId: 'sandbox-1',
      keepObjectKey: defaultArchive.objectKey,
      signal: lease.signal
    });
  });

  it('does not retry deterministic non-transient POST /archive/extract failure and surfaces details', async () => {
    const restoreSandboxClient = createRuntimeSandbox();
    mocks.createRuntimeOpenSandboxClient.mockReturnValueOnce(restoreSandboxClient);
    mocks.findSandboxInstanceBySandboxId.mockResolvedValue(
      createResource('archived', { storage: { archive: defaultArchive } })
    );
    fetchSpy.mockImplementationOnce(async (_url, init) => {
      await drainWebStream(init?.body);
      return new Response('No space left on device (os error 28)', { status: 500 });
    });

    await expect(restoreSandbox()).rejects.toThrow('No space left on device (os error 28)');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('sizes restored PVC from archive sizeBytes (4x * 1.08 + 200MiB) and retries on ENOSPC under K8s dynamic resize', async () => {
    const MIB = 1024 * 1024;
    getTestInstanceConfig().subservice.agentSandbox.opensandbox.runtime = 'kubernetes';
    getTestInstanceConfig().subservice.agentSandbox.opensandbox.enableDynamicPvcResize = true;
    getTestInstanceConfig().subservice.agentSandbox.common.storageSizeGi = 5;

    // 300MiB 压缩包按 4× * 1.08 + 200MiB ≈ 1496MiB -> 2Gi 起卷；解压首次遇 ENOSPC 扩至上限后重试成功
    const sizedArchive = { ...defaultArchive, sizeBytes: 300 * MIB };
    mocks.findSandboxInstanceBySandboxId.mockResolvedValue(
      createResource('archived', { storage: { archive: sizedArchive } })
    );
    mocks.completeSandboxOperation.mockResolvedValueOnce(createResource('running'));
    const retrySpy = vi
      .spyOn(pvcResizeService, 'runWithSandboxPvcMaxCapacityRetry')
      .mockImplementationOnce(async ({ sandbox, signal, assertValid, run }) => {
        try {
          return await run();
        } catch (error) {
          expect(sandbox.workspaceClaimName).toBe('fastgpt-session-sandbox-1-new');
          expect(signal).toBe(lease.signal);
          expect((error as Error).message).toContain('No space left on device');
          assertValid?.();
          return await run();
        }
      });

    let extractAttempts = 0;
    fetchSpy.mockImplementation(async (url, init) => {
      if (String(url).endsWith('/archive/extract')) {
        await drainWebStream(init?.body);
        extractAttempts += 1;
        return extractAttempts === 1
          ? new Response('No space left on device (os error 28)', { status: 500 })
          : new Response(null, { status: 204 });
      }
      return new Response('unexpected', { status: 500 });
    });

    await expect(
      restoreArchivedSandboxWithinLease({
        resource: createResource('archived', { storage: { archive: sizedArchive } }),
        lease
      })
    ).resolves.toMatchObject({ status: 'running' });

    expect(mocks.getSessionVolumeConfig).toHaveBeenCalledWith('fastgpt-session-sandbox-1-new', {
      storageSize: '2Gi'
    });
    expect(retrySpy).toHaveBeenCalledTimes(1);
    expect(extractAttempts).toBe(2);
    expect(mocks.downloadArchiveStream).toHaveBeenCalledTimes(2);
  });
});
