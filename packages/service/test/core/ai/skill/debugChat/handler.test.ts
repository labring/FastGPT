import { ServerResponse } from 'node:http';
import { defaultQAModels } from '@fastgpt/global/core/ai/constants';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatRoleEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { UserError } from '@fastgpt/global/common/error/utils';
import { SkillErrEnum } from '@fastgpt/global/common/error/code/skill';
import {
  AgentSkillCreationStatusEnum,
  AgentSkillSourceEnum,
  AgentSkillTypeEnum
} from '@fastgpt/global/core/ai/skill/constants';
import type { SkillDebugChatBody } from '@fastgpt/global/core/ai/skill/api';
import type { NodeApiRequest, NodeApiResponse } from '@fastgpt/service/types/http';
import type { AgentSandboxPrepareAction } from '@fastgpt/service/core/workflow/dispatch/ai/agent/sub/sandbox/prepare';
import { sseErrRes } from '@fastgpt/service/common/response';
import { LimitTypeEnum } from '@fastgpt/service/common/api/frequencyLimit';
import {
  DispatchNodeResponseKeyEnum,
  SseResponseEventEnum
} from '@fastgpt/global/core/workflow/runtime/constants';
import { workflowSseEvent } from '@fastgpt/global/core/workflow/runtime/sse';

const mocks = vi.hoisted(() => ({
  authSkill: vi.fn(),
  assertAuthModels: vi.fn(),
  getRunningSkillEditSandbox: vi.fn(),
  getChatItems: vi.fn(),
  preChatRound: vi.fn(),
  releaseGenerationLease: vi.fn(),
  finalizeChatRound: vi.fn(),
  failChatRound: vi.fn(),
  updateInteractiveChat: vi.fn(),
  getRunningUserInfoByTmbId: vi.fn(),
  dispatchWorkFlow: vi.fn(),
  teamFrequencyLimit: vi.fn(),
  getTeamPlanStatus: vi.fn(),
  createWorkflowStreamResponseContext: vi.fn(),
  preRunSkillEditSandboxPrepareActions: vi.fn()
}));

vi.mock('@fastgpt/service/support/permission/skill/auth', () => ({ authSkill: mocks.authSkill }));
vi.mock('@fastgpt/service/support/permission/model/auth', () => ({
  assertAuthModels: mocks.assertAuthModels
}));
vi.mock('@fastgpt/service/core/ai/sandbox/application/skillEdit/runtime', () => ({
  getRunningSkillEditSandbox: mocks.getRunningSkillEditSandbox
}));
vi.mock('@fastgpt/service/core/chat/controller', () => ({ getChatItems: mocks.getChatItems }));
vi.mock('@fastgpt/service/core/chat/utils/prepare', () => ({ preChatRound: mocks.preChatRound }));
vi.mock('@fastgpt/service/core/chat/saveChat', () => ({
  finalizeChatRound: mocks.finalizeChatRound,
  failChatRound: mocks.failChatRound,
  updateInteractiveChat: mocks.updateInteractiveChat
}));
vi.mock('@fastgpt/service/support/user/team/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/support/user/team/utils')>()),
  getRunningUserInfoByTmbId: mocks.getRunningUserInfoByTmbId
}));
vi.mock('@fastgpt/service/core/workflow/dispatch', () => ({
  dispatchWorkFlow: mocks.dispatchWorkFlow
}));
vi.mock('@fastgpt/service/common/api/frequencyLimit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/common/api/frequencyLimit')>()),
  teamFrequencyLimit: mocks.teamFrequencyLimit
}));
vi.mock('@fastgpt/service/support/wallet/sub/utils', () => ({
  getTeamPlanStatus: mocks.getTeamPlanStatus
}));
vi.mock('@fastgpt/service/core/workflow/dispatch/context/streamResponse', () => ({
  createWorkflowStreamResponseContext: mocks.createWorkflowStreamResponseContext
}));
vi.mock(
  '@fastgpt/service/core/workflow/dispatch/ai/agent/sub/sandbox/prepare',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@fastgpt/service/core/workflow/dispatch/ai/agent/sub/sandbox/prepare')
    >()),
    preRunSkillEditSandboxPrepareActions: mocks.preRunSkillEditSandboxPrepareActions
  })
);

