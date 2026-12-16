import { beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import type { AppRepository } from '@fastgpt/dal/db/repos/app/repo.type';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import {
  ChatRoleEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import {
  APP_COLLECTION_NAME,
  deleteAppDocs,
  findAppById,
  findOneAppDoc,
  updateOneAppDoc
} from '@test/utils/appFixture';

const mocks = vi.hoisted(() => ({
  getAppLatestVersion: vi.fn(),
  dispatchWorkFlow: vi.fn(),
  preChatRound: vi.fn(),
  finalizeChatRound: vi.fn(),
  failChatRound: vi.fn(),
  getRunningUserInfoByTmbId: vi.fn(),
  createChatUsageRecord: vi.fn(),
  getWorkflowEntryNodeIds: vi.fn(),
  storeNodes2RuntimeNodes: vi.fn(),
  storeEdges2RuntimeEdges: vi.fn(),
  loggerInfo: vi.fn(),
  loggerError: vi.fn()
}));

vi.mock('@fastgpt/service/common/logger', () => {
  const logCategory = new Proxy({}, { get: () => logCategory });
  return {
    LogCategories: logCategory,
    getLogger: () => ({
      info: mocks.loggerInfo,
      error: mocks.loggerError
    })
  };
});

vi.mock('@fastgpt/service/support/wallet/sub/utils', () => ({
  getTeamPlanStatus: vi.fn(async () => ({ standard: { maxUploadFileCount: 20 } }))
}));

vi.mock('@fastgpt/service/core/app/version/controller', () => ({
  getAppLatestVersion: mocks.getAppLatestVersion
}));

vi.mock('@fastgpt/service/core/chat/saveChat', () => ({
  finalizeChatRound: mocks.finalizeChatRound,
  failChatRound: mocks.failChatRound
}));

vi.mock('@fastgpt/service/core/chat/utils/prepare', () => ({
  preChatRound: mocks.preChatRound
}));

vi.mock('@fastgpt/service/core/workflow/dispatch', () => ({
  dispatchWorkFlow: mocks.dispatchWorkFlow
}));

vi.mock('@fastgpt/service/support/user/team/utils', () => ({
  getRunningUserInfoByTmbId: mocks.getRunningUserInfoByTmbId
}));

vi.mock('@fastgpt/service/support/wallet/usage/controller', () => ({
  createChatUsageRecord: mocks.createChatUsageRecord
}));

vi.mock('@fastgpt/global/core/workflow/runtime/utils', () => ({
  getWorkflowEntryNodeIds: mocks.getWorkflowEntryNodeIds,
  storeEdges2RuntimeEdges: mocks.storeEdges2RuntimeEdges
}));

vi.mock('@fastgpt/global/common/workflow/runtime', () => ({
  storeNodes2RuntimeNodes: mocks.storeNodes2RuntimeNodes
}));

const appRepoOverrides = vi.hoisted((): Partial<AppRepository> => ({}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'AppRepository',
    overrides: appRepoOverrides
  });
});

import { getScheduleTriggerApp } from '@/service/core/app/utils';

const createBaseAppDoc = (overrides: Record<string, unknown> = {}) => {
  const teamId = new Types.ObjectId();
  const tmbId = new Types.ObjectId();
  return {
    _id: new Types.ObjectId(),
    teamId,
    tmbId,
    name: 'Schedule App',
    type: AppTypeEnum.workflow,
    version: 'v2',
    publishedVersionId: new Types.ObjectId(),
    scheduledTriggerNextTime: new Date('2026-06-07T00:00:00.000Z'),
    scheduledTriggerConfig: {
      cronString: '* * * * *',
      timezone: 'Asia/Shanghai',
      defaultPrompt: 'run the schedule'
    },
    ...overrides
  };
};

