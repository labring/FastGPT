import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import {
  ChatRoleEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import { Types } from '@fastgpt/service/common/mongo';
import { deleteAppDocs, findAppById, insertAppDoc } from '@test/utils/appFixture';
import {
  countChatDocs,
  findChatDocs,
  insertChatDoc,
  updateChatDocs
} from '@test/utils/chatFixture';
import {
  countChatItemDocs,
  findChatItemDocs,
  insertChatItemDoc,
  updateChatItemDocs
} from '@test/utils/chatItemFixture';
import {
  countChatItemResponseDocs,
  findChatItemResponseDocs,
  insertChatItemResponseDocs,
  updateChatItemResponseDocs
} from '@test/utils/chatItemResponseFixture';
import { chatInputGuideService } from '@fastgpt/service/core/chat/inputGuide/service';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { AppRecordRepoToken } from '@fastgpt/dal/db/repos/appRecord/repo';
import { ChatFavouriteAppRepoToken } from '@fastgpt/dal/db/repos/chatFavouriteApp/repo';
import { ChatSettingRepoToken } from '@fastgpt/dal/db/repos/chatSetting/repo';
import { EvaluationRepoToken } from '@fastgpt/dal/db/repos/evaluation/repo';
import { McpKeyRepoToken } from '@fastgpt/dal/db/repos/mcpKey/repo';
import { OpenApiRepoToken } from '@fastgpt/dal/db/repos/openApi/repo';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { appRecordService } from '@fastgpt/service/core/app/record/service';
import {
  cleanupAppDirectRefs,
  deleteAppDataProcessor,
  deleteAppsImmediate,
  getAppNameAndDeletedMap
} from '@fastgpt/service/core/app/controller';
import {
  MAX_SYNC_DELETE_AFFECTED_ROWS,
  SyncDeleteLimitExceededError
} from '@fastgpt/service/core/app/syncDeleteLimit';

const mocks = vi.hoisted(() => ({
  deleteAppSandboxes: vi.fn<() => Promise<void>>(),
  scheduleChatFilesDeletionByPrefix: vi.fn(),
  scheduleToolOutputSpillDeletionByPrefix: vi.fn(),
  scheduleChatResponseOffloadDeletionByPrefix: vi.fn(),
  removeImageByPath: vi.fn<() => Promise<void>>(),
  removeEvaluationJob: vi.fn<(evalId: string) => Promise<void>>()
}));

vi.mock('@fastgpt/service/core/ai/sandbox/interface/resource/sourceCleanup', () => ({
  deleteAppSandboxes: mocks.deleteAppSandboxes
}));
vi.mock('@fastgpt/service/common/s3/sources/chat', () => ({
  getS3ChatSource: () => ({
    scheduleChatFilesDeletionByPrefix: mocks.scheduleChatFilesDeletionByPrefix
  })
}));
vi.mock('@fastgpt/service/common/s3/sources/toolOutputSpill', () => ({
  getS3ToolOutputSpillSource: () => ({
    scheduleDeletionByPrefix: mocks.scheduleToolOutputSpillDeletionByPrefix
  })
}));
vi.mock('@fastgpt/service/common/s3/sources/chatResponseOffload', () => ({
  getS3ChatResponseOffloadSource: () => ({
    scheduleDeletionByPrefix: mocks.scheduleChatResponseOffloadDeletionByPrefix
  })
}));
vi.mock('@fastgpt/service/common/file/image/controller', () => ({
  removeImageByPath: mocks.removeImageByPath
}));
vi.mock('@fastgpt/service/core/app/evaluation/mq', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/app/evaluation/mq')>()),
  removeEvaluationJob: mocks.removeEvaluationJob
}));

const teamId = '65f000000000000000000001';
const tmbId = '65f000000000000000000002';

