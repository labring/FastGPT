import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ChatRoleEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';

const mocks = vi.hoisted(() => ({
  appFindLean: vi.fn(),
  appUpdateOne: vi.fn(),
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
  loggerError: vi.fn()
}));

vi.mock('@fastgpt/service/common/logger', () => {
  const logCategory = new Proxy({}, { get: () => logCategory });
  return {
    LogCategories: logCategory,
    getLogger: () => ({
      info: vi.fn(),
      error: mocks.loggerError
    })
  };
});

vi.mock('@fastgpt/service/support/wallet/sub/utils', () => ({
  getTeamPlanStatus: vi.fn(async () => ({ standard: { maxUploadFileCount: 20 } }))
}));

vi.mock('@fastgpt/service/core/app/schema', () => ({
  MongoApp: {
    find: vi.fn(() => ({
      lean: mocks.appFindLean
    })),
    updateOne: mocks.appUpdateOne
  }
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

import { getScheduleTriggerApp } from '@/service/core/app/utils';

describe('getScheduleTriggerApp', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    mocks.appFindLean.mockResolvedValue([
      {
        _id: 'app-id',
        name: 'Schedule App',
        teamId: 'team-id',
        tmbId: 'tmb-id',
        publishedVersionId: 'pub-v1',
        scheduledTriggerNextTime: new Date('2026-06-07T00:00:00.000Z'),
        scheduledTriggerConfig: {
          cronString: '* * * * *',
          timezone: 'Asia/Shanghai',
          defaultPrompt: 'run the schedule'
        }
      }
    ]);
    mocks.appUpdateOne.mockResolvedValue({});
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
  });

  it('marks the prepared scheduled trigger round as failed when workflow dispatch rejects', async () => {
    const error = new Error('dispatch failed');
    mocks.dispatchWorkFlow.mockRejectedValue(error);

    await getScheduleTriggerApp();

    expect(mocks.finalizeChatRound).not.toHaveBeenCalled();
    expect(mocks.failChatRound).toHaveBeenCalledWith({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-id',
      chatId: 'prepared-chat-id',
      responseChatItemId: 'prepared-response-id',
      error
    });
  });

  it('disables missing-timezone record without aborting sibling valid apps or logging defaultPrompt', async () => {
    const dueTime = new Date('2026-06-07T00:00:00.000Z');
    mocks.appFindLean.mockResolvedValue([
      {
        _id: 'broken-app-id',
        name: 'Broken App',
        teamId: 'team-id',
        tmbId: 'tmb-id',
        publishedVersionId: undefined,
        scheduledTriggerNextTime: dueTime,
        scheduledTriggerConfig: {
          cronString: '0 0 * * *',
          defaultPrompt: 'sensitive user prompt'
        }
      },
      {
        _id: 'valid-app-id',
        name: 'Valid App',
        teamId: 'team-id',
        tmbId: 'tmb-id',
        publishedVersionId: 'pub-v2',
        scheduledTriggerNextTime: dueTime,
        scheduledTriggerConfig: {
          cronString: '0 */2 * * *',
          timezone: 'Asia/Shanghai',
          defaultPrompt: 'run valid'
        }
      }
    ]);

    await getScheduleTriggerApp();

    expect(mocks.dispatchWorkFlow).toHaveBeenCalledTimes(1);
    expect(mocks.appUpdateOne).toHaveBeenCalledWith(
      {
        _id: 'broken-app-id',
        publishedVersionId: null,
        scheduledTriggerNextTime: dueTime,
        'scheduledTriggerConfig.cronString': '0 0 * * *',
        'scheduledTriggerConfig.timezone': null
      },
      { $unset: { scheduledTriggerNextTime: '' } }
    );
    expect(mocks.appUpdateOne).toHaveBeenCalledWith(
      {
        _id: 'valid-app-id',
        publishedVersionId: 'pub-v2',
        scheduledTriggerNextTime: dueTime,
        'scheduledTriggerConfig.cronString': '0 */2 * * *',
        'scheduledTriggerConfig.timezone': 'Asia/Shanghai'
      },
      { $set: { scheduledTriggerNextTime: expect.any(Date) } }
    );
    expect(mocks.loggerError).toHaveBeenCalledWith(
      'Invalid scheduled trigger config, disabling next run',
      {
        appId: 'broken-app-id',
        appName: 'Broken App',
        teamId: 'team-id',
        invalidField: 'timezone'
      }
    );
    expect(JSON.stringify(mocks.loggerError.mock.calls)).not.toContain('sensitive user prompt');
  });

  it('does not overwrite a concurrently republished schedule on cleanup or post-run writeback', async () => {
    const staleDueTime = new Date('2026-06-07T00:00:00.000Z');
    const republishedNextTime = new Date('2026-06-09T00:00:00.000Z');
    const liveDocs = new Map<
      string,
      {
        _id: string;
        publishedVersionId: string;
        scheduledTriggerNextTime?: Date;
        scheduledTriggerConfig: { cronString: string; timezone: string };
      }
    >([
      [
        'republished-invalid-app',
        {
          _id: 'republished-invalid-app',
          publishedVersionId: 'pub-v2',
          scheduledTriggerNextTime: republishedNextTime,
          scheduledTriggerConfig: { cronString: '0 8 * * *', timezone: 'Asia/Shanghai' }
        }
      ],
      [
        'republished-valid-app',
        {
          _id: 'republished-valid-app',
          publishedVersionId: 'pub-v3',
          scheduledTriggerNextTime: republishedNextTime,
          scheduledTriggerConfig: { cronString: '0 9 * * *', timezone: 'UTC' }
        }
      ]
    ]);

    mocks.appFindLean.mockResolvedValue([
      {
        _id: 'republished-invalid-app',
        name: 'Republished Invalid App',
        teamId: 'team-id',
        tmbId: 'tmb-id',
        publishedVersionId: 'pub-v1',
        scheduledTriggerNextTime: staleDueTime,
        scheduledTriggerConfig: {
          cronString: '0 */0 * * *',
          timezone: 'UTC',
          defaultPrompt: ''
        }
      },
      {
        _id: 'republished-valid-app',
        name: 'Republished Valid App',
        teamId: 'team-id',
        tmbId: 'tmb-id',
        publishedVersionId: 'pub-v1',
        scheduledTriggerNextTime: staleDueTime,
        scheduledTriggerConfig: {
          cronString: '0 */2 * * *',
          timezone: 'Asia/Shanghai',
          defaultPrompt: ''
        }
      }
    ]);

    mocks.appUpdateOne.mockImplementation(
      async (
        filter: Record<string, unknown>,
        update: {
          $unset?: { scheduledTriggerNextTime?: string };
          $set?: { scheduledTriggerNextTime?: Date };
        }
      ) => {
        const doc = liveDocs.get(String(filter._id));
        if (!doc) return { matchedCount: 0, modifiedCount: 0 };
        const filterNextTime =
          filter.scheduledTriggerNextTime instanceof Date
            ? filter.scheduledTriggerNextTime.getTime()
            : undefined;
        const matches =
          doc.publishedVersionId === filter.publishedVersionId &&
          doc.scheduledTriggerNextTime?.getTime() === filterNextTime &&
          doc.scheduledTriggerConfig.cronString === filter['scheduledTriggerConfig.cronString'] &&
          doc.scheduledTriggerConfig.timezone === filter['scheduledTriggerConfig.timezone'];
        if (!matches) return { matchedCount: 0, modifiedCount: 0 };
        if (update.$unset?.scheduledTriggerNextTime !== undefined) {
          doc.scheduledTriggerNextTime = undefined;
        }
        if (update.$set?.scheduledTriggerNextTime) {
          doc.scheduledTriggerNextTime = update.$set.scheduledTriggerNextTime;
        }
        return { matchedCount: 1, modifiedCount: 1 };
      }
    );

    await getScheduleTriggerApp();

    expect(liveDocs.get('republished-invalid-app')?.scheduledTriggerNextTime).toEqual(
      republishedNextTime
    );
    expect(liveDocs.get('republished-valid-app')?.scheduledTriggerNextTime).toEqual(
      republishedNextTime
    );
  });
});
