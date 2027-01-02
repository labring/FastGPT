import type { SandboxInstanceRepository } from '@fastgpt/dal/db/repos/sandboxInstance/repo.type';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import * as dalTransaction from '@fastgpt/dal/db/transaction';
import { createMockOceanBaseKysely } from '@fastgpt/dal/testing';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { SandboxLifecycleStateError } from '@fastgpt/service/core/ai/sandbox/application/lifecycle/error';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const sandboxRepoOverrides = vi.hoisted(
  (): Partial<
    Pick<
      SandboxInstanceRepository,
      | 'advanceOperation'
      | 'claimOperation'
      | 'completeOperation'
      | 'deleteClaimed'
      | 'findStaleOperations'
      | 'findBySandboxId'
      | 'findExistingVolumeClaimNames'
      | 'findOrphanReconcileSnapshotsBySandboxIds'
      | 'findManyBySource'
      | 'findBySkillIds'
      | 'markOperationFailed'
      | 'touchOperationHeartbeat'
    >
  > => ({})
);

const mocks = vi.hoisted(() => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
  redis: { get: vi.fn(), set: vi.fn(), delete: vi.fn() },
  createOpenSandboxResourceClient: vi.fn(),
  disconnectSandbox: vi.fn(),
  killManagedOpenSandboxById: vi.fn(),
  listManagedOpenSandboxes: vi.fn(),
  getOpenSandboxClientConfig: vi.fn(),
  isAgentSandboxOpenSandboxConfigured: vi.fn(),
  deleteSessionVolume: vi.fn(),
  getSessionVolumeClaimName: vi.fn(),
  getOrphanVolumeMarkerKey: vi.fn(),
  listSessionVolumes: vi.fn(),
  getVolumeManagerEnvConfig: vi.fn(),
  scheduleS3Deletion: vi.fn(),
  withSandboxLease: vi.fn(),
  findSandboxInstanceBySandboxId: vi.fn<SandboxInstanceRepository['findBySandboxId']>(),
  findExistingVolumeClaimNames: vi.fn<SandboxInstanceRepository['findExistingVolumeClaimNames']>(),
  findSandboxInstancesBySandboxIds:
    vi.fn<SandboxInstanceRepository['findOrphanReconcileSnapshotsBySandboxIds']>(),
  claimSandboxOperation: vi.fn<SandboxInstanceRepository['claimOperation']>(),
  advanceSandboxOperation: vi.fn<SandboxInstanceRepository['advanceOperation']>(),
  completeSandboxOperation: vi.fn<SandboxInstanceRepository['completeOperation']>(),
  deleteClaimedSandboxRecord: vi.fn<SandboxInstanceRepository['deleteClaimed']>(),
  markSandboxOperationFailed: vi.fn<SandboxInstanceRepository['markOperationFailed']>(),
  touchSandboxOperationHeartbeat: vi.fn<SandboxInstanceRepository['touchOperationHeartbeat']>(),
  findStaleSandboxOperations: vi.fn<SandboxInstanceRepository['findStaleOperations']>(),
  findSandboxResourcesBySource: vi.fn<SandboxInstanceRepository['findManyBySource']>(),
  findSkillRelatedSandboxResources: vi.fn<SandboxInstanceRepository['findBySkillIds']>()
}));

vi.mock('@fastgpt/dal/redis/adapter', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/dal/redis/adapter')>()),
  redisCacheAdapter: mocks.redis
}));

vi.mock('@fastgpt/service/common/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/common/logger')>();
  return {
    ...actual,
    getLogger: () => mocks.logger
  };
});

vi.mock('@fastgpt/service/core/ai/sandbox/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/ai/sandbox/config')>()),
  isAgentSandboxOpenSandboxConfigured: mocks.isAgentSandboxOpenSandboxConfigured
}));

vi.mock('@fastgpt/service/core/ai/sandbox/application/lease', () => ({
  withSandboxLease: mocks.withSandboxLease
}));

vi.mock('@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/config', () => ({
  getOpenSandboxClientConfig: mocks.getOpenSandboxClientConfig
}));

vi.mock('@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/opensandbox', () => ({
  createOpenSandboxResourceClient: mocks.createOpenSandboxResourceClient,
  disconnectSandbox: mocks.disconnectSandbox,
  killManagedOpenSandboxById: mocks.killManagedOpenSandboxById,
  listManagedOpenSandboxes: mocks.listManagedOpenSandboxes
}));

vi.mock('@fastgpt/service/core/ai/sandbox/infrastructure/volume/config', () => ({
  getVolumeManagerEnvConfig: mocks.getVolumeManagerEnvConfig
}));

vi.mock(
  '@fastgpt/service/core/ai/sandbox/infrastructure/volume/service',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@fastgpt/service/core/ai/sandbox/infrastructure/volume/service')
      >();
    return {
      ...actual,
      deleteSessionVolume: mocks.deleteSessionVolume,
      getOrphanVolumeMarkerKey: mocks.getOrphanVolumeMarkerKey,
      getSessionVolumeClaimName: mocks.getSessionVolumeClaimName,
      listSessionVolumes: mocks.listSessionVolumes
    };
  }
);

vi.mock('@fastgpt/service/common/s3/sources/sandbox', () => ({
  buildSandboxArchiveObjectKey: (sandboxId: string, generation: string) =>
    `sandbox/${sandboxId}/${generation}.tar.zst`
}));

vi.mock('@fastgpt/service/common/s3/utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/common/s3/utils')>();
  return {
    ...actual,
    scheduleS3Deletion: mocks.scheduleS3Deletion
  };
});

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

import {
  deleteSandboxResourcesBySource,
  deleteSandboxResource,
  deleteSandboxResourceWithinLease,
  deleteSkillEditSandboxes,
  reconcileOrphanSandboxResources,
  reconcileOrphanSandboxVolumes,
  retryStaleStoppingSandboxes,
  stopSandboxResource,
  stopSandboxResources,
  stopSandboxResourceWithinLease
} from '@fastgpt/service/core/ai/sandbox/application/resource';