import {
  handleSkillDebugChat,
  runSkillDebugChat
} from '@fastgpt/service/core/ai/skill/debugChat/handler';

const skillId = '67f4c91c79a4d61b1f116b2a';
const req = { headers: {} } as NodeApiRequest;
const body: SkillDebugChatBody = {
  skillId,
  chatId: 'chat-1',
  modelId: 'model-1',
  messages: [{ role: 'user', content: 'Debug this skill' }]
};

/** 构造由调用方持有的传输能力，验证业务 runner 不创建或关闭 HTTP 响应。 */
const createTransport = () => ({
  checkTeamFrequencyLimit: vi.fn(async () => true),
  createStreamResponseContext: vi.fn(async () => streamContext),
  agentSandboxPrepareActions: [async (context) => context] as AgentSandboxPrepareAction[]
});

const streamContext = {
  responseWrite: vi.fn(),
  flushResume: vi.fn(async () => {}),
  writeStreamError: vi.fn()
};

beforeEach(() => {
  vi.clearAllMocks();
  Object.values(mocks).forEach((mock) => mock.mockReset());
  mocks.authSkill.mockResolvedValue({
    teamId: 'team-1',
    tmbId: 'member-1',
    isRoot: false,
    skill: {
      name: 'Test skill',
      source: AgentSkillSourceEnum.personal,
      type: AgentSkillTypeEnum.skill,
      creationStatus: AgentSkillCreationStatusEnum.ready
    }
  });
  mocks.assertAuthModels.mockResolvedValue({
    handle: { findModelData: vi.fn() },
    models: [{ modelId: 'model-1' }]
  });
  mocks.getRunningSkillEditSandbox.mockResolvedValue({ sandboxId: 'sandbox-1' });
  mocks.getChatItems.mockResolvedValue({ histories: [] });
  mocks.preChatRound.mockResolvedValue({
    chatId: 'chat-1',
    responseChatItemId: 'response-1',
    releaseGenerationLease: mocks.releaseGenerationLease,
    shouldPersistChatRound: true,
    shouldFinalizePreparedRound: true
  });
  mocks.getRunningUserInfoByTmbId.mockResolvedValue({});
  mocks.dispatchWorkFlow.mockResolvedValue({
    flatNodeResponses: [],
    assistantResponses: [{ text: { content: 'Done' } }],
    system_memories: {},
    durationSeconds: 1,
    workflowRuntimeSummary: {}
  });
  mocks.teamFrequencyLimit.mockResolvedValue(true);
  mocks.getTeamPlanStatus.mockResolvedValue({ standard: undefined });
  mocks.createWorkflowStreamResponseContext.mockResolvedValue(streamContext);
  mocks.preRunSkillEditSandboxPrepareActions.mockResolvedValue(['/workspace/.builtin/demo']);
});

