import { Readable } from 'node:stream';
import type {
  SandboxArchiveCandidateDTO,
  SandboxInstanceDTO,
  SandboxInstanceRepository
} from '@fastgpt/dal/db/repos/sandboxInstance/repo.type';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import * as dalTransaction from '@fastgpt/dal/db/transaction';
import { createMockOceanBaseKysely } from '@fastgpt/dal/testing';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { SandboxLifecycleStateError } from '@fastgpt/service/core/ai/sandbox/application/lifecycle/error';
import {
  RedisLeaseAcquireError,
  RedisLeaseLostError,
  RedisLeaseUnavailableError,
  type WithLeaseOptions
} from '@fastgpt/dal/redis/caches/lease';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDefaultInstanceConfig,
  getTestInstanceConfig
} from '@test/utils/instanceConfigSnapshot';

const sandboxRepoOverrides = vi.hoisted(
  (): Partial<
    Pick<
      SandboxInstanceRepository,
      | 'advanceOperation'
      | 'claimOperation'
      | 'completeOperation'
      | 'countArchiveCandidates'
      | 'deleteClaimed'
      | 'findArchiveCandidates'
      | 'findBySandboxId'
      | 'markOperationFailed'
      | 'touchOperationHeartbeat'
    >
  > => ({})
);

const mocks = vi.hoisted(() => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
  withSweepLease: vi.fn(),
  withSandboxLease: vi.fn(),
  saveArchiveRun: vi.fn(),
  getArchiveRun: vi.fn(),
  countSandboxArchiveCandidates: vi.fn<SandboxInstanceRepository['countArchiveCandidates']>(),
  findSandboxInstanceBySandboxId: vi.fn<SandboxInstanceRepository['findBySandboxId']>(),
  claimSandboxOperation: vi.fn<SandboxInstanceRepository['claimOperation']>(),
  advanceSandboxOperation: vi.fn<SandboxInstanceRepository['advanceOperation']>(),
  completeSandboxOperation: vi.fn<SandboxInstanceRepository['completeOperation']>(),
  deleteClaimedSandboxOperation: vi.fn<SandboxInstanceRepository['deleteClaimed']>(),
  markSandboxOperationFailed: vi.fn<SandboxInstanceRepository['markOperationFailed']>(),
  touchSandboxOperationHeartbeat: vi.fn<SandboxInstanceRepository['touchOperationHeartbeat']>(),
  findSandboxArchiveCandidates: vi.fn<SandboxInstanceRepository['findArchiveCandidates']>(),
  createOpenSandboxResourceClient: vi.fn(),
  createRuntimeOpenSandboxClient: vi.fn(),
  disconnectSandbox: vi.fn(),
  buildVolumeConfig: vi.fn(),
  checkSessionVolumeExists: vi.fn(),
  createSessionVolumeClaimName: vi.fn(),
  getSessionVolumeClaimName: vi.fn(),
  getSessionVolumeConfig: vi.fn(),
  deleteSessionVolume: vi.fn(),
  getEndpoint: vi.fn(),
  isObjectExists: vi.fn(),
  uploadArchiveStream: vi.fn(),
  downloadArchiveStream: vi.fn(),
  removeS3TTL: vi.fn(),
  scheduleS3Deletion: vi.fn(),
  getOpenSandboxRuntimeConfig: vi.fn()
}));

vi.mock('@fastgpt/service/common/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/common/logger')>();
  return {
    ...actual,
    getLogger: () => mocks.logger
  };
});

vi.mock('@fastgpt/dal/redis/caches', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/redis/caches')>();
  return {
    ...actual,
    LeaseCache: class MockLeaseCache {
      withLease = mocks.withSweepLease;
    }
  };
});

vi.mock('@fastgpt/dal/redis/caches/sandboxArchiveRun', () => ({
  sandboxArchiveRunCache: {
    save: mocks.saveArchiveRun,
    get: mocks.getArchiveRun
  }
}));

vi.mock('@fastgpt/service/core/ai/sandbox/application/lease', () => ({
  withSandboxLease: mocks.withSandboxLease
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'SandboxInstanceRepository',
    overrides: sandboxRepoOverrides
  });
});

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

vi.mock(
  '@fastgpt/service/core/ai/sandbox/infrastructure/volume/service',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@fastgpt/service/core/ai/sandbox/infrastructure/volume/service')
    >()),
    buildVolumeConfig: mocks.buildVolumeConfig,
    checkSessionVolumeExists: mocks.checkSessionVolumeExists,
    createSessionVolumeClaimName: mocks.createSessionVolumeClaimName,
    deleteSessionVolume: mocks.deleteSessionVolume,
    getSessionVolumeClaimName: mocks.getSessionVolumeClaimName,
    getSessionVolumeConfig: mocks.getSessionVolumeConfig
  })
);

vi.mock('@fastgpt/service/common/s3/sources/sandbox', () => ({
  SANDBOX_ARCHIVE_UPLOAD_TTL_HOURS: 2,
  buildSandboxArchiveObjectKey: (sandboxId: string, generation: string) =>
    `sandbox/${sandboxId}/${generation}.tar.zst`,
  getS3SandboxSource: () => ({
    isObjectExists: mocks.isObjectExists,
    uploadArchiveStream: mocks.uploadArchiveStream,
    downloadArchiveStream: mocks.downloadArchiveStream
  })
}));

vi.mock('@fastgpt/service/common/s3/utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/common/s3/utils')>();
  return {
    ...actual,
    removeS3TTL: mocks.removeS3TTL,
    scheduleS3Deletion: mocks.scheduleS3Deletion
  };
});

import {
  archiveInactiveSandboxes,
  archiveSandboxResource,
  archiveSandboxResourceWithinLease,
  dispatchSandboxArchive,
  parseRestorableSandboxArchive,
  restoreArchivedSandboxWithinLease
} from '@fastgpt/service/core/ai/sandbox/application/archive';
import { invalidateIdeAgentPasswordCache } from '@fastgpt/service/core/ai/sandbox/application/ideAgent';
import * as pvcResizeService from '@fastgpt/service/core/ai/sandbox/application/pvcResize/service';
import { VolumeManagerError } from '@fastgpt/service/core/ai/sandbox/infrastructure/volume/service';
import { SANDBOX_LOG_MESSAGES } from '@fastgpt/service/core/ai/sandbox/observability/events';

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

const toArchiveCandidate = (doc: SandboxInstanceDTO): SandboxArchiveCandidateDTO => ({
  _id: doc._id,
  sandboxId: doc.sandboxId,
  status: doc.status === 'running' ? 'running' : 'stopped',
  lastActiveAt: doc.lastActiveAt
});