/** 写入隔离测试库的完整会话树，覆盖聊天、消息和节点详情三张表。 */
const createChatTree = async ({
  sourceId,
  sourceType,
  chatId,
  legacy = false
}: {
  sourceId: string;
  sourceType: ChatSourceTypeEnum;
  chatId: string;
  legacy?: boolean;
}) => {
  const fields = { sourceType, appId: sourceId, chatId, teamId };
  await insertChatDoc({ ...fields, tmbId, source: ChatSourceEnum.online, title: chatId });
  await insertChatItemDoc({
    ...fields,
    tmbId,
    dataId: 'item',
    obj: ChatRoleEnum.AI,
    value: [{ text: { content: 'answer' } }]
  });
  await insertChatItemResponseDocs([
    {
      ...fields,
      chatItemDataId: 'item',
      data: { nodeId: 'node-1' }
    }
  ]);
  if (legacy) {
    await Promise.all([
      updateChatDocs({ appId: sourceId, chatId }, { $unset: { sourceType: '' } }),
      updateChatItemDocs({ appId: sourceId, chatId }, { $unset: { sourceType: '' } }),
      updateChatItemResponseDocs({ appId: sourceId, chatId }, { $unset: { sourceType: '' } })
    ]);
  }
};

describe('deleteAppDataProcessor', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.deleteAppSandboxes.mockResolvedValue(undefined);
    mocks.scheduleChatFilesDeletionByPrefix.mockResolvedValue([]);
    mocks.removeImageByPath.mockResolvedValue(undefined);
    mocks.removeEvaluationJob.mockResolvedValue(undefined);
  });

  it.each([AppTypeEnum.workflow, AppTypeEnum.workflowTool])(
    'deletes all %s app chat sources without touching other resources',
    async (type) => {
      const app = await injectRepo(AppRepoToken).create({
        data: {
          name: 'target',
          type,
          teamId,
          tmbId
        }
      });
      const sourceId = String(app._id);
      const otherId = '65f000000000000000000004';
      await createChatTree({ sourceId, sourceType: ChatSourceTypeEnum.app, chatId: 'app' });
      await createChatTree({
        sourceId,
        sourceType: ChatSourceTypeEnum.app,
        chatId: 'legacy',
        legacy: true
      });
      await createChatTree({
        sourceId,
        sourceType: ChatSourceTypeEnum.workflowBuilder,
        chatId: 'builder'
      });
      await createChatTree({
        sourceId,
        sourceType: ChatSourceTypeEnum.chatAgentHelper,
        chatId: 'helper'
      });
      await createChatTree({
        sourceId: otherId,
        sourceType: ChatSourceTypeEnum.workflowBuilder,
        chatId: 'other-app'
      });
      await createChatTree({
        sourceId: otherId,
        sourceType: ChatSourceTypeEnum.chatAgentHelper,
        chatId: 'other-helper'
      });
      await createChatTree({ sourceId, sourceType: ChatSourceTypeEnum.skillEdit, chatId: 'skill' });
      await chatInputGuideService.createMany({ appId: sourceId, textList: ['target-guide'] });
      await chatInputGuideService.createMany({ appId: otherId, textList: ['other-guide'] });

      await deleteAppDataProcessor({ app, teamId });

      expect(await chatInputGuideService.countTotal({ appId: sourceId })).toBe(0);
      expect(await chatInputGuideService.countTotal({ appId: otherId })).toBe(1);

      const remaining = await Promise.all([
        findChatDocs({}, { projection: { chatId: 1 } }),
        findChatItemDocs({}),
        findChatItemResponseDocs({})
      ]);
      for (const items of remaining)
        expect(items.map((item) => item.chatId).sort()).toEqual([
          'other-app',
          'other-helper',
          'skill'
        ]);
      expect(await findAppById(sourceId)).toBeNull();
      expect(mocks.deleteAppSandboxes).toHaveBeenCalledExactlyOnceWith(sourceId);
      expect(mocks.scheduleChatFilesDeletionByPrefix).toHaveBeenCalledTimes(3);
      expect(mocks.scheduleChatFilesDeletionByPrefix).toHaveBeenCalledWith({
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        tx: expect.anything()
      });
      expect(mocks.scheduleChatFilesDeletionByPrefix).toHaveBeenCalledWith({
        sourceType: ChatSourceTypeEnum.workflowBuilder,
        sourceId,
        tx: expect.anything()
      });
      expect(mocks.scheduleChatFilesDeletionByPrefix).toHaveBeenCalledWith({
        sourceType: ChatSourceTypeEnum.chatAgentHelper,
        sourceId,
        tx: expect.anything()
      });
      expect(mocks.scheduleToolOutputSpillDeletionByPrefix).toHaveBeenCalledTimes(3);
      expect(mocks.scheduleChatResponseOffloadDeletionByPrefix).toHaveBeenCalledTimes(3);
    }
  );

  it.each([
    { failedSource: ChatSourceTypeEnum.workflowBuilder, firstAttemptCalls: 2 },
    { failedSource: ChatSourceTypeEnum.chatAgentHelper, firstAttemptCalls: 3 }
  ])(
    'retries $failedSource file cleanup after an external deletion failure',
    async ({ failedSource, firstAttemptCalls }) => {
      const avatar = `/api/system/img/avatar/${teamId}/retry-app.png`;
      const app = await injectRepo(AppRepoToken).create({
        data: {
          name: 'target',
          avatar,
          type: AppTypeEnum.workflow,
          teamId,
          tmbId
        }
      });
      const sourceId = String(app._id);
      for (const sourceType of [
        ChatSourceTypeEnum.app,
        ChatSourceTypeEnum.workflowBuilder,
        ChatSourceTypeEnum.chatAgentHelper
      ]) {
        await createChatTree({ sourceId, sourceType, chatId: sourceType });
      }
      mocks.scheduleChatFilesDeletionByPrefix.mockImplementation(async ({ sourceType }) => {
        if (sourceType === failedSource) throw new Error('file cleanup failed');
        return [];
      });

      await expect(deleteAppDataProcessor({ app, teamId })).rejects.toThrow('file cleanup failed');
      expect(await findAppById(sourceId)).not.toBeNull();
      expect(mocks.scheduleChatFilesDeletionByPrefix).toHaveBeenCalledTimes(firstAttemptCalls);
      expect(mocks.removeImageByPath).not.toHaveBeenCalled();

      mocks.scheduleChatFilesDeletionByPrefix.mockResolvedValue([]);
      await deleteAppDataProcessor({ app, teamId });
      expect(await findAppById(sourceId)).toBeNull();
      expect(mocks.removeImageByPath).toHaveBeenCalledExactlyOnceWith(avatar);
      expect(mocks.scheduleChatFilesDeletionByPrefix).toHaveBeenCalledTimes(firstAttemptCalls + 3);
      expect(await countChatDocs({ appId: sourceId })).toBe(0);
      expect(await countChatItemDocs({ appId: sourceId })).toBe(0);
      expect(await countChatItemResponseDocs({ appId: sourceId })).toBe(0);
    }
  );
});

