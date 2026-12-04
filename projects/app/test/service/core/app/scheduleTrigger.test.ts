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
  parseCronNextTime: vi.fn()
}));

vi.mock('@fastgpt/service/common/logger', () => {
  const logCategory = new Proxy({}, { get: () => logCategory });
  return {
    LogCategories: logCategory,
    getLogger: () => ({
      info: vi.fn(),
      error: vi.fn()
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

vi.mock('@fastgpt/global/common/string/time', () => ({
  parseCronNextTime: mocks.parseCronNextTime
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
    mocks.parseCronNextTime.mockReturnValue(new Date('2026-06-08T00:00:00.000Z'));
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

  it('disables next scheduled run without executing workflow when cron config is invalid', async () => {
    mocks.parseCronNextTime.mockReturnValue(null);

    await getScheduleTriggerApp();

    expect(mocks.preChatRound).not.toHaveBeenCalled();
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
    expect(mocks.appUpdateOne).toHaveBeenCalledWith(
      { _id: 'app-id' },
      { $unset: { scheduledTriggerNextTime: '' } }
    );
  });
});
