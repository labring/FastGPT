import { createDefaultInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { getRedisRuntime } from '@fastgpt/dal/redis/runtime';
import { responseWrite } from '@fastgpt/service/common/response';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import {
  createWorkflowStreamResponseContext,
  isWorkflowSseResponseInitialized,
  initWorkflowSseResponse
} from '@fastgpt/service/core/workflow/dispatch/context/streamResponse';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { workflowSseEvent } from '@fastgpt/global/core/workflow/runtime/sse';
import { createApiI18n } from '@fastgpt/service/common/i18n/request';
import { generatedLoaders } from '@fastgpt/web/i18n/resourceLoaders.generated';
import {
  ChatSourceTypeEnum,
  STREAM_RESUME_REQUEST_HEADER
} from '@fastgpt/global/core/chat/constants';
import { tryStartChatGenerationLease } from '@fastgpt/service/core/chat/generationLease';
import { getStreamResumeUnavailableState } from '@fastgpt/service/core/chat/resume';
import { resetWorkflowStreamMemoryGuardForTest } from '@fastgpt/service/core/workflow/stream/memoryGuard';
import { WorkflowStreamWriter } from '@fastgpt/service/core/workflow/stream/writer';
import type { NodeHttpResponse } from '@fastgpt/service/types/http';

const responseWriteMock = vi.hoisted(() => vi.fn());

vi.mock('@fastgpt/service/common/response', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/common/response')>();

  return {
    ...actual,
    responseWrite: responseWriteMock
  };
});

const teamId = '507f1f77bcf86cd799439111';
const sourceId = '507f1f77bcf86cd799439112';
const chatId = 'stream-context-chat';

const createReq = (headers: Record<string, string | undefined> = {}) =>
  ({
    headers
  }) as any;

/** 使用原生事件语义，并在用例结束时关闭响应，避免真实心跳跨用例残留。 */
const createRes = () => {
  const res = Object.assign(new EventEmitter(), {
    closed: false,
    writableEnded: false,
    destroyed: false,
    headersSent: false,
    setHeader: vi.fn(),
    end: vi.fn()
  });

  onTestFinished(() => {
    res.emit('close');
  });

  return res as typeof res & NodeHttpResponse;
};

describe('initWorkflowSseResponse', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    { event: 'finish', hasWriter: true },
    { event: 'close', hasWriter: true },
    { event: 'error', hasWriter: true },
    { event: 'close', hasWriter: false }
  ])(
    'cleans up heartbeat and marker on $event after idempotent initialization (writer=$hasWriter)',
    async ({ event, hasWriter }) => {
      vi.useFakeTimers();
      const res = createRes();
      const responseWrite = vi.fn();
      const onError = vi.fn(() => {
        expect(isWorkflowSseResponseInitialized(res)).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
      });

      expect(isWorkflowSseResponseInitialized(res)).toBe(false);
      const options = {
        res,
        stream: true,
        responseWrite: hasWriter ? responseWrite : undefined,
        onError
      };
      initWorkflowSseResponse(options);
      expect(isWorkflowSseResponseInitialized(res)).toBe(true);
      initWorkflowSseResponse(options);

      expect(res.setHeader).toHaveBeenCalledTimes(5);
      expect(res.listenerCount('finish')).toBe(1);
      expect(res.listenerCount('close')).toBe(1);
      expect(res.listenerCount('error')).toBe(1);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(10000);
      expect(responseWrite.mock.calls).toEqual(
        hasWriter ? [[workflowSseEvent.answerDelta('')]] : []
      );

      res.emit(event, event === 'error' ? new Error('connection failed') : undefined);
      expect(isWorkflowSseResponseInitialized(res)).toBe(false);
      expect(vi.getTimerCount()).toBe(0);

      // error 后还可能收到 close；正常结束也可能同时发出 finish 和 close。
      res.emit('finish');
      res.emit('close');
      await vi.advanceTimersByTimeAsync(20000);

      expect(isWorkflowSseResponseInitialized(res)).toBe(false);
      expect(responseWrite).toHaveBeenCalledTimes(hasWriter ? 1 : 0);
      expect(onError).toHaveBeenCalledTimes(event === 'error' ? 1 : 0);
      expect(res.end).toHaveBeenCalledTimes(event === 'error' ? 1 : 0);
    }
  );

  it.each([
    { name: 'non-stream requests', stream: false, hasResponse: true },
    { name: 'requests without a response', stream: true, hasResponse: false }
  ])('does not initialize SSE for $name', async ({ stream, hasResponse }) => {
    vi.useFakeTimers();
    const res = createRes();
    const responseWrite = vi.fn();
    const response = hasResponse ? res : undefined;

    initWorkflowSseResponse({ res: response, stream, responseWrite });
    await vi.advanceTimersByTimeAsync(10000);

    expect(isWorkflowSseResponseInitialized(response)).toBe(false);
    expect(res.setHeader).not.toHaveBeenCalled();
    expect(res.eventNames()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    expect(responseWrite).not.toHaveBeenCalled();
  });
});