describe('getAppNameAndDeletedMap', () => {
  const createdAppIds: Types.ObjectId[] = [];

  afterAll(async () => {
    if (createdAppIds.length > 0) {
      await deleteAppDocs({ _id: { $in: createdAppIds } });
    }
  });

  it('returns an empty map for empty or invalid ids', async () => {
    expect(await getAppNameAndDeletedMap([])).toEqual(new Map());
    expect(await getAppNameAndDeletedMap(['invalid-id', '123456789012'])).toEqual(new Map());
  });

  it('resolves active and soft-deleted apps across teams and ignores missing ids', async () => {
    const activeApp = await insertAppDoc({
      name: 'Active App',
      type: AppTypeEnum.simple,
      teamId: new Types.ObjectId(),
      tmbId: new Types.ObjectId()
    });
    const deletedApp = await insertAppDoc({
      name: 'Soft Deleted App',
      type: AppTypeEnum.workflow,
      teamId: new Types.ObjectId(),
      tmbId: new Types.ObjectId(),
      deleteTime: new Date('2026-05-01T00:00:00.000Z')
    });
    createdAppIds.push(activeApp._id, deletedApp._id);

    const activeId = String(activeApp._id);
    const deletedId = String(deletedApp._id);
    const missingId = new Types.ObjectId().toHexString();

    const result = await getAppNameAndDeletedMap([
      activeId.toUpperCase(),
      activeId,
      deletedId,
      missingId,
      'not-an-object-id'
    ]);

    expect(result).toEqual(
      new Map([
        [activeId, { name: 'Active App', deleted: false }],
        [deletedId, { name: 'Soft Deleted App', deleted: true }]
      ])
    );
  });
});