describe('getScheduleTriggerApp', () => {
  let defaultAppId: Types.ObjectId;

  beforeEach(async () => {
    vi.clearAllMocks();
    resetDalRepoOverrides(appRepoOverrides);
    await deleteAppDocs({});

    const appDoc = createBaseAppDoc();
    defaultAppId = appDoc._id;
    await connectionMongo.connection.collection(APP_COLLECTION_NAME).insertOne(appDoc);

    mocks.getAppLatestVersion.mockResolvedValue({
      versionId: 'version-id',
      nodes: [{ nodeId: 'start' }],
      edges: [],
      chatConfig: { variables: [] },
      resources: []
    });
    mocks.getWorkflowEntryNodeIds.mockReturnValue(['start']);
    mocks.storeNodes2RuntimeNodes.mockReturnValue([{ nodeId: 'runtime-start' }]);
    mocks.storeEdges2RuntimeEdges.mockReturnValue([]);
    mocks.createChatUsageRecord.mockResolvedValue('usage-id');
    mocks.getRunningUserInfoByTmbId.mockResolvedValue({ tmbId: 'tmb-id', teamId: 'team-id' });
    mocks.dispatchWorkFlow.mockResolvedValue({
      assistantResponses: [{ text: { content: 'ok' } }],
      durationSeconds: 1.2,
      system_memories: { memory: 'value' },
      customFeedbacks: ['feedback-id'],
      workflowRuntimeSummary: {
        responseIds: [],
        finishedNodeIds: [],
        citeCollectionIds: [],
        errorCount: 0,
        totalPoints: 0,
        hasLoopRunBreak: false,
        hasToolStop: false,
        hasNestedEnd: false,
        llmInputTokens: 0,
        llmOutputTokens: 0
      }
    });
    mocks.preChatRound.mockResolvedValue({
      chatId: 'prepared-chat-id',
      responseChatItemId: 'prepared-response-id',
      shouldPersistChatRound: true,
      shouldFinalizePreparedRound: true
    });
    mocks.finalizeChatRound.mockResolvedValue(undefined);
    mocks.failChatRound.mockResolvedValue(undefined);
  });

  it('saves scheduled trigger AI content with the dispatch responseChatItemId', async () => {
    await getScheduleTriggerApp();

    expect(mocks.preChatRound).toHaveBeenCalledTimes(1);
    expect(mocks.dispatchWorkFlow).toHaveBeenCalledTimes(1);
    expect(mocks.finalizeChatRound).toHaveBeenCalledTimes(1);

    const dispatchInput = mocks.dispatchWorkFlow.mock.calls[0][0];
    const saveInput = mocks.finalizeChatRound.mock.calls[0][0];

    expect(dispatchInput).toMatchObject({
      chatId: 'prepared-chat-id',
      responseChatItemId: 'prepared-response-id'
    });
    expect(saveInput.aiContent).toMatchObject({
      obj: ChatRoleEnum.AI,
      dataId: 'prepared-response-id',
      value: [{ text: { content: 'ok' } }],
      memories: { memory: 'value' },
      customFeedbacks: ['feedback-id']
    });
    expect(saveInput).toMatchObject({
      chatId: dispatchInput.chatId,
      source: ChatSourceEnum.cronJob,
      workflowRuntimeSummary: {
        responseIds: [],
        finishedNodeIds: [],
        citeCollectionIds: [],
        errorCount: 0,
        totalPoints: 0,
        hasLoopRunBreak: false,
        hasToolStop: false,
        hasNestedEnd: false,
        llmInputTokens: 0,
        llmOutputTokens: 0
      }
    });

    const updatedApp = await findAppById(defaultAppId);
    expect(updatedApp?.scheduledTriggerNextTime).toBeInstanceOf(Date);
    expect(updatedApp!.scheduledTriggerNextTime!.getTime()).toBeGreaterThan(Date.now());
  });

  it('marks the prepared scheduled trigger round as failed when workflow dispatch rejects', async () => {
    const error = new Error('dispatch failed');
    mocks.dispatchWorkFlow.mockRejectedValue(error);

    await getScheduleTriggerApp();

    expect(mocks.finalizeChatRound).not.toHaveBeenCalled();
    expect(mocks.loggerError).toHaveBeenCalledWith(
      'Schedule trigger workflow run failed',
      expect.objectContaining({ error })
    );
    expect(mocks.failChatRound).toHaveBeenCalledWith({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: String(defaultAppId),
      chatId: 'prepared-chat-id',
      responseChatItemId: 'prepared-response-id',
      error
    });
  });

  it('logs expected business quota failures at info level instead of error', async () => {
    mocks.dispatchWorkFlow.mockRejectedValue(TeamErrEnum.aiPointsNotEnough);

    await getScheduleTriggerApp();

    expect(mocks.loggerError).not.toHaveBeenCalled();
    expect(mocks.loggerInfo).toHaveBeenCalledWith(
      'Schedule trigger workflow run failed',
      expect.objectContaining({
        error: TeamErrEnum.aiPointsNotEnough,
        appId: String(defaultAppId)
      })
    );
    expect(mocks.failChatRound).toHaveBeenCalledWith(
      expect.objectContaining({ error: TeamErrEnum.aiPointsNotEnough })
    );
  });

  it('unsets invalid non-string/missing-timezone records on first scan without aborting sibling valid apps or logging defaultPrompt', async () => {
    await deleteAppDocs({});
    const dueTime = new Date('2026-06-07T00:00:00.000Z');
    const numericTimezoneApp = createBaseAppDoc({
      name: 'Numeric Timezone App',
      scheduledTriggerNextTime: dueTime,
      scheduledTriggerConfig: {
        cronString: '0 0 * * *',
        timezone: 8,
        defaultPrompt: 'sensitive numeric prompt'
      }
    });
    const missingTimezoneApp = createBaseAppDoc({
      name: 'Missing Timezone App',
      publishedVersionId: undefined,
      scheduledTriggerNextTime: dueTime,
      scheduledTriggerConfig: {
        cronString: '0 0 * * *',
        defaultPrompt: 'sensitive missing prompt'
      }
    });
    const validApp = createBaseAppDoc({
      name: 'Valid Sibling App',
      scheduledTriggerNextTime: dueTime,
      scheduledTriggerConfig: {
        cronString: '0 */2 * * *',
        timezone: 'Asia/Shanghai',
        defaultPrompt: 'run valid'
      }
    });
    await connectionMongo.connection
      .collection(APP_COLLECTION_NAME)
      .insertMany([numericTimezoneApp, missingTimezoneApp, validApp]);

    await getScheduleTriggerApp();

    expect(mocks.dispatchWorkFlow).toHaveBeenCalledTimes(1);
    const [storedNumeric, storedMissing, storedValid] = await Promise.all([
      findOneAppDoc({ _id: numericTimezoneApp._id }),
      findOneAppDoc({ _id: missingTimezoneApp._id }),
      findOneAppDoc({ _id: validApp._id })
    ]);
    expect(storedNumeric?.scheduledTriggerNextTime).toBeUndefined();
    expect(storedMissing?.scheduledTriggerNextTime).toBeUndefined();
    expect(storedValid?.scheduledTriggerNextTime).toBeInstanceOf(Date);
    expect(storedValid!.scheduledTriggerNextTime!.getTime()).toBeGreaterThan(Date.now());

    expect(mocks.loggerError).toHaveBeenCalledTimes(2);
    expect(mocks.loggerError).toHaveBeenCalledWith(
      'Invalid scheduled trigger config, disabling next run',
      {
        appId: String(numericTimezoneApp._id),
        appName: 'Numeric Timezone App',
        teamId: String(numericTimezoneApp.teamId),
        invalidField: 'timezone'
      }
    );
    expect(JSON.stringify(mocks.loggerError.mock.calls)).not.toContain('sensitive');

    // 第二次扫描不应再命中已被摘除的坏记录。
    await getScheduleTriggerApp();
    expect(mocks.loggerError).toHaveBeenCalledTimes(2);
    expect(mocks.dispatchWorkFlow).toHaveBeenCalledTimes(1);
  });

  it('does not overwrite a concurrently republished schedule on cleanup or post-run writeback', async () => {
    await deleteAppDocs({});
    const staleDueTime = new Date('2026-06-07T00:00:00.000Z');
    const republishedNextTime = new Date('2099-06-09T00:00:00.000Z');

    const invalidApp = createBaseAppDoc({
      name: 'Republished Invalid App',
      scheduledTriggerNextTime: staleDueTime,
      scheduledTriggerConfig: {
        cronString: '0 */0 * * *',
        timezone: 'UTC',
        defaultPrompt: ''
      }
    });
    const validApp = createBaseAppDoc({
      name: 'Republished Valid App',
      scheduledTriggerNextTime: staleDueTime,
      scheduledTriggerConfig: {
        cronString: '0 */2 * * *',
        timezone: 'Asia/Shanghai',
        defaultPrompt: ''
      }
    });
    await connectionMongo.connection
      .collection(APP_COLLECTION_NAME)
      .insertMany([invalidApp, validApp]);

    const invalidNewVersionId = new Types.ObjectId();
    const validNewVersionId = new Types.ObjectId();
    const appRepo = injectRepo(AppRepoToken);
    const origUpdateScheduledTriggerNextTime = appRepo.updateScheduledTriggerNextTime.bind(appRepo);
    appRepoOverrides.updateScheduledTriggerNextTime = vi.fn(async (params) => {
      // 在清理旧脏记录落库前模拟并发重新发布合法计划。
      if (params.appId === String(invalidApp._id) && params.nextTime === null) {
        await updateOneAppDoc({
          filter: { _id: invalidApp._id },
          update: {
            $set: {
              publishedVersionId: invalidNewVersionId,
              scheduledTriggerConfig: {
                cronString: '0 8 * * *',
                timezone: 'Asia/Shanghai',
                defaultPrompt: ''
              },
              scheduledTriggerNextTime: republishedNextTime
            }
          }
        });
      }
      return origUpdateScheduledTriggerNextTime(params);
    });

    mocks.dispatchWorkFlow.mockImplementationOnce(async () => {
      await updateOneAppDoc({
        filter: { _id: validApp._id },
        update: {
          $set: {
            publishedVersionId: validNewVersionId,
            scheduledTriggerConfig: {
              cronString: '0 9 * * *',
              timezone: 'UTC',
              defaultPrompt: ''
            },
            scheduledTriggerNextTime: republishedNextTime
          }
        }
      });
      return {
        assistantResponses: [{ text: { content: 'ok' } }],
        durationSeconds: 1.2,
        system_memories: {},
        customFeedbacks: [],
        workflowRuntimeSummary: {
          responseIds: [],
          finishedNodeIds: [],
          citeCollectionIds: [],
          errorCount: 0,
          totalPoints: 0,
          hasLoopRunBreak: false,
          hasToolStop: false,
          hasNestedEnd: false,
          llmInputTokens: 0,
          llmOutputTokens: 0
        }
      };
    });

    try {
      await getScheduleTriggerApp();
    } finally {
      resetDalRepoOverrides(appRepoOverrides);
    }

    const [afterInvalid, afterValid] = await Promise.all([
      findAppById(invalidApp._id),
      findAppById(validApp._id)
    ]);
    expect(afterInvalid?.publishedVersionId?.toString()).toBe(invalidNewVersionId.toString());
    expect(afterInvalid?.scheduledTriggerNextTime).toEqual(republishedNextTime);
    expect(afterValid?.publishedVersionId?.toString()).toBe(validNewVersionId.toString());
    expect(afterValid?.scheduledTriggerNextTime).toEqual(republishedNextTime);
  });
});
