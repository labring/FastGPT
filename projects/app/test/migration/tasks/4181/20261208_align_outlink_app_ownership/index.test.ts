import { afterEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import { redisCacheAdapter } from '@fastgpt/dal/redis/adapter';
import { inspectMongoExplainResult } from '@fastgpt/dal/testing';
import { ChatSourceEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import type {
  SystemMigrationFailedRecord,
  SystemMigrationFailureInput
} from '@fastgpt/global/migration/schema';
import type { GetHistoriesResponseType } from '@fastgpt/global/openapi/core/chat/history/api';
import type {
  OutLinkCountResponseType,
  OutLinkListResponseType
} from '@fastgpt/global/openapi/support/outLink/api';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import type { PlaygroundVisibilityConfigType } from '@fastgpt/global/support/outLink/type';
import { Types, connectionMongo } from '@fastgpt/service/common/mongo';
import * as dialectModule from '@fastgpt/service/common/db/dialect';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { MongoChat } from '@fastgpt/service/core/chat/chatSchema';
import { updateChatPublishSource } from '@fastgpt/service/core/chat/publishSource/service';
import { authOutLinkValid } from '@fastgpt/service/support/permission/publish/authLink';
import { getRootUser, getUser } from '@test/datas/users';
import { Call } from '@test/utils/request';
import { getSystemMigrationStateCollection } from '@test/utils/systemMigrationFixture';
import { createSystemMigrationPlan } from '@/migration/plan';
import { systemMigrations, type SystemMigrationContext } from '@/migration/registry';
import { createSystemMigrationRunner, SystemMigrationLeaseLostError } from '@/migration/runner';
import { alignOutLinkAppOwnership } from '@/migration/tasks/4181/20261208_align_outlink_app_ownership';
import * as getHistoriesApi from '@/pages/api/core/chat/history/getHistories';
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

  it('pre-binds legacy unbackfilled cross-team chats in real registry order so backfill succeeds and share visitors keep seeing history', async () => {
    const rootUser = await getRootUser();
    const targetOwner = await getUser('outlink-upgrade-history-owner');
    const foreignApp = await MongoApp.create({
      name: 'Foreign Team Shared History App',
      type: 'simple',
      teamId: targetOwner.teamId,
      tmbId: targetOwner.tmbId
    });
    const outlinksCol = getOutLinksCol();
    const legacyShareChannelId = new Types.ObjectId();
    const legacyShareId = `legacy-v4177-share-${Date.now()}`;
    const legacyWecomChannelId = new Types.ObjectId();
    const legacyWecomShareId = `legacy-v4177-wecom-${Date.now()}`;
    const visitorUid = 'legacy-share-visitor-1';
    const now = new Date();

    // 确认真实注册计划顺序：20261208_align_outlink_app_ownership 位于启动链，
    // 20261104_backfill_chat_publish_source 保持在后台独立执行。
    const plan = createSystemMigrationPlan(systemMigrations);
    expect(plan.startupMigrations.map(({ id }) => id)).toContain(
      '20261208_align_outlink_app_ownership'
    );
    expect(plan.startupMigrations.map(({ id }) => id)).not.toContain(
      '20261104_backfill_chat_publish_source'
    );
    expect(plan.backgroundMigrations.map(({ id }) => id)).toContain(
      '20261104_backfill_chat_publish_source'
    );

    // 构造 v4.17.7 跨团队代管创建的分享渠道与企微长连接渠道（均挂在 root 登录团队 A 下）。
    await outlinksCol.insertMany([
      {
        _id: legacyShareChannelId,
        shareId: legacyShareId,
        teamId: new Types.ObjectId(rootUser.teamId),
        tmbId: new Types.ObjectId(rootUser.tmbId),
        appId: foreignApp._id,
        type: PublishChannelEnum.share,
        name: 'Legacy Root Share',
        allowAnonymous: true,
        usagePoints: 0
      },
      {
        _id: legacyWecomChannelId,
        shareId: legacyWecomShareId,
        teamId: new Types.ObjectId(rootUser.teamId),
        tmbId: new Types.ObjectId(rootUser.tmbId),
        appId: foreignApp._id,
        type: PublishChannelEnum.wecomWebsocket,
        name: 'Legacy Root Wecom WS',
        usagePoints: 0
      }
    ]);

    // 构造同一访客在同一渠道下的 5 条历史会话：
    // - 1 条已在 v4.18.0 回填（带 shareId + publishSource，teamId 仍为 teamA）
    // - 1 条 v4.18.0 新建（无 shareId，仅 publishSource.id，teamId 仍为 teamA）
    // - 3 条 v4.17.7 尚未回填（超过 batchSize=2，teamId 仍为 teamA）
    // 另加 2 条企微长连接固定 chatId 会话（1 条未回填、1 条 v4.18.0 无 shareId）验证非 share 渠道映射与续聊。
    const backfilledChatId = 'chat-already-backfilled';
    const v4180BoundShareChatId = 'chat-v4180-bound-share-no-share-id';
    const unbackfilledChatIds = [
      'chat-legacy-unbackfilled-1',
      'chat-legacy-unbackfilled-2',
      'chat-legacy-unbackfilled-3'
    ];
    const wecomLegacyChatId = 'chat-legacy-wecom-ws';
    const wecomV4180ChatId = 'chat-v4180-wecom-ws-no-share-id';
    await MongoChat.collection.insertMany([
      {
        _id: new Types.ObjectId(),
        chatId: backfilledChatId,
        teamId: new Types.ObjectId(rootUser.teamId),
        tmbId: new Types.ObjectId(rootUser.tmbId),
        appId: foreignApp._id,
        source: ChatSourceEnum.share,
        shareId: legacyShareId,
        outLinkUid: visitorUid,
        title: 'Already Backfilled Chat',
        updateTime: now,
        deleteTime: null,
        publishSource: { type: ChatSourceEnum.share, id: legacyShareChannelId }
      },
      {
        _id: new Types.ObjectId(),
        chatId: v4180BoundShareChatId,
        teamId: new Types.ObjectId(rootUser.teamId),
        tmbId: new Types.ObjectId(rootUser.tmbId),
        appId: foreignApp._id,
        sourceType: ChatSourceTypeEnum.app,
        source: ChatSourceEnum.share,
        outLinkUid: visitorUid,
        title: 'v4.18.0 Bound Share Chat Without shareId',
        updateTime: now,
        deleteTime: null,
        publishSource: { type: ChatSourceEnum.share, id: legacyShareChannelId }
      },
      {
        _id: new Types.ObjectId(),
        chatId: unbackfilledChatIds[0],
        teamId: new Types.ObjectId(rootUser.teamId),
        tmbId: new Types.ObjectId(rootUser.tmbId),
        appId: foreignApp._id,
        source: ChatSourceEnum.share,
        shareId: legacyShareId,
        sourceName: 'Legacy Root Share',
        outLinkUid: visitorUid,
        title: 'Legacy Unbackfilled Chat 1',
        updateTime: now,
        deleteTime: null
      },
      {
        _id: new Types.ObjectId(),
        chatId: unbackfilledChatIds[1],
        teamId: new Types.ObjectId(rootUser.teamId),
        tmbId: new Types.ObjectId(rootUser.tmbId),
        appId: foreignApp._id,
        sourceType: ChatSourceTypeEnum.app,
        source: ChatSourceEnum.share,
        shareId: legacyShareId,
        outLinkUid: visitorUid,
        title: 'Legacy Unbackfilled Chat 2',
        updateTime: now,
        deleteTime: null,
        publishSource: null
      },
      {
        _id: new Types.ObjectId(),
        chatId: unbackfilledChatIds[2],
        teamId: new Types.ObjectId(rootUser.teamId),
        tmbId: new Types.ObjectId(rootUser.tmbId),
        appId: foreignApp._id,
        source: ChatSourceEnum.share,
        shareId: legacyShareId,
        outLinkUid: visitorUid,
        title: 'Legacy Unbackfilled Chat 3',
        updateTime: now,
        deleteTime: null
      },
      {
        _id: new Types.ObjectId(),
        chatId: wecomLegacyChatId,
        teamId: new Types.ObjectId(rootUser.teamId),
        tmbId: new Types.ObjectId(rootUser.tmbId),
        appId: foreignApp._id,
        source: ChatSourceEnum.wecom,
        shareId: legacyWecomShareId,
        outLinkUid: 'wecom-user-1',
        title: 'Legacy Wecom WS Chat',
        updateTime: now,
        deleteTime: null
      },
      {
        _id: new Types.ObjectId(),
        chatId: wecomV4180ChatId,
        teamId: new Types.ObjectId(rootUser.teamId),
        tmbId: new Types.ObjectId(rootUser.tmbId),
        appId: foreignApp._id,
        sourceType: ChatSourceTypeEnum.app,
        source: ChatSourceEnum.wecom,
        outLinkUid: 'wecom-user-2',
        title: 'v4.18.0 Wecom WS Chat Without shareId',
        updateTime: now,
        deleteTime: null,
        publishSource: { type: ChatSourceEnum.wecom, id: legacyWecomChannelId }
      }
    ]);

    // 验证 Pass 1 / Pass 2 查询分别命中 chats 既有局部索引，避免全表扫描与内存排序。
    await MongoChat.createIndexes();
    const pass1Explain = await MongoChat.collection
      .find(
        {
          shareId: { $eq: legacyShareId, $exists: true },
          publishSource: null,
          teamId: { $in: [new Types.ObjectId(rootUser.teamId), rootUser.teamId] },
          appId: { $in: [foreignApp._id, String(foreignApp._id)] },
          source: ChatSourceEnum.share,
          $or: [{ sourceType: ChatSourceTypeEnum.app }, { sourceType: { $exists: false } }]
        },
        {
          projection: {
            _id: 1,
            teamId: 1,
            appId: 1,
            sourceType: 1,
            source: 1,
            shareId: 1,
            sourceName: 1,
            publishSource: 1
          }
        }
      )
      .explain('executionStats');
    const pass1Summary = inspectMongoExplainResult(pass1Explain);
    expect(pass1Summary.hasCollscan).toBe(false);
    expect(pass1Summary.hasSort).toBe(false);
    expect(pass1Summary.usesIndex('shareId_1_outLinkUid_1_updateTime_-1')).toBe(true);

    const pass2Explain = await MongoChat.collection
      .find(
        {
          'publishSource.type': ChatSourceEnum.share,
          'publishSource.id': {
            $in: [legacyShareChannelId, String(legacyShareChannelId)],
            $exists: true
          },
          teamId: { $in: [new Types.ObjectId(rootUser.teamId), rootUser.teamId] },
          appId: { $in: [foreignApp._id, String(foreignApp._id)] },
          $or: [{ sourceType: ChatSourceTypeEnum.app }, { sourceType: { $exists: false } }]
        },
        {
          projection: {
            _id: 1,
            teamId: 1,
            appId: 1,
            sourceType: 1,
            publishSource: 1
          }
        }
      )
      .explain('executionStats');
    const pass2Summary = inspectMongoExplainResult(pass2Explain);
    expect(pass2Summary.hasCollscan).toBe(false);
    expect(pass2Summary.hasSort).toBe(false);
    expect(
      pass2Summary.usesIndex('publishSource.type_1_publishSource.id_1_outLinkUid_1_updateTime_-1')
    ).toBe(true);

    // 将注册表中除本轮待测两项之外的其他任务置为 succeeded，使用完整 systemMigrations 按真实顺序执行。
    const targetTaskIds = new Set([
      '20261208_align_outlink_app_ownership',
      '20261104_backfill_chat_publish_source'
    ]);
    await getSystemMigrationStateCollection().insertMany(
      systemMigrations
        .filter((migration) => !targetTaskIds.has(migration.id))
        .map((migration) => ({
          _id: migration.id,
          status: SystemMigrationStatusEnum.succeeded
        }))
    );

    vi.spyOn(redisCacheAdapter, 'evalScript').mockResolvedValue(1);
    const runner = createSystemMigrationRunner({
      migrations: systemMigrations,
      timing: { blockingPollIntervalMs: 20, scanIntervalMs: 50 }
    });
    try {
      await runner.start();
      await runner.waitForBlockingMigrations();

      // 1. 启动阻塞归属对齐先完成：渠道与关联两类历史会话（未回填与已回填/v4.18.0）均对齐至团队 B，且保留 tmbId/outLinkUid。
      expect(
        (
          await getSystemMigrationStateCollection().findOne({
            _id: '20261208_align_outlink_app_ownership'
          })
        )?.status
      ).toBe(SystemMigrationStatusEnum.succeeded);
      expect(await outlinksCol.findOne({ _id: legacyShareChannelId })).toMatchObject({
        teamId: new Types.ObjectId(targetOwner.teamId),
        tmbId: new Types.ObjectId(targetOwner.tmbId)
      });
      expect(await outlinksCol.findOne({ _id: legacyWecomChannelId })).toMatchObject({
        teamId: new Types.ObjectId(targetOwner.teamId),
        tmbId: new Types.ObjectId(targetOwner.tmbId)
      });

      for (const chatId of [backfilledChatId, v4180BoundShareChatId, ...unbackfilledChatIds]) {
        const doc = await MongoChat.collection.findOne({ chatId });
        expect(doc).toMatchObject({
          teamId: new Types.ObjectId(targetOwner.teamId),
          tmbId: new Types.ObjectId(rootUser.tmbId),
          outLinkUid: visitorUid,
          source: ChatSourceEnum.share,
          publishSource: {
            type: ChatSourceEnum.share,
            id: legacyShareChannelId
          }
        });
      }
      for (const chatId of [wecomLegacyChatId, wecomV4180ChatId]) {
        expect(await MongoChat.collection.findOne({ chatId })).toMatchObject({
          teamId: new Types.ObjectId(targetOwner.teamId),
          publishSource: {
            type: ChatSourceEnum.wecom,
            id: legacyWecomChannelId
          }
        });
      }

      // 2. 启动后台迁移后，v4.18.0 独立来源回填顺利完成且无错误、无缺失渠道 ID。
      runner.startBackgroundMigrations();
      await vi.waitFor(
        async () => {
          const backfillState = await getSystemMigrationStateCollection().findOne({
            _id: '20261104_backfill_chat_publish_source'
          });
          expect(backfillState?.status).toBe(SystemMigrationStatusEnum.succeeded);
        },
        { timeout: 10000 }
      );
      const backfillState = await getSystemMigrationStateCollection().findOne({
        _id: '20261104_backfill_chat_publish_source'
      });
      expect(backfillState?.result).toMatchObject({
        missingChannelIds: 0
      });

      // 3. 访客按分享链接查询历史会话列表，先回填、v4.18.0 无 shareId 与预绑历史全部 5 条会话均可查到。
      const historiesRes = await Call<
        Record<string, unknown>,
        Record<string, unknown>,
        GetHistoriesResponseType
      >(getHistoriesApi.default, {
        body: {
          outLinkAuthData: {
            shareId: legacyShareId,
            outLinkUid: visitorUid
          }
        },
        query: {
          offset: 0,
          pageSize: 20
        }
      });
      expect(historiesRes.code).toBe(200);
      expect(historiesRes.data.total).toBe(5);
      expect(historiesRes.data.list.map((item) => item.chatId).sort()).toEqual(
        [backfilledChatId, v4180BoundShareChatId, ...unbackfilledChatIds].sort()
      );

      // 4. 运行期续聊回归：迁移后用渠道新 teamId (teamB) 调用真实 updateChatPublishSource，
      //    覆盖 v4.18.0 分享会话、预绑历史分享会话、以及企微长连接固定 chatId 会话，均不得抛 unAuthChat。
      await expect(
        updateChatPublishSource({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: String(foreignApp._id),
          chatId: v4180BoundShareChatId,
          teamId: targetOwner.teamId,
          tmbId: targetOwner.tmbId,
          source: ChatSourceEnum.share,
          publishSource: { type: ChatSourceEnum.share, id: String(legacyShareChannelId) },
          sourceName: 'Legacy Root Share',
          outLinkUid: visitorUid
        })
      ).resolves.toEqual({ type: ChatSourceEnum.share, id: String(legacyShareChannelId) });

      await expect(
        updateChatPublishSource({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: String(foreignApp._id),
          chatId: unbackfilledChatIds[0],
          teamId: targetOwner.teamId,
          tmbId: targetOwner.tmbId,
          source: ChatSourceEnum.share,
          publishSource: { type: ChatSourceEnum.share, id: String(legacyShareChannelId) },
          sourceName: 'Legacy Root Share',
          outLinkUid: visitorUid
        })
      ).resolves.toEqual({ type: ChatSourceEnum.share, id: String(legacyShareChannelId) });

      for (const [chatId, outLinkUid] of [
        [wecomLegacyChatId, 'wecom-user-1'],
        [wecomV4180ChatId, 'wecom-user-2']
      ] as const) {
        await expect(
          updateChatPublishSource({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: String(foreignApp._id),
            chatId,
            teamId: targetOwner.teamId,
            tmbId: targetOwner.tmbId,
            source: ChatSourceEnum.wecom,
            publishSource: { type: ChatSourceEnum.wecom, id: String(legacyWecomChannelId) },
            sourceName: 'Legacy Root Wecom WS',
            outLinkUid
          })
        ).resolves.toEqual({ type: ChatSourceEnum.wecom, id: String(legacyWecomChannelId) });
      }
    } finally {
      runner.stop();
      await runner.tick();
    }
  });

  it('enforces team, app, sourceType, and channel-type guards during pre-bind and refuses ambiguous duplicate source shareIds', async () => {
    const teamA = new Types.ObjectId();
    const tmbA = new Types.ObjectId();
    const teamB = new Types.ObjectId();
    const tmbB = new Types.ObjectId();
    const teamC = new Types.ObjectId();
    const appB = await MongoApp.create({
      name: 'Strict Guard App B',
      type: 'simple',
      teamId: teamB,
      tmbId: tmbB
    });
    const otherApp = await MongoApp.create({
      name: 'Strict Guard Other App',
      type: 'simple',
      teamId: teamB,
      tmbId: tmbB
    });
    const outlinksCol = getOutLinksCol();

    const validChannelId = new Types.ObjectId();
    const strictShareId = `strict-guard-share-${Date.now()}`;
    const dupChannelId1 = new Types.ObjectId();
    const dupChannelId2 = new Types.ObjectId();
    const dupShareId = `dup-source-scope-share-${Date.now()}`;

    await outlinksCol.insertMany([
      {
        _id: validChannelId,
        shareId: strictShareId,
        teamId: teamA,
        tmbId: tmbA,
        appId: appB._id,
        type: PublishChannelEnum.share,
        name: 'Strict Guard Share'
      },
      {
        _id: dupChannelId1,
        shareId: dupShareId,
        teamId: teamA,
        tmbId: tmbA,
        appId: appB._id,
        type: PublishChannelEnum.share,
        name: 'Ambiguous Share 1'
      },
      {
        _id: dupChannelId2,
        shareId: dupShareId,
        teamId: teamA,
        tmbId: tmbA,
        appId: appB._id,
        type: PublishChannelEnum.share,
        name: 'Ambiguous Share 2'
      }
    ]);

    const matchedChatId = new Types.ObjectId();
    const wrongTeamChatId = new Types.ObjectId();
    const wrongAppChatId = new Types.ObjectId();
    const wrongSourceChatId = new Types.ObjectId();
    const wrongSourceTypeChatId = new Types.ObjectId();
    const ambiguousChatId = new Types.ObjectId();
    const boundOtherChannelChatId = new Types.ObjectId();
    const boundWrongTeamChatId = new Types.ObjectId();
    const boundWrongAppChatId = new Types.ObjectId();
    const boundWrongSourceTypeChatId = new Types.ObjectId();

    await MongoChat.collection.insertMany([
      {
        _id: matchedChatId,
        chatId: 'strict-matched',
        teamId: teamA,
        tmbId: tmbA,
        appId: appB._id,
        source: ChatSourceEnum.share,
        shareId: strictShareId
      },
      {
        _id: wrongTeamChatId,
        chatId: 'strict-wrong-team',
        teamId: teamC,
        tmbId: tmbA,
        appId: appB._id,
        source: ChatSourceEnum.share,
        shareId: strictShareId
      },
      {
        _id: wrongAppChatId,
        chatId: 'strict-wrong-app',
        teamId: teamA,
        tmbId: tmbA,
        appId: otherApp._id,
        source: ChatSourceEnum.share,
        shareId: strictShareId
      },
      {
        _id: wrongSourceChatId,
        chatId: 'strict-wrong-source',
        teamId: teamA,
        tmbId: tmbA,
        appId: appB._id,
        source: ChatSourceEnum.feishu,
        shareId: strictShareId
      },
      {
        _id: wrongSourceTypeChatId,
        chatId: 'strict-wrong-source-type',
        teamId: teamA,
        tmbId: tmbA,
        appId: appB._id,
        sourceType: ChatSourceTypeEnum.skillEdit,
        source: ChatSourceEnum.share,
        shareId: strictShareId
      },
      {
        _id: ambiguousChatId,
        chatId: 'strict-ambiguous',
        teamId: teamA,
        tmbId: tmbA,
        appId: appB._id,
        source: ChatSourceEnum.share,
        shareId: dupShareId
      },
      // Pass 2 隔离对照组：其他 publishSource.id / 其他团队 / 其他应用 / 非 app sourceType 的已绑定会话不得被改写 teamId。
      {
        _id: boundOtherChannelChatId,
        chatId: 'strict-bound-other-channel',
        teamId: teamA,
        tmbId: tmbA,
        appId: appB._id,
        sourceType: ChatSourceTypeEnum.app,
        source: ChatSourceEnum.share,
        publishSource: { type: ChatSourceEnum.share, id: new Types.ObjectId() }
      },
      {
        _id: boundWrongTeamChatId,
        chatId: 'strict-bound-wrong-team',
        teamId: teamC,
        tmbId: tmbA,
        appId: appB._id,
        sourceType: ChatSourceTypeEnum.app,
        source: ChatSourceEnum.share,
        publishSource: { type: ChatSourceEnum.share, id: validChannelId }
      },
      {
        _id: boundWrongAppChatId,
        chatId: 'strict-bound-wrong-app',
        teamId: teamA,
        tmbId: tmbA,
        appId: otherApp._id,
        sourceType: ChatSourceTypeEnum.app,
        source: ChatSourceEnum.share,
        publishSource: { type: ChatSourceEnum.share, id: validChannelId }
      },
      {
        _id: boundWrongSourceTypeChatId,
        chatId: 'strict-bound-wrong-source-type',
        teamId: teamA,
        tmbId: tmbA,
        appId: appB._id,
        sourceType: ChatSourceTypeEnum.skillEdit,
        source: ChatSourceEnum.share,
        publishSource: { type: ChatSourceEnum.share, id: validChannelId }
      }
    ]);

    const state = createContext();
    await expect(alignOutLinkAppOwnership(state.context)).rejects.toThrow(
      'Some outlink records failed ownership alignment'
    );

    // 有效渠道完成预绑与对齐；团队/应用/渠道类型/资源类型失配会话均不被误绑或误改 teamId。
    expect(await outlinksCol.findOne({ _id: validChannelId })).toMatchObject({
      teamId: teamB,
      tmbId: tmbB
    });
    expect(await MongoChat.collection.findOne({ _id: matchedChatId })).toMatchObject({
      teamId: teamB,
      publishSource: { type: ChatSourceEnum.share, id: validChannelId }
    });
    for (const id of [
      wrongTeamChatId,
      wrongAppChatId,
      wrongSourceChatId,
      wrongSourceTypeChatId,
      ambiguousChatId
    ]) {
      expect(await MongoChat.collection.findOne({ _id: id })).not.toHaveProperty('publishSource');
    }
    expect(await MongoChat.collection.findOne({ _id: wrongTeamChatId })).toMatchObject({
      teamId: teamC
    });
    for (const [id, expectedTeam] of [
      [boundOtherChannelChatId, teamA],
      [boundWrongTeamChatId, teamC],
      [boundWrongAppChatId, teamA],
      [boundWrongSourceTypeChatId, teamA]
    ] as const) {
      expect(await MongoChat.collection.findOne({ _id: id })).toMatchObject({
        teamId: expectedTeam
      });
    }

    // 原团队/应用下重复 shareId 渠道双双拒绝移动且不误绑歧义会话。
    expect(state.failures()).toEqual(
      expect.arrayContaining([
        {
          stageKey: 'align',
          data: { id: String(dupChannelId1) },
          reason: {
            message: 'Legacy shareId matches multiple outlinks in the same team and app'
          }
        },
        {
          stageKey: 'align',
          data: { id: String(dupChannelId2) },
          reason: {
            message: 'Legacy shareId matches multiple outlinks in the same team and app'
          }
        }
      ])
    );
    expect(await outlinksCol.findOne({ _id: dupChannelId1 })).toMatchObject({ teamId: teamA });
    expect(await outlinksCol.findOne({ _id: dupChannelId2 })).toMatchObject({ teamId: teamA });
  });

  it('aborts before moving outlink on mid-prebind lease loss or chat CAS conflict and converges cleanly on retry', async () => {
    const teamA = new Types.ObjectId();
    const tmbA = new Types.ObjectId();
    const teamB = new Types.ObjectId();
    const tmbB = new Types.ObjectId();
    const app = await MongoApp.create({
      name: 'PreBind Recovery App',
      type: 'simple',
      teamId: teamB,
      tmbId: tmbB
    });
    const outlinksCol = getOutLinksCol();
    const channelId = new Types.ObjectId();
    const shareId = `prebind-recovery-share-${Date.now()}`;

    await outlinksCol.insertOne({
      _id: channelId,
      shareId,
      teamId: teamA,
      tmbId: tmbA,
      appId: app._id,
      type: PublishChannelEnum.share,
      name: 'PreBind Recovery Share'
    });

    const chatIds = [new Types.ObjectId(), new Types.ObjectId(), new Types.ObjectId()];
    await MongoChat.collection.insertMany(
      chatIds.map((id, idx) => ({
        _id: id,
        chatId: `prebind-recovery-${idx}`,
        teamId: teamA,
        tmbId: tmbA,
        appId: app._id,
        source: ChatSourceEnum.share,
        shareId,
        sourceName: `Original ${idx}`
      }))
    );

    // 1. 预绑第 2 批前失租：第 1 批（2 条）已安全落库，但渠道 teamId 尚未改写，避免遗漏第 3 条会话。
    const leaseState = createContext();
    let assertCalls = 0;
    leaseState.context.assertActive.mockImplementation(async () => {
      assertCalls += 1;
      // 1: bounds, 2: batchIds, 3: processBatch, 4: preBind batch 1 (2 chats), 5: preBind batch 2 -> fail
      if (assertCalls === 5) {
        throw new SystemMigrationLeaseLostError();
      }
    });
    await expect(alignOutLinkAppOwnership(leaseState.context)).rejects.toThrow(
      SystemMigrationLeaseLostError
    );
    expect(await outlinksCol.findOne({ _id: channelId })).toMatchObject({ teamId: teamA });
    const boundAfterLeaseLoss = await MongoChat.collection.countDocuments({
      _id: { $in: chatIds },
      'publishSource.id': channelId
    });
    expect(boundAfterLeaseLoss).toBe(2);

    // 2. 恢复租约但模拟剩余会话发生 CAS 竞争（并发修改 sourceName 且仍缺 publishSource）：
    //    必须记录失败待重试，不提前移动渠道归属。
    leaseState.context.assertActive.mockResolvedValue(undefined);
    const remainingChat = await MongoChat.collection.findOne({
      _id: { $in: chatIds },
      publishSource: null
    });
    expect(remainingChat).not.toBeNull();
    const originalBulkWrite = MongoChat.collection.bulkWrite.bind(MongoChat.collection);
    const casSpy = vi
      .spyOn(MongoChat.collection, 'bulkWrite')
      .mockImplementationOnce(async (...args) => {
        await MongoChat.collection.updateOne(
          { _id: remainingChat!._id },
          { $set: { sourceName: 'Concurrent Updated Name' } }
        );
        return originalBulkWrite(...args);
      });
    try {
      await expect(alignOutLinkAppOwnership(leaseState.context)).rejects.toThrow(
        'Some outlink records failed ownership alignment'
      );
    } finally {
      casSpy.mockRestore();
    }
    expect(leaseState.failures()).toEqual([
      {
        stageKey: 'align',
        data: { id: String(channelId) },
        reason: {
          message: 'Legacy chat changed while pre-binding publishSource; retry required'
        }
      }
    ]);
    expect(await outlinksCol.findOne({ _id: channelId })).toMatchObject({ teamId: teamA });

    // 3. 再次重试：剩余 1 条会话成功绑定，渠道归属原子对齐至 teamB，全部失败清空。
    expect(await alignOutLinkAppOwnership(leaseState.context)).toEqual({
      scannedCount: 1,
      alignedCount: 1,
      deduplicatedCount: 0,
      orphanCount: 0
    });
    expect(leaseState.failures()).toEqual([]);
    expect(await outlinksCol.findOne({ _id: channelId })).toMatchObject({
      teamId: teamB,
      tmbId: tmbB
    });
    for (const id of chatIds) {
      expect(await MongoChat.collection.findOne({ _id: id })).toMatchObject({
        teamId: teamB,
        publishSource: { type: ChatSourceEnum.share, id: channelId }
      });
    }

    // 4. Pass 2（已绑定 v4.18.0 无 shareId 会话）分批对齐中的失租中止、CAS 冲突与重试收敛。
    const pass2ChannelId = new Types.ObjectId();
    const pass2ShareId = `pass2-recovery-share-${Date.now()}`;
    await outlinksCol.insertOne({
      _id: pass2ChannelId,
      shareId: pass2ShareId,
      teamId: teamA,
      tmbId: tmbA,
      appId: app._id,
      type: PublishChannelEnum.share,
      name: 'Pass2 Recovery Share'
    });
    const boundChatIds = [new Types.ObjectId(), new Types.ObjectId(), new Types.ObjectId()];
    await MongoChat.collection.insertMany(
      boundChatIds.map((id, idx) => ({
        _id: id,
        chatId: `pass2-recovery-${idx}`,
        teamId: teamA,
        tmbId: tmbA,
        appId: app._id,
        sourceType: ChatSourceTypeEnum.app,
        source: ChatSourceEnum.share,
        publishSource: { type: ChatSourceEnum.share, id: pass2ChannelId }
      }))
    );

    const pass2State = createContext();
    let pass2AssertCalls = 0;
    pass2State.context.assertActive.mockImplementation(async () => {
      pass2AssertCalls += 1;
      // 1: bounds, 2: batchIds, 3: processBatch, 4: Pass 2 batch 1 (2 chats), 5: Pass 2 batch 2 -> fail
      if (pass2AssertCalls === 5) {
        throw new SystemMigrationLeaseLostError();
      }
    });
    await expect(alignOutLinkAppOwnership(pass2State.context)).rejects.toThrow(
      SystemMigrationLeaseLostError
    );
    expect(await outlinksCol.findOne({ _id: pass2ChannelId })).toMatchObject({ teamId: teamA });
    expect(
      await MongoChat.collection.countDocuments({ _id: { $in: boundChatIds }, teamId: teamB })
    ).toBe(2);

    // 恢复租约并模拟 Pass 2 剩余会话发生 CAS 竞争（并发从 ObjectId teamA 变为 string teamA），
    // 必须记录失败待重试，不提前移动渠道归属。
    pass2State.context.assertActive.mockResolvedValue(undefined);
    const remainingBoundChat = await MongoChat.collection.findOne({
      _id: { $in: boundChatIds },
      teamId: teamA
    });
    expect(remainingBoundChat).not.toBeNull();
    const pass2CasSpy = vi
      .spyOn(MongoChat.collection, 'bulkWrite')
      .mockImplementationOnce(async (...args) => {
        await MongoChat.collection.updateOne(
          { _id: remainingBoundChat!._id },
          { $set: { teamId: String(teamA) } }
        );
        return originalBulkWrite(...args);
      });
    try {
      await expect(alignOutLinkAppOwnership(pass2State.context)).rejects.toThrow(
        'Some outlink records failed ownership alignment'
      );
    } finally {
      pass2CasSpy.mockRestore();
    }
    expect(pass2State.failures()).toEqual([
      {
        stageKey: 'align',
        data: { id: String(pass2ChannelId) },
        reason: {
          message: 'Bound chat changed while aligning teamId; retry required'
        }
      }
    ]);
    expect(await outlinksCol.findOne({ _id: pass2ChannelId })).toMatchObject({ teamId: teamA });

    // 重试后剩余 string teamA 会话被对齐至 ObjectId teamB，渠道原子迁入 teamB，全部失败清空。
    expect(await alignOutLinkAppOwnership(pass2State.context)).toEqual({
      scannedCount: 2,
      alignedCount: 1,
      deduplicatedCount: 0,
      orphanCount: 0
    });
    expect(pass2State.failures()).toEqual([]);
    expect(await outlinksCol.findOne({ _id: pass2ChannelId })).toMatchObject({
      teamId: teamB,
      tmbId: tmbB
    });
    for (const id of boundChatIds) {
      expect(await MongoChat.collection.findOne({ _id: id })).toMatchObject({
        teamId: teamB,
        publishSource: { type: ChatSourceEnum.share, id: pass2ChannelId }
      });
    }
  });
});