describe('cleanupAppDirectRefs (MCP key tx bridge)', () => {
  it('removes deleted apps from mcp_keys inside mongoSessionRun and rolls back on tx error', async () => {
    const localTeamId = new Types.ObjectId().toHexString();
    const localTmbId = new Types.ObjectId().toHexString();
    const targetAppId = new Types.ObjectId().toHexString();
    const retainedAppId = new Types.ObjectId().toHexString();

    const mcpKeyRepo = injectRepo(McpKeyRepoToken);
    const mcp = await mcpKeyRepo.create({
      data: {
        name: 'Tx Bridge Key',
        teamId: localTeamId,
        tmbId: localTmbId,
        apps: [
          { appId: targetAppId, toolName: 'target_tool', description: 'target' },
          { appId: retainedAppId, toolName: 'retained_tool', description: 'retained' }
        ]
      }
    });

    await expect(
      runInTransaction(async (tx) => {
        await cleanupAppDirectRefs({
          teamId: localTeamId,
          appIds: [targetAppId],
          tx
        });
        throw new Error('force rollback');
      })
    ).rejects.toThrow('force rollback');

    expect((await mcpKeyRepo.findById({ id: mcp._id }))?.apps.map((a) => a.appId)).toEqual([
      targetAppId,
      retainedAppId
    ]);

    await runInTransaction(async (tx) => {
      await cleanupAppDirectRefs({
        teamId: localTeamId,
        appIds: [targetAppId],
        tx
      });
    });

    expect((await mcpKeyRepo.findById({ id: mcp._id }))?.apps.map((a) => a.appId)).toEqual([
      retainedAppId
    ]);
  });
});

describe('deleteAppsImmediate (evaluation job cleanup & tx bridge)', () => {
  it('removes queued evaluation jobs only for deleted apps using the bridged session', async () => {
    mocks.removeEvaluationJob.mockReset().mockResolvedValue(undefined);
    const localTeamId = new Types.ObjectId().toHexString();
    const localTmbId = new Types.ObjectId().toHexString();
    const targetAppId = new Types.ObjectId().toHexString();
    const retainedAppId = new Types.ObjectId().toHexString();
    const usageId = new Types.ObjectId().toHexString();

    const evaluationRepo = injectRepo(EvaluationRepoToken);
    const committedEval = await evaluationRepo.create({
      teamId: localTeamId,
      tmbId: localTmbId,
      appId: targetAppId,
      usageId,
      name: 'Committed Eval'
    });
    const retainedEval = await evaluationRepo.create({
      teamId: localTeamId,
      tmbId: localTmbId,
      appId: retainedAppId,
      usageId,
      name: 'Retained Eval'
    });

    let inTxEvalId = '';
    await runInTransaction(async (tx) => {
      const inTxEval = await evaluationRepo.create({
        teamId: localTeamId,
        tmbId: localTmbId,
        appId: targetAppId,
        usageId,
        name: 'In-Tx Eval',
        tx
      });
      inTxEvalId = inTxEval._id;

      await deleteAppsImmediate({
        teamId: localTeamId,
        appIds: [targetAppId],
        tx
      });

      // 事务内只登记 afterCommit，提交前不得移除评测任务
      expect(mocks.removeEvaluationJob).not.toHaveBeenCalled();
    });

    expect(mocks.removeEvaluationJob).toHaveBeenCalledTimes(2);
    expect(mocks.removeEvaluationJob).toHaveBeenCalledWith(committedEval._id);
    expect(mocks.removeEvaluationJob).toHaveBeenCalledWith(inTxEvalId);
    expect(mocks.removeEvaluationJob).not.toHaveBeenCalledWith(retainedEval._id);
  });

  it('bounds concurrent evaluation job removal operations', async () => {
    mocks.removeEvaluationJob.mockReset();
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const app = await insertAppDoc({
      name: 'Concurrent Eval Cleanup App',
      teamId,
      tmbId,
      type: AppTypeEnum.simple
    });
    const appId = String(app._id);
    const evaluationRepo = injectRepo(EvaluationRepoToken);
    const totalEvals = 20;
    for (let i = 0; i < totalEvals; i += 1) {
      await evaluationRepo.create({
        teamId,
        tmbId,
        appId,
        usageId: createEntityId(),
        name: `Concurrent Eval ${i}`
      });
    }

    let inFlight = 0;
    let maxInFlight = 0;
    mocks.removeEvaluationJob.mockImplementation(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
    });

    await deleteAppsImmediate({ teamId, appIds: [appId] });

    expect(mocks.removeEvaluationJob).toHaveBeenCalledTimes(totalEvals);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(10);
  });
});