describe('createWorkflowStreamResponseContext', () => {
  /** 共用 HTTP/身份夹具；每个场景只声明会改变流行为的输入。 */
  const createContext = ({
    req = createReq(),
    res = createRes(),
    ...overrides
  }: Partial<Parameters<typeof createWorkflowStreamResponseContext>[0]> = {}) =>
    createWorkflowStreamResponseContext({
      teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId,
      req,
      res,
      stream: true,
      detail: true,
      ...overrides
    });

  beforeEach(async () => {
    vi.clearAllMocks();
    global.systemInstanceConfig = createDefaultInstanceConfig();

    const redis = getRedisRuntime().getCommandConnection() as any;
    await redis.flushdb();
    redis.info = vi.fn().mockResolvedValue('used_memory:10\r\nmaxmemory:100\r\n');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('does not create legacy Redis resume mirror double-writes even when opt-in header is present', async () => {
    const redis = getRedisRuntime().getCommandConnection() as any;
    redis.eval.mockClear();

    const context = await createContext({
      req: createReq({ [STREAM_RESUME_REQUEST_HEADER]: 'true' }),
      responseId: chatId
    });

    context.responseWrite(workflowSseEvent.answerDelta('hello'));
    context.responseWrite(workflowSseEvent.done(SseResponseEventEnum.answer));
    await context.flushResume();

    expect(redis.info).not.toHaveBeenCalled();
    expect(redis.eval).not.toHaveBeenCalled();
    expect(responseWrite).toHaveBeenCalledTimes(2);
  });

  it('provides an idempotent no-op flushResume for backward compatibility', async () => {
    const redis = getRedisRuntime().getCommandConnection() as any;

    const context = await createContext({
      req: createReq({ [STREAM_RESUME_REQUEST_HEADER]: 'true' }),
      responseId: chatId,
      enableStreamResume: false
    });

    context.responseWrite(workflowSseEvent.done(SseResponseEventEnum.answer));

    expect(context).toHaveProperty('flushResume');
    expect(typeof context.flushResume).toBe('function');
    await context.flushResume();
    expect(redis.info).not.toHaveBeenCalled();
    expect(redis.eval).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'expired authentication',
      stream: true,
      error: ERROR_ENUM.unAuthorization
    },
    {
      name: 'ordinary stream error',
      stream: true,
      error: new Error('stream failed')
    },
    {
      name: 'non-stream error',
      stream: false,
      error: new Error('json response path')
    }
  ])('routes $name without clearing session cookies', async ({ stream, error }) => {
    const res = createRes();
    const context = await createContext({
      req: createReq(stream ? {} : { [STREAM_RESUME_REQUEST_HEADER]: 'true' }),
      res,
      stream
    });

    context.writeStreamError(error);

    expect(res.setHeader).not.toHaveBeenCalledWith('Set-Cookie', expect.anything());
    expect(vi.mocked(responseWrite).mock.calls).toEqual(
      stream
        ? [
            [
              expect.objectContaining({
                event: SseResponseEventEnum.error,
                data: expect.stringContaining(typeof error === 'string' ? error : error.message)
              })
            ]
          ]
        : []
    );
  });

  it('writes the translated error payload even outside the request scope without legacy Redis mirroring', async () => {
    const req = createReq({
      'x-fastgpt-language': 'zh-CN',
      [STREAM_RESUME_REQUEST_HEADER]: 'true'
    });
    const res = createRes();
    const context = await createApiI18n(generatedLoaders)({ req, res }, () =>
      createWorkflowStreamResponseContext({
        req,
        res,
        stream: true,
        detail: true,
        teamId,
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        chatId
      })
    );
    context.writeStreamError(ERROR_ENUM.unAuthorization);
    await context.flushResume();
    res.emit('finish');

    expect(responseWrite).toHaveBeenCalledWith(
      expect.objectContaining({
        event: SseResponseEventEnum.error,
        data: expect.stringContaining('"message":"凭证错误"')
      })
    );
    const writtenData = vi.mocked(responseWrite).mock.calls[0]?.[0]?.data;
    expect(writtenData).not.toContain('common:code_error.error_message.401');
  });

  it('bridges unmigrated direct-stream callers (e.g. pro ChatHome) to WorkflowStreamWriter when lease carries runId, and binds unavailable marker to token when header missing', async () => {
    resetWorkflowStreamMemoryGuardForTest();
    const lease = await tryStartChatGenerationLease({
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId,
      leaseToken: 'chathome-tok-1',
      runId: 'chathome-run-1',
      epoch: 1
    });
    expect(lease).toBeDefined();
    try {
      const emitStartedSpy = vi
        .spyOn(WorkflowStreamWriter.prototype, 'emitStarted')
        .mockResolvedValue(undefined);
      const writeSseSpy = vi
        .spyOn(WorkflowStreamWriter.prototype, 'writeSse')
        .mockImplementation(() => undefined);
      const finishSpy = vi
        .spyOn(WorkflowStreamWriter.prototype, 'finish')
        .mockResolvedValue(undefined);

      // 1. With opt-in header and active lease -> writes via WorkflowStreamWriter
      const ctxWithHeader = await createContext({
        req: createReq({ [STREAM_RESUME_REQUEST_HEADER]: '1' }),
        generationToken: 'chathome-tok-1'
      });
      ctxWithHeader.responseWrite(workflowSseEvent.answerDelta('hello'));
      ctxWithHeader.responseWrite(workflowSseEvent.done(SseResponseEventEnum.answer));
      await ctxWithHeader.flushResume();

      expect(emitStartedSpy).toHaveBeenCalledTimes(1);
      expect(writeSseSpy).toHaveBeenCalledTimes(1);
      expect(finishSpy).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'completed', doneEvent: SseResponseEventEnum.answer })
      );

      // 2. Without opt-in header while lease is active -> marks token-bound mirrorUnavailable
      await createContext({
        req: createReq({})
      });
      const unavailable = await getStreamResumeUnavailableState({
        teamId,
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        chatId
      });
      expect(unavailable).toEqual({
        reason: 'mirrorUnavailable',
        token: 'chathome-tok-1'
      });
    } finally {
      await lease?.release();
    }
  });
});
