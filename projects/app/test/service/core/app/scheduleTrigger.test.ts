import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import type { AppRepository } from '@fastgpt/dal/db/repos/app/repo.type';
import { bullMQ, QueueNames } from '@fastgpt/dal/redis/bullmq';
import {
  WORKFLOW_ENQUEUE_DEDUPLICATION_TTL_MS,
  workflowQueueOptions,
  workflowWorkerOptions
} from '@fastgpt/dal/redis/bullmq/options';
import {
  buildWorkflowScheduleJobId,
  buildWorkflowScheduledTaskJobId,
  WORKFLOW_ASYNC_DEFAULT_CONCURRENCY,
  WORKFLOW_ASYNC_SCHEDULE_TRIGGER_JOB_NAME,
  workflowAsyncMQService
} from '@fastgpt/dal/redis/bullmq/services/workflowAsync';
import { workflowRunStateStore } from '@fastgpt/dal/redis/workflow/runState';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import {
  ChatRoleEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import {
  resetWorkflowShutdownStop,
  triggerWorkflowShutdownStop,
  WORKFLOW_SHUTDOWN_STOP_REASON
} from '@fastgpt/service/common/system/abort';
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
  claimChatGenerationEpoch: vi.fn(),
  finalizeChatRound: vi.fn(),
  failChatRound: vi.fn(),
  releaseGenerationLease: vi.fn(),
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
      warn: vi.fn(),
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

vi.mock('@fastgpt/service/core/chat/saveChat', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/chat/saveChat')>()),
  claimChatGenerationEpoch: mocks.claimChatGenerationEpoch,
  finalizeChatRound: mocks.finalizeChatRound,
  failChatRound: mocks.failChatRound
}));

vi.mock('@fastgpt/service/core/chat/utils/prepare', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/chat/utils/prepare')>()),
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

import {
  buildScheduledTriggerRunId,
  getScheduleTriggerApp,
  runScheduledTriggerApp
} from '@/service/core/app/utils';
import { ScheduledTaskRepoToken } from '@fastgpt/dal/db/repos/scheduledTask/repo';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  initWorkflowAsyncWorker,
  initWorkflowScheduledTaskWorker,
  processWorkflowAsyncJob
} from '@/service/core/workflow/asyncWorker';

const DEFAULT_DUE_TIME = new Date('2026-06-07T00:00:00.000Z');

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
    scheduledTriggerNextTime: DEFAULT_DUE_TIME,
    scheduledTriggerConfig: {
      cronString: '* * * * *',
      timezone: 'Asia/Shanghai',
      defaultPrompt: 'run the schedule'
    },
    ...overrides
  };
};

const createBaseDispatchResult = (overrides: Record<string, unknown> = {}) => ({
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
  },
  ...overrides
});

const expectScheduleJobEnqueued = ({
  mockAdd,
  appId,
  slotTime,
  publishedVersionId
}: {
  mockAdd: unknown;
  appId: string;
  slotTime: number;
  publishedVersionId?: string;
}) => {
  const jobId = buildWorkflowScheduleJobId({ appId, slotTime });
  expect(mockAdd).toHaveBeenCalledWith(
    WORKFLOW_ASYNC_SCHEDULE_TRIGGER_JOB_NAME,
    {
      kind: 'scheduleTrigger',
      appId,
      slotTime,
      ...(publishedVersionId !== undefined ? { publishedVersionId } : {})
    },
    {
      jobId,
      deduplication: { id: jobId, ttl: WORKFLOW_ENQUEUE_DEDUPLICATION_TTL_MS }
    }
  );
};