describe('runSkillDebugChat', () => {
  it('uses injected transport capabilities without requiring a Node API response', async () => {
    const options = createTransport();

    await expect(runSkillDebugChat({ req, body, options })).resolves.toBeUndefined();

    expect(options.checkTeamFrequencyLimit).toHaveBeenCalledWith('team-1');
    expect(options.createStreamResponseContext).toHaveBeenCalledWith({
      teamId: 'team-1',
      skillId,
      chatId: 'chat-1',
      enableStreamResume: false
    });
    expect(mocks.preRunSkillEditSandboxPrepareActions).toHaveBeenCalledWith({
      skillId,
      chatId: 'chat-1',
      prepareActions: options.agentSandboxPrepareActions
    });
    expect(mocks.dispatchWorkFlow).toHaveBeenCalledWith(
      expect.objectContaining({
        workflowStreamResponse: expect.any(Function),
        agentSandboxPrepareActions: [expect.any(Function)]
      })
    );
    const workerAction = mocks.dispatchWorkFlow.mock.calls[0]?.[0]?.agentSandboxPrepareActions?.[0];
    const updatedCtx = await workerAction({ skillScanDirectories: [] });
    expect(updatedCtx.skillScanDirectories).toEqual(['/workspace/.builtin/demo']);
    expect(mocks.dispatchWorkFlow.mock.calls[0]?.[0]?.res).toBeUndefined();
    expect(mocks.finalizeChatRound).toHaveBeenCalledOnce();
    expect(mocks.releaseGenerationLease).toHaveBeenCalledOnce();
    expect(streamContext.flushResume).toHaveBeenCalledOnce();
    expect(mocks.teamFrequencyLimit).not.toHaveBeenCalled();
    expect(mocks.createWorkflowStreamResponseContext).not.toHaveBeenCalled();
  });

  it('releases the generation lease after emitting answerStop, done, and flushing resume on stopped streams', async () => {
    const options = createTransport();
    mocks.releaseGenerationLease.mockRejectedValueOnce(new Error('lease cleanup failed'));
    mocks.dispatchWorkFlow.mockResolvedValueOnce({
      flatNodeResponses: [],
      assistantResponses: [],
      system_memories: {},
      durationSeconds: 1,
      workflowRuntimeSummary: {},
      stopped: true
    });

    await expect(runSkillDebugChat({ req, body, options })).resolves.toBeUndefined();

    expect(mocks.releaseGenerationLease).toHaveBeenCalledOnce();
    const writeCalls = streamContext.responseWrite.mock.calls.map(([event]) => event);
    const expectedStopData = JSON.stringify(workflowSseEvent.answerStop().data);
    const answerStopIndex = writeCalls.findIndex(
      (event) =>
        event?.event === workflowSseEvent.answerStop().event &&
        (event?.data === expectedStopData || JSON.stringify(event?.data) === expectedStopData)
    );
    const doneIndex = writeCalls.findIndex(
      (event) =>
        JSON.stringify(event) === JSON.stringify(workflowSseEvent.done(SseResponseEventEnum.answer))
    );
    expect(answerStopIndex).toBeGreaterThanOrEqual(0);
    expect(doneIndex).toBe(answerStopIndex + 1);
    expect(streamContext.responseWrite.mock.invocationCallOrder[doneIndex]).toBeLessThan(
      streamContext.flushResume.mock.invocationCallOrder[0]
    );
    expect(streamContext.flushResume.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.releaseGenerationLease.mock.invocationCallOrder[0]
    );
    expect(streamContext.flushResume).toHaveBeenCalledOnce();
  });

  it('stops before sandbox access and SSE creation when the injected limiter rejects', async () => {
    const options = createTransport();
    options.checkTeamFrequencyLimit.mockResolvedValue(false);

    await runSkillDebugChat({ req, body, options });

    expect(mocks.getRunningSkillEditSandbox).not.toHaveBeenCalled();
    expect(options.createStreamResponseContext).not.toHaveBeenCalled();
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
  });

  it('keeps node usage accounting and streams the same responses that are persisted', async () => {
    mocks.assertAuthModels.mockResolvedValue({
      handle: {
        findModelData: ({ model }: { model: string }) =>
          model === 'model-1'
            ? {
                ...defaultQAModels[0],
                modelId: model,
                pricing: { tiers: [{ inputPrice: 2000, outputPrice: 4000 }] }
              }
            : undefined
      },
      models: [{ modelId: 'model-1' }]
    });
    const responses = [
      { nodeId: 'charged', totalPoints: 7 },
      { nodeId: 'recomputed', model: 'model-1', inputTokens: 1000, outputTokens: 500 },
      { nodeId: 'unknown', model: 'unknown', inputTokens: 1 },
      { nodeId: 'unpriced' }
    ];
    mocks.dispatchWorkFlow.mockResolvedValueOnce({
      flatNodeResponses: responses,
      assistantResponses: [{ text: { content: 'Done' } }],
      system_memories: {},
      durationSeconds: 1,
      workflowRuntimeSummary: {}
    });

    await runSkillDebugChat({ req, body, options: createTransport() });

    expect(mocks.finalizeChatRound).toHaveBeenCalledWith(
      expect.objectContaining({
        aiContent: expect.objectContaining({
          [DispatchNodeResponseKeyEnum.nodeResponse]: [
            responses[0],
            { ...responses[1], totalPoints: 4 },
            responses[2],
            responses[3]
          ]
        })
      })
    );
    const streamedNodeResponses = streamContext.responseWrite.mock.calls
      .map(([event]) => event)
      .filter((event) => event?.event === SseResponseEventEnum.flowNodeResponse)
      .map((event) => (typeof event.data === 'string' ? JSON.parse(event.data) : event.data));
    expect(streamedNodeResponses).toContainEqual(
      expect.objectContaining({ nodeId: 'recomputed', totalPoints: 4 })
    );
  });

  it('leaves errors before stream initialization to the calling adapter', async () => {
    const error = new Error('Permission denied');
    mocks.authSkill.mockRejectedValueOnce(error);

    await expect(runSkillDebugChat({ req, body, options: createTransport() })).rejects.toBe(error);

    expect(sseErrRes).not.toHaveBeenCalled();
    expect(streamContext.writeStreamError).not.toHaveBeenCalled();
  });

  it('records a prepared round failure when stream initialization rejects', async () => {
    const options = createTransport();
    const error = new Error('Stream initialization failed');
    options.createStreamResponseContext.mockRejectedValueOnce(error);

    await expect(runSkillDebugChat({ req, body, options })).rejects.toBe(error);

    expect(mocks.failChatRound).toHaveBeenCalledWith(expect.objectContaining({ error }));
    expect(streamContext.writeStreamError).not.toHaveBeenCalled();
  });

  it('commits a step-limited Skill run before returning a terminal error without done', async () => {
    const message = 'common:api_error.workflow_step_limit';
    mocks.dispatchWorkFlow.mockResolvedValueOnce({
      flatNodeResponses: [],
      assistantResponses: [],
      durationSeconds: 1,
      workflowRuntimeSummary: { errorCount: 1, errorText: message },
      scheduleError: new UserError(message)
    });
    await runSkillDebugChat({ req, body, options: createTransport() });
    expect(mocks.finalizeChatRound).toHaveBeenCalledBefore(streamContext.writeStreamError);
    expect(mocks.failChatRound).not.toHaveBeenCalled();
    expect(streamContext.writeStreamError).toHaveBeenCalledWith(
      expect.objectContaining({ message })
    );
    expect(streamContext.responseWrite).not.toHaveBeenCalledWith(
      workflowSseEvent.done(SseResponseEventEnum.answer)
    );
  });

  it('records a failed round and writes execution errors through the injected stream', async () => {
    const error = new Error('Workflow failed');
    mocks.dispatchWorkFlow.mockRejectedValueOnce(error);

    await runSkillDebugChat({ req, body, options: createTransport() });

    expect(mocks.failChatRound).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceType: ChatSourceTypeEnum.skillEdit,
        sourceId: skillId,
        chatId: 'chat-1',
        error
      })
    );
    expect(streamContext.writeStreamError).toHaveBeenCalledWith(
      expect.objectContaining({ message: error.message })
    );
    expect(streamContext.flushResume).toHaveBeenCalledOnce();
    expect(sseErrRes).not.toHaveBeenCalled();
  });

  it('flushes the stream even when persisting round failure rejects', async () => {
    const error = new Error('Failure status persistence failed');
    mocks.preChatRound.mockResolvedValueOnce({
      chatId: 'chat-1',
      responseChatItemId: 'response-1',
      shouldPersistChatRound: true,
      shouldFinalizePreparedRound: true
    });
    mocks.dispatchWorkFlow.mockRejectedValueOnce(new Error('Workflow failed'));
    mocks.failChatRound.mockRejectedValueOnce(error);

    await expect(
      runSkillDebugChat({ req, body, options: createTransport() })
    ).resolves.toBeUndefined();

    expect(mocks.failChatRound).toHaveBeenCalledOnce();
    expect(streamContext.writeStreamError).toHaveBeenCalledWith(
      expect.objectContaining({ message: error.message })
    );
    expect(streamContext.flushResume).toHaveBeenCalledOnce();
  });
});

