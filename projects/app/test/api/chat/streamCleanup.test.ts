import { UserError } from '@fastgpt/global/common/error/utils';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import type { NextApiRequest } from 'next';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  authChatCompletionHeaderRequest: vi.fn(),
  preChatRound: vi.fn(),
  dispatchWorkFlow: vi.fn(),
  finalizeChatRound: vi.fn(),
  failChatRound: vi.fn(),
  updateInteractiveChat: vi.fn(),
  responseWrite: vi.fn(),
  writeStreamError: vi.fn(),
  flushResume: vi.fn(),
  titleSend: vi.fn(),
  titleClose: vi.fn(),
  releaseGenerationLease: vi.fn()
}));

vi.mock('@/service/middleware/entry', () => ({ NextAPI: (handler: unknown) => handler }));
vi.mock('@/service/support/permission/auth/chatCompletion', () => ({
  authChatCompletionHeaderRequest: mocks.authChatCompletionHeaderRequest
}));
vi.mock('@fastgpt/service/support/permission/app/auth', () => ({
  authApp: mocks.authChatCompletionHeaderRequest
}));
vi.mock('@fastgpt/service/core/app/resource/service', () => ({
  prepareAppWorkflowResources: vi.fn(async () => [])
}));
vi.mock('@fastgpt/service/common/api/frequencyLimit', () => ({
  LimitTypeEnum: { chat: 'chat' },
  teamFrequencyLimit: vi.fn(async () => true)
}));
vi.mock('@fastgpt/service/core/app/version/controller', () => ({
  getAppLatestVersion: vi.fn(async () => ({
    versionId: 'version-1',
    nodes: [],
    edges: [],
    chatConfig: {},
    resources: []
  }))
}));
vi.mock('@fastgpt/service/core/workflow/utils/fileLimits', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/workflow/utils/fileLimits')>()),
  getWorkflowFileLimits: vi.fn(async () => ({ maxFileAmount: 5, maxBytesPerFile: 1024 }))
}));
vi.mock('@fastgpt/service/support/user/team/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/support/user/team/utils')>()),
  getRunningUserInfoByTmbId: vi.fn(async () => ({}))
}));
vi.mock('@fastgpt/service/core/chat/utils/prepare', () => ({
  preChatRound: mocks.preChatRound
}));
vi.mock('@fastgpt/service/core/chat/saveChat', () => ({
  finalizeChatRound: mocks.finalizeChatRound,
  failChatRound: mocks.failChatRound,
  updateInteractiveChat: mocks.updateInteractiveChat
}));
vi.mock('@fastgpt/service/core/workflow/dispatch', () => ({
  dispatchWorkFlow: mocks.dispatchWorkFlow
}));
vi.mock('@fastgpt/service/core/chat/title', () => ({
  createGeneratedChatTitleSender: () => ({
    start: vi.fn(async () => undefined),
    send: mocks.titleSend,
    close: mocks.titleClose
  })
}));
vi.mock(
  '@fastgpt/service/core/workflow/dispatch/context/streamResponse',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@fastgpt/service/core/workflow/dispatch/context/streamResponse')
    >()),
    createWorkflowStreamResponseContext: vi.fn(async () => ({
      responseWrite: mocks.responseWrite,
      writeStreamError: mocks.writeStreamError,
      flushResume: mocks.flushResume
    }))
  })
);

import completionsHandler from '@/pages/api/v2/chat/completions';
import chatTestHandler from '@/pages/api/core/chat/chatTest';