const createClaimed = (
  status: 'archiving' | 'restoring' | 'deleting' | 'stopping',
  options?: { extraStorage?: Record<string, unknown>; phase?: string }
) =>
  createResource(status, {
    ...(options?.extraStorage ? { storage: options.extraStorage } : {}),
    operation: {
      id: `${status}-operation`,
      type:
        status === 'archiving'
          ? 'archive'
          : status === 'restoring'
            ? 'restore'
            : status === 'stopping'
              ? 'stop'
              : 'delete',
      phase: options?.phase ?? 'claimed',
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
    resetDalRepoOverrides(sandboxRepoOverrides);
    sandboxRepoOverrides.advanceOperation = mocks.advanceSandboxOperation;
    sandboxRepoOverrides.claimOperation = mocks.claimSandboxOperation;
    sandboxRepoOverrides.completeOperation = mocks.completeSandboxOperation;
    sandboxRepoOverrides.countArchiveCandidates = mocks.countSandboxArchiveCandidates;
    sandboxRepoOverrides.deleteClaimed = mocks.deleteClaimedSandboxOperation;
    sandboxRepoOverrides.findArchiveCandidates = mocks.findSandboxArchiveCandidates;
    sandboxRepoOverrides.findBySandboxId = mocks.findSandboxInstanceBySandboxId;
    sandboxRepoOverrides.markOperationFailed = mocks.markSandboxOperationFailed;
    sandboxRepoOverrides.touchOperationHeartbeat = mocks.touchSandboxOperationHeartbeat;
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
    mocks.saveArchiveRun.mockResolvedValue(undefined);
    mocks.getArchiveRun.mockResolvedValue(null);
    mocks.countSandboxArchiveCandidates.mockResolvedValue(0);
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
    mocks.checkSessionVolumeExists.mockResolvedValue(true);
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
    mocks.isObjectExists.mockResolvedValue(true);
    mocks.removeS3TTL.mockResolvedValue({ deletedCount: 1 });
    mocks.scheduleS3Deletion.mockResolvedValue(undefined);
    mocks.markSandboxOperationFailed.mockResolvedValue(true);
    mocks.advanceSandboxOperation.mockImplementation(async ({ resource, phase, set }) => {
      const base = createClaimed('archiving');
      const currentOp = resource.operation ?? base.operation!;
      return {
        ...base,
        ...resource,
        ...(set?.image !== undefined ? { image: set.image } : {}),
        ...(set?.versionId !== undefined ? { versionId: set.versionId } : {}),
        ...(set?.instanceId !== undefined ? { instanceId: set.instanceId } : {}),
        ...(set?.limit !== undefined ? { limit: set.limit } : {}),
        ...(set?.storage !== undefined
          ? {
              storage: {
                ...base.storage,
                ...resource.storage,
                ...set.storage
              }
            }
          : {}),
        operation: {
          ...currentOp,
          phase
        }
      };
    });
    mocks.completeSandboxOperation.mockImplementation(async ({ resource, status, set, unset }) => ({
      ...createResource(status),
      ...resource,
      status,
      operation: undefined,
      ...(unset?.includes('instanceId') ? { instanceId: undefined } : {}),
      ...(set?.versionId !== undefined ? { versionId: set.versionId } : {}),
      storage: set?.storage
        ? { ...resource.storage, ...set.storage }
        : status === 'archived'
          ? { archive: defaultArchive }
          : resource.storage
    }));
    mocks.deleteClaimedSandboxOperation.mockResolvedValue(1);
    mocks.findSandboxInstanceBySandboxId.mockResolvedValue(createResource());
    mocks.claimSandboxOperation.mockImplementation(
      async ({ resource, status, phase, set }: any) => ({
        ...createClaimed(status, { extraStorage: resource?.storage, phase }),
        ...(resource?.sourceType !== undefined ? { sourceType: resource.sourceType } : {}),
        ...(resource?.versionId !== undefined ? { versionId: resource.versionId } : {}),
        ...(set?.versionId !== undefined ? { versionId: set.versionId } : {})
      })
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

    const result = await archiveSandboxResource(createResource());

    expect(result).toMatchObject({ status: 'success' });
    expect(mocks.checkSessionVolumeExists).toHaveBeenCalledWith('fastgpt-session-sandbox-1-old', {
      signal: lease.signal
    });
    expect(mocks.getSessionVolumeConfig).not.toHaveBeenCalled();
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
      expect.objectContaining({ status: 'archiving', type: 'archive', matchLastActiveAt: false })
    );
    expect(mocks.uploadArchiveStream).toHaveBeenCalledWith(
      expect.objectContaining({
        key: expect.stringMatching(/^sandbox\/sandbox-1\/[a-f0-9]+\.tar\.zst$/),
        body: expect.any(Readable),
        expiredTime: expect.any(Date)
      })
    );
    expect(mocks.removeS3TTL).toHaveBeenCalledWith(
      expect.objectContaining({
        bucketName: 'private',
        key: expect.stringMatching(/^sandbox\/sandbox-1\/[a-f0-9]+\.tar\.zst$/),
        tx: expect.anything()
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
        unset: ['instanceId', 'storage.volumes', 'storage.mountPath']
      })
    );
  });

  it('archives empty workspace with sizeBytes 0 when IDE agent returns 204', async () => {
    fetchSpy.mockImplementationOnce(async () => new Response(null, { status: 204 }));

    const result = await archiveSandboxResource(createResource());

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

  it('aborts archiveUploaded transaction and preserves container/PVC if write-ahead TTL expired before commit (deletedCount === 0)', async () => {
    mocks.removeS3TTL.mockResolvedValueOnce({ deletedCount: 0 });

    const result = await archiveSandboxResource(createResource());

    expect(result).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('write-ahead TTL expired before commit')
    });
    expect(mocks.scheduleS3Deletion).not.toHaveBeenCalled();
    expect(mocks.deleteSessionVolume).not.toHaveBeenCalled();
    expect(mocks.completeSandboxOperation).not.toHaveBeenCalled();
  });

  it('rejects empty 200 archive streams, relies on Write-Ahead TTL without direct S3 delete, and preserves source PVC', async () => {
    fetchSpy.mockImplementationOnce(
      async () =>
        new Response(Readable.toWeb(Readable.from([])) as BodyInit, {
          status: 200
        })
    );
    mocks.uploadArchiveStream.mockResolvedValueOnce({ sizeBytes: 0 });

    const result = await archiveSandboxResource(createResource());

    expect(result).toMatchObject({ status: 'failed' });
    expect(mocks.removeS3TTL).not.toHaveBeenCalled();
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

    const result = await archiveSandboxResource(createResource());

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

  it('archives inactive candidates across >20 keyset pages and respects configured archiveInactiveDays', async () => {
    const firstPage = Array.from({ length: 20 }, (_, index) =>
      createResource('stopped', {
        _id: `id-${index + 1}`,
        sandboxId: `sandbox-${index + 1}`,
        lastActiveAt: new Date(Date.UTC(2026, 5, 1, 0, index))
      })
    );
    const secondPage = Array.from({ length: 5 }, (_, index) =>
      createResource('stopped', {
        _id: `id-${index + 21}`,
        sandboxId: `sandbox-${index + 21}`,
        lastActiveAt: new Date(Date.UTC(2026, 5, 2, 0, index))
      })
    );
    mocks.findSandboxArchiveCandidates
      .mockResolvedValueOnce({
        items: firstPage.map(toArchiveCandidate),
        nextCursor: {
          lastActiveAt: firstPage[19].lastActiveAt,
          id: firstPage[19]._id
        }
      })
      .mockResolvedValueOnce({ items: secondPage.map(toArchiveCandidate) });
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
    expect(mocks.findSandboxArchiveCandidates).toHaveBeenNthCalledWith(1, {
      statuses: ['stopped'],
      inactiveBefore: new Date('2026-07-03T00:00:00.000Z'),
      cursor: undefined,
      limit: 20
    });
    expect(mocks.findSandboxArchiveCandidates).toHaveBeenNthCalledWith(2, {
      statuses: ['stopped'],
      inactiveBefore: new Date('2026-07-03T00:00:00.000Z'),
      cursor: {
        lastActiveAt: firstPage[19].lastActiveAt,
        id: firstPage[19]._id
      },
      limit: 20
    });
    expect(mocks.withSandboxLease).toHaveBeenCalledTimes(25);

    getTestInstanceConfig().subservice.agentSandbox.common.archiveInactiveDays = 3;
    getTestInstanceConfig().subservice.agentSandbox.common.lifecycleConcurrency = 25;
    mocks.findSandboxArchiveCandidates.mockResolvedValueOnce({ items: [] });
    await archiveInactiveSandboxes(new Date('2026-07-10T00:00:00.000Z'));
    expect(mocks.findSandboxArchiveCandidates).toHaveBeenLastCalledWith({
      statuses: ['stopped'],
      inactiveBefore: new Date('2026-07-07T00:00:00.000Z'),
      cursor: undefined,
      limit: 25
    });
  });

  it('skips overlapping archive sweep while a previous run is active and respects configured lifecycleConcurrency', async () => {
    getTestInstanceConfig().subservice.agentSandbox.common.lifecycleConcurrency = 3;
    const candidates = Array.from({ length: 5 }, (_, index) =>
      createResource('stopped', { _id: `id-${index + 1}`, sandboxId: `sandbox-${index + 1}` })
    );
    mocks.findSandboxArchiveCandidates
      .mockResolvedValueOnce({ items: candidates.map(toArchiveCandidate) })
      .mockResolvedValueOnce({ items: [] });

    let activeCount = 0;
    let maxConcurrency = 0;
    let notifyFirstBatchStarted!: () => void;
    const firstBatchStarted = new Promise<void>((resolve) => {
      notifyFirstBatchStarted = resolve;
    });
    let releaseFirstBatch!: () => void;
    const firstBatchGate = new Promise<void>((resolve) => {
      releaseFirstBatch = resolve;
    });

    mocks.withSandboxLease.mockImplementation(async ({ sandboxId }: { sandboxId: string }) => {
      activeCount += 1;
      maxConcurrency = Math.max(maxConcurrency, activeCount);
      if (activeCount === 1) notifyFirstBatchStarted();
      if (sandboxId === 'sandbox-1' || sandboxId === 'sandbox-2' || sandboxId === 'sandbox-3') {
        await firstBatchGate;
      }
      activeCount -= 1;
      return { status: 'success' };
    });

    const firstRun = archiveInactiveSandboxes(new Date('2026-07-10T00:00:00.000Z'));
    try {
      await firstBatchStarted;
      await new Promise<void>((resolve) => setImmediate(resolve));

      // 模拟上一轮跨整点未结束时下一整点触发归档：应直接跳过，不叠加并发。
      await expect(
        archiveInactiveSandboxes(new Date('2026-07-10T01:00:00.000Z'))
      ).resolves.toBeUndefined();
      expect(mocks.findSandboxArchiveCandidates).toHaveBeenCalledTimes(1);
      expect(maxConcurrency).toBe(3);
    } finally {
      releaseFirstBatch();
      await firstRun;
    }
    expect(mocks.withSandboxLease).toHaveBeenCalledTimes(5);
    expect(maxConcurrency).toBe(3);

    // 租约释放后下一整点应恢复正常扫描。
    await archiveInactiveSandboxes(new Date('2026-07-10T02:00:00.000Z'));
    expect(mocks.findSandboxArchiveCandidates).toHaveBeenCalledTimes(2);
  });

  it('halts sweep dispatch via assertValid before signal aborts and propagates lease failures', async () => {
    getTestInstanceConfig().subservice.agentSandbox.common.lifecycleConcurrency = 2;
    const candidates = Array.from({ length: 4 }, (_, index) =>
      createResource('stopped', { _id: `id-${index + 1}`, sandboxId: `sandbox-${index + 1}` })
    );
    mocks.findSandboxArchiveCandidates.mockResolvedValueOnce({
      items: candidates.map(toArchiveCandidate)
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
    expect(mocks.findSandboxArchiveCandidates).toHaveBeenCalledTimes(1);
  });

  it('rechecks expected candidate snapshot (status + lastActiveAt) under the lease before claiming', async () => {
    const snapshot = createResource('stopped', {
      lastActiveAt: new Date('2026-07-01T00:00:00.000Z')
    });

    // Status changed (woken to running) -> skipped without claiming
    await expect(
      archiveSandboxResourceWithinLease({
        resource: createResource('running', { lastActiveAt: snapshot.lastActiveAt }),
        lease: lease as any,
        expected: { status: snapshot.status, lastActiveAt: snapshot.lastActiveAt }
      })
    ).resolves.toMatchObject({ status: 'skipped' });

    // lastActiveAt changed -> skipped without claiming
    await expect(
      archiveSandboxResourceWithinLease({
        resource: createResource('stopped', { lastActiveAt: new Date('2026-07-02T00:00:00.000Z') }),
        lease: lease as any,
        expected: { status: snapshot.status, lastActiveAt: snapshot.lastActiveAt }
      })
    ).resolves.toMatchObject({ status: 'skipped' });

    expect(mocks.claimSandboxOperation).not.toHaveBeenCalled();
    expect(mocks.createRuntimeOpenSandboxClient).not.toHaveBeenCalled();

    // Unchanged snapshot -> claims with matchLastActiveAt: true
    await expect(
      archiveSandboxResourceWithinLease({
        resource: snapshot,
        lease: lease as any,
        expected: { status: snapshot.status, lastActiveAt: snapshot.lastActiveAt }
      })
    ).resolves.toMatchObject({ status: 'success' });
    expect(mocks.claimSandboxOperation).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'archiving', type: 'archive', matchLastActiveAt: true })
    );
  });

  it('keeps archiving with an operation error when upload fails', async () => {
    mocks.uploadArchiveStream.mockRejectedValueOnce(new Error('upload failed'));

    const result = await archiveSandboxResource(createResource());

    expect(result).toEqual({
      status: 'failed',
      error: 'upload failed',
      cause: expect.any(Error)
    });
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

  it('restores historical tar.zst archive missing archivedAt (and optional generation) while rejecting non-restorable archive metadata', async () => {
    const legacyArchiveWithoutTimestamp = {
      objectKey: 'sandbox/archive-v2/sandbox-1/gen-legacy.tar.zst',
      generation: 'gen-legacy',
      format: 'tar.zst' as const,
      sizeBytes: 128
    };
    const resource = createResource('archived', {
      storage: { archive: legacyArchiveWithoutTimestamp }
    });
    mocks.findSandboxInstanceBySandboxId.mockResolvedValue(resource);
    mocks.completeSandboxOperation.mockResolvedValueOnce(createResource('running'));

    await expect(
      restoreArchivedSandboxWithinLease({
        resource,
        lease
      })
    ).resolves.toMatchObject({ status: 'running' });

    expect(mocks.downloadArchiveStream).toHaveBeenCalledWith(
      expect.objectContaining({
        key: legacyArchiveWithoutTimestamp.objectKey,
        sandboxId: 'sandbox-1'
      })
    );
    expect(mocks.advanceSandboxOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: 'volumeAssigned',
        set: expect.objectContaining({
          storage: expect.objectContaining({
            archive: legacyArchiveWithoutTimestamp
          })
        })
      })
    );

    // 缺少 objectKey、负数/非整数 sizeBytes 或非 tar.zst 均不可恢复，恢复入口直接拒绝
    expect(
      parseRestorableSandboxArchive({
        objectKey: 'sandbox/archive-v2/sandbox-1/g.tar.zst',
        format: 'tar.zst',
        sizeBytes: 64
      })
    ).toEqual({
      objectKey: 'sandbox/archive-v2/sandbox-1/g.tar.zst',
      format: 'tar.zst',
      sizeBytes: 64
    });
    for (const invalidArchive of [
      { objectKey: '', format: 'tar.zst', sizeBytes: 128 },
      { objectKey: 'sandbox/archive-v2/sandbox-1/g.tar.zst', format: 'tar.zst', sizeBytes: -1 },
      { objectKey: 'sandbox/archive-v2/sandbox-1/g.tar.zst', format: 'tar.zst', sizeBytes: 12.5 },
      { objectKey: 'sandbox/archive-v2/sandbox-1/g.tar.zst', format: 'zip', sizeBytes: 128 }
    ]) {
      expect(parseRestorableSandboxArchive(invalidArchive)).toBeNull();
      await expect(
        restoreArchivedSandboxWithinLease({
          resource: createResource('archived', { storage: { archive: invalidArchive } }),
          lease
        })
      ).rejects.toThrow('has no valid tar.zst archive metadata');
    }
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
      .mockImplementationOnce(async (_url: unknown, init?: RequestInit) => {
        await drainWebStream(init?.body);
        return new Response('Unauthorized', { status: 401 });
      })
      .mockImplementationOnce(async (_url: unknown, init?: RequestInit) => {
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

  it('schedules delayed TTL deletion for superseded archive atomically inside archiveUploaded tx', async () => {
    const previousArchiveKey = 'sandbox/sandbox-1/gen-prev.tar.zst';
    const resourceWithPrev = createResource('running', {
      storage: {
        volumes: [
          {
            name: 'workspace',
            claimName: 'fastgpt-session-sandbox-1-old',
            mountPath: '/workspace'
          }
        ],
        archive: {
          ...defaultArchive,
          objectKey: previousArchiveKey,
          generation: 'gen-prev'
        }
      }
    });
    mocks.findSandboxInstanceBySandboxId.mockResolvedValueOnce(resourceWithPrev);

    const result = await archiveSandboxResource(resourceWithPrev);

    expect(result).toMatchObject({ status: 'success' });
    expect(mocks.removeS3TTL).toHaveBeenCalledWith(
      expect.objectContaining({
        bucketName: 'private',
        key: expect.stringMatching(/^sandbox\/sandbox-1\/[a-f0-9]+\.tar\.zst$/),
        tx: expect.anything()
      })
    );
    expect(mocks.scheduleS3Deletion).toHaveBeenCalledWith(
      expect.objectContaining({
        bucketName: 'private',
        key: previousArchiveKey,
        delayMs: 60_000,
        tx: expect.anything()
      })
    );
  });

  it('does not retry deterministic non-transient POST /archive/extract failure and surfaces details', async () => {
    const restoreSandboxClient = createRuntimeSandbox();
    mocks.createRuntimeOpenSandboxClient.mockReturnValueOnce(restoreSandboxClient);
    mocks.findSandboxInstanceBySandboxId.mockResolvedValue(
      createResource('archived', { storage: { archive: defaultArchive } })
    );
    fetchSpy.mockImplementationOnce(async (_url: unknown, init?: RequestInit) => {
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
      .spyOn(pvcResizeService, 'runWithSandboxPvcDiskFullRetry')
      .mockImplementationOnce(async ({ sandbox, strategy, signal, assertValid, run }) => {
        expect(strategy).toBe('max');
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
    fetchSpy.mockImplementation(async (url: unknown, init?: RequestInit) => {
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

  it('dispatchSandboxArchive (batch) handles busy/empty before scanning and streams keyset pages with cutoff, drift skips, sanitized errors, and lease-loss convergence', async () => {
    const runSweepWithDone = (activeLease = lease) => {
      let finish!: () => void;
      const done = new Promise<void>((resolve) => {
        finish = resolve;
      });
      mocks.withSweepLease.mockImplementationOnce(async (opts: WithLeaseOptions<unknown>) => {
        const result = await opts.fn(activeLease as any);
        finish();
        return result;
      });
      return done;
    };

    // 1. Busy sweep lease returns immediately without touching Mongo or run cache.
    mocks.withSweepLease.mockRejectedValueOnce(
      new RedisLeaseUnavailableError({
        key: 'agent-sandbox:archive-sweep',
        label: 'admin-batch-archive-sandboxes'
      })
    );
    await expect(
      dispatchSandboxArchive({ scope: 'batch', includeRunning: false })
    ).resolves.toEqual({ outcome: 'busy' });
    expect(mocks.countSandboxArchiveCandidates).not.toHaveBeenCalled();
    expect(mocks.saveArchiveRun).not.toHaveBeenCalled();

    // 2. Zero matched candidates inside sweep lease returns empty.
    mocks.countSandboxArchiveCandidates.mockResolvedValueOnce(0);
    await expect(
      dispatchSandboxArchive({ scope: 'batch', includeRunning: false })
    ).resolves.toEqual({ outcome: 'empty' });
    expect(mocks.countSandboxArchiveCandidates).toHaveBeenCalledWith({
      statuses: ['stopped'],
      activeAtOrBefore: expect.any(Date)
    });
    expect(mocks.saveArchiveRun).not.toHaveBeenCalled();

    // 3. Multi-page (>20) keyset sweep with activeAtOrBefore cutoff records succeeded, skipped (woken/deleted), and sanitized failed.
    const page1 = Array.from({ length: 20 }, (_, i) =>
      createResource('stopped', {
        _id: `id-b-${i + 1}`,
        sandboxId: `sandbox-b-${i + 1}`,
        lastActiveAt: new Date(Date.UTC(2026, 4, 1, 0, i))
      })
    );
    const page2 = [
      createResource('stopped', {
        _id: 'id-b-21',
        sandboxId: 'sandbox-b-21',
        lastActiveAt: new Date(Date.UTC(2026, 4, 2))
      }),
      createResource('stopped', {
        _id: 'id-b-22',
        sandboxId: 'sandbox-b-22',
        lastActiveAt: new Date(Date.UTC(2026, 4, 3))
      })
    ];
    mocks.countSandboxArchiveCandidates.mockResolvedValueOnce(21);
    mocks.findSandboxArchiveCandidates
      .mockResolvedValueOnce({
        items: page1.map(toArchiveCandidate),
        nextCursor: { lastActiveAt: page1[19].lastActiveAt, id: page1[19]._id }
      })
      .mockResolvedValueOnce({ items: page2.map(toArchiveCandidate) });
    const pageById = new Map([...page1, ...page2].map((doc) => [doc.sandboxId, doc]));
    mocks.findSandboxInstanceBySandboxId.mockImplementation(
      async ({ sandboxId }: { sandboxId: string }) => {
        if (sandboxId === 'sandbox-b-21') {
          return createResource('running', {
            sandboxId,
            lastActiveAt: new Date(Date.UTC(2026, 6, 1))
          });
        }
        return pageById.get(sandboxId) ?? null;
      }
    );
    let uploadCalls = 0;
    mocks.uploadArchiveStream.mockImplementation(async () => {
      uploadCalls += 1;
      if (uploadCalls === 21) {
        throw new Error('s3 failed x-fastgpt-agent-token: top-secret-token');
      }
      return { sizeBytes: 128 };
    });

    const sweepDone = runSweepWithDone();
    const dispatched = await dispatchSandboxArchive({ scope: 'batch', includeRunning: false });
    expect(dispatched).toMatchObject({
      outcome: 'dispatched',
      run: { matchedCount: 21, finished: false }
    });
    await sweepDone;

    expect(mocks.findSandboxArchiveCandidates).toHaveBeenLastCalledWith({
      statuses: ['stopped'],
      inactiveBefore: undefined,
      activeAtOrBefore: expect.any(Date),
      cursor: { lastActiveAt: page1[19].lastActiveAt, id: page1[19]._id },
      limit: 20
    });
    const terminalCall = mocks.saveArchiveRun.mock.calls.at(-1)?.[0];
    expect(terminalCall).toEqual({
      run: {
        runId: dispatched.outcome === 'dispatched' ? dispatched.run.runId : '',
        matchedCount: 22,
        succeeded: 20,
        skipped: 1,
        failed: 1,
        reason: expect.stringContaining('x-fastgpt-agent-token: ***'),
        finished: true
      },
      ttlMs: 3_600_000
    });
    expect(terminalCall.run.reason).not.toContain('top-secret-token');

    // 4. Unhandled sweep error mid-execution marks interrupted=true without fabricating an instance failure.
    mocks.countSandboxArchiveCandidates.mockResolvedValueOnce(2);
    const failingLease = {
      ...lease,
      assertValid: vi
        .fn()
        .mockImplementationOnce(() => undefined) // prepare
        .mockImplementationOnce(() => undefined) // tracker.start
        .mockImplementationOnce(() => {
          throw new Error('sweep execution interrupted');
        })
        .mockImplementation(() => undefined) // tracker.finish
    };
    const errDone = runSweepWithDone(failingLease);
    await dispatchSandboxArchive({ scope: 'batch', includeRunning: false });
    await errDone;
    expect(mocks.saveArchiveRun.mock.calls.at(-1)?.[0]?.run).toMatchObject({
      matchedCount: 2,
      succeeded: 0,
      skipped: 0,
      failed: 0,
      interrupted: true,
      reason: 'sweep execution interrupted',
      finished: true
    });

    // 5. Next-page query failure after a full 20-item page succeeds reports interrupted=true and keeps failed=0.
    mocks.countSandboxArchiveCandidates.mockResolvedValueOnce(20);
    mocks.findSandboxArchiveCandidates
      .mockResolvedValueOnce({
        items: page1.map(({ _id, sandboxId, lastActiveAt }) => ({
          _id,
          sandboxId,
          status: 'stopped' as const,
          lastActiveAt
        })),
        nextCursor: { lastActiveAt: page1[19].lastActiveAt, id: page1[19]._id }
      })
      .mockRejectedValueOnce(new Error('mongo page 2 timeout'));
    mocks.uploadArchiveStream.mockResolvedValue({ sizeBytes: 128 });
    const page2ErrDone = runSweepWithDone();
    await dispatchSandboxArchive({ scope: 'batch', includeRunning: false });
    await page2ErrDone;
    expect(mocks.saveArchiveRun.mock.calls.at(-1)?.[0]?.run).toMatchObject({
      matchedCount: 20,
      succeeded: 20,
      skipped: 0,
      failed: 0,
      interrupted: true,
      reason: 'mongo page 2 timeout',
      finished: true
    });
  });

  it('dispatchSandboxArchive (instance) handles busy lease and records authoritative instance run outcome', async () => {
    mocks.withSandboxLease.mockRejectedValueOnce(
      new RedisLeaseUnavailableError({
        key: 'agent-sandbox:lease:sandbox-busy',
        label: 'archive-sandbox-now:sandbox-busy'
      })
    );
    await expect(
      dispatchSandboxArchive({ scope: 'instance', sandboxId: 'sandbox-busy' })
    ).resolves.toEqual({ outcome: 'busy' });

    let finishInstance!: () => void;
    const instanceDone = new Promise<void>((resolve) => {
      finishInstance = resolve;
    });
    mocks.withSandboxLease.mockImplementationOnce(async ({ fn }: any) => {
      const result = await fn(lease);
      finishInstance();
      return result;
    });
    mocks.findSandboxInstanceBySandboxId.mockResolvedValueOnce(
      createResource('stopped', { sandboxId: 'sandbox-single' })
    );

    const dispatched = await dispatchSandboxArchive({
      scope: 'instance',
      sandboxId: 'sandbox-single'
    });
    expect(dispatched).toMatchObject({
      outcome: 'dispatched',
      run: { matchedCount: 1, finished: false }
    });
    await instanceDone;

    expect(mocks.saveArchiveRun.mock.calls.at(-1)?.[0]).toEqual({
      run: {
        runId: dispatched.outcome === 'dispatched' ? dispatched.run.runId : '',
        matchedCount: 1,
        succeeded: 1,
        skipped: 0,
        failed: 0,
        finished: true
      },
      ttlMs: 3_600_000
    });
  });

  it('fails closed before claiming when archiving a running instance with unknown sourceType', async () => {
    const runningUnknownSource = createResource('running', {
      sourceType: UNKNOWN_ENUM_VALUE
    });
    const result = await archiveSandboxResourceWithinLease({
      resource: runningUnknownSource,
      lease: lease as any
    });

    expect(result).toMatchObject({
      status: 'failed',
      cause: expect.any(SandboxLifecycleStateError)
    });
    expect(mocks.claimSandboxOperation).not.toHaveBeenCalled();
    expect(mocks.createRuntimeOpenSandboxClient).not.toHaveBeenCalled();
    expect(mocks.markSandboxOperationFailed).not.toHaveBeenCalled();
  });

  it('fast-paths cleanStoppedAt cold archive via S3 HEAD (skipping HEAD on sizeBytes===0, repacking on false, fail-fast on error)', async () => {
    const [lastActive, snapAt, cleanAt] = [
      new Date('2026-07-01T00:00:00Z'),
      new Date('2026-07-01T00:30:00Z'),
      new Date('2026-07-01T01:00:00Z')
    ];
    const cleanStorage = {
      ...createResource().storage,
      archive: defaultArchive,
      backupState: { lastSnapshotAt: snapAt, cleanStoppedAt: cleanAt, consecutiveBackupFailures: 0 }
    };
    const runArchive = (overrides: Record<string, unknown> = {}) =>
      archiveSandboxResourceWithinLease({
        resource: createResource('stopped', {
          lastActiveAt: lastActive,
          storage: cleanStorage,
          ...overrides
        }),
        lease
      });
    const callCounts = () => [
      mocks.isObjectExists.mock.calls.length,
      mocks.createRuntimeOpenSandboxClient.mock.calls.length,
      mocks.uploadArchiveStream.mock.calls.length,
      mocks.removeS3TTL.mock.calls.length,
      mocks.deleteSessionVolume.mock.calls.length
    ];
    mocks.isObjectExists.mockResolvedValueOnce(true);
    await expect(
      runArchive({ sourceType: ChatSourceTypeEnum.skillEdit, versionId: 'v2' })
    ).resolves.toMatchObject({ status: 'success' });
    expect(callCounts()).toEqual([1, 0, 0, 0, 1]);
    expect(mocks.isObjectExists).toHaveBeenCalledWith(defaultArchive.objectKey);
    expect(mocks.claimSandboxOperation.mock.calls[0]?.[0]).toMatchObject({
      status: 'archiving',
      phase: 'providerDeleted',
      matchLastActiveAt: true
    });
    const complete1 = mocks.completeSandboxOperation.mock.calls[0]?.[0];
    expect(complete1).toMatchObject({
      status: 'archived',
      set: { storage: { archive: defaultArchive, backupState: { lastSnapshotAt: snapAt } } },
      unset: ['instanceId', 'storage.volumes', 'storage.mountPath']
    });
    expect(complete1?.set).not.toHaveProperty('versionId');

    vi.clearAllMocks();
    const emptyArchive = { ...defaultArchive, sizeBytes: 0 };
    await expect(
      runArchive({
        sourceType: ChatSourceTypeEnum.skillEdit,
        versionId: 'v2',
        storage: { ...cleanStorage, archive: emptyArchive }
      })
    ).resolves.toMatchObject({ status: 'success' });
    expect(callCounts()).toEqual([0, 0, 0, 0, 1]);
    expect(mocks.claimSandboxOperation.mock.calls[0]?.[0]).toMatchObject({
      status: 'archiving',
      phase: 'providerDeleted'
    });
    expect(mocks.completeSandboxOperation.mock.calls[0]?.[0]).toMatchObject({
      status: 'archived',
      set: {
        storage: { archive: emptyArchive, backupState: { lastSnapshotAt: snapAt } },
        versionId: ''
      }
    });

    vi.clearAllMocks();
    mocks.isObjectExists.mockResolvedValueOnce(false);
    await expect(runArchive()).resolves.toMatchObject({ status: 'success' });
    expect(callCounts()).toEqual([1, 1, 1, 1, 1]);
    expect(mocks.claimSandboxOperation.mock.calls[0]?.[0]).toMatchObject({
      status: 'archiving',
      phase: undefined,
      set: {
        storage: expect.objectContaining({
          backupState: { lastSnapshotAt: snapAt, consecutiveBackupFailures: 0 }
        })
      }
    });

    vi.clearAllMocks();
    mocks.isObjectExists.mockRejectedValueOnce(new Error('S3 503 Service Unavailable'));
    await expect(runArchive()).resolves.toMatchObject({ status: 'failed' });
    expect([mocks.claimSandboxOperation.mock.calls.length, ...callCounts()]).toEqual([
      0, 1, 0, 0, 0, 0
    ]);

    vi.clearAllMocks();
    await expect(
      runArchive({ lastActiveAt: new Date('2026-07-01T02:00:00.000Z') })
    ).resolves.toMatchObject({ status: 'success' });
    expect(callCounts()).toEqual([0, 1, 1, 1, 1]);
  });

  it('fails closed before claiming or remote upload when preflight rejects mixed tx repos, allows resume past archiveUploaded, and succeeds on OceanBase post-OB-2', async () => {
    const mockOb = createMockOceanBaseKysely(() => ({ rows: [] }));
    const obTxSpy = vi.fn(async ({ execute }: any) => execute(mockOb.db));
    const mongoTxSpy = vi.fn(async ({ execute }: any) => execute(undefined));
    const originalResolveDialect = dalTransaction.resolveTransactionDialect;
    const resolveDialectSpy = vi
      .spyOn(dalTransaction, 'resolveTransactionDialect')
      .mockImplementation((repos) => {
        if (repos?.includes(S3TtlRepoToken)) {
          throw new DbConfigurationError('simulated mixed dialect');
        }
        return originalResolveDialect(repos);
      });

    try {
      await closeDbRuntime();
      configureDbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        oceanBaseExecutorResolver: () => mockOb.db,
        transactionRunner: obTxSpy,
        fallbackMongo: {
          mainWriteUrl: 'mongodb://127.0.0.1:27017/fastgpt',
          transactionRunner: mongoTxSpy
        }
      });

      // 1. 初次冷归档（running / stopped）：抢占、容器连接与上传前即 fail-closed 拒绝
      for (const initialStatus of ['running', 'stopped'] as const) {
        const result = await archiveSandboxResourceWithinLease({
          resource: createResource(initialStatus),
          lease: lease as any
        });
        expect(result.status).toBe('failed');
        if (result.status === 'failed') {
          expect(result.cause).toBeInstanceOf(DbConfigurationError);
        }
        expect(mocks.claimSandboxOperation).not.toHaveBeenCalled();
        expect(mocks.createRuntimeOpenSandboxClient).not.toHaveBeenCalled();
        expect(mocks.uploadArchiveStream).not.toHaveBeenCalled();
        expect(mocks.markSandboxOperationFailed).not.toHaveBeenCalled();
      }

      // 2. 空目录归档：step 0 仍挂 onAdvanceTx（且可能清理旧归档），抢占前即拒绝
      mocks.uploadArchiveStream.mockResolvedValueOnce({
        objectKey: 'sandbox/sandbox-1/empty.tar.zst',
        generation: 'empty',
        format: 'tar.zst',
        sizeBytes: 0,
        archivedAt: new Date('2026-07-02T00:00:00.000Z')
      });
      const emptyResult = await archiveSandboxResourceWithinLease({
        resource: createResource('stopped', { storage: { mountPath: '/home/sandbox' } }),
        lease: lease as any
      });
      expect(emptyResult.status).toBe('failed');
      if (emptyResult.status === 'failed') {
        expect(emptyResult.cause).toBeInstanceOf(DbConfigurationError);
      }
      expect(mocks.claimSandboxOperation).not.toHaveBeenCalled();
      expect(mocks.createRuntimeOpenSandboxClient).not.toHaveBeenCalled();
      expect(mocks.uploadArchiveStream).not.toHaveBeenCalled();

      // 3. archiving + phase='claimed' 恢复：仍需执行含 onAdvanceTx 的上传步骤，抢占前即拒绝
      const claimedPhaseStale = createResource('archiving', {
        operation: {
          id: 'op-stale-claimed',
          type: 'archive',
          phase: 'claimed',
          startedAt: new Date('2026-07-01T00:00:00.000Z'),
          heartbeatAt: new Date('2026-07-01T00:00:00.000Z')
        }
      });
      const staleClaimedResult = await archiveSandboxResourceWithinLease({
        resource: claimedPhaseStale,
        lease: lease as any
      });
      expect(staleClaimedResult.status).toBe('failed');
      if (staleClaimedResult.status === 'failed') {
        expect(staleClaimedResult.cause).toBeInstanceOf(DbConfigurationError);
      }
      expect(mocks.claimSandboxOperation).not.toHaveBeenCalled();
      expect(mocks.createRuntimeOpenSandboxClient).not.toHaveBeenCalled();
      expect(mocks.uploadArchiveStream).not.toHaveBeenCalled();

      // 4. 已越过 archiveUploaded 的恢复：后续无 onAdvanceTx 事务步骤，不得阻断容器/卷清理与完成
      resolveDialectSpy.mockClear();
      const pastUploaded = createResource('archiving', {
        storage: {
          archive: defaultArchive,
          volumes: [
            {
              name: 'workspace',
              claimName: 'fastgpt-session-sandbox-1-old',
              mountPath: '/home/sandbox'
            }
          ],
          mountPath: '/home/sandbox'
        },
        operation: {
          id: 'op-past-uploaded',
          type: 'archive',
          phase: 'archiveUploaded',
          startedAt: new Date('2026-07-01T00:00:00.000Z'),
          heartbeatAt: new Date('2026-07-01T00:00:00.000Z')
        }
      });
      const remoteClient = createRuntimeSandbox('fastgpt-session-sandbox-1-old');
      mocks.createOpenSandboxResourceClient.mockReturnValueOnce(remoteClient);
      mocks.claimSandboxOperation.mockResolvedValueOnce(pastUploaded);
      mocks.advanceSandboxOperation.mockImplementation(async ({ phase }: { phase: string }) => ({
        ...pastUploaded,
        operation: { ...pastUploaded.operation, phase }
      }));
      mocks.completeSandboxOperation.mockResolvedValueOnce({
        ...pastUploaded,
        status: 'archived',
        operation: undefined
      });
      const resumeResult = await archiveSandboxResourceWithinLease({
        resource: pastUploaded,
        lease: lease as any
      });
      expect(resumeResult.status).toBe('success');
      expect(resolveDialectSpy).not.toHaveBeenCalled();
      expect(mocks.claimSandboxOperation).toHaveBeenCalledTimes(1);
      expect(remoteClient.delete).toHaveBeenCalledTimes(1);
      expect(mocks.deleteSessionVolume).toHaveBeenCalledTimes(1);
      expect(obTxSpy).not.toHaveBeenCalled();
      expect(mongoTxSpy).not.toHaveBeenCalled();

      // 5. OB-2 合入后 S3TtlRepoToken 已支持 OceanBase：真实混合模式下冷归档不再拒绝，直接走 OceanBase 事务。
      resolveDialectSpy.mockRestore();
      const postOb2Runtime = createRuntimeSandbox('fastgpt-session-sandbox-1-post-ob2');
      mocks.createRuntimeOpenSandboxClient.mockReturnValueOnce(postOb2Runtime);
      mocks.createOpenSandboxResourceClient.mockReturnValueOnce(postOb2Runtime);
      const postOb2Resource = createResource('stopped', {
        storage: {
          volumes: [
            {
              name: 'workspace',
              claimName: 'fastgpt-session-sandbox-1-post-ob2',
              mountPath: '/home/sandbox'
            }
          ],
          mountPath: '/home/sandbox'
        }
      });
      mocks.claimSandboxOperation.mockResolvedValueOnce({
        ...postOb2Resource,
        status: 'archiving',
        operation: {
          id: 'op-post-ob2-archive',
          type: 'archive',
          phase: 'claimed',
          startedAt: new Date('2026-07-01T00:00:00.000Z'),
          heartbeatAt: new Date('2026-07-01T00:00:00.000Z')
        }
      });
      mocks.advanceSandboxOperation.mockImplementation(async ({ resource, phase, set }) => ({
        ...postOb2Resource,
        ...resource,
        status: 'archiving',
        ...(set?.storage !== undefined
          ? {
              storage: {
                ...postOb2Resource.storage,
                ...resource.storage,
                ...set.storage
              }
            }
          : {}),
        operation: {
          id: 'op-post-ob2-archive',
          type: 'archive',
          phase,
          startedAt: new Date('2026-07-01T00:00:00.000Z'),
          heartbeatAt: new Date('2026-07-01T00:00:00.000Z')
        }
      }));
      mocks.completeSandboxOperation.mockResolvedValueOnce({
        ...postOb2Resource,
        status: 'archived',
        operation: undefined
      });
      mocks.uploadArchiveStream.mockReset();
      mocks.uploadArchiveStream.mockResolvedValueOnce({ sizeBytes: 128 });
      mocks.removeS3TTL.mockResolvedValueOnce({ deletedCount: 1 });
      const postOb2Result = await archiveSandboxResourceWithinLease({
        resource: postOb2Resource,
        lease: lease as any
      });
      expect(postOb2Result.status).toBe('success');
      expect(obTxSpy).toHaveBeenCalledTimes(1);
      expect(mongoTxSpy).not.toHaveBeenCalled();
      expect(mocks.removeS3TTL).toHaveBeenCalledWith(
        expect.objectContaining({
          bucketName: 'private',
          key: expect.stringMatching(/^sandbox\/sandbox-1\/[a-f0-9]+\.tar\.zst$/),
          tx: expect.anything()
        })
      );
    } finally {
      resolveDialectSpy.mockRestore();
      await closeDbRuntime();
      configureDbRuntime({
        dialect: 'mongo',
        mainWriteUrl: 'mongodb://127.0.0.1:27017/fastgpt'
      });
    }
  });

  const expectNotCalled = (...fns: Array<ReturnType<typeof vi.fn>>) => {
    for (const fn of fns) expect(fn).not.toHaveBeenCalled();
  };
  const mockMissingVolResourceClient = (
    getInfoImpl: () => Promise<{ id: string; status: { state: string } } | null> = async () => null
  ) => {
    const [deleteContainer, stopContainer, getInfo] = [
      vi.fn(async () => undefined),
      vi.fn(async () => undefined),
      vi.fn(getInfoImpl)
    ];
    mocks.createOpenSandboxResourceClient.mockReset().mockReturnValue({
      getInfo,
      stop: stopContainer,
      delete: deleteContainer,
      close: vi.fn(async () => undefined)
    });
    return { getInfo, stopContainer, deleteContainer };
  };

  it('preserves existing S3 archive and converges directly to archived without creating an empty PVC or deleting S3 when PVC is 404', async () => {
    const withArchive = { ...createResource().storage, archive: defaultArchive };
    const expectNoEmptyArchiveOrS3Mutation = () =>
      expectNotCalled(
        mocks.getSessionVolumeConfig,
        mocks.createRuntimeOpenSandboxClient,
        mocks.uploadArchiveStream,
        mocks.removeS3TTL,
        mocks.scheduleS3Deletion,
        mocks.deleteSessionVolume
      );

    // 1. Stopped sandbox with missing PVC, non-empty archive, and skillEdit versionId -> preserves versionId for unified S3 recovery
    const stoppedWithArchive = createResource('stopped', { versionId: 'v2', storage: withArchive });
    mocks.checkSessionVolumeExists.mockResolvedValueOnce(false);
    await expect(
      archiveSandboxResourceWithinLease({
        resource: stoppedWithArchive,
        lease,
        expected: {
          status: stoppedWithArchive.status,
          lastActiveAt: stoppedWithArchive.lastActiveAt
        }
      })
    ).resolves.toMatchObject({ status: 'success' });
    expectNoEmptyArchiveOrS3Mutation();
    expectNotCalled(mocks.createOpenSandboxResourceClient);
    expect(mocks.claimSandboxOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'archiving',
        type: 'archive',
        phase: 'volumeDeleted',
        set: undefined,
        matchLastActiveAt: true,
        matchInstanceIdentity: false
      })
    );
    expect(mocks.completeSandboxOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        fromStatus: 'archiving',
        status: 'archived',
        set: { storage: { archive: defaultArchive } },
        unset: ['instanceId', 'storage.volumes', 'storage.mountPath']
      })
    );
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      SANDBOX_LOG_MESSAGES.volumeMissingArchivePreserve,
      expect.objectContaining({
        operation: 'archive',
        errorCategory: 'volume_error',
        fallbackAction: 'preserve_archive',
        previousStatus: 'stopped',
        hasValidArchive: true,
        claimName: 'fastgpt-session-sandbox-1-old',
        archiveObjectKey: defaultArchive.objectKey,
        archiveGeneration: defaultArchive.generation,
        archiveSizeBytes: defaultArchive.sizeBytes
      })
    );

    // 1b. Empty S3 archive (sizeBytes === 0) with versionId -> atomically resets versionId: '' on claim
    vi.clearAllMocks();
    const zeroArchive = { ...defaultArchive, sizeBytes: 0 };
    mocks.checkSessionVolumeExists.mockResolvedValueOnce(false);
    await expect(
      archiveSandboxResourceWithinLease({
        resource: createResource('stopped', {
          versionId: 'v2',
          storage: { ...createResource().storage, archive: zeroArchive }
        }),
        lease
      })
    ).resolves.toMatchObject({ status: 'success' });
    expect(mocks.claimSandboxOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'archiving',
        type: 'archive',
        phase: 'volumeDeleted',
        set: { versionId: '' }
      })
    );

    // 2. Running + PVC 404 + UnExist -> fences via stopSandboxResourceWithinLease and preserves concurrent commitRunningBackup gen1
    vi.clearAllMocks();
    const { getInfo: runningGetInfo, stopContainer } = mockMissingVolResourceClient(async () => ({
      id: 'remote-orphan-1',
      status: { state: 'UnExist' }
    }));
    const freshGen1 = {
      ...defaultArchive,
      objectKey: 'sandbox/sandbox-1/gen-fresh.tar.zst',
      generation: 'gen-fresh'
    };
    mocks.claimSandboxOperation.mockImplementationOnce(async () =>
      createClaimed('stopping', {
        extraStorage: { ...createResource().storage, archive: freshGen1 }
      })
    );
    mocks.checkSessionVolumeExists.mockResolvedValueOnce(false);
    await expect(
      archiveSandboxResourceWithinLease({
        resource: createResource('running', { instanceId: 'remote-orphan-1', versionId: 'v2' }),
        lease
      })
    ).resolves.toMatchObject({ status: 'success' });
    expect(runningGetInfo).toHaveBeenCalledWith({ signal: lease.signal });
    expect(mocks.claimSandboxOperation).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ status: 'stopping', type: 'stop', matchInstanceIdentity: true })
    );
    expect(stopContainer).toHaveBeenCalledWith({ signal: lease.signal });
    expect(mocks.completeSandboxOperation).toHaveBeenLastCalledWith(
      expect.objectContaining({
        fromStatus: 'archiving',
        status: 'archived',
        set: { storage: { archive: freshGen1 } },
        unset: ['instanceId', 'storage.volumes', 'storage.mountPath']
      })
    );
    expectNotCalled(mocks.deleteClaimedSandboxOperation);
    expectNoEmptyArchiveOrS3Mutation();
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      SANDBOX_LOG_MESSAGES.volumeMissingArchivePreserve,
      expect.objectContaining({ previousStatus: 'running', instanceId: 'remote-orphan-1' })
    );

    // 3. Stale archiving:claimed retry (no instanceId) + confirmed absent container -> cleans residual container and converges archived
    vi.clearAllMocks();
    const { deleteContainer: deleteStaleArchiveContainer } = mockMissingVolResourceClient();
    mocks.checkSessionVolumeExists.mockResolvedValueOnce(false);
    await expect(
      archiveSandboxResourceWithinLease({
        resource: createResource('archiving', {
          storage: withArchive,
          operation: {
            id: 'stale-claimed-op',
            type: 'archive',
            phase: 'claimed',
            previousStatus: 'stopped',
            startedAt: new Date(0),
            heartbeatAt: new Date(0)
          }
        }),
        lease
      })
    ).resolves.toMatchObject({ status: 'success' });
    expect(deleteStaleArchiveContainer).toHaveBeenCalledWith({ signal: lease.signal });
    expectNotCalled(mocks.scheduleS3Deletion);
  });

  it('fails fast preserving live Pod when PVC is 404 while container is alive or uncertain, and removes dataless record when container is absent without archive', async () => {
    const withArchive = { ...createResource().storage, archive: defaultArchive };
    const liveScenarios = [
      [
        createResource('running', { instanceId: 'remote-live-1', storage: withArchive }),
        async () => ({ id: 'remote-live-1', status: { state: 'Running' } }),
        'remote container is still Running'
      ],
      [
        createResource('running', { instanceId: 'remote-live-2' }),
        async () => ({ id: 'remote-live-2', status: { state: 'Running' } }),
        'remote container is still Running'
      ],
      [
        createResource('running', { instanceId: 'remote-uncertain-1', storage: withArchive }),
        async () => {
          throw new Error('Failed to get sandbox info');
        },
        'Failed to get sandbox info'
      ]
    ] as const;
    for (const [resource, getInfoFn, expectedError] of liveScenarios) {
      vi.clearAllMocks();
      const { deleteContainer } = mockMissingVolResourceClient(getInfoFn);
      mocks.checkSessionVolumeExists.mockResolvedValueOnce(false);
      await expect(archiveSandboxResourceWithinLease({ resource, lease })).resolves.toMatchObject({
        status: 'failed',
        error: expect.stringContaining(expectedError)
      });
      expectNotCalled(
        deleteContainer,
        mocks.claimSandboxOperation,
        mocks.completeSandboxOperation,
        mocks.deleteClaimedSandboxOperation,
        mocks.scheduleS3Deletion
      );
    }

    // Stopped unarchived candidate via Cron -> deletes empty record and returns skipped
    vi.clearAllMocks();
    const stoppedNoArchive = createResource('stopped');
    mocks.checkSessionVolumeExists.mockResolvedValueOnce(false);
    await expect(
      archiveSandboxResourceWithinLease({
        resource: stoppedNoArchive,
        lease,
        expected: { status: stoppedNoArchive.status, lastActiveAt: stoppedNoArchive.lastActiveAt }
      })
    ).resolves.toMatchObject({
      status: 'skipped',
      reason: expect.stringContaining('removed empty record')
    });
    expectNotCalled(
      mocks.getSessionVolumeConfig,
      mocks.createRuntimeOpenSandboxClient,
      mocks.createOpenSandboxResourceClient,
      mocks.uploadArchiveStream,
      mocks.scheduleS3Deletion,
      mocks.completeSandboxOperation
    );
    expect(mocks.claimSandboxOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'deleting',
        type: 'delete',
        matchLastActiveAt: true,
        matchInstanceIdentity: false
      })
    );
    expect(mocks.deleteClaimedSandboxOperation).toHaveBeenCalledWith(
      expect.objectContaining({ operationId: 'deleting-operation', status: 'deleting' })
    );
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      SANDBOX_LOG_MESSAGES.volumeMissingArchiveCleanupEmpty,
      expect.objectContaining({
        operation: 'archive',
        errorCategory: 'volume_error',
        fallbackAction: 'cleanup_unarchived',
        previousStatus: 'stopped',
        hasValidArchive: false,
        claimName: 'fastgpt-session-sandbox-1-old'
      })
    );

    // Running instance with invalid archive + confirmed absent container -> stops then deletes record
    vi.clearAllMocks();
    const { stopContainer: stopInvalid } = mockMissingVolResourceClient();
    mocks.checkSessionVolumeExists.mockResolvedValueOnce(false);
    await expect(
      archiveSandboxResourceWithinLease({
        resource: createResource('running', {
          instanceId: 'remote-empty-1',
          storage: { ...createResource().storage, archive: { ...defaultArchive, format: 'zip' } }
        }),
        lease
      })
    ).resolves.toMatchObject({ status: 'skipped' });
    expect(mocks.claimSandboxOperation).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ status: 'stopping', type: 'stop', matchInstanceIdentity: true })
    );
    expect(stopInvalid).toHaveBeenCalledWith({ signal: lease.signal });
    expect(mocks.claimSandboxOperation).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ status: 'deleting', type: 'delete', matchLastActiveAt: true })
    );
    expect(mocks.deleteClaimedSandboxOperation).toHaveBeenCalledTimes(1);
    expectNotCalled(mocks.scheduleS3Deletion);
  });

  it('fails fast on volume-manager 5xx, fences late missing-volume claims via CAS, and resumes stale volumeDeleted without re-checking PVC', async () => {
    const withArchive = { ...createResource().storage, archive: defaultArchive };
    const vmError = new VolumeManagerError('volume-manager inspect error: 503 unavailable', {
      statusCode: 503
    });
    mocks.checkSessionVolumeExists.mockRejectedValueOnce(vmError);
    await expect(
      archiveSandboxResourceWithinLease({
        resource: createResource('stopped', { storage: withArchive }),
        lease
      })
    ).resolves.toMatchObject({ status: 'failed', cause: vmError });
    expectNotCalled(mocks.claimSandboxOperation, mocks.scheduleS3Deletion);

    // Late missing-volume claim after lease loss is fenced by matchInstanceIdentity (running) / matchLastActiveAt (stopped)
    for (const [resource, expectedClaim] of [
      [
        createResource('running', { instanceId: 'stale-inst', storage: withArchive }),
        { status: 'stopping', matchInstanceIdentity: true }
      ],
      [createResource('stopped'), { status: 'deleting', matchLastActiveAt: true }]
    ] as const) {
      vi.clearAllMocks();
      mockMissingVolResourceClient();
      mocks.checkSessionVolumeExists.mockResolvedValueOnce(false);
      mocks.claimSandboxOperation.mockResolvedValueOnce(null);
      await expect(archiveSandboxResourceWithinLease({ resource, lease })).resolves.toMatchObject({
        status: 'skipped',
        reason: 'Resource was modified or occupied'
      });
      expect(mocks.claimSandboxOperation).toHaveBeenCalledWith(
        expect.objectContaining(expectedClaim)
      );
      expectNotCalled(mocks.completeSandboxOperation, mocks.deleteClaimedSandboxOperation);
    }

    vi.clearAllMocks();
    const volumeDeleted = createResource('archiving', {
      storage: withArchive,
      operation: {
        id: 'old-archive',
        type: 'archive',
        phase: 'volumeDeleted',
        startedAt: new Date(0),
        heartbeatAt: new Date(0)
      }
    });
    mocks.claimSandboxOperation.mockResolvedValueOnce({
      ...volumeDeleted,
      operation: { ...volumeDeleted.operation, id: 'resumed-volume-deleted' }
    });
    await expect(
      archiveSandboxResourceWithinLease({ resource: volumeDeleted, lease })
    ).resolves.toMatchObject({ status: 'success' });
    expectNotCalled(
      mocks.checkSessionVolumeExists,
      mocks.deleteSessionVolume,
      mocks.createOpenSandboxResourceClient
    );
    expect(mocks.completeSandboxOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        operationId: 'resumed-volume-deleted',
        status: 'archived',
        set: { storage: { archive: defaultArchive } }
      })
    );
  });
});