describe('handleSkillDebugChat', () => {
  const createMockApiResponse = () => {
    const baseRes = new ServerResponse(req);
    vi.spyOn(baseRes, 'end').mockReturnThis();
    let ended = false;
    Object.defineProperty(baseRes, 'writableEnded', {
      get: () => ended,
      set: (value: boolean) => {
        ended = value;
      },
      configurable: true
    });
    const res: NodeApiResponse = Object.assign(baseRes, {
      status: vi.fn<NodeApiResponse['status']>().mockReturnThis(),
      json: vi.fn<NodeApiResponse['json']>()
    });
    return {
      res,
      markEnded: () => {
        ended = true;
      }
    };
  };

  it('preserves Node rate limiting, SSE initialization, and sandbox preparation actions', async () => {
    const { res } = createMockApiResponse();
    const { agentSandboxPrepareActions } = createTransport();
    mocks.getChatItems.mockResolvedValue({
      histories: [
        {
          dataId: 'ai-stale',
          obj: ChatRoleEnum.AI,
          value: [
            {
              interactive: {
                type: 'userSelect',
                interruptId: 'int-skill-expired',
                status: 'expired',
                params: { description: 'Pick', userSelectOptions: [{ key: 'a', value: 'A' }] }
              }
            }
          ]
        }
      ]
    });

    await expect(
      handleSkillDebugChat({ req, res, body, options: { agentSandboxPrepareActions } })
    ).resolves.toBe('');

    expect(mocks.teamFrequencyLimit).toHaveBeenCalledWith({
      teamId: 'team-1',
      type: LimitTypeEnum.chat,
      res
    });
    expect(mocks.createWorkflowStreamResponseContext).toHaveBeenCalledWith(
      expect.objectContaining({
        req,
        res,
        sourceType: ChatSourceTypeEnum.skillEdit,
        sourceId: skillId,
        chatId: 'chat-1',
        responseId: 'chat-1'
      })
    );
    expect(mocks.preRunSkillEditSandboxPrepareActions).toHaveBeenCalledWith({
      skillId,
      chatId: 'chat-1',
      prepareActions: agentSandboxPrepareActions
    });
    expect(mocks.dispatchWorkFlow).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 'chat-1',
        responseChatItemId: 'response-1',
        workflowStreamResponse: expect.any(Function),
        agentSandboxPrepareActions: [expect.any(Function)]
      })
    );
    expect(
      mocks.dispatchWorkFlow.mock.calls[0]?.[0]?.histories?.[0]?.value?.[0]?.interactive?.status
    ).toBe('expired');
    expect(res.end).toHaveBeenCalledOnce();
  });

  it('ends a rate-limited response without starting a workflow stream', async () => {
    const { res, markEnded } = createMockApiResponse();
    mocks.teamFrequencyLimit.mockImplementationOnce(async () => {
      res.end();
      markEnded();
      return false;
    });

    await expect(handleSkillDebugChat({ req, res, body })).resolves.toBe('');

    expect(mocks.createWorkflowStreamResponseContext).not.toHaveBeenCalled();
    expect(res.end).toHaveBeenCalledOnce();
  });

  it('formats an error before stream initialization and ends the Node response', async () => {
    const { res } = createMockApiResponse();
    const error = new Error('Permission denied');
    mocks.authSkill.mockRejectedValueOnce(error);

    await expect(handleSkillDebugChat({ req, res, body })).resolves.toBe('');

    expect(sseErrRes).toHaveBeenCalledWith(res, error);
    expect(res.end).toHaveBeenCalledOnce();
  });

  it('ends the response when persisting a failed workflow also fails', async () => {
    const { res } = createMockApiResponse();
    mocks.dispatchWorkFlow.mockRejectedValueOnce(new Error('Workflow failed'));
    const error = new Error('Failure persistence failed');
    mocks.failChatRound.mockRejectedValueOnce(error);

    await expect(handleSkillDebugChat({ req, res, body })).resolves.toBe('');

    expect(streamContext.writeStreamError).toHaveBeenCalledWith(
      expect.objectContaining({ message: error.message })
    );
    expect(streamContext.flushResume).toHaveBeenCalledOnce();
    expect(res.end).toHaveBeenCalledOnce();
  });

  it('rejects unknown creationStatus before sandbox access, preChatRound, or workflow dispatch', async () => {
    mocks.authSkill.mockResolvedValueOnce({
      teamId: 'team-1',
      tmbId: 'member-1',
      isRoot: false,
      skill: {
        name: 'Archiving skill',
        source: AgentSkillSourceEnum.personal,
        type: AgentSkillTypeEnum.skill,
        creationStatus: UNKNOWN_ENUM_VALUE
      }
    });
    const options = createTransport();

    await expect(runSkillDebugChat({ req, body, options })).rejects.toBe(SkillErrEnum.noStorage);

    expect(mocks.assertAuthModels).not.toHaveBeenCalled();
    expect(mocks.getRunningSkillEditSandbox).not.toHaveBeenCalled();
    expect(mocks.preChatRound).not.toHaveBeenCalled();
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
  });
});
