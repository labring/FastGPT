import { EventEmitter } from 'node:events';
import type * as DalContainerModule from '@fastgpt/dal/db/container';
import type { AppRepository } from '@fastgpt/dal/db/repos/app/repo.type';
import type { ChatRepository } from '@fastgpt/dal/db/repos/chat/repo.type';
import { apiI18n } from '@/service/middleware/i18n';
import {
  getChatGenerationLeaseState,
  getChatGenerationStatuses
} from '@fastgpt/service/core/chat/generationLease';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Call } from '@test/utils/request';
import { getRedisRuntime, FASTGPT_REDIS_PREFIX } from '@fastgpt/dal/redis/runtime';
import { workflowRunStateStore } from '@fastgpt/dal/redis/workflow/runState';
import { ChatGenerationLeaseCache } from '@fastgpt/dal/redis/lease/chat/chatGenerationLease';
import { StreamResumeCache } from '@fastgpt/dal/redis/lease/chat/streamResume';
import { WorkflowStreamWriter } from '@fastgpt/service/core/workflow/stream/writer';
import {
  getWorkflowStreamMux,
  resetWorkflowStreamMuxForTest
} from '@fastgpt/service/core/workflow/stream/mux';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import {
  ChatGenerateStatusEnum,
  ChatRoleEnum,
  ChatSourceEnum,
  chatSourceResponseOptions,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import type { ChatHistoryItemResType } from '@fastgpt/global/core/chat/type';
import { ChatGeneratingConflictError } from '@fastgpt/global/core/chat/error';
import { sseErrRes } from '@fastgpt/service/common/response';
import { getChatItemResponseData } from '@fastgpt/service/core/chat/nodeResponseStorage';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import {
  StreamResumeCompletedEvent,
  StreamResumePhaseEnum,
  StreamResumePhaseEvent,
  StreamResumeUnavailableEvent,
  StreamResumeUnavailableReasonEnum
} from '@fastgpt/global/core/workflow/runtime/constants';
import handler from '@/pages/api/core/chat/resume';
import { authChatTargetCrud } from '@fastgpt/service/core/chat/auth';
import { getChatItems } from '@fastgpt/service/core/chat/controller';
import { addPreviewUrlToChatItems } from '@fastgpt/service/core/chat/utils';
import {
  getStreamResumeRedisKeys,
  getStreamResumeTtlSeconds
} from '@fastgpt/service/core/chat/resume';

const legacyStreamResumeCache = new StreamResumeCache({
  logger: { error: vi.fn() },
  streamTtlSeconds: getStreamResumeTtlSeconds(),
  postCompleteTtlSeconds: 30,
  ttlTouchIntervalMs: 1000
});

vi.mock('@fastgpt/service/core/chat/generationLease', () => ({
  getChatGenerationStatuses: vi.fn(),
  getChatGenerationLeaseState: vi.fn()
}));

const chatMocks = vi.hoisted(() => ({
  existsByScope: vi.fn<ChatRepository['existsByScope']>(),
  markAsRead: vi.fn<ChatRepository['markAsRead']>(),
  findTypeById: vi.fn<AppRepository['findTypeById']>(),
  overrides: {} as Partial<ChatRepository>,
  appOverrides: {} as Partial<AppRepository>
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof DalContainerModule>()
  ]);
  const withChat = createDalRepoContainerMock({
    actual,
    tokenName: 'ChatRepository',
    overrides: chatMocks.overrides
  });
  return createDalRepoContainerMock({
    actual: withChat,
    tokenName: 'AppRepository',
    overrides: chatMocks.appOverrides
  });
});

vi.mock('@fastgpt/service/core/chat/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/chat/auth')>()),
  authChatTargetCrud: vi.fn()
}));

vi.mock('@fastgpt/service/core/chat/controller', () => ({
  getChatItems: vi.fn()
}));

vi.mock('@fastgpt/service/core/chat/nodeResponseStorage', () => ({
  getChatItemResponseData: vi.fn()
}));

vi.mock('@fastgpt/service/core/chat/utils', async () => {
  const actual = await vi.importActual<typeof import('@fastgpt/service/core/chat/utils')>(
    '@fastgpt/service/core/chat/utils'
  );

  return {
    ...actual,
    addPreviewUrlToChatItems: vi.fn()
  };
});

type StreamEntry = [string, string[]];

const teamId = '507f1f77bcf86cd799439011';
const appId = '507f1f77bcf86cd799439012';
const chatId = 'chat-test';
const appSource = {
  sourceType: ChatSourceTypeEnum.app,
  sourceId: appId
};
const keyOfStream = `stream:resume:data:${teamId}:${ChatSourceTypeEnum.app}:${appId}:${chatId}`;
const rawKeyOfStream = `${FASTGPT_REDIS_PREFIX}${keyOfStream}`;

const initialRedisClient = getRedisRuntime().getCommandConnection();
const originalMockRedisCall = initialRedisClient.call;
const originalMockRedisDuplicate = initialRedisClient.duplicate;

const createStreamEntry = (id: string, raw: string): StreamEntry => [id, ['raw', raw]];

const setupRedisStreamMock = ({
  historyItems,
  liveResponses = []
}: {
  historyItems: StreamEntry[];
  liveResponses?: ([string, StreamEntry[]][] | null)[];
}) => {
  const redis = getRedisRuntime().getCommandConnection() as any;
  const blockingRedis = {
    on: vi.fn().mockReturnThis(),
    call: vi.fn(async (...args: any[]) => {
      const command = args[0];

      if (command === 'XREAD') {
        return liveResponses.shift() ?? null;
      }

      throw new Error(`Unexpected blocking redis command: ${command}`);
    }),
    quit: vi.fn(async () => 'OK'),
    disconnect: vi.fn()
  };

  const call = vi.fn(async (...args: any[]) => {
    const command = args[0];

    if (command === 'XRANGE') {
      const [, key, start, end, ...rest] = args;
      expect(key).toBe(rawKeyOfStream);

      const countIndex = rest.findIndex((arg: string | number) => arg === 'COUNT');
      const count = countIndex >= 0 ? Number(rest[countIndex + 1]) : historyItems.length;

      if (start === '-') {
        return historyItems.slice(0, count);
      }

      if (typeof start === 'string' && start.startsWith('(')) {
        const cursor = start.slice(1);
        const startIndex = historyItems.findIndex(([id]) => id === cursor);
        return historyItems.slice(startIndex + 1, startIndex + 1 + count);
      }

      if (start === end) {
        return historyItems.filter(([id]) => id === start).slice(0, count);
      }

      const startIndex = historyItems.findIndex(([id]) => id === start);
      return historyItems.slice(startIndex, startIndex + count);
    }

    if (command === 'XLEN') {
      return historyItems.length;
    }

    if (command === 'XREVRANGE') {
      return [...historyItems].reverse().slice(0, 3);
    }

    throw new Error(`Unexpected redis command: ${command}`);
  });

  redis.call = call;
  redis.duplicate = vi.fn(() => blockingRedis);

  return {
    redis,
    call,
    blockingRedis
  };
};

const invokeStreamingHandler = async (
  query: Record<string, string>,
  {
    headers: reqHeaders,
    onWrite,
    onWriteReturn
  }: {
    headers?: Record<string, string>;
    onWrite?: (chunk: string) => void;
    onWriteReturn?: (chunk: string, emitDrain: () => void) => boolean;
  } = {}
) => {
  const headers: Record<string, string> = {};
  const chunks: string[] = [];
  let statusCode = 200;
  let jsonPayload: any;
  let closeHandler: (() => void) | undefined;
  const resEmitter = new EventEmitter();

  const req = {
    query,
    headers: reqHeaders ?? {},
    on: vi.fn((event: string, callback: () => void) => {
      if (event === 'close') {
        closeHandler = callback;
      }
    }),
    off: vi.fn()
  } as any;

  const res = {
    setHeader: vi.fn((key: string, value: string) => {
      headers[key] = value;
    }),
    flushHeaders: vi.fn(),
    write: vi.fn((data: string) => {
      chunks.push(data);
      onWrite?.(data);
      return onWriteReturn ? onWriteReturn(data, () => resEmitter.emit('drain')) : true;
    }),
    once: vi.fn((event: string, listener: (...args: any[]) => void) => {
      resEmitter.once(event, listener);
      return res;
    }),
    off: vi.fn((event: string, listener: (...args: any[]) => void) => {
      resEmitter.off(event, listener);
      return res;
    }),
    end: vi.fn(() => {
      res.writableEnded = true;
      res.writableFinished = true;
    }),
    status: vi.fn((code: number) => {
      statusCode = code;
      res.statusCode = code;
      return res;
    }),
    json: vi.fn((data: any) => {
      jsonPayload = data;
      headers['Content-Type'] ??= 'application/json';
      res.writableEnded = true;
      res.writableFinished = true;
      return res;
    }),
    statusCode,
    writableEnded: false,
    writableFinished: false,
    destroyed: false
  } as any;

  const result = await apiI18n({ req, res }, () => handler(req, res));

  if (closeHandler && !res.writableEnded) {
    closeHandler();
  }

  return {
    result,
    headers,
    chunks,
    statusCode,
    jsonPayload,
    res,
    closeHandler
  };
};

