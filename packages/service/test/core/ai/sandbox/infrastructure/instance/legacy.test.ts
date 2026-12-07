import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { redisCacheAdapter } from '@fastgpt/dal/redis/adapter';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { SandboxInstanceStatusEnum } from '@fastgpt/global/core/ai/sandbox/constants';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { sandboxMigrationId, SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import * as dialectModule from '@fastgpt/service/common/db/dialect';
import * as leaseModule from '@fastgpt/service/core/ai/sandbox/application/lease';
import { reconcileOrphanSandboxVolumes } from '@fastgpt/service/core/ai/sandbox/application/resource';
import * as sandboxConfigModule from '@fastgpt/service/core/ai/sandbox/config';
import * as legacyModule from '@fastgpt/service/core/ai/sandbox/infrastructure/instance/legacy';
import {
  findExistingSandboxVolumeClaimNames,
  findLegacySandboxInstanceBySandboxId,
  findLegacySandboxInstancesBySandboxIds,
  hasPendingLegacySandboxInstance
} from '@fastgpt/service/core/ai/sandbox/infrastructure/instance/legacy';
import * as volumeConfigModule from '@fastgpt/service/core/ai/sandbox/infrastructure/volume/config';
import * as volumeServiceModule from '@fastgpt/service/core/ai/sandbox/infrastructure/volume/service';
import {
  getLegacySandboxInstanceCollection,
  LEGACY_SANDBOX_INSTANCE_COLLECTION_NAME
} from '@fastgpt/service/core/ai/sandbox/legacy/mongo/v2Collection';
import { getSandboxInstanceCollection } from '@test/utils/sandboxInstanceFixture';
import { getSystemMigrationStateCollection } from '@test/utils/systemMigrationFixture';

const prefix = 'sandbox-legacy-bridge-test-';
const oldDate = new Date('2026-01-01T00:00:00.000Z');

const createAppIdentity = () => {
  const id = getNanoid();
  return {
    sandboxId: `${prefix}sb-${id}`,
    sourceId: `${prefix}app-${id}`,
    userId: `${prefix}user-${id}`
  };
};

describe('sandbox v2 legacy bridge and dialect gating', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    await getSandboxInstanceCollection().deleteMany({ sandboxId: { $regex: `^${prefix}` } });
    await getLegacySandboxInstanceCollection().deleteMany({ sandboxId: { $regex: `^${prefix}` } });
    await getSystemMigrationStateCollection().deleteOne({ _id: sandboxMigrationId });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps legacy v2 collection handle isolated on agent_sandbox_instances_v2', () => {
    expect(LEGACY_SANDBOX_INSTANCE_COLLECTION_NAME).toBe('agent_sandbox_instances_v2');
    expect(getLegacySandboxInstanceCollection().collectionName).toBe('agent_sandbox_instances_v2');
  });

  it('unions volume claimNames from both v3 and read-only v2 collections', async () => {
    const v3Identity = createAppIdentity();
    const v2Identity = createAppIdentity();

    await getSandboxInstanceCollection().insertOne({
      provider: 'opensandbox',
      sourceType: ChatSourceTypeEnum.app,
      ...v3Identity,
      teamId: 'team-vol',
      status: SandboxInstanceStatusEnum.running,
      storage: {
        volumes: [
          { name: 'workspace', claimName: 'fastgpt-session-v3-claim', mountPath: '/home/sandbox' }
        ]
      },
      lastActiveAt: oldDate,
      createdAt: oldDate
    });
    await getLegacySandboxInstanceCollection().insertOne({
      provider: 'opensandbox',
      sourceType: ChatSourceTypeEnum.app,
      ...v2Identity,
      teamId: 'team-vol',
      status: SandboxInstanceStatusEnum.stopped,
      storage: {
        volumes: [
          { name: 'workspace', claimName: 'fastgpt-session-v2-claim', mountPath: '/workspace' }
        ]
      },
      lastActiveAt: oldDate,
      createdAt: oldDate
    });

    const found = await findExistingSandboxVolumeClaimNames([
      'fastgpt-session-v3-claim',
      'fastgpt-session-v2-claim',
      'fastgpt-session-orphan-claim'
    ]);
    expect(found).toEqual(new Set(['fastgpt-session-v3-claim', 'fastgpt-session-v2-claim']));
  });

  it('gates pending legacy v2 records only before sandboxMigrationId succeeds and exposes read-only v2 lookups', async () => {
    const appIdentity = createAppIdentity();
    const deletingIdentity = createAppIdentity();
    const skillId = `${prefix}skill-${getNanoid()}`;
    const skillSandboxId = `${prefix}skill-sb-${getNanoid()}`;
    const migrationStateCol = getSystemMigrationStateCollection();

    await getLegacySandboxInstanceCollection().insertMany([
      {
        provider: 'sealosdevbox',
        sourceType: ChatSourceTypeEnum.app,
        ...appIdentity,
        status: SandboxInstanceStatusEnum.running,
        lastActiveAt: oldDate,
        createdAt: oldDate
      },
      {
        provider: 'sealosdevbox',
        sourceType: ChatSourceTypeEnum.app,
        ...deletingIdentity,
        status: SandboxInstanceStatusEnum.deleting,
        lastActiveAt: oldDate,
        createdAt: oldDate
      },
      {
        provider: 'opensandbox',
        sourceType: ChatSourceTypeEnum.skillEdit,
        sourceId: skillId,
        userId: ChatSourceTypeEnum.skillEdit,
        sandboxId: skillSandboxId,
        status: SandboxInstanceStatusEnum.stopped,
        lastActiveAt: oldDate,
        createdAt: oldDate
      }
    ]);

    await expect(
      hasPendingLegacySandboxInstance({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appIdentity.sourceId,
        userId: appIdentity.userId
      })
    ).resolves.toBe(true);
    await expect(
      hasPendingLegacySandboxInstance({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appIdentity.sourceId,
        userId: 'other-user'
      })
    ).resolves.toBe(false);
    await expect(
      hasPendingLegacySandboxInstance({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: deletingIdentity.sourceId,
        userId: deletingIdentity.userId
      })
    ).resolves.toBe(false);
    await expect(
      hasPendingLegacySandboxInstance({
        sourceType: ChatSourceTypeEnum.skillEdit,
        sourceId: skillId
      })
    ).resolves.toBe(true);

    await migrationStateCol.insertOne({
      _id: sandboxMigrationId,
      status: SystemMigrationStatusEnum.failed
    });
    await expect(
      hasPendingLegacySandboxInstance({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appIdentity.sourceId,
        userId: appIdentity.userId
      })
    ).resolves.toBe(true);

    await migrationStateCol.updateOne(
      { _id: sandboxMigrationId },
      { $set: { status: SystemMigrationStatusEnum.succeeded } }
    );
    await expect(
      hasPendingLegacySandboxInstance({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appIdentity.sourceId,
        userId: appIdentity.userId
      })
    ).resolves.toBe(false);
    await expect(
      hasPendingLegacySandboxInstance({
        sourceType: ChatSourceTypeEnum.skillEdit,
        sourceId: skillId
      })
    ).resolves.toBe(false);

    const legacyDocs = await findLegacySandboxInstancesBySandboxIds([
      appIdentity.sandboxId,
      skillSandboxId,
      `${prefix}missing`
    ]);
    expect(legacyDocs.map((item) => item.sandboxId).sort()).toEqual(
      [appIdentity.sandboxId, skillSandboxId].sort()
    );
    expect(
      (await findLegacySandboxInstanceBySandboxId({ sandboxId: skillSandboxId }))?.status
    ).toBe(SandboxInstanceStatusEnum.stopped);
    expect(
      await findLegacySandboxInstanceBySandboxId({ sandboxId: `${prefix}missing` })
    ).toBeNull();
  });

  it('short-circuits all legacy v2 queries without touching Mongo when hasLegacyMongoSource is false', async () => {
    const v3Identity = createAppIdentity();
    const v2Identity = createAppIdentity();
    await getSandboxInstanceCollection().insertOne({
      provider: 'opensandbox',
      sourceType: ChatSourceTypeEnum.app,
      ...v3Identity,
      teamId: 'team-ob',
      status: SandboxInstanceStatusEnum.running,
      storage: {
        volumes: [
          { name: 'workspace', claimName: 'fastgpt-session-v3-only', mountPath: '/home/sandbox' }
        ]
      },
      lastActiveAt: oldDate,
      createdAt: oldDate
    });
    await getLegacySandboxInstanceCollection().insertOne({
      provider: 'opensandbox',
      sourceType: ChatSourceTypeEnum.app,
      ...v2Identity,
      teamId: 'team-ob',
      status: SandboxInstanceStatusEnum.running,
      storage: {
        volumes: [
          { name: 'workspace', claimName: 'fastgpt-session-v2-ignored', mountPath: '/workspace' }
        ]
      },
      lastActiveAt: oldDate,
      createdAt: oldDate
    });

    vi.spyOn(dialectModule, 'hasLegacyMongoSource').mockReturnValue(false);

    await expect(
      hasPendingLegacySandboxInstance({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: v2Identity.sourceId,
        userId: v2Identity.userId
      })
    ).resolves.toBe(false);
    await expect(findLegacySandboxInstancesBySandboxIds([v2Identity.sandboxId])).resolves.toEqual(
      []
    );
    await expect(
      findLegacySandboxInstanceBySandboxId({ sandboxId: v2Identity.sandboxId })
    ).resolves.toBeNull();
    await expect(
      findExistingSandboxVolumeClaimNames(['fastgpt-session-v3-only', 'fastgpt-session-v2-ignored'])
    ).resolves.toEqual(new Set(['fastgpt-session-v3-only']));
  });

  it('preserves PVC references for stopped v3 and v2 instances with single-object storage.volumes across 31-minute GC rounds and in-lock recheck', async () => {
    const v3Id = `${prefix}v3single`;
    const v2Id = `${prefix}v2single`;
    const v3Claim = `fastgpt-session-${v3Id}-0`;
    const v2Claim = `fastgpt-session-${v2Id}-0`;

    await getSandboxInstanceCollection().insertOne({
      provider: 'opensandbox',
      sourceType: ChatSourceTypeEnum.app,
      sandboxId: v3Id,
      sourceId: `${prefix}app-v3-single`,
      userId: `${prefix}user-v3-single`,
      teamId: 'team-vol-single',
      status: SandboxInstanceStatusEnum.stopped,
      storage: {
        volumes: { claimName: v3Claim }
      },
      lastActiveAt: oldDate,
      createdAt: oldDate
    });
    await getLegacySandboxInstanceCollection().insertOne({
      provider: 'opensandbox',
      sourceType: ChatSourceTypeEnum.app,
      sandboxId: v2Id,
      sourceId: `${prefix}app-v2-single`,
      userId: `${prefix}user-v2-single`,
      teamId: 'team-vol-single',
      status: SandboxInstanceStatusEnum.stopped,
      storage: {
        volumes: { claimName: v2Claim }
      },
      lastActiveAt: oldDate,
      createdAt: oldDate
    });

    // 1. 权威卷引用查询与 v2 窄快照均须保留单对象 storage.volumes 的 claimName
    await expect(findExistingSandboxVolumeClaimNames([v3Claim, v2Claim])).resolves.toEqual(
      new Set([v3Claim, v2Claim])
    );
    await expect(findLegacySandboxInstancesBySandboxIds([v2Id])).resolves.toEqual([
      expect.objectContaining({
        sandboxId: v2Id,
        status: SandboxInstanceStatusEnum.stopped,
        storage: { volumes: [{ claimName: v2Claim }] }
      })
    ]);
    await expect(findLegacySandboxInstanceBySandboxId({ sandboxId: v2Id })).resolves.toEqual(
      expect.objectContaining({
        sandboxId: v2Id,
        storage: { volumes: [{ claimName: v2Claim }] }
      })
    );

    // 2. 以真实 Mongo + 删除替身连续执行两轮孤儿卷 GC（间隔 31 分钟，无运行容器），v2/v3 均不得触发删除
    const redisStore = new Map<string, string>();
    vi.spyOn(redisCacheAdapter, 'get').mockImplementation(
      async (key) => redisStore.get(key) ?? null
    );
    vi.spyOn(redisCacheAdapter, 'set').mockImplementation(async ({ key, value }) => {
      redisStore.set(key, value);
    });
    vi.spyOn(redisCacheAdapter, 'delete').mockImplementation(async (key) => redisStore.delete(key));
    vi.spyOn(sandboxConfigModule, 'isAgentSandboxOpenSandboxConfigured').mockReturnValue(true);
    vi.spyOn(volumeConfigModule, 'getVolumeManagerEnvConfig').mockReturnValue({
      url: 'http://volume-manager.test',
      volumeNamePrefix: 'fastgpt-session'
    });
    vi.spyOn(volumeServiceModule, 'listSessionVolumes').mockResolvedValue([v3Claim, v2Claim]);
    const deleteVolumeSpy = vi
      .spyOn(volumeServiceModule, 'deleteSessionVolume')
      .mockResolvedValue(undefined);
    const leaseSpy = vi.spyOn(leaseModule, 'withSandboxLease').mockImplementation(async ({ fn }) =>
      fn({
        signal: new AbortController().signal,
        assertValid: () => undefined
      })
    );

    const t0 = new Date('2026-07-10T00:00:00.000Z');
    const t1 = new Date(t0.getTime() + 31 * 60_000);
    const scope = { claimNames: new Set([v3Claim, v2Claim]) };

    await reconcileOrphanSandboxVolumes({
      now: t0,
      scope,
      getManagedContainers: async () => []
    });
    await reconcileOrphanSandboxVolumes({
      now: t1,
      scope,
      getManagedContainers: async () => []
    });

    expect(deleteVolumeSpy).not.toHaveBeenCalled();
    expect(redisStore.size).toBe(0);

    // 3. 显式覆盖宽限期到期后的锁内复查路径：预埋过期观察标记并模拟首扫未命中，锁内复查直连真实 Mongo 仍保留 v2/v3 PVC
    const v3Marker = volumeServiceModule.getOrphanVolumeMarkerKey(v3Claim);
    const v2Marker = volumeServiceModule.getOrphanVolumeMarkerKey(v2Claim);
    redisStore.set(v3Marker, String(t0.getTime()));
    redisStore.set(v2Marker, String(t0.getTime()));

    const realFindClaims = legacyModule.findExistingSandboxVolumeClaimNames;
    let calls = 0;
    vi.spyOn(legacyModule, 'findExistingSandboxVolumeClaimNames').mockImplementation(
      async (claimNames) => {
        calls += 1;
        if (calls === 1) return new Set();
        return realFindClaims(claimNames);
      }
    );

    await reconcileOrphanSandboxVolumes({
      now: t1,
      scope,
      getManagedContainers: async () => []
    });

    expect(leaseSpy).toHaveBeenCalledTimes(2);
    expect(deleteVolumeSpy).not.toHaveBeenCalled();
    expect(redisStore.has(v3Marker)).toBe(false);
    expect(redisStore.has(v2Marker)).toBe(false);
  });
});
