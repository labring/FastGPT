import { afterEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import type {
  SystemMigrationFailedRecord,
  SystemMigrationFailureInput
} from '@fastgpt/global/migration/schema';
import type {
  OutLinkCountResponseType,
  OutLinkListResponseType
} from '@fastgpt/global/openapi/support/outLink/api';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import type { PlaygroundVisibilityConfigType } from '@fastgpt/global/support/outLink/type';
import { Types, connectionMongo } from '@fastgpt/service/common/mongo';
import * as dialectModule from '@fastgpt/service/common/db/dialect';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { authOutLinkValid } from '@fastgpt/service/support/permission/publish/authLink';
import { getRootUser, getUser } from '@test/datas/users';
import { Call } from '@test/utils/request';
import { getSystemMigrationStateCollection } from '@test/utils/systemMigrationFixture';
import { systemMigrations, type SystemMigrationContext } from '@/migration/registry';
import { createSystemMigrationRunner, SystemMigrationLeaseLostError } from '@/migration/runner';
import { alignOutLinkAppOwnership } from '@/migration/tasks/4181/20261208_align_outlink_app_ownership';
import * as countApi from '@/pages/api/support/outLink/count';
import * as listApi from '@/pages/api/support/outLink/list';
import * as playgroundConfigApi from '@/pages/api/support/outLink/playground/config';
import * as playgroundUpdateApi from '@/pages/api/support/outLink/playground/update';

vi.mock('@/migration/constants', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/migration/constants')>();
  return {
    ...actual,
    systemMigrationBatchSize: 2
  };
});

const getOutLinksCol = () => connectionMongo.connection.collection('outlinks');

const createContext = () => {
  let checkpoint: Record<string, unknown> | undefined;
  let failures: SystemMigrationFailedRecord[] = [];
  const context = {
    migrationId: '20261208_align_outlink_app_ownership',
    runId: 'test-run',
    signal: new AbortController().signal,
    getCheckpoint: async (schema) =>
      checkpoint ? schema.parse(structuredClone(checkpoint)) : undefined,
    saveCheckpoint: vi.fn(async (value: Record<string, unknown>) => {
      checkpoint = structuredClone(value);
    }),
    getFailedRecords: async () => structuredClone(failures),
    reportFailedRecords: vi.fn(async (value: SystemMigrationFailedRecord[]) => {
      failures = structuredClone(value);
    }),
    assertActive: vi.fn(async () => undefined),
    reportProgress: vi.fn<SystemMigrationContext['reportProgress']>(async () => undefined),
    fail: vi.fn(async (input: SystemMigrationFailureInput): Promise<never> => {
      failures = structuredClone(input.failedRecords ?? failures);
      throw new Error(input.message);
    }),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  } satisfies SystemMigrationContext;

  return {
    context,
    checkpoint: () => checkpoint,
    failures: () => failures
  };
};

