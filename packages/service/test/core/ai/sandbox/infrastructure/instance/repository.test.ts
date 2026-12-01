import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  sandboxMigrationId,
  systemMigrationStateCollectionName,
  SystemMigrationStatusEnum
} from '@fastgpt/global/migration/constants';
import {
  getLegacySandboxInstanceCollection,
  MongoSandboxInstance
} from '@fastgpt/service/core/ai/sandbox/infrastructure/instance/schema';
import {
  advanceSandboxOperation,
  backfillSandboxInstanceTeamId,
  claimSandboxOperation,
  completeSandboxOperation,
  countActiveSandboxInstances,
  countSandboxArchiveCandidates,
  createSandboxProvisioningInstance,
  deleteClaimedSandboxRecord,
  findExistingSandboxVolumeClaimNames,
  findInactiveRunningSandboxResources,
  findLegacySandboxInstanceBySandboxId,
  findLegacySandboxInstancesBySandboxIds,
  findSandboxArchiveCandidates,
  findSandboxOpsInstancesPage,
  findStaleSandboxOperations,
  getSandboxOpsOverviewStats,
  hasPendingLegacySandboxInstance,
  markSandboxOperationFailed,
  touchRunningSandboxInstance,
  updateSandboxInstanceRecordBySandboxId,
  type SandboxArchiveCandidateSnapshot,
  type SandboxResourceDoc
} from '@fastgpt/service/core/ai/sandbox/infrastructure/instance/repository';
import {
  SandboxInstanceStatusEnum,
  SandboxOperationTypeEnum
} from '@fastgpt/service/core/ai/sandbox/constants';
import { canResumeSandboxOperation } from '@fastgpt/service/core/ai/sandbox/application/lifecycle/utils';
import { getSandboxImageStoredForms } from '@fastgpt/service/core/ai/sandbox/application/runtime/image';

const prefix = 'lifecycle-repository-';
const oldDate = new Date('2025-01-01T00:00:00.000Z');

const createAppIdentity = () => ({
  sourceId: `${prefix}app-${getNanoid()}`,
  userId: `${prefix}user-${getNanoid()}`,
  sandboxId: `${prefix}${getNanoid()}`
});

const collectArchiveCandidates = async (inactiveBefore: Date, limit = 20) => {
  const resources: SandboxArchiveCandidateSnapshot[] = [];
  let after: { lastActiveAt: Date; _id: unknown } | undefined;
  while (true) {
    const page = await findSandboxArchiveCandidates({
      statuses: [SandboxInstanceStatusEnum.stopped],
      inactiveBefore,
      after,
      limit
    });
    if (page.length === 0) break;
    resources.push(...page);
    const last = page[page.length - 1];
    after = { lastActiveAt: last.lastActiveAt, _id: last._id };
    if (page.length < limit) break;
  }
  return resources;
};