describe('deleteAppsImmediate synchronous transaction cap', () => {
  const seedAppRecords = async ({
    teamId,
    appId,
    count
  }: {
    teamId: string;
    appId: string;
    count: number;
  }) => {
    const appRecordRepo = injectRepo(AppRecordRepoToken);
    const batchSize = 50;
    for (let start = 0; start < count; start += batchSize) {
      await Promise.all(
        Array.from({ length: Math.min(batchSize, count - start) }, (_, index) =>
          appRecordRepo.upsertUsage({
            data: {
              teamId,
              appId,
              tmbId: createEntityId(),
              lastUsedTime: new Date(Date.UTC(2026, 11, 1, 0, 0, start + index))
            }
          })
        )
      );
    }
  };

  it('rejects over-limit explicit-tx deleteAppsImmediate with zero writes and keeps non-tx async cleanup unaffected', async () => {
    mocks.removeEvaluationJob.mockReset().mockResolvedValue(undefined);
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const app = await insertAppDoc({
      name: 'Over-Limit Immediate Delete App',
      teamId,
      tmbId,
      type: AppTypeEnum.simple
    });
    const appId = String(app._id);
    const appRecordRepo = injectRepo(AppRecordRepoToken);
    const evaluationRepo = injectRepo(EvaluationRepoToken);
    const usageId = createEntityId();
    const evaluation = await evaluationRepo.create({
      teamId,
      tmbId,
      appId,
      usageId,
      name: 'Over-Limit Eval'
    });

    await seedAppRecords({
      teamId,
      appId,
      count: MAX_SYNC_DELETE_AFFECTED_ROWS
    });
    const recordCountBefore = await appRecordRepo.countByTeamAndAppIds({
      teamId,
      appIds: [appId]
    });
    expect(recordCountBefore).toBe(MAX_SYNC_DELETE_AFFECTED_ROWS);

    await expect(
      runInTransaction(async (tx) => {
        await deleteAppsImmediate({ teamId, appIds: [appId], tx });
      })
    ).rejects.toThrow(SyncDeleteLimitExceededError);

    // 超限写前拒绝：零删除、零队列副作用
    expect(await appRecordRepo.countByTeamAndAppIds({ teamId, appIds: [appId] })).toBe(
      MAX_SYNC_DELETE_AFFECTED_ROWS
    );
    expect(mocks.removeEvaluationJob).not.toHaveBeenCalled();
    expect((await evaluationRepo.findById({ id: evaluation._id }))?.appId).toBe(appId);

    // 无显式 tx 的异步清理路径（onDelAllApp）保持原有全量清理语义
    await deleteAppsImmediate({ teamId, appIds: [appId] });
    expect(await appRecordRepo.countByTeamAndAppIds({ teamId, appIds: [appId] })).toBe(0);
    expect(mocks.removeEvaluationJob).toHaveBeenCalledWith(evaluation._id);
  });

  it('rolls back within-bound deleteAppsImmediate atomically and commits all cleanup together', async () => {
    mocks.removeEvaluationJob.mockReset().mockResolvedValue(undefined);
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const app = await insertAppDoc({
      name: 'Within-Bound Immediate Delete App',
      teamId,
      tmbId,
      type: AppTypeEnum.simple
    });
    const appId = String(app._id);
    const usageId = createEntityId();

    const appRecordRepo = injectRepo(AppRecordRepoToken);
    const openApiRepo = injectRepo(OpenApiRepoToken);
    const outLinkRepo = injectRepo(OutLinkRepoToken);
    const chatFavRepo = injectRepo(ChatFavouriteAppRepoToken);
    const chatSettingRepo = injectRepo(ChatSettingRepoToken);
    const mcpKeyRepo = injectRepo(McpKeyRepoToken);
    const evaluationRepo = injectRepo(EvaluationRepoToken);

    await appRecordService.recordUsage({ teamId, appId, tmbId });
    const appKey = await openApiRepo.create({
      data: {
        teamId,
        tmbId,
        type: ApiKeyTypeEnum.app,
        appId,
        apiKey: `within-bound-key-${Date.now()}`,
        name: 'Within Bound App Key'
      }
    });
    await outLinkRepo.create({
      data: {
        teamId,
        tmbId,
        appId,
        shareId: `within-bound-share-${Date.now()}`,
        type: PublishChannelEnum.share,
        name: 'Within Bound Share'
      }
    });
    await chatFavRepo.upsertManyByTeamAndApp({
      teamId,
      items: [{ appId, order: 0 }]
    });
    await chatSettingRepo.create({
      data: {
        teamId,
        appId: createEntityId(),
        quickAppIds: [appId]
      }
    });
    const mcpKey = await mcpKeyRepo.create({
      data: {
        teamId,
        tmbId,
        name: 'Within Bound MCP Key',
        apps: [{ appId, toolName: 'tool', description: 'desc' }]
      }
    });
    const evaluation = await evaluationRepo.create({
      teamId,
      tmbId,
      appId,
      usageId,
      name: 'Within Bound Eval'
    });

    await expect(
      runInTransaction(async (tx) => {
        await deleteAppsImmediate({ teamId, appIds: [appId], tx });
        throw new Error('force deleteAppsImmediate rollback');
      })
    ).rejects.toThrow('force deleteAppsImmediate rollback');

    // 回滚后所有关联记录完整保留，评测任务移除未执行
    expect(mocks.removeEvaluationJob).not.toHaveBeenCalled();
    expect(await appRecordRepo.countByTeamAndAppIds({ teamId, appIds: [appId] })).toBe(1);
    expect((await openApiRepo.findById({ id: appKey._id }))?.appId).toBe(appId);
    expect(await outLinkRepo.countByTeamAndApps({ teamId, appIds: [appId] })).toBe(1);
    expect(await chatFavRepo.listAppIdsByTeam({ teamId })).toContain(appId);
    expect((await chatSettingRepo.findByTeam({ teamId }))?.quickAppIds).toContain(appId);
    expect((await mcpKeyRepo.findById({ id: mcpKey._id }))?.apps.map((a) => a.appId)).toContain(
      appId
    );
    expect((await evaluationRepo.findById({ id: evaluation._id }))?.appId).toBe(appId);

    await runInTransaction(async (tx) => {
      await deleteAppsImmediate({ teamId, appIds: [appId], tx });
    });

    expect(await appRecordRepo.countByTeamAndAppIds({ teamId, appIds: [appId] })).toBe(0);
    expect(await openApiRepo.findById({ id: appKey._id })).toBeNull();
    expect(await outLinkRepo.countByTeamAndApps({ teamId, appIds: [appId] })).toBe(0);
    expect(await chatFavRepo.listAppIdsByTeam({ teamId })).not.toContain(appId);
    expect((await chatSettingRepo.findByTeam({ teamId }))?.quickAppIds).not.toContain(appId);
    expect((await mcpKeyRepo.findById({ id: mcpKey._id }))?.apps.map((a) => a.appId)).not.toContain(
      appId
    );
    expect(mocks.removeEvaluationJob).toHaveBeenCalledTimes(1);
    expect(mocks.removeEvaluationJob).toHaveBeenCalledWith(evaluation._id);
  });

  it('rejects over-limit parent appIds before any repository query in explicit tx and reuses deduped ids', async () => {
    const teamId = createEntityId();
    const overLimitAppIds = Array.from({ length: MAX_SYNC_DELETE_AFFECTED_ROWS + 1 }, () =>
      createEntityId()
    );
    // 使用已释放的会话：若在父项上限判定前发起任何仓储读取都会先抛 DbConfigurationError
    const unusableSession = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: undefined
    });
    unusableSession.dispose('aborted');

    await expect(
      deleteAppsImmediate({
        teamId,
        appIds: overLimitAppIds,
        tx: unusableSession.session
      })
    ).rejects.toThrow(SyncDeleteLimitExceededError);

    // 原始输入超 1000 但去重后仅 1 个父应用：复用规范化集合，不误拒且正常提交
    const singleAppId = createEntityId();
    const duplicatedAppIds = Array.from(
      { length: MAX_SYNC_DELETE_AFFECTED_ROWS + 5 },
      (_, index) => (index % 2 === 0 ? singleAppId.toUpperCase() : singleAppId.toLowerCase())
    );
    await runInTransaction(async (tx) => {
      await deleteAppsImmediate({ teamId, appIds: duplicatedAppIds, tx });
    });
  });

  it('allows deleteAppsImmediate at the exact affected-row boundary', async () => {
    mocks.removeEvaluationJob.mockReset().mockResolvedValue(undefined);
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const app = await insertAppDoc({
      name: 'Boundary Immediate Delete App',
      teamId,
      tmbId,
      type: AppTypeEnum.simple
    });
    const appId = String(app._id);
    const mcpKeyRepo = injectRepo(McpKeyRepoToken);
    const mcpKey = await mcpKeyRepo.create({
      data: {
        teamId,
        tmbId,
        name: 'Boundary MCP Key',
        apps: Array.from({ length: MAX_SYNC_DELETE_AFFECTED_ROWS - 2 }, (_, index) => ({
          appId,
          toolName: `tool-${index}`,
          description: `desc-${index}`
        }))
      }
    });

    // 1 个父应用 + 1 个 MCP Key + 998 条绑定子行 = 1000 行（恰好到达上限）
    expect(await mcpKeyRepo.countByTeamAndApps({ teamId, appIds: [appId] })).toEqual({
      keyCount: 1,
      appRefCount: MAX_SYNC_DELETE_AFFECTED_ROWS - 2
    });

    await runInTransaction(async (tx) => {
      await deleteAppsImmediate({ teamId, appIds: [appId], tx });
    });

    expect(await mcpKeyRepo.countByTeamAndApps({ teamId, appIds: [appId] })).toEqual({
      keyCount: 0,
      appRefCount: 0
    });
    expect((await mcpKeyRepo.findById({ id: mcpKey._id }))?.apps).toEqual([]);
  });

  it('commits exactly 1000 affected rows when 997 appIds span both chunks and share one MCP key with 2 bindings', async () => {
    mocks.removeEvaluationJob.mockReset().mockResolvedValue(undefined);
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const appIds = Array.from({ length: MAX_SYNC_DELETE_AFFECTED_ROWS - 3 }, () =>
      createEntityId()
    );
    // 队列序号 0 落在首批 500 分片，序号 500 落在第二分片，同一 MCP Key 绑定两条记录
    const firstChunkAppId = appIds[0]!;
    const secondChunkAppId = appIds[500]!;
    const mcpKeyRepo = injectRepo(McpKeyRepoToken);
    const mcpKey = await mcpKeyRepo.create({
      data: {
        teamId,
        tmbId,
        name: 'Boundary Cross-Chunk MCP Key',
        apps: [
          { appId: firstChunkAppId, toolName: 'tool-first', description: 'desc-first' },
          { appId: secondChunkAppId, toolName: 'tool-second', description: 'desc-second' }
        ]
      }
    });

    // 997 个父应用跨两个分片 + 同一 MCP Key 唯一父键 1 + 2 条绑定 = 1000 行（恰好到达上限）
    expect(await mcpKeyRepo.countByTeamAndApps({ teamId, appIds })).toEqual({
      keyCount: 1,
      appRefCount: 2
    });

    await runInTransaction(async (tx) => {
      await deleteAppsImmediate({ teamId, appIds, tx });
    });

    expect(await mcpKeyRepo.countByTeamAndApps({ teamId, appIds })).toEqual({
      keyCount: 0,
      appRefCount: 0
    });
    expect((await mcpKeyRepo.findById({ id: mcpKey._id }))?.apps).toEqual([]);
  });
});