describe('stream resume api', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    chatMocks.overrides.existsByScope = chatMocks.existsByScope;
    chatMocks.overrides.markAsRead = chatMocks.markAsRead;
    vi.mocked(getChatGenerationStatuses).mockResolvedValue(
      new Map([[chatId, ChatGenerateStatusEnum.done]])
    );
    vi.mocked(getChatGenerationLeaseState).mockImplementation(async (params) => {
      const statuses = await getChatGenerationStatuses({ ...params, chatIds: [params.chatId] });
      return {
        status: statuses.get(params.chatId) ?? ChatGenerateStatusEnum.done
      };
    });

    const redis = getRedisRuntime().getCommandConnection() as any;
    await redis.flushdb();
    delete redis.call;
    delete redis.duplicate;

    vi.mocked(authChatTargetCrud).mockResolvedValue({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      teamId,
      tmbId: 'tmb-test',
      uid: 'user-test',
      showCite: true
    } as any);
    chatMocks.appOverrides.findTypeById = chatMocks.findTypeById;
    chatMocks.findTypeById.mockResolvedValue(AppTypeEnum.simple);
    vi.mocked(addPreviewUrlToChatItems).mockImplementation(async ({ histories }) => histories);
  });

  it('should replay history in batches and then continue with live stream until done', async () => {
    vi.mocked(getChatGenerationStatuses).mockResolvedValue(
      new Map([[chatId, ChatGenerateStatusEnum.generating]])
    );
    chatMocks.existsByScope.mockResolvedValue(true);

    const historyItems = Array.from({ length: 51 }, (_, index) =>
      createStreamEntry(`${index + 1}-0`, `event: message\ndata: history-${index + 1}\n\n`)
    );
    const liveDoneItem = createStreamEntry('52-0', 'event: done\ndata: [DONE]\n\n');

    const { redis, call, blockingRedis } = setupRedisStreamMock({
      historyItems,
      liveResponses: [[[rawKeyOfStream, [liveDoneItem]]]]
    });

    const { result, headers, chunks, res, closeHandler } = await invokeStreamingHandler(
      {
        teamId,
        appId,
        chatId
      },
      {
        headers: {
          accept: 'text/event-stream'
        }
      }
    );

    expect(result).toEqual({
      code: 200,
      data: undefined
    });

    expect(headers).toMatchObject({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });

    expect(chunks).toHaveLength(54);
    expect(chunks[0]).toBe(
      `event: ${StreamResumePhaseEvent}\ndata: ${StreamResumePhaseEnum.catchup}\n\n`
    );
    expect(chunks[1]).toBe('event: message\ndata: history-1\n\n');
    expect(chunks[51]).toBe('event: message\ndata: history-51\n\n');
    expect(chunks[52]).toBe(
      `event: ${StreamResumePhaseEvent}\ndata: ${StreamResumePhaseEnum.live}\n\n`
    );
    expect(chunks[53]).toBe('event: done\ndata: [DONE]\n\n');
    expect(chunks.join('')).toContain('history-51');
    expect(chunks.join('')).toContain('data: [DONE]');

    expect(call).toHaveBeenCalledWith('XRANGE', rawKeyOfStream, '-', '+', 'COUNT', 50);
    expect(call).toHaveBeenCalledWith('XRANGE', rawKeyOfStream, '(50-0', '+', 'COUNT', 50);
    expect(call).toHaveBeenCalledWith('XRANGE', rawKeyOfStream, '51-0', '51-0', 'COUNT', 1);
    expect(blockingRedis.call).toHaveBeenCalledWith(
      'XREAD',
      'BLOCK',
      30000,
      'COUNT',
      1,
      'STREAMS',
      rawKeyOfStream,
      '51-0'
    );
    expect(redis.duplicate).toHaveBeenCalledTimes(1);
    expect(blockingRedis.quit).toHaveBeenCalledTimes(1);
    expect(blockingRedis.disconnect).not.toHaveBeenCalled();

    expect(res.end).toHaveBeenCalledTimes(1);
    expect(closeHandler).toBeDefined();
    expect(res.writableEnded).toBe(true);
  });

  it('strips moderationRecords from flowNodeResponse when reader has no write permission', async () => {
    vi.mocked(getChatGenerationStatuses).mockResolvedValue(
      new Map([[chatId, ChatGenerateStatusEnum.generating]])
    );
    chatMocks.existsByScope.mockResolvedValue(true);
    vi.mocked(authChatTargetCrud).mockResolvedValue({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      teamId,
      tmbId: 'tmb-reader',
      canWrite: false,
      showCite: true
    } as any);

    const historyItems = [
      createStreamEntry(
        '1-0',
        `event: flowNodeResponse\ndata: ${JSON.stringify({
          nodeId: 'node-1',
          moderationRecords: [{ verdict: 'block', content: 'toxic raw content' }],
          moduleName: 'AI Chat'
        })}\n\n`
      ),
      createStreamEntry('2-0', 'event: done\ndata: [DONE]\n\n')
    ];

    setupRedisStreamMock({
      historyItems,
      liveResponses: []
    });

    const { chunks } = await invokeStreamingHandler(
      {
        teamId,
        appId,
        chatId
      },
      {
        headers: {
          accept: 'text/event-stream'
        }
      }
    );

    const joined = chunks.join('');
    expect(joined).not.toContain('toxic raw content');
    expect(joined).not.toContain('moderationRecords');
    expect(joined).toContain('"nodeId":"node-1"');
  });

  it('ends an existing resume connection when the lease disappears without a terminal stream event', async () => {
    vi.mocked(getChatGenerationStatuses)
      .mockResolvedValue(new Map([[chatId, ChatGenerateStatusEnum.done]]))
      .mockResolvedValueOnce(new Map([[chatId, ChatGenerateStatusEnum.generating]]));
    chatMocks.existsByScope.mockResolvedValue(true);
    chatMocks.markAsRead.mockResolvedValue(true);
    vi.mocked(getChatItems).mockResolvedValue({
      histories: [],
      total: 0,
      hasMorePrev: false,
      hasMoreNext: false
    } as any);
    const { blockingRedis } = setupRedisStreamMock({ historyItems: [], liveResponses: [null] });
    const { chunks, res } = await invokeStreamingHandler(
      { teamId, appId, chatId },
      { headers: { accept: 'text/event-stream' } }
    );
    expect(chunks.join('')).toContain(`event: ${StreamResumeCompletedEvent}`);
    expect(chunks.join('')).toContain('data: [DONE]');
    expect(blockingRedis.quit).toHaveBeenCalledOnce();
    expect(res.end).toHaveBeenCalledOnce();
  });

  it('ends the resume connection as idle when reading the lease fails', async () => {
    const actual = await vi.importActual<
      typeof import('@fastgpt/service/core/chat/generationLease')
    >('@fastgpt/service/core/chat/generationLease');
    vi.mocked(getChatGenerationLeaseState)
      .mockImplementation(actual.getChatGenerationLeaseState)
      .mockResolvedValueOnce({ status: ChatGenerateStatusEnum.generating });
    const read = vi
      .spyOn(ChatGenerationLeaseCache.prototype, 'getTokens')
      .mockRejectedValue(new Error('Redis lease read unavailable'));
    chatMocks.existsByScope.mockResolvedValue(true);
    chatMocks.markAsRead.mockResolvedValue(true);
    vi.mocked(getChatItems).mockResolvedValue({
      histories: [],
      total: 0,
      hasMorePrev: false,
      hasMoreNext: false
    } as any);
    const { blockingRedis } = setupRedisStreamMock({ historyItems: [], liveResponses: [null] });
    try {
      const { chunks, res } = await invokeStreamingHandler(
        { teamId, appId, chatId },
        { headers: { accept: 'text/event-stream' } }
      );
      expect(blockingRedis.call).toHaveBeenCalledOnce();
      expect(chunks.join('')).toContain(`event: ${StreamResumeCompletedEvent}`);
      expect(chunks.join('')).toContain('data: [DONE]');
      expect(res.end).toHaveBeenCalledOnce();
    } finally {
      read.mockRestore();
    }
  });

  it('should mark completed chat as read and skip stream recovery', async () => {
    chatMocks.existsByScope.mockResolvedValue(true);
    chatMocks.markAsRead.mockResolvedValue(true);
    vi.mocked(getChatItems).mockResolvedValue({
      histories: [
        {
          dataId: 'ai-response-1',
          obj: ChatRoleEnum.AI,
          value: [
            {
              text: {
                content: 'final answer'
              }
            }
          ],
          time: new Date('2026-04-07T12:00:00.000Z')
        }
      ],
      total: 1,
      hasMorePrev: false,
      hasMoreNext: false
    } as any);

    const redis = getRedisRuntime().getCommandConnection() as any;
    redis.call = vi.fn();

    const result = await Call(handler, {
      query: {
        teamId,
        appId,
        chatId
      }
    });

    expect(result).toEqual({
      code: 200,
      data: {
        hasBeenRead: true,
        chatGenerateStatus: ChatGenerateStatusEnum.done,
        records: {
          list: [
            {
              dataId: 'ai-response-1',
              id: 'ai-response-1',
              obj: ChatRoleEnum.AI,
              value: [
                {
                  text: {
                    content: 'final answer'
                  }
                }
              ],
              time: new Date('2026-04-07T12:00:00.000Z')
            }
          ],
          total: 1,
          hasMorePrev: false,
          hasMoreNext: false
        }
      },
      raw: undefined
    });

    expect(chatMocks.markAsRead).toHaveBeenCalledWith({
      ...appSource,
      chatId
    });
    expect(getChatItems).toHaveBeenCalledWith({
      ...appSource,
      chatId,
      field:
        'obj value adminFeedback userGoodFeedback userBadFeedback time hideInUI durationSeconds errorMsg customFeedbacks isFeedbackRead deleteTime',
      limit: 10,
      nodeResponseMode: 'preview'
    });
    expect(addPreviewUrlToChatItems).toHaveBeenCalled();
    expect(redis.call).not.toHaveBeenCalled();
  });

  it('should reject non-sse resume requests while the chat is still generating', async () => {
    vi.mocked(getChatGenerationStatuses).mockResolvedValue(
      new Map([[chatId, ChatGenerateStatusEnum.generating]])
    );
    chatMocks.existsByScope.mockResolvedValue(true);

    const redis = getRedisRuntime().getCommandConnection() as any;
    redis.call = vi.fn();
    redis.duplicate = vi.fn();

    const { statusCode, jsonPayload, chunks, headers, res } = await invokeStreamingHandler({
      teamId,
      appId,
      chatId
    });

    expect(statusCode).toBe(406);
    expect(jsonPayload).toMatchObject({
      code: 406,
      statusText: 'error',
      message:
        'This chat is still generating. Retry /api/core/chat/resume with Accept: text/event-stream.',
      data: null
    });
    expect(headers['Content-Type']).toBe('application/json');
    expect(chunks).toHaveLength(0);
    expect(res.write).not.toHaveBeenCalled();
    expect(redis.call).not.toHaveBeenCalled();
    expect(redis.duplicate).not.toHaveBeenCalled();
  });

  it('should push completed chat records through sse when the client requested event stream', async () => {
    chatMocks.existsByScope.mockResolvedValue(true);
    chatMocks.markAsRead.mockResolvedValue(true);
    vi.mocked(getChatItems).mockResolvedValue({
      histories: [
        {
          dataId: 'ai-response-2',
          obj: ChatRoleEnum.AI,
          value: [
            {
              text: {
                content: 'final answer from db'
              }
            }
          ],
          time: new Date('2026-04-07T12:01:00.000Z')
        }
      ],
      total: 1,
      hasMorePrev: false,
      hasMoreNext: false
    } as any);

    const { result, headers, chunks, res } = await invokeStreamingHandler(
      {
        teamId,
        appId,
        chatId
      },
      {
        headers: {
          accept: 'text/event-stream'
        }
      }
    );

    expect(result).toEqual({
      code: 200,
      data: undefined
    });
    expect(headers['Content-Type']).toBe('text/event-stream; charset=utf-8');
    expect(chunks).toHaveLength(2);
    expect(chunks[0]).toMatch(
      new RegExp(`^event: ${StreamResumeCompletedEvent}\\ndata: .+\\n\\n$`)
    );
    expect(chunks[1]).toBe('event: done\ndata: [DONE]\n\n');

    const payload: unknown = JSON.parse(chunks[0].replace(/^event: [^\n]+\ndata: /, '').trim());
    expect(payload).toEqual({
      hasBeenRead: true,
      chatGenerateStatus: ChatGenerateStatusEnum.done,
      records: {
        list: [
          {
            dataId: 'ai-response-2',
            id: 'ai-response-2',
            obj: ChatRoleEnum.AI,
            value: [
              {
                text: {
                  content: 'final answer from db'
                }
              }
            ],
            time: '2026-04-07T12:01:00.000Z'
          }
        ],
        total: 1,
        hasMorePrev: false,
        hasMoreNext: false
      }
    });
    expect(res.end).toHaveBeenCalledTimes(1);
  });

  it('should emit a resume unavailable event and later push completed chat records', async () => {
    vi.mocked(getChatGenerationStatuses).mockResolvedValue(
      new Map([[chatId, ChatGenerateStatusEnum.generating]])
    );
    vi.useFakeTimers();
    try {
      const chatStates = [
        {
          hasBeenRead: false,
          chatGenerateStatus: ChatGenerateStatusEnum.generating
        },
        {
          hasBeenRead: false,
          chatGenerateStatus: ChatGenerateStatusEnum.generating
        },
        {
          hasBeenRead: false,
          chatGenerateStatus: ChatGenerateStatusEnum.done
        },
        {
          hasBeenRead: false,
          chatGenerateStatus: ChatGenerateStatusEnum.done
        }
      ];

      const leaseStates = chatStates.map((chat) => chat.chatGenerateStatus);
      vi.mocked(getChatGenerationStatuses).mockImplementation(
        async () => new Map([[chatId, leaseStates.shift() ?? ChatGenerateStatusEnum.done]])
      );
      chatMocks.existsByScope.mockImplementation(async () => Boolean(chatStates.shift()));
      chatMocks.markAsRead.mockResolvedValue(true);
      vi.mocked(getChatItems).mockResolvedValue({
        histories: [
          {
            dataId: 'ai-response-pressure',
            obj: ChatRoleEnum.AI,
            value: [
              {
                text: {
                  content: 'final answer after pressure recovered'
                }
              }
            ],
            time: new Date('2026-04-07T12:02:00.000Z')
          }
        ],
        total: 1,
        hasMorePrev: false,
        hasMoreNext: false
      } as any);

      const redis = getRedisRuntime().getCommandConnection() as any;
      await legacyStreamResumeCache.setUnavailable(
        { teamId, ...appSource, chatId },
        { reason: StreamResumeUnavailableReasonEnum.memoryPressure }
      );

      redis.call = vi.fn();
      redis.duplicate = vi.fn();

      const responsePromise = invokeStreamingHandler(
        {
          teamId,
          appId,
          chatId
        },
        {
          headers: {
            accept: 'text/event-stream'
          }
        }
      );

      await vi.runAllTimersAsync();

      const { chunks, res } = await responsePromise;

      expect(chunks).toHaveLength(5);
      expect(chunks[0]).toBe(
        `event: ${StreamResumePhaseEvent}\ndata: ${StreamResumePhaseEnum.catchup}\n\n`
      );
      expect(chunks[1]).toBe(
        `event: ${StreamResumeUnavailableEvent}\ndata: ${JSON.stringify({
          reason: StreamResumeUnavailableReasonEnum.memoryPressure
        })}\n\n`
      );
      expect(chunks[2]).toBe(': ping\n\n');
      expect(chunks[3]).toMatch(
        new RegExp(`^event: ${StreamResumeCompletedEvent}\\ndata: .+\\n\\n$`)
      );
      expect(chunks[4]).toBe('event: done\ndata: [DONE]\n\n');

      const payload: unknown = JSON.parse(chunks[3].replace(/^event: [^\n]+\ndata: /, '').trim());
      expect(payload).toEqual({
        hasBeenRead: true,
        chatGenerateStatus: ChatGenerateStatusEnum.done,
        records: {
          list: [
            {
              dataId: 'ai-response-pressure',
              id: 'ai-response-pressure',
              obj: ChatRoleEnum.AI,
              value: [
                {
                  text: {
                    content: 'final answer after pressure recovered'
                  }
                }
              ],
              time: '2026-04-07T12:02:00.000Z'
            }
          ],
          total: 1,
          hasMorePrev: false,
          hasMoreNext: false
        }
      });
      expect(chatMocks.markAsRead).toHaveBeenCalledWith({
        ...appSource,
        chatId
      });
      expect(redis.call).not.toHaveBeenCalled();
      expect(redis.duplicate).not.toHaveBeenCalled();
      expect(res.end).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('should stop waiting after the resume ttl while keeping the sse connection alive', async () => {
    vi.mocked(getChatGenerationStatuses).mockResolvedValue(
      new Map([[chatId, ChatGenerateStatusEnum.generating]])
    );
    vi.useFakeTimers();
    try {
      chatMocks.existsByScope.mockResolvedValue(true);

      const redis = getRedisRuntime().getCommandConnection() as any;
      await legacyStreamResumeCache.setUnavailable(
        { teamId, ...appSource, chatId },
        { reason: StreamResumeUnavailableReasonEnum.memoryPressure }
      );

      redis.call = vi.fn();
      redis.duplicate = vi.fn();

      const responsePromise = invokeStreamingHandler(
        {
          teamId,
          appId,
          chatId
        },
        {
          headers: {
            accept: 'text/event-stream'
          }
        }
      );

      await vi.advanceTimersByTimeAsync(getStreamResumeTtlSeconds() * 1000 + 1);

      const { chunks, res } = await responsePromise;

      expect(chunks[0]).toBe(
        `event: ${StreamResumePhaseEvent}\ndata: ${StreamResumePhaseEnum.catchup}\n\n`
      );
      expect(chunks[1]).toBe(
        `event: ${StreamResumeUnavailableEvent}\ndata: ${JSON.stringify({
          reason: StreamResumeUnavailableReasonEnum.memoryPressure
        })}\n\n`
      );
      expect(chunks.some((chunk) => chunk === ': ping\n\n')).toBe(true);
      expect(
        chunks.some((chunk) => chunk.startsWith(`event: ${StreamResumeCompletedEvent}\n`))
      ).toBe(false);
      expect(chunks[chunks.length - 1]).toBe('event: done\ndata: [DONE]\n\n');
      expect(chatMocks.markAsRead).not.toHaveBeenCalled();
      expect(getChatItems).not.toHaveBeenCalled();
      expect(redis.call).not.toHaveBeenCalled();
      expect(redis.duplicate).not.toHaveBeenCalled();
      expect(res.end).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('should forward share-only auth params to authChatTargetCrud when resuming a shared chat', async () => {
    chatMocks.existsByScope.mockResolvedValue(true);
    chatMocks.markAsRead.mockResolvedValue(true);
    vi.mocked(getChatItems).mockResolvedValue({
      histories: [],
      total: 0,
      hasMorePrev: false,
      hasMoreNext: false
    } as any);

    await Call(handler, {
      query: {
        chatId,
        outLinkAuthData: JSON.stringify({
          shareId: 'share-test',
          outLinkUid: 'outlink-user'
        })
      }
    });

    expect(authChatTargetCrud).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: undefined,
        chatId,
        outLinkAuthData: {
          shareId: 'share-test',
          outLinkUid: 'outlink-user'
        },
        authToken: true
      })
    );
  });

  it('sanitizes completed shared chat errors while keeping full errorText for authorized callers', async () => {
    const buildHistories = () => [
      {
        dataId: 'nested',
        obj: ChatRoleEnum.AI,
        value: [],
        responseData: [
          {
            id: 'run-app-err',
            nodeId: 'run-app-node',
            moduleName: '子应用',
            moduleType: FlowNodeTypeEnum.runApp,
            errorText: '500\n{"secret":"resume-leak"}'
          }
        ]
      },
      {
        dataId: 'internal',
        obj: ChatRoleEnum.AI,
        value: [],
        responseData: [
          {
            id: 'http-err',
            nodeId: 'http-node',
            moduleName: 'HTTP 请求',
            moduleType: FlowNodeTypeEnum.httpRequest468,
            errorText: '500\n{"secret":"http-leak"}'
          }
        ]
      }
    ];
    chatMocks.existsByScope.mockResolvedValue(true);
    chatMocks.markAsRead.mockResolvedValue(true);
    vi.mocked(getChatItems).mockImplementation(
      async () =>
        ({ histories: buildHistories(), total: 2, hasMorePrev: false, hasMoreNext: false }) as any
    );
    vi.mocked(addPreviewUrlToChatItems).mockImplementation(
      async ({ histories }) => histories as any
    );

    vi.mocked(authChatTargetCrud).mockResolvedValueOnce({
      teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      authType: AuthUserTypeEnum.outLink,
      showCite: false,
      canWrite: false
    } as any);
    const shareRes = await Call(handler, {
      query: {
        chatId,
        outLinkAuthData: JSON.stringify({ shareId: 'share-test', outLinkUid: 'outlink-user' })
      }
    });
    expect(shareRes.code).toBe(200);
    expect((shareRes.data as any).records.list.map((i: any) => i.errorText)).toEqual([
      { moduleName: '子应用', errorText: 'common:core.chat.error.Chat error' },
      undefined
    ]);
    expect(JSON.stringify(shareRes.data)).not.toContain('resume-leak');
    expect(JSON.stringify(shareRes.data)).not.toContain('http-leak');

    vi.mocked(authChatTargetCrud).mockResolvedValueOnce({
      teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      authType: AuthUserTypeEnum.token,
      showCite: true,
      canWrite: true
    } as any);
    const authRes = await Call(handler, { query: { appId, chatId } });
    expect((authRes.data as any).records.list[0]?.errorText?.errorText).toContain('resume-leak');
  });

  it('should preserve full workflowTool responseData and workflowTool preview urls for completed outLink plugin chats', async () => {
    vi.mocked(authChatTargetCrud).mockResolvedValue({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      teamId,
      tmbId: 'tmb-test',
      uid: 'outlink-uid',
      authType: AuthUserTypeEnum.outLink,
      showCite: false,
      canWrite: false
    } as any);
    chatMocks.findTypeById.mockResolvedValue(AppTypeEnum.workflowTool);
    chatMocks.existsByScope.mockResolvedValue(true);
    chatMocks.markAsRead.mockResolvedValue(true);
    vi.mocked(getChatItems).mockResolvedValue({
      histories: [
        {
          dataId: 'ai-plugin-1',
          obj: ChatRoleEnum.AI,
          value: [{ text: { content: 'done' } }],
          responseData: [
            {
              id: 'plugin-out',
              nodeId: 'plugin-out',
              moduleName: 'Plugin Output',
              moduleType: FlowNodeTypeEnum.pluginOutput,
              pluginOutput: { answer: 'ok' }
            }
          ]
        }
      ],
      total: 1,
      hasMorePrev: false,
      hasMoreNext: false
    } as any);

    const res = await Call(handler, {
      query: {
        outLinkAuthData: JSON.stringify({ shareId: 'share-1', outLinkUid: 'outlink-uid' }),
        chatId
      }
    });

    expect(getChatItems).toHaveBeenCalledWith(
      expect.objectContaining({
        nodeResponseMode: 'full'
      })
    );
    expect(addPreviewUrlToChatItems).toHaveBeenCalledWith({
      histories: expect.any(Array),
      type: 'workflowTool'
    });
    expect((res.data as any).records.list[0]?.responseData).toEqual([
      expect.objectContaining({
        moduleType: FlowNodeTypeEnum.pluginOutput,
        pluginOutput: { answer: 'ok' }
      })
    ]);
  });

  describe('round-fenced lease and terminal frame recovery', () => {
    const activeLeases = new Set<() => Promise<void>>();
    let restoreRedisEval: (() => void) | undefined;

    afterEach(async () => {
      restoreRedisEval?.();
      restoreRedisEval = undefined;
      for (const release of [...activeLeases]) {
        activeLeases.delete(release);
        await release();
      }
      vi.useRealTimers();
    });

    const setupRealLeaseContext = async ({
      fakeTimers = true,
      wireXrange = true
    }: {
      fakeTimers?: boolean;
      wireXrange?: boolean;
    } = {}) => {
      if (fakeTimers) vi.useFakeTimers();

      const actualLease = await vi.importActual<
        typeof import('@fastgpt/service/core/chat/generationLease')
      >('@fastgpt/service/core/chat/generationLease');
      vi.mocked(getChatGenerationLeaseState).mockImplementation(
        actualLease.getChatGenerationLeaseState
      );
      chatMocks.existsByScope.mockResolvedValue(true);

      const redis = getRedisRuntime().getCommandConnection() as any;
      const blockingRedis = {
        on: vi.fn().mockReturnThis(),
        call: vi.fn(async (): Promise<unknown> => null),
        quit: vi.fn().mockResolvedValue('OK'),
        disconnect: vi.fn()
      };
      redis.duplicate = vi.fn(() => blockingRedis);
      redis.call = wireXrange
        ? vi.fn(async (command: string, key: string, start: string, end: string) => {
            if (command !== 'XRANGE') throw new Error(`Unexpected redis command: ${command}`);
            const entries = redis._storage.getStreamEntries(key) as StreamEntry[];
            if (start === '-') return entries;
            if (start === end) return entries.filter(([id]) => id === start);
            if (start.startsWith('(')) {
              const idx = entries.findIndex(([id]) => id === start.slice(1));
              return entries.slice(idx + 1);
            }
            return entries;
          })
        : vi.fn();

      const legacyLeaseCache = new ChatGenerationLeaseCache();
      // 模拟滚动升级期间旧 Pod 写入的不含 runId 租约，覆盖传统 StreamResumeCache 镜像防串轮契约。
      const startRound = async (responseChatItemId: string, leaseToken: string) => {
        const leaseValue = JSON.stringify({
          token: leaseToken,
          recovery: { responseChatItemId }
        });
        const acquisition = await legacyLeaseCache.tryAcquire({
          params: { ...appSource, chatId },
          token: leaseValue,
          ttlMs: actualLease.CHAT_GENERATION_LEASE_TTL_MS
        });
        if (!acquisition.acquired) {
          const parsed: unknown = JSON.parse(acquisition.occupiedValue ?? '{}');
          const recovery =
            typeof parsed === 'object' &&
            parsed !== null &&
            'recovery' in parsed &&
            typeof parsed.recovery === 'object' &&
            parsed.recovery !== null
              ? (parsed.recovery as { responseChatItemId?: string; reusePreviousAi?: true })
              : undefined;
          throw new ChatGeneratingConflictError(recovery ?? {});
        }
        const trackedRelease = async () => {
          if (!activeLeases.has(trackedRelease)) return;
          activeLeases.delete(trackedRelease);
          await legacyLeaseCache.release({
            params: { ...appSource, chatId },
            token: leaseValue
          });
        };
        activeLeases.add(trackedRelease);
        return trackedRelease;
      };

      const seedMirror = async (
        ownerToken: string,
        frames: string[],
        options?: { shrink?: boolean }
      ) => {
        const mirror = legacyStreamResumeCache.createMirror(
          { teamId, ...appSource, chatId },
          { ownerToken }
        );
        expect(await mirror.ready).toBe(true);
        for (const frame of frames) {
          await mirror.enqueueRaw(frame);
        }
        await mirror.flush();
        if (options?.shrink) {
          await mirror.shrinkTTLAfterComplete();
        }
        return mirror;
      };

      const mockPersistedAi = (dataId: string, content: string) => {
        chatMocks.markAsRead.mockResolvedValue(true);
        vi.mocked(getChatItems).mockResolvedValue({
          histories: [
            {
              dataId,
              obj: ChatRoleEnum.AI,
              value: [{ text: { content } }],
              time: new Date('2026-04-07T12:05:00.000Z')
            }
          ],
          total: 1,
          hasMorePrev: false,
          hasMoreNext: false
        } as any);
      };

      return { actualLease, redis, blockingRedis, startRound, seedMirror, mockPersistedAi };
    };

    it.each([
      {
        name: 'previous round finished mirror cache',
        seedStale: async ({ seedMirror }: Awaited<ReturnType<typeof setupRealLeaseContext>>) => {
          await seedMirror(
            'round-1-token',
            ['event: answer\ndata: {"text":"round-1-stale"}\n\n', 'event: done\ndata: [DONE]\n\n'],
            { shrink: true }
          );
        }
      },
      {
        name: 'tokenless legacy active cache',
        seedStale: async ({ redis }: Awaited<ReturnType<typeof setupRealLeaseContext>>) => {
          const keys = getStreamResumeRedisKeys({ teamId, ...appSource, chatId });
          await redis.set(
            `${FASTGPT_REDIS_PREFIX}${keys.keyOfActive}`,
            JSON.stringify({ updatedAt: Date.now() }),
            'PX',
            30_000
          );
        }
      }
    ])(
      'waits for current round mirror instead of replaying $name while round 2 holds the lease',
      async ({ seedStale }) => {
        const ctx = await setupRealLeaseContext();
        await seedStale(ctx);
        const releaseRound2 = await ctx.startRound('round-2-ai', 'round-2-token');

        const resumePromise = invokeStreamingHandler(
          { teamId, appId, chatId },
          { headers: { accept: 'text/event-stream' } }
        );

        await vi.advanceTimersByTimeAsync(150);
        expect(ctx.redis.call).not.toHaveBeenCalled();

        await ctx.seedMirror('round-2-token', [
          'event: answer\ndata: {"text":"round-2-fresh"}\n\n',
          'event: done\ndata: [DONE]\n\n'
        ]);

        await vi.advanceTimersByTimeAsync(150);
        await releaseRound2();
        await vi.advanceTimersByTimeAsync(150);

        const { chunks, res } = await resumePromise;
        const body = chunks.join('');
        expect(body).toContain('round-2-fresh');
        expect(body).toContain('data: [DONE]');
        expect(body).not.toContain('round-1-stale');
        expect(res.end).toHaveBeenCalledOnce();
      }
    );

    it('does not replay stale round 1 cache when round 2 mirror init fails, and pushes persisted round 2 result once lease ends', async () => {
      const { redis, startRound, seedMirror, mockPersistedAi } = await setupRealLeaseContext({
        wireXrange: false
      });
      mockPersistedAi('round-2-ai', 'round-2-persisted');
      redis.info = vi.fn().mockResolvedValue('used_memory:10\r\nmaxmemory:100\r\n');
      const origEval = redis.eval.getMockImplementation();
      restoreRedisEval = () => redis.eval.mockImplementation(origEval);

      await seedMirror(
        'round-1-token',
        ['event: answer\ndata: {"text":"round-1-stale"}\n\n', 'event: done\ndata: [DONE]\n\n'],
        { shrink: true }
      );
      const releaseRound2 = await startRound('round-2-ai', 'round-2-token');

      redis.eval.mockRejectedValueOnce(new Error('redis init failed'));
      const evalCallsBeforeInit = redis.eval.mock.calls.length;
      const mirror2 = legacyStreamResumeCache.createMirror(
        { teamId, ...appSource, chatId },
        { ownerToken: 'round-2-token' }
      );
      expect(await mirror2.ready).toBe(false);
      expect(redis.eval.mock.calls.length).toBe(evalCallsBeforeInit + 1);

      const resumePromise = invokeStreamingHandler(
        { teamId, appId, chatId },
        { headers: { accept: 'text/event-stream' } }
      );
      await vi.advanceTimersByTimeAsync(150);
      expect(redis.call).not.toHaveBeenCalled();

      await releaseRound2();
      await vi.advanceTimersByTimeAsync(150);

      const { chunks, res } = await resumePromise;
      const body = chunks.join('');
      expect(body).toContain(`event: ${StreamResumeCompletedEvent}`);
      expect(body).toContain('round-2-persisted');
      expect(body).toContain('data: [DONE]');
      expect(body).not.toContain('round-1-stale');
      expect(redis.call).not.toHaveBeenCalled();
      expect(res.end).toHaveBeenCalledOnce();
    });

    it('stops forwarding and falls back to persisted history when live XREAD receives frames from a replacement round', async () => {
      const ctx = await setupRealLeaseContext({ fakeTimers: false });
      ctx.mockPersistedAi('round-A-ai', 'round-A-persisted');
      const releaseA = await ctx.startRound('round-A-ai', 'round-A-token');
      await ctx.seedMirror('round-A-token', ['event: answer\ndata: {"text":"round-A-part1"}\n\n']);
      ctx.blockingRedis.call.mockImplementation(async () => {
        await releaseA();
        await ctx.startRound('round-B-ai', 'round-B-token');
        return [
          [
            rawKeyOfStream,
            [
              [
                '2-0',
                [
                  'raw',
                  'event: answer\ndata: {"text":"round-B-leaked"}\n\n',
                  'token',
                  'round-B-token'
                ]
              ],
              ['3-0', ['raw', 'event: done\ndata: [DONE]\n\n', 'token', 'round-B-token']]
            ] satisfies StreamEntry[]
          ]
        ];
      });

      const { chunks, res } = await invokeStreamingHandler(
        { teamId, appId, chatId },
        { headers: { accept: 'text/event-stream' } }
      );

      const body = chunks.join('');
      expect(body).toContain('round-A-part1');
      expect(body).not.toContain('round-B-leaked');
      expect(body).toContain(`event: ${StreamResumeCompletedEvent}`);
      expect(body).toContain('round-A-persisted');
      expect(body).toContain('data: [DONE]');
      expect(res.end).toHaveBeenCalledOnce();
    });

    it('completes instead of retargeting to round B when lease changes while waiting for round A mirror', async () => {
      const { redis, startRound, seedMirror, mockPersistedAi } = await setupRealLeaseContext({
        wireXrange: false
      });
      mockPersistedAi('round-A-ai', 'round-A-final');
      const releaseA = await startRound('round-A-ai', 'round-A-token');

      const resumePromise = invokeStreamingHandler(
        { teamId, appId, chatId },
        { headers: { accept: 'text/event-stream' } }
      );
      await vi.advanceTimersByTimeAsync(50);

      await releaseA();
      await startRound('round-B-ai', 'round-B-token');
      await seedMirror('round-B-token', [
        'event: answer\ndata: {"text":"round-B-should-not-replay"}\n\n'
      ]);

      await vi.advanceTimersByTimeAsync(150);
      const { chunks, res } = await resumePromise;

      const body = chunks.join('');
      expect(body).toContain(`event: ${StreamResumeCompletedEvent}`);
      expect(body).toContain('round-A-final');
      expect(body).not.toContain('round-B-should-not-replay');
      expect(redis.call).not.toHaveBeenCalled();
      expect(res.end).toHaveBeenCalledOnce();
    });

    it('waits until the initial generation lease is released before ending the resume response after a live terminal DONE frame', async () => {
      const ctx = await setupRealLeaseContext();
      const releaseA = await ctx.startRound('round-A-ai', 'round-A-token');
      const mirrorA = await ctx.seedMirror('round-A-token', [
        'event: answer\ndata: {"text":"round-A-chunk"}\n\n'
      ]);
      ctx.blockingRedis.call.mockImplementation(async () => {
        await mirrorA.enqueueRaw('event: done\ndata: [DONE]\n\n');
        await mirrorA.flush();
        const allEntries = ctx.redis._storage.getStreamEntries(rawKeyOfStream) as StreamEntry[];
        return [[rawKeyOfStream, [allEntries[allEntries.length - 1]]]];
      });

      let resumeSettled = false;
      const resumePromise = invokeStreamingHandler(
        { teamId, appId, chatId },
        { headers: { accept: 'text/event-stream' } }
      ).then((result) => {
        resumeSettled = true;
        return result;
      });

      await vi.advanceTimersByTimeAsync(150);
      expect(resumeSettled).toBe(false);
      await expect(ctx.startRound('round-B-ai', 'round-B-token')).rejects.toMatchObject({
        data: { responseChatItemId: 'round-A-ai' }
      });

      await releaseA();
      await vi.advanceTimersByTimeAsync(150);
      const { chunks, res } = await resumePromise;

      const body = chunks.join('');
      expect(resumeSettled).toBe(true);
      expect(body).toContain('round-A-chunk');
      expect(body).toContain('data: [DONE]');
      expect(body).not.toContain(`event: ${StreamResumeCompletedEvent}`);
      expect(res.end).toHaveBeenCalledOnce();

      await ctx.startRound('round-B-ai', 'round-B-token');
    });

    it.each([
      {
        name: 'literal "data: [DONE]" inside answer payload continues replaying until real DONE frame',
        token: 'round-literal-done-token',
        frames: [
          `event: fastAnswer\ndata: ${JSON.stringify({
            choices: [{ delta: { content: 'SSE 协议结束标记示例：data: [DONE]' } }]
          })}\n\n`,
          `event: answer\ndata: ${JSON.stringify({
            choices: [{ delta: { content: '后续节点的真实回答' } }]
          })}\n\n`,
          'event: answer\ndata: [DONE]\n\n'
        ],
        expectedSubstrings: [
          'SSE 协议结束标记示例：data: [DONE]',
          '后续节点的真实回答',
          'event: answer\ndata: [DONE]\n\n'
        ]
      },
      {
        name: 'raw "event: error" SSE frame terminates catchup without blocking XREAD',
        token: 'round-raw-error-token',
        frames: [
          `event: error\ndata: ${JSON.stringify({ code: 500, message: 'upstream failed' })}\n\n`
        ],
        expectedSubstrings: ['event: error\ndata: {"code":500,"message":"upstream failed"}\n\n']
      }
    ])(
      'handles terminal SSE frames accurately: $name',
      async ({ token, frames, expectedSubstrings }) => {
        const { redis, blockingRedis, startRound, seedMirror } = await setupRealLeaseContext();
        const release = await startRound(`${token}-ai`, token);
        await seedMirror(token, frames);

        const resumePromise = invokeStreamingHandler(
          { teamId, appId, chatId },
          { headers: { accept: 'text/event-stream' } }
        );
        await vi.advanceTimersByTimeAsync(100);
        await release();
        await vi.advanceTimersByTimeAsync(100);

        const { chunks, res } = await resumePromise;
        const body = chunks.join('');
        for (const expected of expectedSubstrings) {
          expect(body).toContain(expected);
        }
        expect(blockingRedis.call).not.toHaveBeenCalled();
        expect(redis.duplicate).not.toHaveBeenCalled();
        expect(res.end).toHaveBeenCalledOnce();
      }
    );
  });
});

describe('stream resume via WorkflowStreamMux (runId lease)', () => {
  const createMuxAuthResult = (
    overrides: Partial<Awaited<ReturnType<typeof authChatTargetCrud>>> = {}
  ): Awaited<ReturnType<typeof authChatTargetCrud>> => ({
    sourceType: ChatSourceTypeEnum.app,
    sourceId: appId,
    teamId,
    tmbId: '507f1f77bcf86cd799439013',
    uid: '507f1f77bcf86cd799439013',
    isRoot: false,
    canWrite: true,
    authType: AuthUserTypeEnum.token,
    ...chatSourceResponseOptions[ChatSourceTypeEnum.app],
    ...overrides
  });

  const startMuxResume = (
    authOverrides: Partial<Awaited<ReturnType<typeof authChatTargetCrud>>> = {}
  ) => {
    vi.mocked(authChatTargetCrud).mockResolvedValueOnce(createMuxAuthResult(authOverrides));
    const liveReady = Promise.withResolvers<void>();
    const liveMarker = `event: ${StreamResumePhaseEvent}\ndata: ${StreamResumePhaseEnum.live}`;
    const promise = invokeStreamingHandler(
      { teamId, appId, chatId },
      {
        headers: { accept: 'text/event-stream' },
        onWrite: (chunk) => {
          if (chunk.includes(liveMarker)) {
            liveReady.resolve();
          }
        }
      }
    );
    return { promise, liveReady: liveReady.promise };
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    await resetWorkflowStreamMuxForTest();
    const redis = getRedisRuntime().getCommandConnection();
    redis.call = originalMockRedisCall;
    redis.duplicate = originalMockRedisDuplicate;
    await redis.flushdb();
    chatMocks.overrides.existsByScope = chatMocks.existsByScope;
    chatMocks.overrides.markAsRead = chatMocks.markAsRead;
    delete chatMocks.overrides.findGenerationStateBySourceChatId;
    chatMocks.existsByScope.mockResolvedValue(true);
    chatMocks.markAsRead.mockResolvedValue(true);
    vi.mocked(getChatItemResponseData).mockResolvedValue([]);
    vi.mocked(authChatTargetCrud).mockResolvedValue(createMuxAuthResult());
  });

  afterEach(async () => {
    await resetWorkflowStreamMuxForTest();
  });

  it('replays history then streams live events via WorkflowStreamMux without DEL, supporting concurrent tabs and dynamic moderation stripping', async () => {
    const runId = 'run-mux-1';
    const epoch = 1;
    const writer = new WorkflowStreamWriter({ runId, epoch, batchIntervalMs: 0 });

    let leaseActive = true;
    vi.mocked(getChatGenerationLeaseState).mockImplementation(async () =>
      leaseActive
        ? { status: ChatGenerateStatusEnum.generating, token: 'worker-token-2', runId, epoch }
        : { status: ChatGenerateStatusEnum.done }
    );

    await writer.emitStarted();
    writer.writeSse({
      event: 'flowNodeResponse',
      data: JSON.stringify({
        nodeId: 'n1',
        moduleName: 'LLM',
        moderationRecords: [{ stage: 'output', verdict: 'block' }]
      }),
      immediate: true
    });
    await writer.flush();

    const adminTab = startMuxResume({ canWrite: true });
    const guestTab = startMuxResume({ canWrite: false });

    // 确定性等待两路均完成 SUBSCRIBE + XRANGE 追平并切入 live 阶段，不依赖固定 setTimeout
    await Promise.all([adminTab.liveReady, guestTab.liveReady]);

    writer.writeSse({ event: 'answer', data: '{"delta":"live"}', immediate: true });
    await writer.flush();
    leaseActive = false;
    await writer.finish({ status: 'completed', doneEvent: 'answer' });

    const [adminRes, guestRes] = await Promise.all([adminTab.promise, guestTab.promise]);
    const adminBody = adminRes.chunks.join('');
    const guestBody = guestRes.chunks.join('');

    expect(adminBody).toContain(
      `event: ${StreamResumePhaseEvent}\ndata: ${StreamResumePhaseEnum.catchup}`
    );
    expect(adminBody).toContain(
      `event: ${StreamResumePhaseEvent}\ndata: ${StreamResumePhaseEnum.live}`
    );
    expect(adminBody).toContain('"moderationRecords"');
    expect(adminBody).toContain('{"delta":"live"}');
    expect(adminBody).toContain('data: [DONE]');

    // 无写权限订阅者动态剥离 moderationRecords，且不删流、不影响管理员标签页
    expect(guestBody).not.toContain('"moderationRecords"');
    expect(guestBody).toContain('{"delta":"live"}');
    expect(guestBody).toContain('data: [DONE]');

    // 读者永不 DEL Stream key（仍留存至 30s TTL 自然过期）
    const redis = getRedisRuntime().getCommandConnection();
    expect(await redis.exists(`${FASTGPT_REDIS_PREFIX}wf:stream:${runId}:${epoch}`)).toBe(1);
    expect(
      await redis.ttl(`${FASTGPT_REDIS_PREFIX}wf:stream:${runId}:${epoch}`)
    ).toBeLessThanOrEqual(30);
  });

  it('does not treat Worker CAS lease ownerId/token transition as roundChanged when runId remains identical', async () => {
    const runId = 'run-cas-rotate';
    const epoch = 1;
    const writer = new WorkflowStreamWriter({ runId, epoch, batchIntervalMs: 0 });

    let token = 'http-token-1';
    let generating = true;
    vi.mocked(getChatGenerationLeaseState).mockImplementation(async () =>
      generating
        ? { status: ChatGenerateStatusEnum.generating, token, runId, epoch }
        : { status: ChatGenerateStatusEnum.done }
    );

    await writer.emitStarted();

    const resume = startMuxResume();
    await resume.liveReady;

    // Worker CAS 接管租约后继续流式推送并释放租约
    token = 'worker-token-2';
    writer.writeSse({ event: 'answer', data: '{"delta":"after-takeover"}', immediate: true });
    await writer.flush();
    generating = false;
    await writer.finish({ status: 'completed', doneEvent: 'answer' });

    const { chunks, res } = await resume.promise;
    const body = chunks.join('');
    expect(body).toContain('{"delta":"after-takeover"}');
    expect(body).toContain('data: [DONE]');
    expect(body).not.toContain(`event: ${StreamResumeCompletedEvent}`);
    expect(res.end).toHaveBeenCalledOnce();
  });

  it('backfills DB flowResponses on terminal frame with subscriber permission filtering', async () => {
    const runId = 'run-backfill-flow';
    const epoch = 1;
    const writer = new WorkflowStreamWriter({ runId, epoch, batchIntervalMs: 0 });

    let generating = true;
    vi.mocked(getChatGenerationLeaseState).mockImplementation(async () =>
      generating
        ? { status: ChatGenerateStatusEnum.generating, token: 'tok-backfill', runId, epoch }
        : { status: ChatGenerateStatusEnum.done }
    );
    vi.mocked(getChatItemResponseData).mockResolvedValueOnce([
      {
        id: 'node-1',
        nodeId: 'n1',
        moduleName: 'LLM',
        moduleType: FlowNodeTypeEnum.chatNode,
        moderationRecords: [{ stage: 'output', verdict: 'block' }]
      } as Awaited<ReturnType<typeof getChatItemResponseData>>[number]
    ]);

    await writer.emitStarted();
    const resume = startMuxResume({ canWrite: false, showCite: true });
    await resume.liveReady;

    generating = false;
    await writer.finish({
      status: 'completed',
      doneEvent: 'answer',
      shouldBackfillFlowResponses: true,
      responseChatItemId: 'resp-backfill-1'
    });

    const { chunks } = await resume.promise;
    const body = chunks.join('');
    expect(getChatItemResponseData).toHaveBeenCalledWith({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId,
      chatItemDataId: 'resp-backfill-1'
    });
    expect(body).toContain('event: flowResponses\n');
    expect(body).not.toContain('moderationRecords');
    expect(body.indexOf('event: flowResponses')).toBeLessThan(body.indexOf('data: [DONE]'));
  });

  it('sanitizes terminal error frames through sseErrRes instead of leaking raw error text', async () => {
    const runId = 'run-sanitized-err';
    const epoch = 1;
    const writer = new WorkflowStreamWriter({ runId, epoch, batchIntervalMs: 0 });

    let generating = true;
    vi.mocked(getChatGenerationLeaseState).mockImplementation(async () =>
      generating
        ? { status: ChatGenerateStatusEnum.generating, token: 'tok-err', runId, epoch }
        : { status: ChatGenerateStatusEnum.done }
    );

    await writer.emitStarted();
    const resume = startMuxResume();
    await resume.liveReady;

    generating = false;
    await writer.finish({
      status: 'error',
      error: {
        code: 400,
        httpStatus: 400,
        statusText: 'error',
        message: 'Invalid model API key',
        isUserError: true
      }
    });

    await resume.promise;
    expect(sseErrRes).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        code: 400,
        httpStatus: 400,
        message: 'Invalid model API key'
      })
    );
  });

  it('waits for lease release and emits StreamResumeCompletedEvent for non-streaming runs and unavailable markers', async () => {
    // 1. streamResumeEnabled === false (non-streaming request)
    let pollCount = 0;
    vi.mocked(getChatGenerationLeaseState).mockImplementation(async () => {
      pollCount += 1;
      return pollCount === 1
        ? {
            status: ChatGenerateStatusEnum.generating,
            token: 'tok-nonstream',
            streamResumeEnabled: false
          }
        : { status: ChatGenerateStatusEnum.done };
    });
    vi.mocked(getChatItems).mockResolvedValue({
      histories: [
        {
          dataId: 'ai-nonstream',
          obj: ChatRoleEnum.AI,
          value: [{ text: { content: 'non-stream-answer' } }],
          time: new Date('2026-04-07T12:05:00.000Z')
        }
      ],
      total: 1,
      hasMorePrev: false,
      hasMoreNext: false
    } as Awaited<ReturnType<typeof getChatItems>>);

    const nonStreamRes = await invokeStreamingHandler(
      { teamId, appId, chatId },
      { headers: { accept: 'text/event-stream' } }
    );
    const nonStreamBody = nonStreamRes.chunks.join('');
    expect(nonStreamBody).toContain(`event: ${StreamResumeCompletedEvent}`);
    expect(nonStreamBody).toContain('non-stream-answer');
    expect(nonStreamBody).toContain('data: [DONE]');

    // 2. auxiliary generation marked unavailable (memoryPressure) while lease has runId
    await legacyStreamResumeCache.setUnavailable(
      { teamId, ...appSource, chatId },
      { reason: StreamResumeUnavailableReasonEnum.memoryPressure, token: 'tok-mem' }
    );
    let memPollCount = 0;
    vi.mocked(getChatGenerationLeaseState).mockImplementation(async () => {
      memPollCount += 1;
      return memPollCount === 1
        ? {
            status: ChatGenerateStatusEnum.generating,
            token: 'tok-mem',
            runId: 'run-mem-pressure',
            epoch: 1
          }
        : { status: ChatGenerateStatusEnum.done };
    });

    const memRes = await invokeStreamingHandler(
      { teamId, appId, chatId },
      { headers: { accept: 'text/event-stream' } }
    );
    const memBody = memRes.chunks.join('');
    expect(memBody).toContain(
      `event: ${StreamResumePhaseEvent}\ndata: ${StreamResumePhaseEnum.catchup}`
    );
    expect(memBody).toContain(`event: ${StreamResumeUnavailableEvent}`);
    expect(memBody).toContain(StreamResumeUnavailableReasonEnum.memoryPressure);
    expect(memBody).toContain(`event: ${StreamResumeCompletedEvent}`);
    expect(memBody).toContain('data: [DONE]');
    expect(memRes.res.end).toHaveBeenCalledOnce();
  });

  it('ignores tokenless stale unavailable markers when lease carries a round token, and filters workflowTool internal fields while keeping pluginOutput on outLink backfill', async () => {
    // 1. Stale tokenless unavailable key MUST NOT block a new round that carries a lease token
    await legacyStreamResumeCache.setUnavailable(
      { teamId, ...appSource, chatId },
      { reason: StreamResumeUnavailableReasonEnum.memoryPressure }
    );
    const runId = 'run-ignore-stale-unavail';
    const epoch = 1;
    const writer = new WorkflowStreamWriter({ runId, epoch, batchIntervalMs: 0 });
    let generating = true;
    vi.mocked(getChatGenerationLeaseState).mockImplementation(async () =>
      generating
        ? { status: ChatGenerateStatusEnum.generating, token: 'fresh-tok-1', runId, epoch }
        : { status: ChatGenerateStatusEnum.done }
    );
    chatMocks.appOverrides.findTypeById = vi.fn().mockResolvedValue(AppTypeEnum.workflowTool);
    vi.mocked(getChatItemResponseData).mockResolvedValueOnce([
      {
        id: 'plugin-node-1',
        nodeId: 'pn1',
        moduleName: 'PluginStep',
        moduleType: FlowNodeTypeEnum.code,
        codeLog: 'secret-code-log',
        customOutputs: { secretInternalStep: 'stripped-for-outLink' },
        pluginOutput: { answer: 'preserved-plugin-output' }
      } satisfies ChatHistoryItemResType
    ]);

    await writer.emitStarted();
    const resume = startMuxResume({
      canWrite: false,
      showCite: true,
      authType: AuthUserTypeEnum.outLink
    });
    await resume.liveReady;

    generating = false;
    await writer.finish({
      status: 'completed',
      doneEvent: 'answer',
      shouldBackfillFlowResponses: true,
      responseChatItemId: 'resp-plugin-1'
    });

    const { chunks } = await resume.promise;
    const body = chunks.join('');
    expect(body).not.toContain(`event: ${StreamResumeUnavailableEvent}`);
    expect(body).toContain('event: flowResponses\n');
    expect(body).toContain('preserved-plugin-output');
    expect(body).not.toContain('secret-code-log');
    expect(body).not.toContain('stripped-for-outLink');
    expect(body).toContain('data: [DONE]');

    // When getChatItemResponseData throws ApiHttpError(503), emit SSE error with 503 and NEVER emit [DONE]
    const { ApiHttpError } = await import('@fastgpt/service/common/http/apiError');
    const runId503 = 'run-resume-backfill-503';
    const writer503 = new WorkflowStreamWriter({ runId: runId503, epoch: 1, batchIntervalMs: 0 });
    generating = true;
    vi.mocked(getChatGenerationLeaseState).mockImplementation(async () =>
      generating
        ? { status: ChatGenerateStatusEnum.generating, token: 'tok-503', runId: runId503, epoch: 1 }
        : { status: ChatGenerateStatusEnum.done }
    );
    vi.mocked(getChatItemResponseData).mockRejectedValueOnce(
      new ApiHttpError(503, 'Chat response storage is temporarily unavailable')
    );
    await writer503.emitStarted();
    const resume503 = startMuxResume({
      canWrite: false,
      showCite: true,
      authType: AuthUserTypeEnum.outLink
    });
    await resume503.liveReady;
    generating = false;
    await writer503.finish({
      status: 'completed',
      doneEvent: 'answer',
      shouldBackfillFlowResponses: true,
      responseChatItemId: 'resp-plugin-503'
    });
    const body503 = (await resume503.promise).chunks.join('');
    expect(sseErrRes).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        statusCode: 503,
        message: 'Chat response storage is temporarily unavailable'
      })
    );
    expect(body503).not.toContain('data: [DONE]');

    // When post-SSE findCompletedChat throws ApiHttpError(503), emit SSE error via sseErrRes without [DONE]
    vi.mocked(sseErrRes).mockClear();
    let poll503 = 0;
    vi.mocked(getChatGenerationLeaseState).mockImplementation(async () => {
      poll503 += 1;
      return poll503 === 1
        ? {
            status: ChatGenerateStatusEnum.generating,
            token: 'tok-comp-503',
            streamResumeEnabled: false
          }
        : { status: ChatGenerateStatusEnum.done };
    });
    vi.mocked(getChatItems).mockRejectedValueOnce(
      new ApiHttpError(503, 'Chat response storage is temporarily unavailable')
    );
    const comp503Res = await invokeStreamingHandler(
      { teamId, appId, chatId },
      { headers: { accept: 'text/event-stream' } }
    );
    expect(sseErrRes).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        statusCode: 503,
        message: 'Chat response storage is temporarily unavailable'
      })
    );
    expect(comp503Res.chunks.join('')).not.toContain('data: [DONE]');
    expect(comp503Res.res.end).toHaveBeenCalledOnce();
  });

  it('recovers cleanly from >256-frame multi-page catchup backpressure without overflowing, deadlocking, or emitting premature live phase', async () => {
    const runId = 'run-resume-multipage-bp';
    const epoch = 1;
    const writer = new WorkflowStreamWriter({ runId, epoch, batchIntervalMs: 0 });

    let leaseChecks = 0;
    vi.mocked(getChatGenerationLeaseState).mockImplementation(async () => {
      leaseChecks += 1;
      // First check sees active lease (enters Mux catchup); post-terminal release poll sees done
      return leaseChecks === 1
        ? { status: ChatGenerateStatusEnum.generating, token: 'tok-bp', runId, epoch }
        : { status: ChatGenerateStatusEnum.done };
    });

    // Pre-populate 320 frames (> WORKFLOW_STREAM_SUBSCRIBER_MAX_QUEUED_FRAMES = 256, 4 XRANGE pages) + terminal
    await writer.emitStarted();
    for (let i = 1; i <= 320; i++) {
      writer.writeSse({
        event: 'answer',
        data: JSON.stringify({ chunk: i }),
        immediate: true
      });
      await writer.flush();
    }
    await writer.finish({ status: 'completed', doneEvent: 'answer' });

    // Trigger backpressure every 25 writes and emit 'drain' asynchronously via setImmediate
    // (slower than Redis XRANGE loop) to verify pause-aware catchup never hits 256-frame overflow.
    let writeCount = 0;
    let drainCount = 0;
    expect(getWorkflowStreamMux()).toBeDefined();

    const { chunks, res } = await invokeStreamingHandler(
      { teamId, appId, chatId },
      {
        headers: { accept: 'text/event-stream' },
        onWriteReturn: (_chunk, emitDrain) => {
          writeCount += 1;
          if (writeCount % 25 === 0) {
            setImmediate(() => {
              drainCount += 1;
              emitDrain();
            });
            return false;
          }
          return true;
        }
      }
    );

    const body = chunks.join('');
    expect(drainCount).toBeGreaterThanOrEqual(10);
    expect(body).toContain('{"chunk":1}');
    expect(body).toContain('{"chunk":320}');
    expect(body).toContain('data: [DONE]');
    expect(body).not.toContain(`event: ${StreamResumeUnavailableEvent}`);
    // Stream already reached terminal during catchup → MUST NOT emit spurious resumePhase: live!
    expect(body).not.toContain(
      `event: ${StreamResumePhaseEvent}\ndata: ${StreamResumePhaseEnum.live}`
    );
    expect(res.end).toHaveBeenCalledOnce();
  });

  it.each(['overflow', 'gap', 'truncated'] as const)(
    'falls back to StreamResumeUnavailableEvent and DB completion instead of silent truncation on %s',
    async (mode) => {
      const runId = `run-resume-fallback-${mode}`;
      const epoch = 1;
      let leasePoll = 0;
      vi.mocked(getChatGenerationLeaseState).mockImplementation(async () => {
        leasePoll += 1;
        return leasePoll <= 2
          ? { status: ChatGenerateStatusEnum.generating, token: `tok-${mode}`, runId, epoch }
          : { status: ChatGenerateStatusEnum.done };
      });
      vi.mocked(getChatItems).mockResolvedValue({
        histories: [
          {
            dataId: `ai-${mode}-complete`,
            obj: ChatRoleEnum.AI,
            value: [{ text: { content: `full-answer-from-db-after-${mode}` } }],
            time: new Date('2026-04-07T12:10:00.000Z')
          }
        ],
        total: 1,
        hasMorePrev: false,
        hasMoreNext: false
      } as Awaited<ReturnType<typeof getChatItems>>);

      const mux = getWorkflowStreamMux();
      const subscribeSpy = vi.spyOn(mux, 'subscribe').mockImplementationOnce(async (opts) => {
        const handle = {
          pause: vi.fn(),
          resume: vi.fn(),
          unsubscribe: vi.fn().mockResolvedValue(undefined)
        };
        opts.onSubscription?.(handle);
        if (mode === 'overflow') {
          opts.onOverflow?.();
        } else if (mode === 'gap') {
          opts.onGap?.({ expectedSeq: 0, actualSeq: 182 });
        } else {
          opts.onFrame({
            id: '1-0',
            seq: 0,
            kind: 'terminal',
            payload: { status: 'completed', doneEvent: 'answer', truncated: true }
          });
        }
        return handle;
      });

      try {
        const { chunks, res } = await invokeStreamingHandler(
          { teamId, appId, chatId },
          { headers: { accept: 'text/event-stream' } }
        );
        const body = chunks.join('');
        expect(body).toContain(`event: ${StreamResumeUnavailableEvent}`);
        expect(body).toContain(StreamResumeUnavailableReasonEnum.mirrorUnavailable);
        expect(body).toContain(`event: ${StreamResumeCompletedEvent}`);
        expect(body).toContain(`full-answer-from-db-after-${mode}`);
        expect(body).toContain('data: [DONE]');
        expect(res.end).toHaveBeenCalledOnce();
      } finally {
        subscribeSpy.mockRestore();
      }
    }
  );

  it('treats polling Redis/DB read errors as uncertain without premature markAsRead and propagates checkLeaseAlive getState errors', async () => {
    vi.useFakeTimers();
    const sse = () =>
      invokeStreamingHandler(
        { teamId, appId, chatId },
        { headers: { accept: 'text/event-stream' } }
      );
    const [gen, done] = [ChatGenerateStatusEnum.generating, ChatGenerateStatusEnum.done];
    try {
      let reads = 0;
      vi.mocked(getChatGenerationLeaseState).mockImplementation(async (p) => {
        if (++reads === 1) return { status: gen, token: 't', streamResumeEnabled: false };
        if (reads === 2 && p.fallbackOnError === false) throw new Error('redis poll err');
        return { status: done };
      });
      chatMocks.overrides.findGenerationStateBySourceChatId = vi
        .fn()
        .mockRejectedValueOnce(new Error('mongo poll err'))
        .mockResolvedValue({ genRunId: 'run-e2', genEpoch: 2, genFinalized: true });
      vi.mocked(getChatItems).mockResolvedValue({
        histories: [],
        total: 0,
        hasMorePrev: false,
        hasMoreNext: false
      } as Awaited<ReturnType<typeof getChatItems>>);
      const p = sse();
      await vi.advanceTimersByTimeAsync(150);
      expect(chatMocks.markAsRead).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(300);
      const { chunks, res } = await p;
      expect(chunks.join('')).toContain(`event: ${StreamResumeCompletedEvent}`);
      expect([chatMocks.markAsRead.mock.calls.length, res.end.mock.calls.length]).toEqual([1, 1]);

      let checkLeaseAlive: (() => Promise<boolean>) | undefined;
      vi.mocked(getChatGenerationLeaseState)
        .mockResolvedValueOnce({ status: gen, token: 't', runId: 'r1', epoch: 1 })
        .mockResolvedValue({ status: done });
      const getStateSpy = vi
        .spyOn(workflowRunStateStore, 'getState')
        .mockRejectedValueOnce(new Error('wf:run err'));
      const subSpy = vi
        .spyOn(getWorkflowStreamMux(), 'subscribe')
        .mockImplementationOnce(async (o) => {
          checkLeaseAlive = o.checkLeaseAlive;
          const h = { pause: vi.fn(), resume: vi.fn(), unsubscribe: vi.fn(async () => undefined) };
          o.onSubscription?.(h);
          o.onFrame({ id: '1-0', seq: 0, kind: 'terminal', payload: { status: 'completed' } });
          return h;
        });
      await sse().finally(() => subSpy.mockRestore());
      await expect(checkLeaseAlive?.())
        .rejects.toThrow('wf:run err')
        .finally(() => getStateSpy.mockRestore());
    } finally {
      vi.useRealTimers();
    }
  });

  it('enforces chatTest write access (token + !isProxy + canWrite) before opening resume stream', async () => {
    for (const badAuth of [
      { canWrite: false, authType: AuthUserTypeEnum.token, isProxy: false },
      { canWrite: true, authType: AuthUserTypeEnum.apikey, isProxy: false },
      { canWrite: true, authType: AuthUserTypeEnum.token, isProxy: true }
    ]) {
      vi.mocked(authChatTargetCrud).mockResolvedValueOnce({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        userId: 'user-test',
        teamId,
        tmbId: 'tmb-test',
        uid: 'user-test',
        chat: {
          _id: '507f1f77bcf86cd799439099',
          chatId,
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          teamId,
          tmbId: 'tmb-test',
          source: ChatSourceEnum.test,
          publishSource: { type: ChatSourceEnum.test }
        },
        scope: { teamId, tmbId: 'tmb-test' },
        app: undefined,
        skill: undefined,
        isRoot: false,
        apiKeyType: undefined,
        ...chatSourceResponseOptions[ChatSourceTypeEnum.app],
        ...badAuth
      });

      const res = await Call(handler, {
        query: { teamId, appId, chatId }
      });
      expect(res.code).not.toBe(200);
      expect(res.error).toBe(ChatErrEnum.unAuthChat);
    }
  });
});