describe('scheduled trigger queue scheduling and workflowAsync worker', () => {
  let defaultAppId: Types.ObjectId;
  let defaultPublishedVersionId: string;
  let mockQueue: ReturnType<typeof workflowAsyncMQService.getQueue>;

  beforeEach(async () => {
    mockQueue = workflowAsyncMQService.getQueue();
    vi.clearAllMocks();
    resetWorkflowShutdownStop();
    resetDalRepoOverrides(appRepoOverrides);
    await Promise.all([
      deleteAppDocs({}),
      connectionMongo.connection.collection('chats').deleteMany({}),
      connectionMongo.connection.collection('chatitems').deleteMany({}),
      connectionMongo.connection.collection('app_scheduled_tasks').deleteMany({})
    ]);

    const appDoc = createBaseAppDoc();
    defaultAppId = appDoc._id;
    defaultPublishedVersionId = String(appDoc.publishedVersionId);
    await connectionMongo.connection.collection(APP_COLLECTION_NAME).insertOne(appDoc);

    mocks.getAppLatestVersion.mockResolvedValue({
      versionId: defaultPublishedVersionId,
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
    mocks.dispatchWorkFlow.mockResolvedValue(createBaseDispatchResult());
    mocks.releaseGenerationLease.mockResolvedValue(undefined);
    mocks.preChatRound.mockResolvedValue({
      chatId: 'prepared-chat-id',
      responseChatItemId: 'prepared-response-id',
      shouldPersistChatRound: true,
      shouldFinalizePreparedRound: true,
      releaseGenerationLease: mocks.releaseGenerationLease
    });
    mocks.claimChatGenerationEpoch.mockResolvedValue(true);
    mocks.finalizeChatRound.mockResolvedValue(undefined);
    mocks.failChatRound.mockResolvedValue(undefined);
  });

  afterEach(() => {
    resetWorkflowShutdownStop();
  });

  it('claims the due slot atomically across concurrent multi-replica scans and enqueues exactly once', async () => {
    await Promise.all([getScheduleTriggerApp(), getScheduleTriggerApp(), getScheduleTriggerApp()]);

    const appId = String(defaultAppId);
    const slotTime = DEFAULT_DUE_TIME.getTime();
    const expectedJobId = buildWorkflowScheduleJobId({ appId, slotTime });
    expect(expectedJobId).toBe(`workflow-schedule-${appId}-${slotTime}`);

    expect(bullMQ.getQueue).toHaveBeenCalledWith(QueueNames.workflowAsync, workflowQueueOptions);
    expect(mockQueue.add).toHaveBeenCalledTimes(1);
    expectScheduleJobEnqueued({
      mockAdd: mockQueue.add,
      appId,
      slotTime,
      publishedVersionId: defaultPublishedVersionId
    });
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();

    const updatedApp = await findAppById(defaultAppId);
    expect(updatedApp?.scheduledTriggerNextTime).toBeInstanceOf(Date);
    expect(updatedApp!.scheduledTriggerNextTime!.getTime()).toBeGreaterThan(Date.now());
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

    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
    expect(mockQueue.add).toHaveBeenCalledTimes(1);
    expectScheduleJobEnqueued({
      mockAdd: mockQueue.add,
      appId: String(validApp._id),
      slotTime: dueTime.getTime(),
      publishedVersionId: String(validApp.publishedVersionId)
    });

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

    // 第二次扫描不应再命中已被摘除的坏记录或已推进时间槽的兄弟应用。
    await getScheduleTriggerApp();
    expect(mocks.loggerError).toHaveBeenCalledTimes(2);
    expect(mockQueue.add).toHaveBeenCalledTimes(1);
  });

  it('does not overwrite a concurrently republished schedule or enqueue stale slots when CAS fails', async () => {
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
      // 在合法应用 CAS 抢槽落库前模拟并发重新发布新计划。
      if (params.appId === String(validApp._id) && params.nextTime !== null) {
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
      }
      return origUpdateScheduledTriggerNextTime(params);
    });

    try {
      await getScheduleTriggerApp();
    } finally {
      resetDalRepoOverrides(appRepoOverrides);
    }

    expect(mockQueue.add).not.toHaveBeenCalled();

    const [afterInvalid, afterValid] = await Promise.all([
      findAppById(invalidApp._id),
      findAppById(validApp._id)
    ]);
    expect(afterInvalid?.publishedVersionId?.toString()).toBe(invalidNewVersionId.toString());
    expect(afterInvalid?.scheduledTriggerNextTime).toEqual(republishedNextTime);
    expect(afterValid?.publishedVersionId?.toString()).toBe(validNewVersionId.toString());
    expect(afterValid?.scheduledTriggerNextTime).toEqual(republishedNextTime);
  });

  it('logs and skips the current slot without rolling back nextTime or aborting sibling apps when enqueue fails after CAS', async () => {
    await deleteAppDocs({});
    const dueTime = new Date('2026-06-07T00:00:00.000Z');
    const failingApp = createBaseAppDoc({
      name: 'Failing Enqueue App',
      scheduledTriggerNextTime: dueTime
    });
    const siblingApp = createBaseAppDoc({
      name: 'Healthy Sibling App',
      scheduledTriggerNextTime: dueTime
    });
    await connectionMongo.connection
      .collection(APP_COLLECTION_NAME)
      .insertMany([failingApp, siblingApp]);

    const enqueueError = new Error('redis connection refused');
    const mockAdd = vi.mocked(mockQueue.add);
    const defaultAddImpl = mockAdd.getMockImplementation();
    expect(defaultAddImpl).toBeTypeOf('function');
    mockAdd.mockImplementation(async (name, data, opts) => {
      if (data.appId === String(failingApp._id)) {
        throw enqueueError;
      }
      return defaultAddImpl!(name, data, opts);
    });

    try {
      await getScheduleTriggerApp();

      expect(mocks.loggerError).toHaveBeenCalledWith(
        'Schedule trigger enqueue failed, skipping current slot',
        expect.objectContaining({
          error: enqueueError,
          appId: String(failingApp._id),
          appName: 'Failing Enqueue App',
          slotTime: dueTime.getTime()
        })
      );

      expectScheduleJobEnqueued({
        mockAdd: mockQueue.add,
        appId: String(siblingApp._id),
        slotTime: dueTime.getTime(),
        publishedVersionId: String(siblingApp.publishedVersionId)
      });
    } finally {
      mockAdd.mockImplementation(defaultAddImpl!);
    }

    const [afterFailing, afterSibling] = await Promise.all([
      findAppById(failingApp._id),
      findAppById(siblingApp._id)
    ]);
    // 宁漏不重：CAS 推进成功后入队失败不回滚 nextTime，兄弟应用不受影响。
    expect(afterFailing?.scheduledTriggerNextTime).toBeInstanceOf(Date);
    expect(afterFailing!.scheduledTriggerNextTime!.getTime()).toBeGreaterThan(Date.now());
    expect(afterSibling?.scheduledTriggerNextTime).toBeInstanceOf(Date);
    expect(afterSibling!.scheduledTriggerNextTime!.getTime()).toBeGreaterThan(Date.now());
  });

  it('runScheduledTriggerApp saves AI content, releases lease, and does not rewrite scheduledTriggerNextTime', async () => {
    const updateNextTimeSpy = vi.fn().mockResolvedValue(true);
    appRepoOverrides.updateScheduledTriggerNextTime = updateNextTimeSpy;

    await runScheduledTriggerApp({
      appId: String(defaultAppId),
      slotTime: DEFAULT_DUE_TIME.getTime(),
      publishedVersionId: defaultPublishedVersionId
    });

    expect(mocks.preChatRound).toHaveBeenCalledTimes(1);
    expect(mocks.preChatRound).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: String(defaultAppId),
        source: ChatSourceEnum.cronJob,
        resolveInteractiveCheckpoint: false
      })
    );
    expect(mocks.createChatUsageRecord).toHaveBeenCalledTimes(1);
    expect(mocks.dispatchWorkFlow).toHaveBeenCalledTimes(1);
    expect(mocks.finalizeChatRound).toHaveBeenCalledTimes(1);
    expect(mocks.releaseGenerationLease).toHaveBeenCalledTimes(1);
    expect(updateNextTimeSpy).not.toHaveBeenCalled();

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
      workflowRuntimeSummary: createBaseDispatchResult().workflowRuntimeSummary
    });
    expect('stopped' in saveInput).toBe(false);

    const appAfterRun = await findAppById(defaultAppId);
    expect(appAfterRun?.scheduledTriggerNextTime).toEqual(DEFAULT_DUE_TIME);
  });

  it('persists explicit interrupted errorMsg and chat metadata in MongoDB when stopped by shutdown, while keeping normal stop clean', async () => {
    // 1. 非停机触发的普通 stopped: true 保持原有语义，不写入停机中断错误或 metadata。
    mocks.dispatchWorkFlow.mockResolvedValueOnce(createBaseDispatchResult({ stopped: true }));
    await runScheduledTriggerApp({
      appId: String(defaultAppId),
      slotTime: DEFAULT_DUE_TIME.getTime(),
      publishedVersionId: defaultPublishedVersionId
    });
    expect(mocks.finalizeChatRound).toHaveBeenCalledTimes(1);
    expect(mocks.finalizeChatRound.mock.calls[0][0]).toMatchObject({
      stopped: true,
      errorMsg: ''
    });
    expect(mocks.finalizeChatRound.mock.calls[0][0].metadata).toBeUndefined();

    // 2. 停机信号触发的中止：走真实 preChatRound + finalizeChatRound 落盘 MongoDB 并回读核验。
    const [actualPrepare, actualSaveChat] = await Promise.all([
      vi.importActual<typeof import('@fastgpt/service/core/chat/utils/prepare')>(
        '@fastgpt/service/core/chat/utils/prepare'
      ),
      vi.importActual<typeof import('@fastgpt/service/core/chat/saveChat')>(
        '@fastgpt/service/core/chat/saveChat'
      )
    ]);
    let persistedChatId = '';
    let persistedResponseChatItemId = '';
    mocks.preChatRound.mockImplementationOnce(async (params) => {
      const prepared = await actualPrepare.preChatRound(params);
      persistedChatId = prepared.chatId;
      persistedResponseChatItemId = prepared.responseChatItemId;
      return prepared;
    });
    mocks.claimChatGenerationEpoch.mockImplementationOnce((params) =>
      actualSaveChat.claimChatGenerationEpoch(params)
    );
    mocks.finalizeChatRound.mockImplementationOnce((params) =>
      actualSaveChat.finalizeChatRound(params)
    );
    mocks.dispatchWorkFlow.mockImplementationOnce(async () => {
      triggerWorkflowShutdownStop();
      return createBaseDispatchResult({
        stopped: true,
        assistantResponses: [{ text: { content: 'partial output before shutdown' } }]
      });
    });

    await runScheduledTriggerApp({
      appId: String(defaultAppId),
      slotTime: DEFAULT_DUE_TIME.getTime(),
      publishedVersionId: defaultPublishedVersionId
    });

    const [persistedChat, persistedAiItem] = await Promise.all([
      connectionMongo.connection.collection('chats').findOne({ chatId: persistedChatId }),
      connectionMongo.connection.collection('chatitems').findOne({
        chatId: persistedChatId,
        dataId: persistedResponseChatItemId,
        obj: ChatRoleEnum.AI
      })
    ]);
    expect(persistedChat?.metadata).toEqual({
      terminationStatus: 'interrupted',
      terminationReason: WORKFLOW_SHUTDOWN_STOP_REASON
    });
    expect(persistedAiItem?.value).toEqual([
      { text: { content: 'partial output before shutdown' } }
    ]);
    expect(persistedAiItem?.errorMsg).toBe('Workflow execution interrupted by server shutdown');
  });

  it('runScheduledTriggerApp skips safely when deleted, disabled, or republished after enqueue, and runs unchanged legacy apps', async () => {
    const deletedApp = createBaseAppDoc({ deleteTime: new Date('2026-06-08T00:00:00.000Z') });
    const disabledApp = createBaseAppDoc({ scheduledTriggerConfig: undefined });
    const legacyApp = createBaseAppDoc({ publishedVersionId: undefined });
    await connectionMongo.connection
      .collection(APP_COLLECTION_NAME)
      .insertMany([deletedApp, disabledApp, legacyApp]);

    const slotTime = DEFAULT_DUE_TIME.getTime();
    // 删除、关闭定时、不存在，以及排队期间重发布（verA -> verB / legacy undefined -> verB）均在加载版本与计费前跳过。
    for (const params of [
      { appId: String(deletedApp._id), publishedVersionId: String(deletedApp.publishedVersionId) },
      {
        appId: String(disabledApp._id),
        publishedVersionId: String(disabledApp.publishedVersionId)
      },
      { appId: String(new Types.ObjectId()), publishedVersionId: defaultPublishedVersionId },
      { appId: String(defaultAppId), publishedVersionId: String(new Types.ObjectId()) },
      { appId: String(defaultAppId), publishedVersionId: undefined }
    ]) {
      await runScheduledTriggerApp({ ...params, slotTime });
    }

    expect(mocks.getAppLatestVersion).not.toHaveBeenCalled();
    expect(mocks.createChatUsageRecord).not.toHaveBeenCalled();
    expect(mocks.preChatRound).not.toHaveBeenCalled();
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
    expect(mocks.finalizeChatRound).not.toHaveBeenCalled();
    expect(mocks.loggerInfo).toHaveBeenCalledTimes(5);

    // 历史无 publishedVersionId 应用未重发布时（undefined === undefined）照常执行。
    await runScheduledTriggerApp({ appId: String(legacyApp._id), slotTime });
    expect(mocks.dispatchWorkFlow).toHaveBeenCalledTimes(1);
    expect(mocks.finalizeChatRound).toHaveBeenCalledTimes(1);
  });

  it('runScheduledTriggerApp runs only tasks published on the current published version', async () => {
    const taskRepo = injectRepo(ScheduledTaskRepoToken);
    const makeTask = (name: string, presetText: string) => ({
      id: createEntityId(),
      name,
      enabled: true,
      rule: { type: 'daily' as const, timezone: 'UTC', time: '08:00' },
      globalVariables: [],
      presetText,
      files: []
    });

    // 归属旧版本（非当前已发布版本）的任务：即使 isPublished=true 也必须跳过。
    const staleVersionId = new Types.ObjectId();
    await taskRepo.replaceByVersion({
      appId: String(defaultAppId),
      teamId: String((await findAppById(defaultAppId))!.teamId),
      versionId: String(staleVersionId),
      tasks: [makeTask('旧版本任务', 'stale preset')]
    });

    // 当前已发布版本的任务：写入后按发布语义标记。
    const publishedTask = makeTask('已发布任务', 'published preset');
    await taskRepo.replaceByVersion({
      appId: String(defaultAppId),
      teamId: String((await findAppById(defaultAppId))!.teamId),
      versionId: defaultPublishedVersionId,
      tasks: [publishedTask]
    });
    const tasksCollection = connectionMongo.connection.collection('app_scheduled_tasks');
    await tasksCollection.updateMany(
      { versionId: String(staleVersionId) },
      { $set: { isPublished: true } }
    );

    const slotTime = DEFAULT_DUE_TIME.getTime();

    // 旧版本任务跳过：加载版本与计费前直接返回。
    const staleTask = await tasksCollection.findOne({ versionId: String(staleVersionId) });
    await runScheduledTriggerApp({
      appId: String(defaultAppId),
      taskId: String(staleTask!._id),
      slotTime
    });
    expect(mocks.getAppLatestVersion).not.toHaveBeenCalled();
    expect(mocks.createChatUsageRecord).not.toHaveBeenCalled();
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
    expect(mocks.loggerInfo).toHaveBeenCalledWith(
      'Scheduled task deleted or disabled, skipping run',
      expect.objectContaining({ reason: 'task_version_not_published' })
    );

    // 未发布任务同样跳过。
    await tasksCollection.updateMany(
      { versionId: defaultPublishedVersionId },
      { $set: { isPublished: false } }
    );
    const unpublishedTask = await tasksCollection.findOne({
      versionId: defaultPublishedVersionId
    });
    await runScheduledTriggerApp({
      appId: String(defaultAppId),
      taskId: String(unpublishedTask!._id),
      slotTime
    });
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
    expect(mocks.loggerInfo).toHaveBeenCalledWith(
      'Scheduled task deleted or disabled, skipping run',
      expect.objectContaining({ reason: 'task_not_published' })
    );

    // 已发布且归属当前发布版本的任务：运行任务绑定的版本。
    await tasksCollection.updateMany(
      { versionId: defaultPublishedVersionId },
      { $set: { isPublished: true } }
    );
    await runScheduledTriggerApp({
      appId: String(defaultAppId),
      taskId: String(unpublishedTask!._id),
      slotTime
    });
    expect(mocks.dispatchWorkFlow).toHaveBeenCalledTimes(1);
    expect(mocks.finalizeChatRound).toHaveBeenCalledTimes(1);
    // 任务携带版本指针：按任务版本（即当前发布版本）加载工作流。
    expect(mocks.getAppLatestVersion).toHaveBeenCalledWith(
      String(defaultAppId),
      expect.objectContaining({ publishedVersionId: defaultPublishedVersionId })
    );
  });

  it('runScheduledTriggerApp does not retry dispatchWorkFlow, marks round failed, releases lease, skips nextTime update, and rethrows', async () => {
    const updateNextTimeSpy = vi.fn().mockResolvedValue(true);
    appRepoOverrides.updateScheduledTriggerNextTime = updateNextTimeSpy;

    const dispatchError = new Error('dispatch failed');
    mocks.dispatchWorkFlow.mockRejectedValue(dispatchError);
    const slotTime = DEFAULT_DUE_TIME.getTime();

    await expect(
      runScheduledTriggerApp({
        appId: String(defaultAppId),
        slotTime,
        publishedVersionId: defaultPublishedVersionId
      })
    ).rejects.toBe(dispatchError);

    expect(mocks.dispatchWorkFlow).toHaveBeenCalledTimes(1);
    expect(mocks.createChatUsageRecord).toHaveBeenCalledTimes(1);
    expect(mocks.finalizeChatRound).not.toHaveBeenCalled();
    expect(mocks.failChatRound).toHaveBeenCalledTimes(1);
    expect(mocks.failChatRound).toHaveBeenCalledWith({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: String(defaultAppId),
      chatId: 'prepared-chat-id',
      responseChatItemId: 'prepared-response-id',
      error: dispatchError
    });
    expect(mocks.releaseGenerationLease).toHaveBeenCalledTimes(1);
    expect(updateNextTimeSpy).not.toHaveBeenCalled();
    expect(mocks.loggerError).toHaveBeenCalledWith(
      'Schedule trigger workflow run failed',
      expect.objectContaining({
        error: dispatchError,
        appId: String(defaultAppId),
        slotTime
      })
    );

    const appAfterFailure = await findAppById(defaultAppId);
    expect(appAfterFailure?.scheduledTriggerNextTime).toEqual(DEFAULT_DUE_TIME);

    // 预期业务配额错误降级为 info（不写 error），仍落盘 failChatRound 并上抛结束当前 Job。
    vi.clearAllMocks();
    mocks.dispatchWorkFlow.mockRejectedValueOnce(TeamErrEnum.aiPointsNotEnough);
    await expect(
      runScheduledTriggerApp({
        appId: String(defaultAppId),
        slotTime,
        publishedVersionId: defaultPublishedVersionId
      })
    ).rejects.toBe(TeamErrEnum.aiPointsNotEnough);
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

  it('runScheduledTriggerApp does not retry non-idempotent createChatUsageRecord writes', async () => {
    const usageError = new Error('usage write failed');
    mocks.createChatUsageRecord.mockRejectedValueOnce(usageError);

    await expect(
      runScheduledTriggerApp({
        appId: String(defaultAppId),
        slotTime: DEFAULT_DUE_TIME.getTime(),
        publishedVersionId: defaultPublishedVersionId
      })
    ).rejects.toBe(usageError);

    expect(mocks.createChatUsageRecord).toHaveBeenCalledTimes(1);
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
  });

  it('runScheduledTriggerApp preserves the primary dispatch error even if failChatRound and lease release reject', async () => {
    const dispatchError = new Error('primary dispatch failure');
    const failRoundError = new Error('failChatRound db failure');
    const releaseError = new Error('lease release failure');
    mocks.dispatchWorkFlow.mockRejectedValueOnce(dispatchError);
    mocks.failChatRound.mockRejectedValueOnce(failRoundError);
    mocks.releaseGenerationLease.mockRejectedValueOnce(releaseError);

    await expect(
      runScheduledTriggerApp({
        appId: String(defaultAppId),
        slotTime: DEFAULT_DUE_TIME.getTime(),
        publishedVersionId: defaultPublishedVersionId
      })
    ).rejects.toBe(dispatchError);

    expect(mocks.dispatchWorkFlow).toHaveBeenCalledTimes(1);
    expect(mocks.failChatRound).toHaveBeenCalledTimes(1);
    expect(mocks.releaseGenerationLease).toHaveBeenCalledTimes(1);
    expect(mocks.loggerError).toHaveBeenCalledWith(
      'Schedule trigger failChatRound failed',
      expect.objectContaining({ error: failRoundError })
    );
    expect(mocks.loggerError).toHaveBeenCalledWith(
      'Schedule trigger release generation lease failed',
      expect.objectContaining({ error: releaseError })
    );
  });

  it('runScheduledTriggerApp passes preparedRound.runId as fenceRunId when claimChatGenerationEpoch throws under enableRecovery=false', async () => {
    const preparedUuidRunId = 'prepared-uuid-run-id-123';
    const claimError = new Error('claim epoch failed');
    mocks.preChatRound.mockResolvedValueOnce({
      chatId: 'prepared-chat-id',
      responseChatItemId: 'prepared-response-id',
      shouldPersistChatRound: true,
      shouldFinalizePreparedRound: true,
      chatEpochArmed: true,
      runId: preparedUuidRunId,
      epoch: 1,
      releaseGenerationLease: mocks.releaseGenerationLease
    });
    mocks.claimChatGenerationEpoch.mockRejectedValueOnce(claimError);

    await expect(
      runScheduledTriggerApp({
        appId: String(defaultAppId),
        slotTime: DEFAULT_DUE_TIME.getTime(),
        publishedVersionId: defaultPublishedVersionId,
        enableRecovery: false
      })
    ).rejects.toBe(claimError);

    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
    expect(mocks.failChatRound).toHaveBeenCalledTimes(1);
    expect(mocks.failChatRound).toHaveBeenCalledWith({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: String(defaultAppId),
      chatId: 'prepared-chat-id',
      responseChatItemId: 'prepared-response-id',
      error: claimError,
      fenceRunId: preparedUuidRunId
    });
    expect(mocks.releaseGenerationLease).toHaveBeenCalledTimes(1);
  });

  it('processWorkflowAsyncJob runs scheduled trigger once and propagates dispatch failure without retry', async () => {
    const updateNextTimeSpy = vi.fn().mockResolvedValue(true);
    appRepoOverrides.updateScheduledTriggerNextTime = updateNextTimeSpy;

    const slotTime = DEFAULT_DUE_TIME.getTime();
    const job = {
      id: buildWorkflowScheduleJobId({ appId: String(defaultAppId), slotTime }),
      data: {
        kind: 'scheduleTrigger' as const,
        appId: String(defaultAppId),
        slotTime,
        publishedVersionId: defaultPublishedVersionId
      }
    };

    await processWorkflowAsyncJob(job);
    expect(mocks.dispatchWorkFlow).toHaveBeenCalledTimes(1);
    expect(mocks.finalizeChatRound).toHaveBeenCalledTimes(1);
    expect(mocks.releaseGenerationLease).toHaveBeenCalledTimes(1);
    expect(updateNextTimeSpy).not.toHaveBeenCalled();

    vi.clearAllMocks();
    const dispatchError = new Error('worker dispatch failed');
    mocks.dispatchWorkFlow.mockRejectedValue(dispatchError);

    await expect(processWorkflowAsyncJob(job)).rejects.toBe(dispatchError);

    expect(mocks.dispatchWorkFlow).toHaveBeenCalledTimes(1);
    expect(mocks.failChatRound).toHaveBeenCalledTimes(1);
    expect(mocks.releaseGenerationLease).toHaveBeenCalledTimes(1);
    expect(updateNextTimeSpy).not.toHaveBeenCalled();
  });

  it('processWorkflowAsyncJob keeps scheduled task replays idempotent per task and slot', async () => {
    const taskRepo = injectRepo(ScheduledTaskRepoToken);
    const appId = String(defaultAppId);
    const teamId = String((await findAppById(defaultAppId))!.teamId);
    const slotTime = DEFAULT_DUE_TIME.getTime();

    // 同一版本下写入两个任务（版本内整体替换，两个任务必须一次写入）。
    const taskAClientId = createEntityId();
    const taskBClientId = createEntityId();
    const makeTask = (id: string, name: string) => ({
      id,
      name,
      enabled: true,
      rule: { type: 'daily' as const, timezone: 'UTC', time: '08:00' },
      globalVariables: [],
      presetText: `preset ${name}`,
      files: []
    });
    await taskRepo.replaceByVersion({
      appId,
      teamId,
      versionId: defaultPublishedVersionId,
      tasks: [makeTask(taskAClientId, '任务 A'), makeTask(taskBClientId, '任务 B')]
    });
    await connectionMongo.connection
      .collection('app_scheduled_tasks')
      .updateMany(
        { versionId: defaultPublishedVersionId },
        { $set: { isPublished: true, nextRunAt: DEFAULT_DUE_TIME } }
      );
    const taskRows = await connectionMongo.connection
      .collection('app_scheduled_tasks')
      .find({ clientId: { $in: [taskAClientId, taskBClientId] } })
      .toArray();
    const rowIdByClientId = new Map(taskRows.map((row) => [String(row.clientId), String(row._id)]));
    const taskAId = rowIdByClientId.get(taskAClientId)!;
    const taskBId = rowIdByClientId.get(taskBClientId)!;

    // 1. 运行标识按 (应用, 任务, 触发时刻) 隔离：同槽两个任务不共享运行状态。
    const runIdA = buildScheduledTriggerRunId({ appId, taskId: taskAId, slotTime });
    const runIdB = buildScheduledTriggerRunId({ appId, taskId: taskBId, slotTime });
    expect(runIdA).not.toBe(runIdB);
    expect(runIdA).toContain(taskAId);
    expect(runIdB).toContain(taskBId);

    // 2. 两个任务各自建立运行状态（具备硬崩接管能力），彼此互不干扰。
    const initRunSpy = vi.spyOn(workflowRunStateStore, 'initRun');
    await processWorkflowAsyncJob({
      id: buildWorkflowScheduledTaskJobId({ appId, taskId: taskAId, slotTime }),
      data: { kind: 'scheduledTask', appId, taskId: taskAId, slotTime }
    });
    await processWorkflowAsyncJob({
      id: buildWorkflowScheduledTaskJobId({ appId, taskId: taskBId, slotTime }),
      data: { kind: 'scheduledTask', appId, taskId: taskBId, slotTime }
    });
    expect(initRunSpy).toHaveBeenCalledWith({ runId: runIdA, epoch: 1 });
    expect(initRunSpy).toHaveBeenCalledWith({ runId: runIdB, epoch: 1 });
    expect(mocks.dispatchWorkFlow).toHaveBeenCalledTimes(2);

    // 3. 模拟 Worker 硬崩：运行状态仍在（对话与用量已建立），随后发生 stall 重投。
    vi.clearAllMocks();
    initRunSpy.mockClear();
    await workflowRunStateStore.initRun({
      runId: runIdA,
      epoch: 1,
      usageId: 'usage-crash-a',
      chatId: 'chat-crash-a',
      responseChatItemId: 'resp-crash-a'
    });
    const enqueueSpy = vi
      .spyOn(workflowAsyncMQService, 'enqueueScheduledTask')
      .mockResolvedValue({ id: 'task-e2' } as Awaited<
        ReturnType<typeof workflowAsyncMQService.enqueueScheduledTask>
      >);

    await processWorkflowAsyncJob({
      id: buildWorkflowScheduledTaskJobId({ appId, taskId: taskAId, slotTime }),
      attemptsStarted: 2,
      data: { kind: 'scheduledTask', appId, taskId: taskAId, slotTime }
    });

    // 交接保留任务身份：接力投递的是同一个任务的下一代次。
    expect(enqueueSpy).toHaveBeenCalledWith({
      appId,
      taskId: taskAId,
      slotTime,
      epoch: 2
    });
    // 重投不得新开对话、不得重复计费、不得重复触发副作用。
    expect(mocks.preChatRound).not.toHaveBeenCalled();
    expect(mocks.createChatUsageRecord).not.toHaveBeenCalled();
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();

    // 4. 消费接力任务（epoch=2）：接管硬崩前的对话，复用同一 chatId 与用量记录。
    mocks.preChatRound.mockImplementation(async (params: any) => ({
      chatId: params.chatId,
      responseChatItemId: params.responseChatItemId,
      shouldPersistChatRound: true,
      shouldFinalizePreparedRound: true,
      releaseGenerationLease: mocks.releaseGenerationLease
    }));

    await processWorkflowAsyncJob({
      id: `${buildWorkflowScheduledTaskJobId({ appId, taskId: taskAId, slotTime })}-e2`,
      data: { kind: 'scheduledTask', appId, taskId: taskAId, slotTime, epoch: 2 }
    });

    expect(mocks.dispatchWorkFlow).toHaveBeenCalledTimes(1);
    const epoch2Dispatch = mocks.dispatchWorkFlow.mock.calls[0]![0];
    expect(epoch2Dispatch.chatId).toBe('chat-crash-a');
    expect(epoch2Dispatch.usageId).toBe('usage-crash-a');
    // 不新开对话：预置对话沿用硬崩前的 chatId。
    expect(mocks.preChatRound).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: 'chat-crash-a' })
    );
    // 不重复计费：沿用运行状态里的用量记录。
    expect(mocks.createChatUsageRecord).not.toHaveBeenCalled();
  });

  it('initWorkflowScheduledTaskWorker registers the dedicated scheduled task worker', () => {
    const worker = initWorkflowScheduledTaskWorker();

    expect(worker).toBeDefined();
    expect(bullMQ.getWorker).toHaveBeenCalledWith(
      QueueNames.workflowScheduledTask,
      processWorkflowAsyncJob,
      { ...workflowWorkerOptions, concurrency: WORKFLOW_ASYNC_DEFAULT_CONCURRENCY }
    );
  });

  it('initWorkflowAsyncWorker registers workflowAsync worker with idempotent failed listener', () => {
    const workerFirst = initWorkflowAsyncWorker();
    const workerSecond = initWorkflowAsyncWorker();

    expect(workerFirst).toBe(workerSecond);
    expect(bullMQ.getWorker).toHaveBeenCalledWith(
      QueueNames.workflowAsync,
      processWorkflowAsyncJob,
      { ...workflowWorkerOptions, concurrency: WORKFLOW_ASYNC_DEFAULT_CONCURRENCY }
    );
    expect(WORKFLOW_ASYNC_DEFAULT_CONCURRENCY).toBe(10);

    const offMock = vi.mocked(workerFirst.off);
    const onMock = vi.mocked(workerFirst.on);
    const [, failedHandler] = onMock.mock.calls[0];
    expect(offMock.mock.calls).toEqual([
      ['failed', failedHandler],
      ['failed', failedHandler]
    ]);
    expect(onMock.mock.calls).toEqual([
      ['failed', failedHandler],
      ['failed', failedHandler]
    ]);
    expect(offMock.mock.invocationCallOrder[0]).toBeLessThan(onMock.mock.invocationCallOrder[0]);
    expect(offMock.mock.invocationCallOrder[1]).toBeLessThan(onMock.mock.invocationCallOrder[1]);

    const jobError = new Error('boom');
    const failedJob = {
      id: 'workflow-schedule-app1-123',
      data: { kind: 'scheduleTrigger', appId: 'app1', slotTime: 123 }
    };
    Reflect.apply(failedHandler, undefined, [failedJob, jobError]);

    expect(mocks.loggerError).toHaveBeenCalledWith('Workflow async job failed', {
      jobId: 'workflow-schedule-app1-123',
      kind: 'scheduleTrigger',
      appId: 'app1',
      slotTime: 123,
      error: jobError
    });

    mocks.loggerError.mockClear();
    Reflect.apply(failedHandler, undefined, [failedJob, TeamErrEnum.aiPointsNotEnough]);
    expect(mocks.loggerError).not.toHaveBeenCalled();
    expect(mocks.loggerInfo).toHaveBeenCalledWith('Workflow async job failed', {
      jobId: 'workflow-schedule-app1-123',
      kind: 'scheduleTrigger',
      appId: 'app1',
      slotTime: 123,
      error: TeamErrEnum.aiPointsNotEnough
    });
  });
});