describe('sandbox instance lifecycle repository', () => {
  beforeAll(async () => {
    await MongoSandboxInstance.init();
  });

  beforeEach(async () => {
    await MongoSandboxInstance.deleteMany({ sandboxId: new RegExp(`^${prefix}`) });
    await getLegacySandboxInstanceCollection().deleteMany({ sandboxId: new RegExp(`^${prefix}`) });
    await MongoSandboxInstance.db
      .collection(systemMigrationStateCollectionName)
      .deleteMany({ _id: sandboxMigrationId as never });
  });

  afterAll(async () => {
    await MongoSandboxInstance.deleteMany({ sandboxId: new RegExp(`^${prefix}`) });
    await getLegacySandboxInstanceCollection().deleteMany({ sandboxId: new RegExp(`^${prefix}`) });
    await MongoSandboxInstance.db
      .collection(systemMigrationStateCollectionName)
      .deleteMany({ _id: sandboxMigrationId as never });
  });

  it('selects recent rollback phases without admitting recent forward operations or other statuses', async () => {
    const resources = [];
    for (let index = 0; index < 3; index++) {
      const { instance } = await createSandboxProvisioningInstance({
        sourceType: ChatSourceTypeEnum.app,
        ...createAppIdentity(),
        teamId: 'recovery-query-team'
      });
      resources.push(instance!);
    }
    await MongoSandboxInstance.updateOne(
      { _id: resources[0]._id },
      { $set: { 'operation.heartbeatAt': oldDate } }
    );
    await claimSandboxOperation({
      resource: resources[1],
      status: 'provisioning',
      type: 'provision',
      phase: 'rollbackClaimed'
    });
    const params = { statuses: ['provisioning'] as const, heartbeatBefore: new Date('2026-01-01') };
    const stale = await findStaleSandboxOperations({ ...params, statuses: [...params.statuses] });
    expect(stale.map((resource) => resource.sandboxId)).toEqual([resources[0].sandboxId]);
    const recoverable = await findStaleSandboxOperations({
      ...params,
      statuses: [...params.statuses],
      retryPhases: ['rollbackClaimed']
    });
    expect(recoverable.map((resource) => resource.sandboxId).sort()).toEqual(
      [resources[0].sandboxId, resources[1].sandboxId].sort()
    );
    expect(
      await findStaleSandboxOperations({
        statuses: ['restoring'],
        heartbeatBefore: new Date(),
        retryPhases: ['rollbackClaimed']
      })
    ).toEqual([]);
  });

  it('creates one provisioning claim and never upserts a running record', async () => {
    const identity = createAppIdentity();
    const first = await createSandboxProvisioningInstance({
      sourceType: ChatSourceTypeEnum.app,
      ...identity,
      teamId: 'team-1'
    });
    const duplicate = await createSandboxProvisioningInstance({
      sourceType: ChatSourceTypeEnum.app,
      ...identity,
      teamId: 'team-1'
    });

    expect(first.created).toBe(true);
    expect(first.instance).toMatchObject({
      status: SandboxInstanceStatusEnum.provisioning,
      operation: { type: SandboxOperationTypeEnum.provision, phase: 'claimed' }
    });
    expect(duplicate.created).toBe(false);
    expect(String(duplicate.instance?._id)).toBe(String(first.instance?._id));
    await expect(
      touchRunningSandboxInstance({
        sourceType: ChatSourceTypeEnum.app,
        ...identity
      })
    ).resolves.toBeNull();
    expect(await MongoSandboxInstance.countDocuments({ sandboxId: identity.sandboxId })).toBe(1);
  });

  it('publishes provisioning only for the current operation token', async () => {
    const identity = createAppIdentity();
    const { instance } = await createSandboxProvisioningInstance({
      sourceType: ChatSourceTypeEnum.app,
      ...identity,
      teamId: 'team-1'
    });
    const operationId = instance!.operation!.id;

    await expect(
      completeSandboxOperation({
        resource: instance!,
        operationId: 'stale-token',
        fromStatus: SandboxInstanceStatusEnum.provisioning,
        status: SandboxInstanceStatusEnum.running,
        touchActive: true
      })
    ).resolves.toBeNull();

    await expect(
      completeSandboxOperation({
        resource: instance!,
        operationId,
        fromStatus: SandboxInstanceStatusEnum.provisioning,
        status: SandboxInstanceStatusEnum.running,
        touchActive: true
      })
    ).resolves.toMatchObject({ status: SandboxInstanceStatusEnum.running });

    await expect(
      MongoSandboxInstance.findOne({ sandboxId: identity.sandboxId }).lean()
    ).resolves.not.toHaveProperty('operation');
  });

  it('touches only the matching published identity and preserves stable fields', async () => {
    const identity = createAppIdentity();
    const { instance } = await createSandboxProvisioningInstance({
      sourceType: ChatSourceTypeEnum.app,
      ...identity,
      teamId: 'team-1'
    });
    await completeSandboxOperation({
      resource: instance!,
      operationId: instance!.operation!.id,
      fromStatus: SandboxInstanceStatusEnum.provisioning,
      status: SandboxInstanceStatusEnum.running
    });

    await expect(
      touchRunningSandboxInstance({
        sourceType: ChatSourceTypeEnum.app,
        ...identity
      })
    ).resolves.toMatchObject({
      status: SandboxInstanceStatusEnum.running,
      teamId: 'team-1'
    });

    await expect(
      touchRunningSandboxInstance({
        sourceType: ChatSourceTypeEnum.app,
        ...identity,
        userId: 'another-user'
      })
    ).resolves.toBeNull();
  });

  it('uses workspace claimName as CAS without overwriting storage', async () => {
    const identity = createAppIdentity();
    const storage = {
      volumes: [
        {
          name: 'workspace',
          claimName: 'fastgpt-session-current-generation',
          mountPath: '/workspace'
        }
      ],
      mountPath: '/workspace'
    };
    const running = await MongoSandboxInstance.create({
      provider: 'opensandbox',
      sourceType: ChatSourceTypeEnum.app,
      ...identity,
      status: SandboxInstanceStatusEnum.running,
      lastActiveAt: oldDate,
      createdAt: oldDate,
      storage
    });

    await expect(
      touchRunningSandboxInstance({
        sourceType: ChatSourceTypeEnum.app,
        ...identity,
        expectedWorkspaceClaimName: 'fastgpt-session-stale-generation'
      })
    ).resolves.toBeNull();
    await expect(
      touchRunningSandboxInstance({
        sourceType: ChatSourceTypeEnum.app,
        ...identity,
        expectedWorkspaceClaimName: 'fastgpt-session-current-generation'
      })
    ).resolves.toMatchObject({ storage });
    await expect(MongoSandboxInstance.findById(running._id).lean()).resolves.toMatchObject({
      storage
    });
  });

  it('advances, fails and completes a stop operation with CAS fencing', async () => {
    const identity = createAppIdentity();
    const running = await MongoSandboxInstance.create({
      provider: 'opensandbox',
      sourceType: ChatSourceTypeEnum.app,
      ...identity,
      status: SandboxInstanceStatusEnum.running,
      lastActiveAt: oldDate,
      createdAt: oldDate
    });
    const claimed = await claimSandboxOperation({
      resource: running.toObject() as SandboxResourceDoc,
      status: SandboxInstanceStatusEnum.stopping,
      type: SandboxOperationTypeEnum.stop,
      matchLastActiveAt: true
    });
    const operationId = claimed!.operation!.id;

    await expect(
      advanceSandboxOperation({
        resource: claimed!,
        operationId,
        status: SandboxInstanceStatusEnum.stopping,
        phase: 'providerStopped'
      })
    ).resolves.toMatchObject({ operation: { phase: 'providerStopped' } });
    await markSandboxOperationFailed({
      resource: claimed!,
      operationId,
      status: SandboxInstanceStatusEnum.stopping,
      retryAfter: new Date(Date.now() + 5 * 60 * 1000),
      error: 'provider timeout'
    });
    await expect(MongoSandboxInstance.findById(claimed!._id).lean()).resolves.toMatchObject({
      status: SandboxInstanceStatusEnum.stopping,
      operation: { error: 'provider timeout' }
    });
    const failed = await MongoSandboxInstance.findById(claimed!._id).lean<SandboxResourceDoc>();
    const retried = await claimSandboxOperation({
      resource: failed!,
      status: SandboxInstanceStatusEnum.stopping,
      type: SandboxOperationTypeEnum.stop
    });
    expect(retried?.operation).toMatchObject({
      phase: 'providerStopped',
      type: SandboxOperationTypeEnum.stop,
      previousStatus: SandboxInstanceStatusEnum.running
    });
    expect(retried?.operation?.id).not.toBe(operationId);
    await expect(
      completeSandboxOperation({
        resource: claimed!,
        operationId,
        fromStatus: SandboxInstanceStatusEnum.stopping,
        status: SandboxInstanceStatusEnum.stopped
      })
    ).resolves.toBeNull();
    await expect(
      completeSandboxOperation({
        resource: retried!,
        operationId: retried!.operation!.id,
        fromStatus: SandboxInstanceStatusEnum.stopping,
        status: SandboxInstanceStatusEnum.stopped
      })
    ).resolves.toMatchObject({ status: SandboxInstanceStatusEnum.stopped });
  });

  it('fences any previous operation before deleting its record', async () => {
    const identity = createAppIdentity();
    const stable = await MongoSandboxInstance.create({
      provider: 'opensandbox',
      sourceType: ChatSourceTypeEnum.app,
      ...identity,
      status: SandboxInstanceStatusEnum.running,
      lastActiveAt: oldDate,
      createdAt: oldDate
    });
    const resource = stable.toObject() as SandboxResourceDoc;
    const stopping = await claimSandboxOperation({
      resource,
      status: SandboxInstanceStatusEnum.stopping,
      type: SandboxOperationTypeEnum.stop
    });
    const deleting = await claimSandboxOperation({
      resource: stopping!,
      status: SandboxInstanceStatusEnum.deleting,
      type: SandboxOperationTypeEnum.delete
    });

    await expect(
      deleteClaimedSandboxRecord({
        resource: deleting!,
        operationId: stopping!.operation!.id
      })
    ).resolves.toMatchObject({ deletedCount: 0 });
    await expect(
      deleteClaimedSandboxRecord({
        resource: deleting!,
        operationId: deleting!.operation!.id
      })
    ).resolves.toMatchObject({ deletedCount: 1 });
  });

  it('only returns stable running and stopped records to automatic jobs', async () => {
    const runningIdentity = createAppIdentity();
    const stoppedIdentity = createAppIdentity();
    await MongoSandboxInstance.create([
      {
        provider: 'opensandbox',
        sourceType: ChatSourceTypeEnum.app,
        ...runningIdentity,
        status: SandboxInstanceStatusEnum.running,
        lastActiveAt: oldDate,
        createdAt: oldDate
      },
      {
        provider: 'opensandbox',
        sourceType: ChatSourceTypeEnum.app,
        ...stoppedIdentity,
        status: SandboxInstanceStatusEnum.stopped,
        lastActiveAt: oldDate,
        createdAt: oldDate
      }
    ]);
    expect(
      (await findInactiveRunningSandboxResources(new Date())).map((item) => item.sandboxId)
    ).toContain(runningIdentity.sandboxId);
    expect((await collectArchiveCandidates(new Date())).map((item) => item.sandboxId)).toContain(
      stoppedIdentity.sandboxId
    );
  });

  it('paginates archive candidates via (lastActiveAt, _id) keyset with narrow projection and activeAtOrBefore upper bound', async () => {
    const tieDate = new Date('2024-06-01T00:00:00.000Z');
    const laterDate = new Date('2024-06-02T00:00:00.000Z');
    const afterCutoffDate = new Date('2024-06-04T00:00:00.000Z');
    const createdIds: string[] = [];

    const docs = Array.from({ length: 7 }, (_, i) => {
      const id = createAppIdentity();
      createdIds.push(id.sandboxId);
      return {
        provider: 'opensandbox',
        sourceType: ChatSourceTypeEnum.app,
        ...id,
        status: SandboxInstanceStatusEnum.stopped,
        // 前 4 条共享同一时间戳，后 3 条稍晚，验证跨 limit=2 翻页时 _id 副键无漏无重。
        lastActiveAt: i < 4 ? tieDate : laterDate,
        createdAt: tieDate,
        storage: { mountPath: '/home/sandbox', volumes: [] }
      };
    });
    const postCutoffIdentity = createAppIdentity();
    await MongoSandboxInstance.insertMany([
      ...docs,
      {
        provider: 'opensandbox',
        sourceType: ChatSourceTypeEnum.app,
        ...postCutoffIdentity,
        status: SandboxInstanceStatusEnum.running,
        lastActiveAt: afterCutoffDate,
        createdAt: afterCutoffDate
      }
    ]);

    const cutoff = new Date('2024-06-03T00:00:00.000Z');
    const collected = await collectArchiveCandidates(cutoff, 2);
    const matched = collected.filter((doc) => createdIds.includes(doc.sandboxId));
    expect(matched).toHaveLength(7);
    expect(new Set(matched.map((doc) => doc.sandboxId)).size).toBe(7);
    // Narrow projection must exclude heavy/unused fields such as storage and sourceId.
    expect('storage' in matched[0]).toBe(false);
    expect('sourceId' in matched[0]).toBe(false);

    // Inclusive activeAtOrBefore upper bound includes laterDate (<=) and excludes postCutoffIdentity (>).
    const boundedParams = {
      statuses: [SandboxInstanceStatusEnum.stopped, SandboxInstanceStatusEnum.running] as const,
      activeAtOrBefore: laterDate
    };
    const [bounded, boundedCount] = await Promise.all([
      findSandboxArchiveCandidates({ ...boundedParams, limit: 50 }),
      countSandboxArchiveCandidates(boundedParams)
    ]);
    const boundedIds = bounded.map((doc) => doc.sandboxId);
    for (const id of createdIds) {
      expect(boundedIds).toContain(id);
    }
    expect(boundedIds).not.toContain(postCutoffIdentity.sandboxId);
    expect(boundedCount).toBe(bounded.length);
  });

  it('counts active instances across sources, with optional team filtering', async () => {
    const teamId = `${prefix}team-${getNanoid()}`;
    const fixtures = [
      {
        status: SandboxInstanceStatusEnum.provisioning,
        operationType: SandboxOperationTypeEnum.provision
      },
      { status: SandboxInstanceStatusEnum.running },
      { status: SandboxInstanceStatusEnum.stopping, operationType: SandboxOperationTypeEnum.stop },
      {
        status: SandboxInstanceStatusEnum.archiving,
        operationType: SandboxOperationTypeEnum.archive
      },
      {
        status: SandboxInstanceStatusEnum.restoring,
        operationType: SandboxOperationTypeEnum.restore
      },
      { status: SandboxInstanceStatusEnum.stopped },
      { status: SandboxInstanceStatusEnum.archived },
      {
        status: SandboxInstanceStatusEnum.deleting,
        operationType: SandboxOperationTypeEnum.delete
      },
      { status: SandboxInstanceStatusEnum.running, missingTeam: true }
    ] as const;
    const baseline = await countActiveSandboxInstances();
    await MongoSandboxInstance.create(
      fixtures.map((fixture, index) => ({
        provider: 'opensandbox',
        sourceType: index % 2 ? ChatSourceTypeEnum.skillEdit : ChatSourceTypeEnum.app,
        ...createAppIdentity(),
        status: fixture.status,
        lastActiveAt: oldDate,
        createdAt: oldDate,
        ...('missingTeam' in fixture ? {} : { teamId }),
        ...('operationType' in fixture
          ? {
              operation: {
                id: getNanoid(),
                type: fixture.operationType,
                phase: 'claimed',
                startedAt: oldDate,
                heartbeatAt: oldDate
              }
            }
          : {})
      }))
    );

    await getLegacySandboxInstanceCollection().insertOne({
      provider: 'sealosdevbox',
      sourceType: ChatSourceTypeEnum.app,
      ...createAppIdentity(),
      teamId,
      status: SandboxInstanceStatusEnum.running,
      lastActiveAt: oldDate,
      createdAt: oldDate
    });

    // 4 种活跃状态（provisioning/running/stopping/restoring）计入团队用量；
    // archiving 已在回收不占额，缺归属的 running 只计系统总量，v2 遗留记录不占 v3 配额。
    expect(await countActiveSandboxInstances()).toBe(baseline + 5);
    expect(await countActiveSandboxInstances({ teamId })).toBe(4);
    expect(await countActiveSandboxInstances({ teamId: `${prefix}missing-team` })).toBe(0);
  });

  it('backfills only missing team ids and never overwrites existing ownership', async () => {
    const identity = createAppIdentity();
    await MongoSandboxInstance.create({
      provider: 'opensandbox',
      sourceType: ChatSourceTypeEnum.app,
      ...identity,
      status: SandboxInstanceStatusEnum.running,
      lastActiveAt: oldDate,
      createdAt: oldDate
    });

    await expect(
      backfillSandboxInstanceTeamId({
        sandboxId: identity.sandboxId,
        teamId: 'team-fill'
      })
    ).resolves.toMatchObject({ modifiedCount: 1 });
    await expect(
      backfillSandboxInstanceTeamId({
        sandboxId: identity.sandboxId,
        teamId: 'team-other'
      })
    ).resolves.toMatchObject({ modifiedCount: 0 });
    await expect(
      backfillSandboxInstanceTeamId({
        sandboxId: `${prefix}missing`,
        teamId: 'team-fill'
      })
    ).resolves.toMatchObject({ modifiedCount: 0 });

    expect(
      (await MongoSandboxInstance.findOne({ sandboxId: identity.sandboxId }).lean())?.teamId
    ).toBe('team-fill');
  });

  it('refuses updateSandboxInstanceRecordBySandboxId when record is in transitional state', async () => {
    const identity = createAppIdentity();
    const created = await MongoSandboxInstance.create({
      provider: 'opensandbox',
      sourceType: ChatSourceTypeEnum.app,
      ...identity,
      teamId: 'team-id-transitional',
      status: SandboxInstanceStatusEnum.running,
      lastActiveAt: oldDate,
      createdAt: oldDate
    });
    const doc = created.toObject();

    const claimedStopping = await claimSandboxOperation({
      resource: {
        _id: doc._id,
        provider: 'opensandbox',
        sandboxId: doc.sandboxId,
        status: SandboxInstanceStatusEnum.running
      },
      status: SandboxInstanceStatusEnum.stopping,
      type: SandboxOperationTypeEnum.stop
    });
    expect(claimedStopping?.status).toBe(SandboxInstanceStatusEnum.stopping);

    // updateSandboxInstanceRecordBySandboxId 即使不传 touchActive 也必须拒绝更新过渡态记录
    await expect(
      updateSandboxInstanceRecordBySandboxId({
        sandboxId: doc.sandboxId,
        sourceType: ChatSourceTypeEnum.app,
        sourceId: identity.sourceId,
        userId: identity.userId,
        versionId: 'v-new'
      })
    ).resolves.toBeNull();
  });

  it('unions volume claimNames from both v3 and read-only v2 collections', async () => {
    const v3Identity = createAppIdentity();
    const v2Identity = createAppIdentity();
    await MongoSandboxInstance.create({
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
    const migrationStateCol = MongoSandboxInstance.db.collection(
      systemMigrationStateCollectionName
    );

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

    // 未有 migration succeeded 记录时，非 deleting 的 v2 记录必须触发阻断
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

    // migration 状态非 succeeded（如 failed/running）时仍阻断
    await migrationStateCol.insertOne({
      _id: sandboxMigrationId as never,
      status: SystemMigrationStatusEnum.failed
    });
    await expect(
      hasPendingLegacySandboxInstance({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appIdentity.sourceId,
        userId: appIdentity.userId
      })
    ).resolves.toBe(true);

    // migration succeeded 后，即便 v2 尚未清理，v3 删除后重建也应放行
    await migrationStateCol.updateOne(
      { _id: sandboxMigrationId as never },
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

    // v2 只读按 sandboxId 查询仅返回 v2 记录，供孤儿容器保护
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

  it('aggregates ops overview stats and queries paginated ops instances with filters', async () => {
    const now = new Date('2026-06-01T12:00:00.000Z');
    const currentImage = 'registry.example.com:5000/fastgpt/sandbox:v2.0.0';
    const currentImageForms = getSandboxImageStoredForms(currentImage);
    const teamFull = `${prefix}team-full-${getNanoid(6)}`;
    const teamHalf = `${prefix}team-half-${getNanoid(6)}`;
    const teamIdle = `${prefix}team-idle-${getNanoid(6)}`;
    const queryTag = `${prefix}ops-${getNanoid(6)}`;

    const queryStats = (
      overrides: Partial<Parameters<typeof getSandboxOpsOverviewStats>[0]> = {}
    ) =>
      getSandboxOpsOverviewStats({
        now,
        suspendMinutes: 30,
        archiveInactiveDays: 7,
        currentImageForms,
        maxPerTeam: 2,
        topTeamsLimit: 50,
        ...overrides
      });

    const workspaceVolume = (claimName: string) => ({
      volumes: [{ name: 'workspace', mountPath: '/home/sandbox', claimName }]
    });

    const makeOpsDoc = (suffix: string, overrides: Record<string, unknown>) => ({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: `${queryTag}-${suffix}`,
      userId: `${queryTag}-user-${suffix}`,
      sandboxId: `${prefix}${queryTag}-${suffix}`,
      image: currentImage,
      lastActiveAt: new Date('2026-06-01T11:58:00.000Z'),
      createdAt: new Date('2026-05-01T00:00:00.000Z'),
      ...overrides
    });

    const baseline = await queryStats();

    await MongoSandboxInstance.insertMany([
      // 1) running + 待自动暂停 + 旧镜像 + 有卷 + 团队满额成员 #1
      makeOpsDoc('run-stale', {
        teamId: teamFull,
        instanceId: `ins-${queryTag}-1`,
        status: SandboxInstanceStatusEnum.running,
        image: 'fastgpt/sandbox:v1.0.0',
        storage: workspaceVolume(`pvc-${queryTag}-1`),
        lastActiveAt: new Date('2026-06-01T10:00:00.000Z')
      }),
      // 2) provisioning（计入 active）+ 心跳过期异常 + 团队满额成员 #2 + 无 claimName/非 workspace 卷（不计入 warmVolumeCount）
      makeOpsDoc('prov-stale', {
        sourceType: ChatSourceTypeEnum.workflowBuilder,
        teamId: teamFull,
        status: SandboxInstanceStatusEnum.provisioning,
        storage: {
          volumes: [
            { name: 'workspace', mountPath: '/home/sandbox' },
            { name: 'cache', mountPath: '/tmp/cache', claimName: 'non-workspace-claim' }
          ]
        },
        operation: {
          id: 'op-stale',
          type: SandboxOperationTypeEnum.provision,
          phase: 'creating_container',
          startedAt: new Date('2026-06-01T11:40:00.000Z'),
          heartbeatAt: new Date('2026-06-01T11:40:00.000Z')
        },
        lastActiveAt: new Date('2026-06-01T11:55:00.000Z'),
        createdAt: new Date('2026-06-01T11:40:00.000Z')
      }),
      // 3) running + 正常新镜像 + 团队半满
      makeOpsDoc('run-fresh', {
        teamId: teamHalf,
        instanceId: `ins-${queryTag}-3`,
        status: SandboxInstanceStatusEnum.running,
        storage: workspaceVolume(`pvc-${queryTag}-3`),
        createdAt: new Date('2026-05-20T00:00:00.000Z')
      }),
      // 4) stopped + 待归档 + 旧镜像 + 有卷 + 团队空转（不计入 active）
      makeOpsDoc('stopped-old', {
        sourceType: ChatSourceTypeEnum.skillEdit,
        userId: ChatSourceTypeEnum.skillEdit,
        teamId: teamIdle,
        status: SandboxInstanceStatusEnum.stopped,
        image: 'fastgpt/sandbox:v1.5.0',
        storage: workspaceVolume(`pvc-${queryTag}-4`),
        lastActiveAt: new Date('2026-05-15T00:00:00.000Z')
      }),
      // 5) archived + S3 归档字节 + 旧镜像（archived 不计入旧镜像待更新）
      makeOpsDoc('archived', {
        teamId: teamHalf,
        status: SandboxInstanceStatusEnum.archived,
        image: 'fastgpt/sandbox:v0.9.0',
        storage: {
          archive: {
            objectKey: `sandbox-archives/${queryTag}.tar.zst`,
            sizeBytes: 5120,
            archivedAt: new Date('2026-05-25T00:00:00.000Z')
          }
        },
        lastActiveAt: new Date('2026-05-10T00:00:00.000Z'),
        createdAt: new Date('2026-04-01T00:00:00.000Z')
      }),
      // 6) archiving（过渡态，不计入 active）+ 失败错误标记
      makeOpsDoc('arch-err', {
        teamId: teamIdle,
        status: SandboxInstanceStatusEnum.archiving,
        operation: {
          id: 'op-err',
          type: SandboxOperationTypeEnum.archive,
          phase: 'uploading_archive',
          startedAt: new Date('2026-06-01T11:50:00.000Z'),
          heartbeatAt: new Date('2026-06-01T11:59:30.000Z'),
          failedAt: new Date('2026-06-01T11:59:00.000Z'),
          error: 's3 upload timeout'
        },
        lastActiveAt: new Date('2026-05-28T00:00:00.000Z')
      })
    ]);

    const stats = await queryStats();
    const expectedDelta = {
      total: 6,
      activeCount: 3,
      running: 2,
      stopped: 1,
      archived: 1,
      transitional: 2,
      totalArchiveSizeBytes: 5120,
      warmVolumeCount: 3,
      pendingSuspendCount: 1,
      pendingArchiveCount: 1,
      outdatedImageCount: 2,
      errorCount: 2,
      teamsAtLimitCount: 1
    } as const;
    for (const [key, delta] of Object.entries(expectedDelta)) {
      const k = key as keyof typeof expectedDelta;
      expect(stats[k] - baseline[k], k).toBe(delta);
    }

    // 验证 maxPerTeam === null 路径（不触发 teamsAtLimit 统计）与 topTeams 过滤
    const unlimitedStats = await queryStats({ maxPerTeam: null });
    expect(unlimitedStats.teamsAtLimitCount).toBe(0);
    expect(unlimitedStats.topTeams.find((item) => item.teamId === teamFull)).toEqual({
      teamId: teamFull,
      activeCount: 2,
      totalCount: 2
    });
    expect(stats.topTeams.find((item) => item.teamId === teamFull)).toEqual({
      teamId: teamFull,
      activeCount: 2,
      totalCount: 2
    });
    expect(stats.topTeams.find((item) => item.teamId === teamHalf)).toEqual({
      teamId: teamHalf,
      activeCount: 1,
      totalCount: 2
    });
    expect(stats.topTeams.find((item) => item.teamId === teamIdle)).toBeUndefined();

    // 分页 + 多条件过滤验证
    const queryPage = (params: Partial<Parameters<typeof findSandboxOpsInstancesPage>[0]>) =>
      findSandboxOpsInstancesPage({ offset: 0, pageSize: 10, now, ...params });

    const transitionalPage = await queryPage({ status: 'transitional', keyword: queryTag });
    expect(transitionalPage.total).toBe(2);
    expect(transitionalPage.list.map((item) => item.sandboxId)).toEqual([
      `${prefix}${queryTag}-prov-stale`,
      `${prefix}${queryTag}-arch-err`
    ]);

    const errorPage = await queryPage({ onlyError: true, keyword: queryTag });
    expect(errorPage.total).toBe(2);

    const outdatedPage = await queryPage({
      onlyOutdatedImage: true,
      currentImageForms,
      keyword: queryTag
    });
    expect(outdatedPage.total).toBe(2);
    expect(outdatedPage.list.map((item) => item.sandboxId)).toEqual([
      `${prefix}${queryTag}-run-stale`,
      `${prefix}${queryTag}-stopped-old`
    ]);

    const pvcSearchPage = await queryPage({
      keyword: `pvc-${queryTag}-4`,
      sourceType: ChatSourceTypeEnum.skillEdit
    });
    expect(pvcSearchPage.total).toBe(1);
    expect(pvcSearchPage.list[0]?.sandboxId).toBe(`${prefix}${queryTag}-stopped-old`);

    // 确定性分页顺序（按 lastActiveAt 降序）
    const [page1, page2] = await Promise.all([
      queryPage({ keyword: queryTag, offset: 0, pageSize: 2 }),
      queryPage({ keyword: queryTag, offset: 2, pageSize: 2 })
    ]);
    expect(page1.total).toBe(6);
    expect(page1.list.map((item) => item.sandboxId)).toEqual([
      `${prefix}${queryTag}-run-fresh`,
      `${prefix}${queryTag}-prov-stale`
    ]);
    expect(page2.list.map((item) => item.sandboxId)).toEqual([
      `${prefix}${queryTag}-run-stale`,
      `${prefix}${queryTag}-arch-err`
    ]);
  });

  it('matches legacy { repository, tag } persisted image objects identically in overview and onlyOutdatedImage list queries', async () => {
    const now = new Date('2026-06-01T12:00:00.000Z');
    const queryTag = `${prefix}legimg-${getNanoid(6)}`;
    const cases = [
      {
        name: 'host-port-tag',
        currentImage: 'host:5000/team/sandbox:v2',
        matchingStored: [
          'host:5000/team/sandbox:v2',
          { repository: 'host:5000/team/sandbox', tag: 'v2' },
          { repository: 'host:5000/team/sandbox:v2' }
        ],
        outdatedStored: [{ repository: 'host:5000/team/sandbox', tag: 'v1' }, 'other:v2']
      },
      {
        name: 'digest-image',
        currentImage: 'registry.example.com:5000/team/sandbox@sha256:abc123',
        matchingStored: [
          'registry.example.com:5000/team/sandbox@sha256:abc123',
          { repository: 'registry.example.com:5000/team/sandbox', tag: '@sha256:abc123' }
        ],
        outdatedStored: [
          { repository: 'registry.example.com:5000/team/sandbox', tag: '@sha256:old999' }
        ]
      },
      {
        name: 'no-tag-image',
        currentImage: 'registry.example.com:5000/team/sandbox',
        matchingStored: [
          { repository: 'registry.example.com:5000/team/sandbox', tag: '' },
          { repository: 'registry.example.com:5000/team/sandbox' }
        ],
        outdatedStored: [{ repository: 'registry.example.com:5000/team/sandbox', tag: 'latest' }]
      }
    ];

    for (const testCase of cases) {
      const subTag = `${queryTag}-${testCase.name}`;
      const currentImageForms = getSandboxImageStoredForms(testCase.currentImage);
      const baseline = await getSandboxOpsOverviewStats({
        now,
        suspendMinutes: 30,
        archiveInactiveDays: 7,
        currentImageForms,
        maxPerTeam: null
      });

      const rawDocs = [
        ...testCase.matchingStored.map((image, idx) => ({
          provider: 'opensandbox',
          sourceType: ChatSourceTypeEnum.app,
          sourceId: `${subTag}-match-${idx}`,
          userId: `${subTag}-u-${idx}`,
          sandboxId: `${prefix}${subTag}-match-${idx}`,
          status: SandboxInstanceStatusEnum.running,
          image,
          lastActiveAt: now,
          createdAt: now
        })),
        ...testCase.outdatedStored.map((image, idx) => ({
          provider: 'opensandbox',
          sourceType: ChatSourceTypeEnum.app,
          sourceId: `${subTag}-old-${idx}`,
          userId: `${subTag}-ou-${idx}`,
          sandboxId: `${prefix}${subTag}-old-${idx}`,
          status: SandboxInstanceStatusEnum.stopped,
          image,
          lastActiveAt: now,
          createdAt: now
        }))
      ];
      await MongoSandboxInstance.collection.insertMany(rawDocs);

      const stats = await getSandboxOpsOverviewStats({
        now,
        suspendMinutes: 30,
        archiveInactiveDays: 7,
        currentImageForms,
        maxPerTeam: null
      });
      const outdatedPage = await findSandboxOpsInstancesPage({
        onlyOutdatedImage: true,
        currentImageForms,
        keyword: subTag,
        offset: 0,
        pageSize: 20,
        now
      });

      expect(stats.outdatedImageCount - baseline.outdatedImageCount, testCase.name).toBe(
        testCase.outdatedStored.length
      );
      expect(outdatedPage.total, testCase.name).toBe(testCase.outdatedStored.length);
      expect(outdatedPage.list.map((doc) => doc.sandboxId).sort(), testCase.name).toEqual(
        testCase.outdatedStored.map((_, idx) => `${prefix}${subTag}-old-${idx}`).sort()
      );
    }
  });

  it('maintains 100% parity between JS error/stale predicate and Mongo error expr across transitional doc matrix (including retryAfter: null)', async () => {
    const now = new Date('2026-06-01T12:00:00.000Z');
    const queryTag = `${prefix}parity-${getNanoid(6)}`;
    const msAgo = (ms: number) => new Date(now.getTime() - ms);
    const makeOp = ({
      id,
      type,
      hbMsAgo,
      extra = {}
    }: {
      id: string;
      type: string;
      hbMsAgo: number;
      extra?: Record<string, unknown>;
    }) => ({
      id,
      type,
      phase: 'claimed',
      startedAt: msAgo(hbMsAgo + 5_000),
      heartbeatAt: msAgo(hbMsAgo),
      ...extra
    });

    const matrix: Array<[string, SandboxResourceDoc['status'], Record<string, unknown>]> = [
      [
        'fresh-stopping',
        SandboxInstanceStatusEnum.stopping,
        makeOp({ id: 'o1', type: 'stop', hbMsAgo: 10_000 })
      ],
      [
        'stale-stopping',
        SandboxInstanceStatusEnum.stopping,
        makeOp({ id: 'o2', type: 'stop', hbMsAgo: 65_000 })
      ],
      [
        'inflight-prov-65s-ok',
        SandboxInstanceStatusEnum.provisioning,
        makeOp({ id: 'o3', type: 'provision', hbMsAgo: 65_000 })
      ],
      [
        'inflight-prov-250s-stale',
        SandboxInstanceStatusEnum.provisioning,
        makeOp({ id: 'o4', type: 'provision', hbMsAgo: 250_000 })
      ],
      [
        'archiving-from-stopped-65s-ok',
        SandboxInstanceStatusEnum.archiving,
        makeOp({ id: 'o5', type: 'archive', hbMsAgo: 65_000, extra: { previousStatus: 'stopped' } })
      ],
      [
        'archiving-from-running-65s-stale',
        SandboxInstanceStatusEnum.archiving,
        makeOp({ id: 'o6', type: 'archive', hbMsAgo: 65_000, extra: { previousStatus: 'running' } })
      ],
      [
        'retryAfter-null-stale',
        SandboxInstanceStatusEnum.stopping,
        makeOp({ id: 'o7', type: 'stop', hbMsAgo: 65_000, extra: { retryAfter: null } })
      ],
      [
        'retryAfter-null-fresh',
        SandboxInstanceStatusEnum.stopping,
        makeOp({ id: 'o8', type: 'stop', hbMsAgo: 10_000, extra: { retryAfter: null } })
      ],
      [
        'retryAfter-future',
        SandboxInstanceStatusEnum.deleting,
        makeOp({
          id: 'o9',
          type: 'delete',
          hbMsAgo: 300_000,
          extra: { retryAfter: new Date(now.getTime() + 60_000) }
        })
      ],
      [
        'retryAfter-past',
        SandboxInstanceStatusEnum.deleting,
        makeOp({ id: 'o10', type: 'delete', hbMsAgo: 10_000, extra: { retryAfter: msAgo(1_000) } })
      ],
      [
        'failedAt-present',
        SandboxInstanceStatusEnum.restoring,
        makeOp({
          id: 'o11',
          type: 'restore',
          hbMsAgo: 10_000,
          extra: {
            phase: 'volumeAssigned',
            failedAt: msAgo(5_000),
            retryAfter: new Date(now.getTime() + 60_000)
          }
        })
      ],
      [
        'error-text-present',
        SandboxInstanceStatusEnum.restoring,
        makeOp({
          id: 'o12',
          type: 'restore',
          hbMsAgo: 10_000,
          extra: {
            phase: 'volumeAssigned',
            error: 'boom',
            retryAfter: new Date(now.getTime() + 60_000)
          }
        })
      ],
      [
        'empty-error-fresh',
        SandboxInstanceStatusEnum.deleting,
        makeOp({ id: 'o13', type: 'delete', hbMsAgo: 10_000, extra: { error: '' } })
      ]
    ];

    const baseline = await getSandboxOpsOverviewStats({
      now,
      suspendMinutes: 30,
      archiveInactiveDays: 7,
      maxPerTeam: null
    });

    await MongoSandboxInstance.collection.insertMany(
      matrix.map(([key, status, operation]) => ({
        provider: 'opensandbox',
        sourceType: ChatSourceTypeEnum.app,
        sourceId: `${queryTag}-${key}`,
        userId: `${queryTag}-u`,
        sandboxId: `${prefix}${queryTag}-${key}`,
        status,
        operation,
        lastActiveAt: now,
        createdAt: now
      }))
    );

    const allInserted = await MongoSandboxInstance.find({
      sandboxId: new RegExp(`^${prefix}${queryTag}-`)
    }).lean<SandboxResourceDoc[]>();

    const expectedErrorIds = allInserted
      .filter((doc) => {
        const op = doc.operation;
        return Boolean(
          op &&
          (op.error ||
            (op.failedAt !== undefined && op.failedAt !== null) ||
            canResumeSandboxOperation(doc, now))
        );
      })
      .map((doc) => doc.sandboxId)
      .sort();

    const mongoErrorPage = await findSandboxOpsInstancesPage({
      onlyError: true,
      keyword: queryTag,
      offset: 0,
      pageSize: 50,
      now
    });
    const stats = await getSandboxOpsOverviewStats({
      now,
      suspendMinutes: 30,
      archiveInactiveDays: 7,
      maxPerTeam: null
    });

    expect(mongoErrorPage.list.map((doc) => doc.sandboxId).sort()).toEqual(expectedErrorIds);
    expect(mongoErrorPage.total).toBe(expectedErrorIds.length);
    expect(stats.errorCount - baseline.errorCount).toBe(expectedErrorIds.length);
    expect(expectedErrorIds).toContain(`${prefix}${queryTag}-retryAfter-null-stale`);
    expect(expectedErrorIds).not.toContain(`${prefix}${queryTag}-retryAfter-null-fresh`);
  });
});