const createResource = (overrides: Record<string, unknown> = {}) =>
  ({
    provider: 'opensandbox',
    sandboxId: 'sandbox-1',
    instanceId: 'remote-1',
    sourceType: ChatSourceTypeEnum.app,
    sourceId: 'app-1',
    userId: 'user-1',
    status: 'running',
    lastActiveAt: new Date('2026-07-01T00:00:00.000Z'),
    storage: {
      volumes: [
        {
          name: 'workspace',
          claimName: 'fastgpt-session-sandbox-1-current',
          mountPath: '/workspace'
        }
      ],
      mountPath: '/workspace',
      archive: {
        objectKey: 'sandbox/sandbox-1/gen1.tar.zst',
        generation: 'gen1',
        format: 'tar.zst',
        sizeBytes: 64,
        archivedAt: new Date('2026-07-01T00:00:00.000Z')
      }
    },
    ...overrides
  }) as any;

const createClaimed = (status: string, type: string) =>
  createResource({
    status,
    operation: {
      id: 'operation-1',
      type,
      phase: 'claimed',
      startedAt: new Date(),
      heartbeatAt: new Date()
    }
  });

describe('sandbox resource lifecycle', () => {
  const assertValid = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    resetDalRepoOverrides(sandboxRepoOverrides);
    sandboxRepoOverrides.advanceOperation = mocks.advanceSandboxOperation;
    sandboxRepoOverrides.claimOperation = mocks.claimSandboxOperation;
    sandboxRepoOverrides.completeOperation = mocks.completeSandboxOperation;
    sandboxRepoOverrides.deleteClaimed = mocks.deleteClaimedSandboxRecord;
    sandboxRepoOverrides.findStaleOperations = mocks.findStaleSandboxOperations;
    sandboxRepoOverrides.findBySandboxId = mocks.findSandboxInstanceBySandboxId;
    sandboxRepoOverrides.findExistingVolumeClaimNames = mocks.findExistingVolumeClaimNames;
    sandboxRepoOverrides.findOrphanReconcileSnapshotsBySandboxIds =
      mocks.findSandboxInstancesBySandboxIds;
    sandboxRepoOverrides.findManyBySource = mocks.findSandboxResourcesBySource;
    sandboxRepoOverrides.findBySkillIds = mocks.findSkillRelatedSandboxResources;
    sandboxRepoOverrides.markOperationFailed = mocks.markSandboxOperationFailed;
    sandboxRepoOverrides.touchOperationHeartbeat = mocks.touchSandboxOperationHeartbeat;
    mocks.isAgentSandboxOpenSandboxConfigured.mockReturnValue(true);
    mocks.getVolumeManagerEnvConfig.mockReturnValue({ volumeNamePrefix: 'fastgpt-session' });
    mocks.getOpenSandboxClientConfig.mockReturnValue({});
    mocks.listManagedOpenSandboxes.mockResolvedValue([]);
    mocks.findExistingVolumeClaimNames.mockResolvedValue([]);
    mocks.getOrphanVolumeMarkerKey.mockImplementation((claimName: string) => `orphan:${claimName}`);
    mocks.redis.get.mockResolvedValue(null);
    mocks.redis.set.mockResolvedValue(undefined);
    mocks.redis.delete.mockResolvedValue(undefined);
    mocks.withSandboxLease.mockImplementation(async ({ fn }: any) =>
      fn({ signal: new AbortController().signal, assertValid })
    );
    mocks.findSandboxInstanceBySandboxId.mockResolvedValue(createResource());
    mocks.claimSandboxOperation.mockImplementation(async ({ status, type }: any) =>
      createClaimed(status, type)
    );
    mocks.advanceSandboxOperation.mockResolvedValue(createClaimed('stopping', 'stop'));
    mocks.completeSandboxOperation.mockResolvedValue(createResource({ status: 'stopped' }));
    mocks.deleteClaimedSandboxRecord.mockResolvedValue(1);
    mocks.markSandboxOperationFailed.mockResolvedValue(true);
    mocks.deleteSessionVolume.mockResolvedValue(undefined);
    mocks.getSessionVolumeClaimName.mockImplementation(
      (storage: any) =>
        storage?.volumes?.find((volume: any) => volume.name === 'workspace')?.claimName
    );
    mocks.scheduleS3Deletion.mockResolvedValue(undefined);
    mocks.findSandboxResourcesBySource.mockResolvedValue([]);
    mocks.findSkillRelatedSandboxResources.mockResolvedValue([]);
    mocks.findStaleSandboxOperations.mockResolvedValue([]);
    mocks.disconnectSandbox.mockResolvedValue(undefined);
    mocks.findSandboxInstancesBySandboxIds.mockResolvedValue([]);
    mocks.createOpenSandboxResourceClient.mockImplementation(() => ({
      stop: vi.fn(async () => undefined),
      delete: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined)
    }));
  });

  it('claims running -> stopping before the opensandbox call and commits stopped', async () => {
    await stopSandboxResource(createResource());

    const client = await mocks.createOpenSandboxResourceClient.mock.results[0].value;
    expect(mocks.claimSandboxOperation).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'stopping', type: 'stop', matchLastActiveAt: true })
    );
    expect(mocks.claimSandboxOperation.mock.invocationCallOrder[0]).toBeLessThan(
      client.stop.mock.invocationCallOrder[0]
    );
    expect(mocks.advanceSandboxOperation).toHaveBeenCalledWith(
      expect.objectContaining({ operationId: 'operation-1', phase: 'providerStopped' })
    );
    expect(mocks.completeSandboxOperation).toHaveBeenCalledWith(
      expect.objectContaining({ fromStatus: 'stopping', status: 'stopped', unset: ['instanceId'] })
    );
  });

  it.each(['provisioning', 'restoring'])(
    'does not delete a recent failed %s operation whose remote call may still be active',
    async (status) => {
      mocks.findSandboxInstanceBySandboxId.mockResolvedValue(
        createResource({
          status,
          operation: {
            id: 'failed',
            type: status === 'provisioning' ? 'provision' : 'restore',
            phase: 'claimed',
            heartbeatAt: new Date(),
            error: 'request timed out'
          }
        })
      );
      await expect(deleteSandboxResource(createResource())).rejects.toThrow('isolation window');
      expect(mocks.createOpenSandboxResourceClient).not.toHaveBeenCalled();
      expect(mocks.claimSandboxOperation).not.toHaveBeenCalled();
    }
  );

  it('uses the cron candidate timestamp so a concurrent touch skips or loses the stop CAS', async () => {
    const candidate = createResource({
      lastActiveAt: new Date('2026-07-01T00:00:00.000Z')
    });
    // Short-circuit before Mongo CAS when freshly-read lastActiveAt already differs.
    mocks.findSandboxInstanceBySandboxId.mockResolvedValueOnce(
      createResource({ lastActiveAt: new Date('2026-07-01T00:01:00.000Z') })
    );

    await stopSandboxResource(candidate);

    expect(mocks.claimSandboxOperation).not.toHaveBeenCalled();
    expect(mocks.createOpenSandboxResourceClient).not.toHaveBeenCalled();

    // If a touch occurs between read and claim CAS, matchLastActiveAt rejects the stale CAS cleanly.
    mocks.findSandboxInstanceBySandboxId.mockResolvedValueOnce(createResource());
    mocks.claimSandboxOperation.mockResolvedValueOnce(null);

    await stopSandboxResource(candidate);

    expect(mocks.claimSandboxOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        resource: expect.objectContaining({ lastActiveAt: candidate.lastActiveAt }),
        matchLastActiveAt: true
      })
    );
    expect(mocks.createOpenSandboxResourceClient).not.toHaveBeenCalled();
  });

  it('writes cleanStoppedAt on clean stop and strips stale cleanStoppedAt while preserving consecutiveBackupFailures on regular/degraded stop', async () => {
    const lease = { signal: new AbortController().signal, assertValid };
    const [snap, cleanAt] = [new Date('2026-07-01T00:00:00Z'), new Date('2026-07-01T02:00:00Z')];
    const runStop = async (
      backupState: Record<string, unknown>,
      opts?: { cleanStoppedAt?: Date }
    ) => {
      const doc = createResource({ storage: { ...createResource().storage, backupState } });
      const op = (phase: string) => ({
        id: 'op-stop',
        type: 'stop',
        phase,
        startedAt: snap,
        heartbeatAt: snap
      });
      mocks.claimSandboxOperation.mockResolvedValueOnce({
        ...doc,
        status: 'stopping',
        operation: op('claimed')
      });
      mocks.advanceSandboxOperation.mockResolvedValueOnce({
        ...doc,
        status: 'stopping',
        operation: op('providerStopped')
      });
      await stopSandboxResourceWithinLease({ current: doc, lease, ...opts });
      return mocks.completeSandboxOperation.mock.lastCall?.[0];
    };
    const expectStop = (backupState: Record<string, unknown>) => ({
      status: 'stopped',
      unset: ['instanceId'],
      set: { storage: expect.objectContaining({ backupState }) }
    });
    expect(
      await runStop(
        { lastSnapshotAt: snap, consecutiveBackupFailures: 7 },
        { cleanStoppedAt: cleanAt }
      )
    ).toMatchObject(
      expectStop({ lastSnapshotAt: snap, cleanStoppedAt: cleanAt, consecutiveBackupFailures: 0 })
    );
    expect(
      await runStop({ lastSnapshotAt: snap, cleanStoppedAt: snap, consecutiveBackupFailures: 12 })
    ).toMatchObject(expectStop({ lastSnapshotAt: snap, consecutiveBackupFailures: 12 }));
  });

  it('keeps stopping with an operation error when provider stop fails', async () => {
    mocks.createOpenSandboxResourceClient.mockReturnValueOnce({
      stop: vi.fn(async () => {
        throw new Error('provider stop failed');
      }),
      delete: vi.fn(),
      close: vi.fn()
    });

    await expect(stopSandboxResource(createResource())).rejects.toThrow('provider stop failed');
    expect(mocks.markSandboxOperationFailed).toHaveBeenCalledWith(
      expect.objectContaining({
        operationId: 'operation-1',
        status: 'stopping',
        error: 'provider stop failed'
      })
    );
    expect(mocks.completeSandboxOperation).not.toHaveBeenCalled();
  });

  it('re-fences stale stopping operations before replaying provider stop', async () => {
    const stale = createClaimed('stopping', 'stop');
    stale.operation.heartbeatAt = new Date(0);
    mocks.findStaleSandboxOperations.mockResolvedValueOnce([stale]);
    mocks.findSandboxInstanceBySandboxId.mockResolvedValueOnce(stale);

    await retryStaleStoppingSandboxes(new Date('2026-07-10T00:00:00.000Z'));

    expect(mocks.findStaleSandboxOperations).toHaveBeenCalledWith({
      statuses: ['stopping'],
      now: new Date('2026-07-10T00:00:00.000Z'),
      heartbeatBefore: new Date('2026-07-09T23:59:00.000Z')
    });
    expect(mocks.claimSandboxOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        resource: stale,
        status: 'stopping',
        type: 'stop',
        matchLastActiveAt: false
      })
    );
    expect(mocks.createOpenSandboxResourceClient).toHaveBeenCalledTimes(1);
  });

  it('deletes container and volume, then atomically deletes record and schedules committed archive objectKey in tx', async () => {
    await deleteSandboxResource(createResource());

    const client = await mocks.createOpenSandboxResourceClient.mock.results[0].value;
    expect(client.delete).toHaveBeenCalledTimes(1);
    expect(mocks.deleteSessionVolume).toHaveBeenCalledWith('fastgpt-session-sandbox-1-current');
    expect(mocks.advanceSandboxOperation.mock.calls.map((call) => call[0].phase)).toEqual([
      'providerDeleted',
      'volumeDeleted'
    ]);
    expect(mocks.deleteClaimedSandboxRecord).toHaveBeenCalledWith(
      expect.objectContaining({ operationId: 'operation-1', tx: expect.anything() })
    );
    expect(mocks.scheduleS3Deletion).toHaveBeenCalledWith(
      expect.objectContaining({
        bucketName: 'private',
        key: 'sandbox/sandbox-1/gen1.tar.zst',
        delayMs: 0,
        tx: expect.anything()
      })
    );
  });

  it('skips S3 Outbox scheduling when the deleted sandbox has no committed non-empty archive', async () => {
    const noArchive = createResource({
      storage: {
        volumes: [
          {
            name: 'workspace',
            claimName: 'fastgpt-session-sandbox-1-current',
            mountPath: '/workspace'
          }
        ],
        mountPath: '/workspace'
      }
    });
    mocks.findSandboxInstanceBySandboxId
      .mockResolvedValueOnce(noArchive)
      .mockResolvedValueOnce(noArchive);
    const claimedNoArchive = {
      ...noArchive,
      status: 'deleting',
      operation: {
        id: 'operation-no-archive',
        type: 'delete',
        phase: 'claimed',
        startedAt: new Date(),
        heartbeatAt: new Date()
      }
    };
    mocks.claimSandboxOperation.mockResolvedValueOnce(claimedNoArchive);
    mocks.advanceSandboxOperation.mockImplementation(async ({ phase }: { phase: string }) => ({
      ...claimedNoArchive,
      operation: { ...claimedNoArchive.operation, phase }
    }));

    await deleteSandboxResource(noArchive);

    expect(mocks.scheduleS3Deletion).not.toHaveBeenCalled();
    expect(mocks.deleteClaimedSandboxRecord).toHaveBeenCalledWith(
      expect.objectContaining({ operationId: 'operation-no-archive', tx: expect.anything() })
    );
  });

  it('aborts deletion and marks operation failed when archive key Outbox scheduling fails inside tx', async () => {
    mocks.scheduleS3Deletion.mockRejectedValueOnce(new Error('outbox tx failed'));

    await expect(deleteSandboxResource(createResource())).rejects.toThrow('outbox tx failed');

    expect(mocks.markSandboxOperationFailed).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'deleting', error: 'outbox tx failed' })
    );
  });

  it.each([ChatSourceTypeEnum.app, ChatSourceTypeEnum.workflowBuilder] as const)(
    'queries and deletes only the requested %s source',
    async (sourceType) => {
      mocks.findSandboxResourcesBySource.mockResolvedValueOnce([createResource({ sourceType })]);

      await deleteSandboxResourcesBySource({ sourceType, sourceId: 'app-1' });

      expect(mocks.findSandboxResourcesBySource).toHaveBeenCalledExactlyOnceWith({
        sourceType,
        sourceId: 'app-1'
      });
      expect(mocks.withSandboxLease).toHaveBeenCalledTimes(1);
    }
  );

  it('does not acquire leases when the source has no resources', async () => {
    await deleteSandboxResourcesBySource({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1'
    });

    expect(mocks.withSandboxLease).not.toHaveBeenCalled();
  });

  it('uses the skill query for skill bulk deletion', async () => {
    const skill = createResource({
      sandboxId: 'skill-sandbox',
      sourceType: ChatSourceTypeEnum.skillEdit,
      sourceId: 'skill-1',
      userId: ChatSourceTypeEnum.skillEdit
    });
    mocks.findSkillRelatedSandboxResources.mockResolvedValueOnce([skill]);

    await deleteSkillEditSandboxes(['skill-1']);

    expect(mocks.findSandboxResourcesBySource).not.toHaveBeenCalled();
    expect(mocks.findSkillRelatedSandboxResources).toHaveBeenCalledWith({ skillIds: ['skill-1'] });
    expect(mocks.withSandboxLease).toHaveBeenCalledTimes(1);
  });

  it('records every failed resource after bulk deletion settles', async () => {
    const resources = [
      createResource({ sandboxId: 'sandbox-a' }),
      createResource({ sandboxId: 'sandbox-b' }),
      createResource({ sandboxId: 'sandbox-c' })
    ];
    mocks.findSandboxResourcesBySource.mockResolvedValueOnce(resources);
    mocks.withSandboxLease.mockImplementation(async ({ sandboxId, fn }: any) => {
      if (sandboxId === 'sandbox-a') throw new Error('delete a failed');
      if (sandboxId === 'sandbox-b') throw new Error('delete b failed');
      return fn({ signal: new AbortController().signal, assertValid });
    });

    await expect(
      deleteSandboxResourcesBySource({ sourceType: ChatSourceTypeEnum.app, sourceId: 'app-1' })
    ).rejects.toThrow('Failed to delete 2 sandbox resources');

    expect(mocks.withSandboxLease).toHaveBeenCalledTimes(3);
    expect(mocks.logger.error).toHaveBeenCalledWith('Failed to delete sandbox resources', {
      failureCount: 2,
      failures: [
        { sandboxId: 'sandbox-a', error: 'delete a failed' },
        { sandboxId: 'sandbox-b', error: 'delete b failed' }
      ]
    });
  });

  it('isolates failures while stopping a cron batch', async () => {
    mocks.createOpenSandboxResourceClient.mockReturnValueOnce({
      stop: vi.fn(async () => {
        throw new Error('stop failed');
      }),
      delete: vi.fn(),
      close: vi.fn()
    });

    await stopSandboxResources([createResource()]);

    expect(mocks.logger.error).toHaveBeenCalledWith(
      'Sandbox lifecycle operation failed',
      expect.objectContaining({
        operation: 'stop',
        sandboxId: 'sandbox-1',
        error: 'stop failed'
      })
    );
  });

  it('reconciles managed generation orphan PVCs while skipping no-generation or foreign-prefix PVCs without false warnings on referenced claims', async () => {
    const now = new Date('2026-07-10T01:00:00.000Z');
    const firstSeenExpired = String(now.getTime() - 31 * 60_000);
    const rawVolumes = [
      'fastgpt-session-legacy-referenced',
      'fastgpt-session-legacy-no-generation',
      'other-prefix-sandbox-1-0',
      'fastgpt-session-sandbox-1-0'
    ];
    mocks.listSessionVolumes.mockResolvedValueOnce(rawVolumes);
    mocks.findExistingVolumeClaimNames.mockImplementation(async ({ claimNames }: any) =>
      claimNames.filter((claim: string) => claim === 'fastgpt-session-legacy-referenced')
    );
    mocks.redis.get.mockImplementation(async (key: string) =>
      key === 'orphan:fastgpt-session-sandbox-1-0' ? firstSeenExpired : null
    );

    await reconcileOrphanSandboxVolumes({ now });

    expect(mocks.findExistingVolumeClaimNames).toHaveBeenCalledWith({ claimNames: rawVolumes });
    expect(mocks.logger.warn).toHaveBeenCalledTimes(3);
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      'Skipping unmanaged PVC during orphan volume reconciliation',
      { claimName: 'fastgpt-session-legacy-no-generation', volumeNamePrefix: 'fastgpt-session' }
    );
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      'Skipping unmanaged PVC during orphan volume reconciliation',
      { claimName: 'other-prefix-sandbox-1-0', volumeNamePrefix: 'fastgpt-session' }
    );
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      'Sandbox orphan reconciled',
      expect.objectContaining({
        operation: 'reconcile',
        resource: 'volume',
        errorCategory: 'orphan_reconciled',
        claimName: 'fastgpt-session-sandbox-1-0',
        sandboxId: 'sandbox-1'
      })
    );
    expect(mocks.redis.delete).toHaveBeenCalledWith('orphan:fastgpt-session-legacy-referenced');
    expect(mocks.deleteSessionVolume).toHaveBeenCalledWith('fastgpt-session-sandbox-1-0');
    expect(mocks.deleteSessionVolume).toHaveBeenCalledTimes(1);
  });

  it('reconciles young late containers with superseded operationId immediately while preserving current operation and running instance containers', async () => {
    const now = new Date('2026-07-10T01:00:00.000Z');
    const createdRecently = new Date(now.getTime() - 30_000);

    const lateDoc = createResource({
      sandboxId: 'sb-late',
      instanceId: undefined,
      status: 'provisioning',
      operation: {
        id: 'op-new',
        type: 'provision',
        phase: 'claimed',
        startedAt: createdRecently,
        heartbeatAt: createdRecently
      }
    });
    const activeProvisionDoc = createResource({
      sandboxId: 'sb-active',
      instanceId: undefined,
      status: 'provisioning',
      operation: {
        id: 'op-cur',
        type: 'provision',
        phase: 'claimed',
        startedAt: createdRecently,
        heartbeatAt: createdRecently
      }
    });
    const activeRunningDoc = createResource({
      sandboxId: 'sb-run',
      instanceId: 'c-run',
      status: 'running',
      operation: undefined
    });

    mocks.listManagedOpenSandboxes.mockResolvedValueOnce([
      {
        id: 'c-late',
        sessionId: 'sb-late',
        state: 'Running',
        createdAt: createdRecently,
        metadata: { app: 'fastgpt', sessionId: 'sb-late', operationId: 'op-old' }
      },
      {
        id: 'c-active',
        sessionId: 'sb-active',
        state: 'Running',
        createdAt: createdRecently,
        metadata: { app: 'fastgpt', sessionId: 'sb-active', operationId: 'op-cur' }
      },
      {
        id: 'c-run',
        sessionId: 'sb-run',
        state: 'Running',
        createdAt: createdRecently,
        metadata: { app: 'fastgpt', sessionId: 'sb-run', operationId: 'op-run' }
      }
    ]);
    mocks.findSandboxInstancesBySandboxIds
      .mockResolvedValueOnce([
        {
          sandboxId: lateDoc.sandboxId,
          status: lateDoc.status,
          instanceId: lateDoc.instanceId,
          operation: lateDoc.operation
        },
        {
          sandboxId: activeProvisionDoc.sandboxId,
          status: activeProvisionDoc.status,
          operation: activeProvisionDoc.operation
        },
        {
          sandboxId: activeRunningDoc.sandboxId,
          status: activeRunningDoc.status,
          instanceId: activeRunningDoc.instanceId
        }
      ])
      .mockResolvedValueOnce([
        {
          sandboxId: lateDoc.sandboxId,
          status: lateDoc.status,
          instanceId: lateDoc.instanceId,
          operation: lateDoc.operation
        }
      ]);

    await reconcileOrphanSandboxResources(now);

    expect(mocks.killManagedOpenSandboxById).toHaveBeenCalledTimes(1);
    expect(mocks.killManagedOpenSandboxById).toHaveBeenCalledWith(
      { sessionId: 'sb-late', remoteSandboxId: 'c-late' },
      {}
    );
  });

  it('restricts orphan container and volume reconciliation to the provided scope without touching unrelated sessions', async () => {
    const now = new Date('2026-07-10T01:00:00.000Z');
    const createdPastGrace = new Date(now.getTime() - 20 * 60_000);
    const firstSeenExpired = String(now.getTime() - 35 * 60_000);

    mocks.listManagedOpenSandboxes.mockResolvedValueOnce([
      {
        id: 'c-scoped',
        sessionId: 'app-scoped',
        state: 'Running',
        createdAt: createdPastGrace,
        metadata: { app: 'fastgpt', sessionId: 'app-scoped' }
      },
      {
        id: 'c-other',
        sessionId: 'app-other',
        state: 'Running',
        createdAt: createdPastGrace,
        metadata: { app: 'fastgpt', sessionId: 'app-other' }
      },
      {
        id: 'c-unlabeled',
        state: 'Running',
        createdAt: createdPastGrace,
        metadata: { app: 'fastgpt' }
      }
    ]);
    mocks.findSandboxInstancesBySandboxIds.mockResolvedValueOnce([]).mockResolvedValueOnce([]);

    // 仅传 sessionIds 时只清理目标会话，且不得扫描/修改未指定 claimNames 的持久卷
    await reconcileOrphanSandboxResources(now, {
      sessionIds: new Set(['app-scoped'])
    });

    expect(mocks.listSessionVolumes).not.toHaveBeenCalled();
    expect(mocks.findSandboxInstancesBySandboxIds).toHaveBeenCalledWith({
      sandboxIds: ['app-scoped']
    });
    expect(mocks.killManagedOpenSandboxById).toHaveBeenCalledTimes(1);
    expect(mocks.killManagedOpenSandboxById).toHaveBeenCalledWith(
      { sessionId: 'app-scoped', remoteSandboxId: 'c-scoped' },
      {}
    );

    vi.clearAllMocks();
    resetDalRepoOverrides(sandboxRepoOverrides);
    sandboxRepoOverrides.advanceOperation = mocks.advanceSandboxOperation;
    sandboxRepoOverrides.claimOperation = mocks.claimSandboxOperation;
    sandboxRepoOverrides.completeOperation = mocks.completeSandboxOperation;
    sandboxRepoOverrides.deleteClaimed = mocks.deleteClaimedSandboxRecord;
    sandboxRepoOverrides.findStaleOperations = mocks.findStaleSandboxOperations;
    sandboxRepoOverrides.findBySandboxId = mocks.findSandboxInstanceBySandboxId;
    sandboxRepoOverrides.findExistingVolumeClaimNames = mocks.findExistingVolumeClaimNames;
    sandboxRepoOverrides.findOrphanReconcileSnapshotsBySandboxIds =
      mocks.findSandboxInstancesBySandboxIds;
    sandboxRepoOverrides.findManyBySource = mocks.findSandboxResourcesBySource;
    sandboxRepoOverrides.findBySkillIds = mocks.findSkillRelatedSandboxResources;
    sandboxRepoOverrides.markOperationFailed = mocks.markSandboxOperationFailed;
    sandboxRepoOverrides.touchOperationHeartbeat = mocks.touchSandboxOperationHeartbeat;
    mocks.isAgentSandboxOpenSandboxConfigured.mockReturnValue(true);
    mocks.getOpenSandboxClientConfig.mockReturnValue({});
    mocks.getVolumeManagerEnvConfig.mockReturnValue({ volumeNamePrefix: 'fastgpt-session' });
    mocks.withSandboxLease.mockImplementation(
      async ({ fn }: { fn: (lease: any) => Promise<void> }) =>
        fn({ signal: new AbortController().signal, assertValid: vi.fn() })
    );
    mocks.findExistingVolumeClaimNames.mockResolvedValue([]);
    mocks.listSessionVolumes.mockResolvedValueOnce([
      'fastgpt-session-scoped-0',
      'fastgpt-session-unrelated-0'
    ]);
    mocks.listManagedOpenSandboxes.mockResolvedValueOnce([]);
    mocks.redis.get.mockResolvedValue(firstSeenExpired);

    await reconcileOrphanSandboxVolumes({
      now,
      scope: {
        claimNames: new Set(['fastgpt-session-scoped-0'])
      }
    });

    expect(mocks.findExistingVolumeClaimNames).toHaveBeenCalledWith({
      claimNames: ['fastgpt-session-scoped-0']
    });
    expect(mocks.deleteSessionVolume).toHaveBeenCalledTimes(1);
    expect(mocks.deleteSessionVolume).toHaveBeenCalledWith('fastgpt-session-scoped-0');
  });

  it('deletes purely archived opensandbox resource without requiring OpenSandbox control plane config', async () => {
    mocks.isAgentSandboxOpenSandboxConfigured.mockReturnValue(false);
    const archivedResource = createResource({
      status: 'archived',
      instanceId: undefined,
      storage: {
        archive: {
          objectKey: 'sandbox/sandbox-1/gen1.tar.zst',
          generation: 'gen1',
          format: 'tar.zst',
          sizeBytes: 32,
          archivedAt: new Date('2026-07-01T00:00:00Z')
        }
      }
    });
    const claimedArchived = {
      ...archivedResource,
      status: 'deleting',
      operation: {
        id: 'operation-archived-del',
        type: 'delete',
        phase: 'claimed',
        previousStatus: 'archived'
      }
    };
    mocks.claimSandboxOperation.mockResolvedValueOnce(claimedArchived);
    mocks.advanceSandboxOperation.mockImplementation(async ({ phase }: { phase: string }) => ({
      ...claimedArchived,
      operation: { ...claimedArchived.operation, phase }
    }));

    await deleteSandboxResourceWithinLease({
      current: archivedResource,
      lease: { signal: new AbortController().signal, assertValid: vi.fn() } as any
    });

    expect(mocks.createOpenSandboxResourceClient).not.toHaveBeenCalled();
    expect(mocks.scheduleS3Deletion).toHaveBeenCalledWith(
      expect.objectContaining({
        bucketName: 'private',
        key: 'sandbox/sandbox-1/gen1.tar.zst',
        delayMs: 0,
        tx: expect.anything()
      })
    );
    expect(mocks.deleteClaimedSandboxRecord).toHaveBeenCalledWith(
      expect.objectContaining({ operationId: 'operation-archived-del', tx: expect.anything() })
    );
  });

  it('shares a single listManagedOpenSandboxes call across container/volume reconciliation and skips listing when all volumes are referenced', async () => {
    const now = new Date('2026-07-10T01:00:00.000Z');
    mocks.isAgentSandboxOpenSandboxConfigured.mockReturnValue(true);
    mocks.getOpenSandboxClientConfig.mockReturnValue({});
    mocks.getVolumeManagerEnvConfig.mockReturnValue({ volumeNamePrefix: 'fastgpt-session' });
    mocks.listManagedOpenSandboxes.mockResolvedValue([]);
    mocks.listSessionVolumes.mockResolvedValue(['fastgpt-session-orphan-0']);
    mocks.findExistingVolumeClaimNames.mockResolvedValue([]);

    await reconcileOrphanSandboxResources(now);
    expect(mocks.listManagedOpenSandboxes).toHaveBeenCalledTimes(1);

    vi.clearAllMocks();
    resetDalRepoOverrides(sandboxRepoOverrides);
    sandboxRepoOverrides.advanceOperation = mocks.advanceSandboxOperation;
    sandboxRepoOverrides.claimOperation = mocks.claimSandboxOperation;
    sandboxRepoOverrides.completeOperation = mocks.completeSandboxOperation;
    sandboxRepoOverrides.deleteClaimed = mocks.deleteClaimedSandboxRecord;
    sandboxRepoOverrides.findStaleOperations = mocks.findStaleSandboxOperations;
    sandboxRepoOverrides.findBySandboxId = mocks.findSandboxInstanceBySandboxId;
    sandboxRepoOverrides.findExistingVolumeClaimNames = mocks.findExistingVolumeClaimNames;
    sandboxRepoOverrides.findOrphanReconcileSnapshotsBySandboxIds =
      mocks.findSandboxInstancesBySandboxIds;
    sandboxRepoOverrides.findManyBySource = mocks.findSandboxResourcesBySource;
    sandboxRepoOverrides.findBySkillIds = mocks.findSkillRelatedSandboxResources;
    sandboxRepoOverrides.markOperationFailed = mocks.markSandboxOperationFailed;
    sandboxRepoOverrides.touchOperationHeartbeat = mocks.touchSandboxOperationHeartbeat;
    mocks.isAgentSandboxOpenSandboxConfigured.mockReturnValue(true);
    mocks.getOpenSandboxClientConfig.mockReturnValue({});
    mocks.getVolumeManagerEnvConfig.mockReturnValue({ volumeNamePrefix: 'fastgpt-session' });
    mocks.listSessionVolumes.mockResolvedValue(['fastgpt-session-active-0']);
    mocks.findExistingVolumeClaimNames.mockResolvedValue(['fastgpt-session-active-0']);

    await reconcileOrphanSandboxVolumes({ now });
    expect(mocks.listManagedOpenSandboxes).not.toHaveBeenCalled();
    expect(mocks.redis.delete).toHaveBeenCalledTimes(1);
  });

  it('does not suppress old-generation orphan PVC when Mongo holds a different active claimName for the running session', async () => {
    const now = new Date('2026-07-10T01:00:00.000Z');
    const firstSeenExpired = String(now.getTime() - 31 * 60_000);
    const oldClaim = 'fastgpt-session-sb-gen-0';
    const newClaim = 'fastgpt-session-sb-gen-11223344';

    mocks.listSessionVolumes.mockResolvedValueOnce([oldClaim, newClaim]);
    mocks.findExistingVolumeClaimNames.mockImplementation(async ({ claimNames }: any) =>
      claimNames.includes(newClaim) ? [newClaim] : []
    );
    mocks.findSandboxInstancesBySandboxIds.mockResolvedValueOnce([
      createResource({
        sandboxId: 'sb-gen',
        status: 'running',
        storage: {
          volumes: [{ name: 'workspace', claimName: newClaim }]
        }
      })
    ]);
    mocks.listManagedOpenSandboxes.mockResolvedValueOnce([
      {
        id: 'remote-gen-2',
        sessionId: 'sb-gen',
        createdAt: new Date('2026-07-10T00:50:00.000Z')
      }
    ]);
    mocks.redis.get.mockResolvedValueOnce(firstSeenExpired);

    await reconcileOrphanSandboxVolumes({ now });

    expect(mocks.deleteSessionVolume).toHaveBeenCalledExactlyOnceWith(oldClaim);
  });

  it('fails closed when deleting a sandbox whose persisted status, sourceType, or operation metadata degraded to unknown', async () => {
    const baseOperation = {
      id: 'op-stale-1',
      type: 'provision' as const,
      phase: 'claimed',
      startedAt: new Date(0),
      heartbeatAt: new Date(0)
    };
    const unknownCases = [
      createResource({ status: UNKNOWN_ENUM_VALUE }),
      createResource({ sourceType: UNKNOWN_ENUM_VALUE }),
      createResource({
        status: 'provisioning',
        operation: { ...baseOperation, type: UNKNOWN_ENUM_VALUE }
      }),
      createResource({
        status: 'provisioning',
        operation: { ...baseOperation, previousStatus: UNKNOWN_ENUM_VALUE }
      })
    ];

    for (const unknownResource of unknownCases) {
      await expect(
        deleteSandboxResourceWithinLease({
          current: unknownResource,
          lease: { signal: new AbortController().signal, assertValid: vi.fn() } as any
        })
      ).rejects.toBeInstanceOf(SandboxLifecycleStateError);
    }

    expect(mocks.claimSandboxOperation).not.toHaveBeenCalled();
    expect(mocks.createOpenSandboxResourceClient).not.toHaveBeenCalled();
  });

  it('fails closed before destroying container or volume when preflight rejects mixed tx repos, and deletes on OceanBase post-OB-2', async () => {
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
    const restoreMongo = () => {
      configureDbRuntime({
        dialect: 'mongo',
        mainWriteUrl: 'mongodb://127.0.0.1:27017/fastgpt',
        transactionRunner: mongoTxSpy
      });
    };
    const lease = { signal: new AbortController().signal, assertValid: vi.fn() } as any;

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

      // 1. 已知带归档实例：在 claimOperation 与远端容器/卷销毁前即被 fail-closed 拒绝
      await expect(
        deleteSandboxResourceWithinLease({
          current: createResource(),
          lease
        })
      ).rejects.toThrow(DbConfigurationError);
      expect(mocks.claimSandboxOperation).not.toHaveBeenCalled();
      expect(mocks.createOpenSandboxResourceClient).not.toHaveBeenCalled();
      expect(mocks.deleteSessionVolume).not.toHaveBeenCalled();
      expect(obTxSpy).not.toHaveBeenCalled();
      expect(mongoTxSpy).not.toHaveBeenCalled();

      // 2. TOCTOU：预读无归档，但 claimOperation 返回的新快照带归档；仍在不可逆远端删除前 fail-closed 拒绝
      const noArchive = createResource({
        storage: {
          volumes: [
            {
              name: 'workspace',
              claimName: 'fastgpt-session-sandbox-1-current',
              mountPath: '/workspace'
            }
          ],
          mountPath: '/workspace'
        }
      });
      mocks.claimSandboxOperation.mockResolvedValueOnce(createClaimed('deleting', 'delete'));
      await expect(
        deleteSandboxResourceWithinLease({
          current: noArchive,
          lease
        })
      ).rejects.toThrow(DbConfigurationError);
      expect(mocks.createOpenSandboxResourceClient).not.toHaveBeenCalled();
      expect(mocks.deleteSessionVolume).not.toHaveBeenCalled();
      expect(obTxSpy).not.toHaveBeenCalled();

      // 3. 无归档实例：动态裁剪 S3TtlRepoToken，在混合模式下直接走 OceanBase 事务完成删除
      resolveDialectSpy.mockRestore();
      const claimedNoArchive = {
        ...noArchive,
        status: 'deleting',
        operation: {
          id: 'op-hybrid-no-archive',
          type: 'delete',
          phase: 'claimed',
          startedAt: new Date(),
          heartbeatAt: new Date()
        }
      };
      mocks.claimSandboxOperation.mockResolvedValueOnce(claimedNoArchive);
      mocks.advanceSandboxOperation.mockImplementation(async ({ phase }: { phase: string }) => ({
        ...claimedNoArchive,
        operation: { ...claimedNoArchive.operation, phase }
      }));
      mocks.findSandboxInstanceBySandboxId.mockResolvedValueOnce(noArchive);
      await deleteSandboxResourceWithinLease({ current: noArchive, lease });
      expect(obTxSpy).toHaveBeenCalledTimes(1);
      expect(mongoTxSpy).not.toHaveBeenCalled();
      expect(mocks.scheduleS3Deletion).not.toHaveBeenCalled();
      expect(mocks.deleteClaimedSandboxRecord).toHaveBeenCalledWith(
        expect.objectContaining({ operationId: 'op-hybrid-no-archive', tx: expect.anything() })
      );

      // 3b. OB-2 合入后 S3TtlRepoToken 已支持 OceanBase：带归档实例在真实混合模式下走 OceanBase 事务并登记 Outbox。
      obTxSpy.mockClear();
      mocks.deleteClaimedSandboxRecord.mockClear();
      const claimedWithArchive = createClaimed('deleting', 'delete');
      mocks.claimSandboxOperation.mockResolvedValueOnce(claimedWithArchive);
      mocks.advanceSandboxOperation.mockImplementation(async ({ phase }: { phase: string }) => ({
        ...claimedWithArchive,
        operation: { ...claimedWithArchive.operation, phase }
      }));
      await deleteSandboxResourceWithinLease({ current: createResource(), lease });
      expect(obTxSpy).toHaveBeenCalledTimes(1);
      expect(mongoTxSpy).not.toHaveBeenCalled();
      expect(mocks.deleteClaimedSandboxRecord).toHaveBeenCalledWith(
        expect.objectContaining({
          operationId: claimedWithArchive.operation.id,
          tx: expect.anything()
        })
      );
      expect(mocks.scheduleS3Deletion).toHaveBeenCalledWith(
        expect.objectContaining({
          bucketName: 'private',
          key: 'sandbox/sandbox-1/gen1.tar.zst',
          delayMs: 0,
          tx: expect.anything()
        })
      );

      // 4. 事务内 TOCTOU：claimed 无归档，但事务内复核发现新写入归档，中止事务不删库也不越界访问 S3TtlRepoToken
      mocks.scheduleS3Deletion.mockClear();
      mocks.claimSandboxOperation.mockResolvedValueOnce(claimedNoArchive);
      mocks.advanceSandboxOperation.mockImplementation(async ({ phase }: { phase: string }) => ({
        ...claimedNoArchive,
        operation: { ...claimedNoArchive.operation, phase }
      }));
      mocks.deleteClaimedSandboxRecord.mockClear();
      mocks.findSandboxInstanceBySandboxId.mockResolvedValueOnce(createResource());
      await expect(deleteSandboxResourceWithinLease({ current: noArchive, lease })).rejects.toThrow(
        /archive changed after delete claim/
      );
      expect(mocks.deleteClaimedSandboxRecord).not.toHaveBeenCalled();
      expect(mocks.scheduleS3Deletion).not.toHaveBeenCalled();
    } finally {
      resolveDialectSpy.mockRestore();
      await closeDbRuntime();
      restoreMongo();
    }
  });
});