describe.each([
  { name: 'v2 completions', handler: completionsHandler, supportsNonStream: true },
  { name: 'workflow chatTest', handler: chatTestHandler, supportsNonStream: false }
])('$name stream cleanup', ({ handler, supportsNonStream }) => {
  const appId = '67f4c91c79a4d61b1f116b2a';
  const preparedRound = {
    chatId: 'chat-1',
    responseChatItemId: 'response-1',
    shouldPersistChatRound: true,
    shouldFinalizePreparedRound: true,
    releaseGenerationLease: mocks.releaseGenerationLease
  };

  const runRequest = (stream = true) => {
    const response = { end: vi.fn(), json: vi.fn(), status: vi.fn().mockReturnThis() };
    const request = {
      headers: {},
      body: {
        appId,
        chatId: preparedRound.chatId,
        responseChatItemId: preparedRound.responseChatItemId,
        messages: [{ role: 'user', content: 'Hello' }],
        nodes: [],
        edges: [],
        chatConfig: {},
        appName: 'Chat',
        stream
      }
    } as NextApiRequest;

    return {
      response,
      result: (async (): Promise<void> => {
        await Reflect.apply(handler, undefined, [request, response]);
      })()
    };
  };

  const expectCallOrder = (...orders: number[]) => {
    for (let i = 1; i < orders.length; i++) {
      expect(orders[i - 1]).toBeLessThan(orders[i]);
    }
  };

  beforeEach(() => {
    Object.values(mocks).forEach((mock) => mock.mockReset());
    mocks.authChatCompletionHeaderRequest.mockResolvedValue({
      teamId: '67f4c91c79a4d61b1f116b2b',
      tmbId: '67f4c91c79a4d61b1f116b2c',
      authType: 'apikey',
      app: { _id: appId, name: 'Chat', type: AppTypeEnum.workflow }
    });
    mocks.preChatRound.mockResolvedValue({ ...preparedRound });
    mocks.dispatchWorkFlow.mockResolvedValue({
      flowUsages: [],
      assistantResponses: [],
      newVariables: {},
      durationSeconds: 1,
      flatNodeResponses: []
    });
    mocks.flushResume.mockResolvedValue(undefined);
    mocks.titleSend.mockResolvedValue('');
    mocks.releaseGenerationLease.mockResolvedValue(undefined);
  });

  it('waits for queued stream events before ending a successful response', async () => {
    const started = Promise.withResolvers<void>();
    const flushed = Promise.withResolvers<void>();
    mocks.flushResume.mockImplementationOnce(() => {
      started.resolve();
      return flushed.promise;
    });

    const { response, result } = runRequest();
    await started.promise;
    expect(mocks.releaseGenerationLease).not.toHaveBeenCalled();
    expect(response.end).not.toHaveBeenCalled();
    flushed.resolve();
    await result;

    expect(mocks.finalizeChatRound).toHaveBeenCalledOnce();
    expect(mocks.flushResume).toHaveBeenCalledOnce();
    expect(response.end).toHaveBeenCalledOnce();
    expect(mocks.releaseGenerationLease).toHaveBeenCalledOnce();
    expectCallOrder(
      mocks.responseWrite.mock.invocationCallOrder.at(-1)!,
      mocks.flushResume.mock.invocationCallOrder[0],
      mocks.releaseGenerationLease.mock.invocationCallOrder[0],
      response.end.mock.invocationCallOrder[0]
    );
  });

  it('saves a partial answer once and only reports a schedule failure to the stream', async () => {
    const scheduleError = new UserError('common:api_error.workflow_step_limit');
    mocks.dispatchWorkFlow.mockResolvedValueOnce({
      flowUsages: [],
      assistantResponses: [{ text: { content: 'partial' } }],
      newVariables: {},
      durationSeconds: 1,
      flatNodeResponses: [],
      workflowRuntimeSummary: { errorCount: 1, errorText: scheduleError.message },
      scheduleError
    });
    const { response, result } = runRequest();
    await result;
    expect(mocks.finalizeChatRound).toHaveBeenCalledOnce();
    expect(mocks.failChatRound).not.toHaveBeenCalled();
    expect(mocks.writeStreamError).toHaveBeenCalledWith(scheduleError);
    expect(mocks.responseWrite).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: '[DONE]' })
    );
    expectCallOrder(
      mocks.finalizeChatRound.mock.invocationCallOrder[0],
      mocks.writeStreamError.mock.invocationCallOrder[0],
      mocks.flushResume.mock.invocationCallOrder[0],
      mocks.releaseGenerationLease.mock.invocationCallOrder[0],
      response.end.mock.invocationCallOrder[0]
    );
  });

  it('flushes once after reporting a workflow error', async () => {
    const error = new Error('Workflow failed');
    mocks.dispatchWorkFlow.mockRejectedValueOnce(error);

    const { response, result } = runRequest();
    await result;

    expect(mocks.writeStreamError).toHaveBeenCalledWith(error);
    expect(mocks.flushResume).toHaveBeenCalledOnce();
    expect(response.end).toHaveBeenCalledOnce();
    expect(mocks.releaseGenerationLease).toHaveBeenCalledOnce();
    expectCallOrder(
      mocks.writeStreamError.mock.invocationCallOrder[0],
      mocks.flushResume.mock.invocationCallOrder[0],
      mocks.releaseGenerationLease.mock.invocationCallOrder[0],
      response.end.mock.invocationCallOrder[0]
    );
  });

  if (supportsNonStream) {
    it('skips title generation and releases lease after flushResume before closing response when stopped', async () => {
      mocks.dispatchWorkFlow.mockResolvedValueOnce({
        flowUsages: [],
        assistantResponses: [],
        newVariables: {},
        durationSeconds: 1,
        flatNodeResponses: [],
        stopped: true
      });

      const { response, result } = runRequest();
      await result;

      expect(mocks.titleSend).not.toHaveBeenCalled();
      expect(mocks.titleClose).toHaveBeenCalledOnce();
      expect(mocks.releaseGenerationLease).toHaveBeenCalledOnce();
      expectCallOrder(
        mocks.responseWrite.mock.invocationCallOrder.at(-1)!,
        mocks.flushResume.mock.invocationCallOrder[0],
        mocks.releaseGenerationLease.mock.invocationCallOrder[0],
        response.end.mock.invocationCallOrder[0]
      );
      expect(response.end).toHaveBeenCalledOnce();
    });
  }

  it('cleans up and preserves errors after round persistence fails', async () => {
    const persistenceError = new Error('Failure persistence failed');
    mocks.preChatRound.mockResolvedValueOnce({
      ...preparedRound,
      shouldFinalizePreparedRound: true
    });
    mocks.dispatchWorkFlow.mockRejectedValueOnce(new Error('Workflow failed'));
    mocks.failChatRound.mockRejectedValueOnce(persistenceError);

    const { response, result } = runRequest();
    await expect(result).rejects.toBe(persistenceError);

    expect(mocks.failChatRound).toHaveBeenCalledOnce();
    expect(mocks.flushResume).toHaveBeenCalledOnce();
    expect(response.end).toHaveBeenCalledOnce();
  });

  it('ends a rejected stream even when no stream context was created', async () => {
    mocks.authChatCompletionHeaderRequest.mockRejectedValueOnce(new Error('Unauthorized'));

    const { response, result } = runRequest();
    await result;

    expect(mocks.flushResume).not.toHaveBeenCalled();
    expect(response.end).toHaveBeenCalledOnce();
  });

  it('absorbs generation lease release errors and completes stream cleanup once', async () => {
    mocks.releaseGenerationLease.mockRejectedValueOnce(new Error('Redis unavailable'));

    const { response, result } = runRequest();
    await expect(result).resolves.toBeUndefined();

    expect(mocks.releaseGenerationLease).toHaveBeenCalledOnce();
    expect(mocks.flushResume).toHaveBeenCalledOnce();
    expect(response.end).toHaveBeenCalledOnce();
  });

  const stoppedPreparedRound = {
    chatId: preparedRound.chatId,
    responseChatItemId: preparedRound.responseChatItemId,
    shouldPersistChatRound: false,
    shouldFinalizePreparedRound: false,
    stopped: true
  };

  if (supportsNonStream) {
    it('keeps non-streaming responses outside stream cleanup', async () => {
      const { response, result } = runRequest(false);
      await result;

      expect(response.json).toHaveBeenCalledOnce();
      expect(mocks.flushResume).not.toHaveBeenCalled();
      expect(response.end).not.toHaveBeenCalled();
    });

    it('returns stop json without dispatching or persisting when preChatRound stopped during entry moderation', async () => {
      mocks.preChatRound.mockResolvedValueOnce(stoppedPreparedRound);

      const { response, result } = runRequest(false);
      await result;

      expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
      expect(mocks.finalizeChatRound).not.toHaveBeenCalled();
      expect(mocks.updateInteractiveChat).not.toHaveBeenCalled();
      expect(response.json).toHaveBeenCalledWith(
        expect.objectContaining({
          id: preparedRound.chatId,
          choices: [expect.objectContaining({ finish_reason: 'stop' })]
        })
      );
      expect(response.end).not.toHaveBeenCalled();
    });
  }

  it('ends stream cleanly without dispatching or persisting when preChatRound stopped during entry moderation', async () => {
    mocks.preChatRound.mockResolvedValueOnce(stoppedPreparedRound);

    const { response, result } = runRequest(true);
    await result;

    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
    expect(mocks.finalizeChatRound).not.toHaveBeenCalled();
    expect(mocks.updateInteractiveChat).not.toHaveBeenCalled();
    expect(mocks.responseWrite).toHaveBeenCalledWith(expect.objectContaining({ data: '[DONE]' }));
    expect(response.end).toHaveBeenCalledOnce();
  });
});