describe('20261208_align_outlink_app_ownership', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('upgrades v4.18.0 root cross-team playground and share/feishu records in place, preserves configs and shareIds, and keeps new tenant-scoped APIs working', async () => {
    const rootUser = await getRootUser();
    const targetOwner = await getUser('outlink-upgrade-target-owner');
    const foreignApp = await MongoApp.create({
      name: 'Foreign Team Upgraded App',
      type: 'simple',
      teamId: targetOwner.teamId,
      tmbId: targetOwner.tmbId
    });
    const outlinksCol = getOutLinksCol();

    const legacyPlaygroundId = new Types.ObjectId();
    const legacyPlaygroundShareId = `playground-${String(foreignApp._id)}`;
    const legacyShareId = `legacy-root-share-${Date.now()}`;
    const existingTeamBShareId = `existing-teamb-share-${Date.now()}`;
    const legacyFeishuShareId = `legacy-root-feishu-${Date.now()}`;

    // 按 v4.18.0 实际写入形态构造：root 登录团队 A 首次保存团队 B 应用的 Playground 与发布渠道。
    await outlinksCol.insertMany([
      {
        _id: legacyPlaygroundId,
        shareId: legacyPlaygroundShareId,
        teamId: new Types.ObjectId(rootUser.teamId),
        tmbId: new Types.ObjectId(rootUser.tmbId),
        appId: foreignApp._id,
        type: PublishChannelEnum.playground,
        name: 'Playground Chat',
        usagePoints: 0,
        showRunningStatus: false,
        showSkillReferences: true,
        showCite: false,
        showFullText: false,
        canDownloadSource: false,
        showWholeResponse: false
      },
      {
        _id: new Types.ObjectId(),
        shareId: legacyShareId,
        teamId: new Types.ObjectId(rootUser.teamId),
        tmbId: new Types.ObjectId(rootUser.tmbId),
        appId: foreignApp._id,
        type: PublishChannelEnum.share,
        name: 'Root Legacy Share',
        usagePoints: 12,
        showRunningStatus: false,
        canDownloadSource: false,
        limit: { QPM: 60, maxUsagePoints: 100 }
      },
      {
        _id: new Types.ObjectId(),
        shareId: existingTeamBShareId,
        teamId: new Types.ObjectId(targetOwner.teamId),
        tmbId: new Types.ObjectId(targetOwner.tmbId),
        appId: foreignApp._id,
        type: PublishChannelEnum.share,
        name: 'Team B Existing Share',
        usagePoints: 5,
        canDownloadSource: true
      },
      {
        _id: new Types.ObjectId(),
        shareId: legacyFeishuShareId,
        teamId: new Types.ObjectId(rootUser.teamId),
        tmbId: new Types.ObjectId(rootUser.tmbId),
        appId: foreignApp._id,
        type: PublishChannelEnum.feishu,
        name: 'Root Legacy Feishu',
        usagePoints: 0,
        app: { appId: 'cli_legacy', appSecret: 'sec_legacy' }
      }
    ]);

    const firstRun = createContext();
    expect(await alignOutLinkAppOwnership(firstRun.context)).toEqual({
      scannedCount: 4,
      alignedCount: 3,
      deduplicatedCount: 0,
      orphanCount: 0
    });
    expect(firstRun.failures()).toEqual([]);

    // 1. Playground 配置原地对齐：_id、shareId 与 canDownloadSource: false 全部保留，新接口读取与二次保存不产生双份。
    const alignedPlayground = await outlinksCol.findOne({ _id: legacyPlaygroundId });
    expect(alignedPlayground).toMatchObject({
      _id: legacyPlaygroundId,
      shareId: legacyPlaygroundShareId,
      teamId: new Types.ObjectId(targetOwner.teamId),
      tmbId: new Types.ObjectId(targetOwner.tmbId),
      appId: foreignApp._id,
      canDownloadSource: false,
      showRunningStatus: false,
      showSkillReferences: true,
      showCite: false,
      showFullText: false,
      showWholeResponse: false
    });

    const configByRoot = await Call<
      Record<string, never>,
      { appId: string },
      PlaygroundVisibilityConfigType
    >(playgroundConfigApi.default, {
      auth: rootUser,
      query: { appId: String(foreignApp._id) }
    });
    expect(configByRoot.code).toBe(200);
    expect(configByRoot.data).toEqual({
      showRunningStatus: false,
      showSkillReferences: true,
      showCite: false,
      showFullText: false,
      canDownloadSource: false,
      showWholeResponse: false
    });

    const updateByRoot = await Call<Record<string, unknown>, Record<string, never>, undefined>(
      playgroundUpdateApi.default,
      {
        auth: rootUser,
        body: {
          appId: String(foreignApp._id),
          showRunningStatus: true,
          showSkillReferences: true,
          showCite: false,
          showFullText: false,
          canDownloadSource: false,
          showWholeResponse: true
        }
      }
    );
    expect(updateByRoot.code).toBe(200);
    const playgroundDocsAfterUpdate = await outlinksCol
      .find({ appId: foreignApp._id, type: PublishChannelEnum.playground })
      .toArray();
    expect(playgroundDocsAfterUpdate).toHaveLength(1);
    expect(String(playgroundDocsAfterUpdate[0]._id)).toBe(String(legacyPlaygroundId));
    expect(playgroundDocsAfterUpdate[0].shareId).toBe(legacyPlaygroundShareId);
    expect(playgroundDocsAfterUpdate[0].canDownloadSource).toBe(false);
    expect(playgroundDocsAfterUpdate[0].showRunningStatus).toBe(true);

    // 2. 同源旧分享渠道与既有目标团队渠道并存，列表/计数/公开分享回表与鉴权全部保持原 shareId 与配置。
    const shareListRes = await Call<
      Record<string, never>,
      Record<string, string>,
      OutLinkListResponseType
    >(listApi.default, {
      auth: targetOwner,
      query: { appId: String(foreignApp._id), type: PublishChannelEnum.share }
    });
    expect(shareListRes.code).toBe(200);
    expect(shareListRes.data?.map((item) => item.shareId).sort()).toEqual(
      [existingTeamBShareId, legacyShareId].sort()
    );
    const listedLegacyShare = shareListRes.data?.find((item) => item.shareId === legacyShareId);
    expect(listedLegacyShare).toMatchObject({
      teamId: String(targetOwner.teamId),
      tmbId: String(targetOwner.tmbId),
      name: 'Root Legacy Share',
      canDownloadSource: false,
      limit: { QPM: 60, maxUsagePoints: 100 }
    });

    const countRes = await Call<Record<string, never>, { appId: string }, OutLinkCountResponseType>(
      countApi.default,
      {
        auth: targetOwner,
        query: { appId: String(foreignApp._id) }
      }
    );
    expect(countRes.code).toBe(200);
    expect(countRes.data).toMatchObject({
      [PublishChannelEnum.share]: 2,
      [PublishChannelEnum.feishu]: 1
    });

    const shareMeta = await injectRepo(OutLinkRepoToken).findPublicShareMetaByShareId({
      shareId: legacyShareId
    });
    expect(shareMeta?.teamId).toBe(String(targetOwner.teamId));
    const associatedApp = await MongoApp.findOne(
      { _id: shareMeta!.appId, teamId: shareMeta!.teamId },
      { name: 1 }
    ).lean();
    expect(associatedApp?.name).toBe('Foreign Team Upgraded App');

    const validShare = await authOutLinkValid({ shareId: legacyShareId });
    expect(validShare.outLinkConfig.shareId).toBe(legacyShareId);
    expect(validShare.outLinkConfig.teamId).toBe(String(targetOwner.teamId));

    const alignedFeishu = await outlinksCol.findOne({ shareId: legacyFeishuShareId });
    expect(alignedFeishu).toMatchObject({
      teamId: new Types.ObjectId(targetOwner.teamId),
      tmbId: new Types.ObjectId(targetOwner.tmbId),
      app: { appId: 'cli_legacy', appSecret: 'sec_legacy' }
    });

    // 3. 幂等重跑：全部已对齐记录零写入跳过。
    const updateSpy = vi.spyOn(outlinksCol, 'updateOne');
    const deleteSpy = vi.spyOn(outlinksCol, 'deleteOne');
    try {
      const replay = createContext();
      expect(await alignOutLinkAppOwnership(replay.context)).toEqual({
        scannedCount: 4,
        alignedCount: 0,
        deduplicatedCount: 0,
        orphanCount: 0
      });
      expect(updateSpy).not.toHaveBeenCalled();
      expect(deleteSpy).not.toHaveBeenCalled();
    } finally {
      updateSpy.mockRestore();
      deleteSpy.mockRestore();
    }
  });

  it('preserves existing target playground records (regardless of _id order) and deduplicates multiple mismatched playground records', async () => {
    const teamA = new Types.ObjectId();
    const tmbA = new Types.ObjectId();
    const teamB = new Types.ObjectId();
    const tmbB = new Types.ObjectId();
    const teamBMember = new Types.ObjectId();
    const appWithTargetFirst = await MongoApp.create({
      name: 'App Target First',
      type: 'simple',
      teamId: teamB,
      tmbId: tmbB
    });
    const appWithLegacyFirst = await MongoApp.create({
      name: 'App Legacy First',
      type: 'simple',
      teamId: teamB,
      tmbId: tmbB
    });
    const appWithMultiMismatched = await MongoApp.create({
      name: 'App Multi Mismatched',
      type: 'simple',
      teamId: teamB,
      tmbId: tmbB
    });
    const outlinksCol = getOutLinksCol();

    // 构造严格递增的 _id 以覆盖「目标先插入」和「错挂旧记录先插入」两种顺序。
    const id1 = new Types.ObjectId('650000000000000000000001');
    const id2 = new Types.ObjectId('650000000000000000000002');
    const id3 = new Types.ObjectId('650000000000000000000003');
    const id4 = new Types.ObjectId('650000000000000000000004');
    const id5 = new Types.ObjectId('650000000000000000000005');
    const id6 = new Types.ObjectId('650000000000000000000006');
    const idSameTeamMember = new Types.ObjectId('650000000000000000000007');
    const idOrphan = new Types.ObjectId('650000000000000000000008');

    await outlinksCol.insertMany([
      // App1: 目标记录 id1 先存在，错挂记录 id2 后存在 -> 保留 id1（含非负责人同团队 tmbId），清理 id2
      {
        _id: id1,
        shareId: `playground-${String(appWithTargetFirst._id)}`,
        teamId: teamB,
        tmbId: teamBMember,
        appId: appWithTargetFirst._id,
        type: PublishChannelEnum.playground,
        name: 'Playground Chat',
        canDownloadSource: true,
        showCite: false
      },
      {
        _id: id2,
        shareId: `playground-${String(appWithTargetFirst._id)}`,
        teamId: teamA,
        tmbId: tmbA,
        appId: appWithTargetFirst._id,
        type: PublishChannelEnum.playground,
        name: 'Playground Chat',
        canDownloadSource: false,
        showCite: true
      },
      // App2: 错挂记录 id3 先存在，目标记录 id4 后存在 -> 仍保留目标团队既有记录 id4，清理 id3
      {
        _id: id3,
        shareId: `playground-${String(appWithLegacyFirst._id)}`,
        teamId: teamA,
        tmbId: tmbA,
        appId: appWithLegacyFirst._id,
        type: PublishChannelEnum.playground,
        name: 'Playground Chat',
        canDownloadSource: false
      },
      {
        _id: id4,
        shareId: `playground-${String(appWithLegacyFirst._id)}`,
        teamId: teamB,
        tmbId: tmbB,
        appId: appWithLegacyFirst._id,
        type: PublishChannelEnum.playground,
        name: 'Playground Chat',
        canDownloadSource: true
      },
      // App3: 目标团队无记录、存在两条错挂记录 id5 < id6 -> 原地对齐最早的 id5，清理重复的 id6
      {
        _id: id5,
        shareId: `playground-${String(appWithMultiMismatched._id)}`,
        teamId: teamA,
        tmbId: tmbA,
        appId: appWithMultiMismatched._id,
        type: PublishChannelEnum.playground,
        name: 'Playground Chat',
        canDownloadSource: false
      },
      {
        _id: id6,
        shareId: `playground-${String(appWithMultiMismatched._id)}`,
        teamId: teamA,
        tmbId: tmbA,
        appId: appWithMultiMismatched._id,
        type: PublishChannelEnum.playground,
        name: 'Playground Chat',
        canDownloadSource: true
      },
      // 同团队非负责人创建的分享链接 -> 原样保留原 tmbId 不覆写
      {
        _id: idSameTeamMember,
        shareId: 'same-team-member-share',
        teamId: teamB,
        tmbId: teamBMember,
        appId: appWithTargetFirst._id,
        type: PublishChannelEnum.share,
        name: 'Team B Member Share'
      },
      // 关联应用已删除的孤儿记录 -> 安全跳过不删除不阻断
      {
        _id: idOrphan,
        shareId: 'orphan-deleted-app-share',
        teamId: teamA,
        tmbId: tmbA,
        appId: new Types.ObjectId(),
        type: PublishChannelEnum.share,
        name: 'Orphan Share'
      }
    ]);

    const run = createContext();
    expect(await alignOutLinkAppOwnership(run.context)).toEqual({
      scannedCount: 8,
      alignedCount: 1,
      deduplicatedCount: 3,
      orphanCount: 1
    });

    const app1Docs = await outlinksCol
      .find({ appId: appWithTargetFirst._id, type: PublishChannelEnum.playground })
      .toArray();
    expect(app1Docs).toHaveLength(1);
    expect(app1Docs[0]).toMatchObject({
      _id: id1,
      teamId: teamB,
      tmbId: teamBMember,
      canDownloadSource: true,
      showCite: false
    });

    const app2Docs = await outlinksCol
      .find({ appId: appWithLegacyFirst._id, type: PublishChannelEnum.playground })
      .toArray();
    expect(app2Docs).toHaveLength(1);
    expect(app2Docs[0]).toMatchObject({
      _id: id4,
      teamId: teamB,
      tmbId: tmbB,
      canDownloadSource: true
    });

    const app3Docs = await outlinksCol
      .find({ appId: appWithMultiMismatched._id, type: PublishChannelEnum.playground })
      .toArray();
    expect(app3Docs).toHaveLength(1);
    expect(app3Docs[0]).toMatchObject({
      _id: id5,
      teamId: teamB,
      tmbId: tmbB,
      canDownloadSource: false
    });

    expect(await outlinksCol.findOne({ _id: idSameTeamMember })).toMatchObject({
      teamId: teamB,
      tmbId: teamBMember
    });
    expect(await outlinksCol.findOne({ _id: idOrphan })).toMatchObject({
      teamId: teamA,
      shareId: 'orphan-deleted-app-share'
    });
  });

  it('reports sanitized failure on conflicting non-playground shareId without deleting records, and heals on retry', async () => {
    const teamA = new Types.ObjectId();
    const tmbA = new Types.ObjectId();
    const teamB = new Types.ObjectId();
    const tmbB = new Types.ObjectId();
    const app = await MongoApp.create({
      name: 'App Conflicting ShareId',
      type: 'simple',
      teamId: teamB,
      tmbId: tmbB
    });
    const outlinksCol = getOutLinksCol();
    const targetDocId = new Types.ObjectId();
    const conflictingDocId = new Types.ObjectId();
    const sharedCollisionId = `dup-share-${Date.now()}`;

    await outlinksCol.insertMany([
      {
        _id: targetDocId,
        shareId: sharedCollisionId,
        teamId: teamB,
        tmbId: tmbB,
        appId: app._id,
        type: PublishChannelEnum.share,
        name: 'Target Share'
      },
      {
        _id: conflictingDocId,
        shareId: sharedCollisionId,
        teamId: teamA,
        tmbId: tmbA,
        appId: app._id,
        type: PublishChannelEnum.share,
        name: 'Secret Channel Name',
        app: { appSecret: 'SUPER_SECRET_TOKEN_123' }
      }
    ]);

    const state = createContext();
    await expect(alignOutLinkAppOwnership(state.context)).rejects.toThrow(
      'Some outlink records failed ownership alignment'
    );
    expect(state.failures()).toEqual([
      {
        stageKey: 'align',
        data: { id: String(conflictingDocId) },
        reason: {
          message: 'Conflicting target outlink already exists with the same shareId'
        }
      }
    ]);
    // 不泄露渠道名或凭据，且不静默删除任何一方
    expect(JSON.stringify(state.failures())).not.toContain('SUPER_SECRET_TOKEN_123');
    expect(JSON.stringify(state.failures())).not.toContain('Secret Channel Name');
    expect(await outlinksCol.countDocuments({ appId: app._id })).toBe(2);

    // 管理员修复冲突 shareId 后重试，从 checkpoint 恢复并自愈成功
    const repairedShareId = `repaired-share-${Date.now()}`;
    await outlinksCol.updateOne({ _id: conflictingDocId }, { $set: { shareId: repairedShareId } });

    expect(await alignOutLinkAppOwnership(state.context)).toEqual({
      scannedCount: 2,
      alignedCount: 1,
      deduplicatedCount: 0,
      orphanCount: 0
    });
    expect(state.failures()).toEqual([]);
    expect(await outlinksCol.findOne({ _id: conflictingDocId })).toMatchObject({
      teamId: teamB,
      tmbId: tmbB,
      shareId: repairedShareId
    });
  });

  it('resumes from checkpoint after crash, heals validation drift on retry, and stops on lease loss', async () => {
    const teamA = new Types.ObjectId();
    const tmbA = new Types.ObjectId();
    const teamB = new Types.ObjectId();
    const tmbB = new Types.ObjectId();
    const app = await MongoApp.create({
      name: 'App Resume And Lease',
      type: 'simple',
      teamId: teamB,
      tmbId: tmbB
    });
    const outlinksCol = getOutLinksCol();
    const ids = [new Types.ObjectId(), new Types.ObjectId(), new Types.ObjectId()];
    await outlinksCol.insertMany(
      ids.map((id, idx) => ({
        _id: id,
        shareId: `resume-share-${idx}-${Date.now()}`,
        teamId: teamA,
        tmbId: tmbA,
        appId: app._id,
        type: PublishChannelEnum.share,
        name: `Share ${idx}`
      }))
    );

    const state = createContext();
    const realSave = state.context.saveCheckpoint.getMockImplementation()!;
    // 第 1 次保存初始 checkpoint，第 2 次保存第一批后失败模拟进程中断
    state.context.saveCheckpoint
      .mockImplementationOnce(realSave)
      .mockRejectedValueOnce(new Error('checkpoint crash'));
    await expect(alignOutLinkAppOwnership(state.context)).rejects.toThrow('checkpoint crash');

    // 恢复保存并在 validation 阶段注入一条退回的错挂记录，验证重试自愈
    state.context.saveCheckpoint.mockImplementation(realSave);
    let injected = false;
    state.context.reportProgress.mockImplementation(async ({ key, status }) => {
      if (key === 'validation' && status === SystemMigrationStatusEnum.running && !injected) {
        injected = true;
        await outlinksCol.updateOne({ _id: ids[0] }, { $set: { teamId: teamA, tmbId: tmbA } });
      }
    });

    await expect(alignOutLinkAppOwnership(state.context)).rejects.toThrow(
      'OutLink app ownership alignment validation failed'
    );
    expect(state.failures()).toEqual([
      expect.objectContaining({
        stageKey: 'validation',
        data: { id: String(ids[0]) }
      })
    ]);

    // 再次重试自愈 ids[0] 并通过校验
    state.context.reportProgress.mockReset();
    const finalResult = await alignOutLinkAppOwnership(state.context);
    expect(finalResult.scannedCount).toBe(3);
    expect(state.failures()).toEqual([]);
    for (const id of ids) {
      expect(await outlinksCol.findOne({ _id: id })).toMatchObject({
        teamId: teamB,
        tmbId: tmbB
      });
    }

    // 模拟中途丢失 lease：在第一批处理前立即中止，不写入数据也不保存下一批 checkpoint
    const leaseTestDocId = new Types.ObjectId();
    await outlinksCol.insertOne({
      _id: leaseTestDocId,
      shareId: `lease-share-${Date.now()}`,
      teamId: teamA,
      tmbId: tmbA,
      appId: app._id,
      type: PublishChannelEnum.share,
      name: 'Lease Guard Share'
    });
    const leaseCtx = createContext();
    leaseCtx.context.assertActive
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new SystemMigrationLeaseLostError());

    await expect(alignOutLinkAppOwnership(leaseCtx.context)).rejects.toThrow(
      SystemMigrationLeaseLostError
    );
    expect(await outlinksCol.findOne({ _id: leaseTestDocId })).toMatchObject({
      teamId: teamA
    });
  });

  it('runs as a startup-blocking task through SystemMigrationRunner and skips cleanly when legacy Mongo is disabled', async () => {
    const task = systemMigrations.find(({ id }) => id === '20261208_align_outlink_app_ownership')!;
    const teamA = new Types.ObjectId();
    const tmbA = new Types.ObjectId();
    const teamB = new Types.ObjectId();
    const tmbB = new Types.ObjectId();
    const app = await MongoApp.create({
      name: 'Runner Startup App',
      type: 'simple',
      teamId: teamB,
      tmbId: tmbB
    });
    const outlinksCol = getOutLinksCol();
    const docId = new Types.ObjectId();
    await outlinksCol.insertOne({
      _id: docId,
      shareId: `playground-${String(app._id)}`,
      teamId: teamA,
      tmbId: tmbA,
      appId: app._id,
      type: PublishChannelEnum.playground,
      name: 'Playground Chat',
      canDownloadSource: false
    });

    const runner = createSystemMigrationRunner({
      migrations: [task],
      timing: { blockingPollIntervalMs: 20, scanIntervalMs: 100 }
    });
    try {
      await runner.start();
      await runner.waitForBlockingMigrations();

      const stateDoc = await getSystemMigrationStateCollection().findOne({
        _id: task.id
      });
      expect(stateDoc).toMatchObject({
        _id: task.id,
        status: SystemMigrationStatusEnum.succeeded,
        result: {
          scannedCount: 1,
          alignedCount: 1,
          deduplicatedCount: 0,
          orphanCount: 0
        }
      });
      expect(stateDoc?.progress).toEqual([
        expect.objectContaining({ key: 'align', status: SystemMigrationStatusEnum.succeeded }),
        expect.objectContaining({ key: 'validation', status: SystemMigrationStatusEnum.succeeded })
      ]);
      expect(await outlinksCol.findOne({ _id: docId })).toMatchObject({
        teamId: teamB,
        tmbId: tmbB,
        canDownloadSource: false
      });
    } finally {
      runner.stop();
      await runner.tick();
    }

    // 纯 OceanBase（无 legacy Mongo）模式：自动推进阶段与终态，不阻断启动
    await getSystemMigrationStateCollection().deleteOne({ _id: task.id });
    const legacySpy = vi.spyOn(dialectModule, 'hasLegacyMongoSource').mockReturnValue(false);
    const pureObRunner = createSystemMigrationRunner({
      migrations: [task],
      timing: { blockingPollIntervalMs: 20, scanIntervalMs: 100 }
    });
    try {
      await pureObRunner.start();
      await pureObRunner.waitForBlockingMigrations();
      const stateDoc = await getSystemMigrationStateCollection().findOne({ _id: task.id });
      expect(stateDoc?.status).toBe(SystemMigrationStatusEnum.succeeded);
      expect(stateDoc?.progress).toEqual([
        expect.objectContaining({ key: 'align', status: SystemMigrationStatusEnum.succeeded }),
        expect.objectContaining({ key: 'validation', status: SystemMigrationStatusEnum.succeeded })
      ]);
    } finally {
      legacySpy.mockRestore();
      pureObRunner.stop();
      await pureObRunner.tick();
    }
  });
});
