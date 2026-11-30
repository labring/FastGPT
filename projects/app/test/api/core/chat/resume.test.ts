import { apiI18n } from '@/service/middleware/i18n';
import {
  getChatGenerationLeaseState,
  getChatGenerationStatuses
} from '@fastgpt/service/core/chat/generationLease';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Call } from '@test/utils/request';
import { getRedisRuntime } from '@fastgpt/dal/redis/runtime';
import { FASTGPT_REDIS_PREFIX } from '@fastgpt/dal/redis/runtime';
import { ChatGenerationLeaseCache } from '@fastgpt/dal/redis/lease/chat/chatGenerationLease';
import {
  ChatGenerateStatusEnum,
  ChatRoleEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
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
import { MongoChat } from '@fastgpt/service/core/chat/chatSchema';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { authChatTargetCrud } from '@fastgpt/service/core/chat/auth';
import { getChatItems } from '@fastgpt/service/core/chat/controller';
import { addPreviewUrlToChatItems } from '@fastgpt/service/core/chat/utils';
import {
  getStreamResumeMirror,
  isStreamResumeMirrorRequested,
  mirrorChatStream,
  resetStreamResumeMirrorGuardForTest,
  getStreamResumeRedisKeys,
  getStreamResumePostCompleteTtlSeconds,
  getStreamResumeRedisMaxmemoryRatio,
  getStreamResumeTtlSeconds,
  STREAM_RESUME_TTL_TOUCH_INTERVAL_MS
} from '@fastgpt/service/core/chat/resume';

vi.mock('@fastgpt/service/core/chat/generationLease', () => ({
  getChatGenerationStatuses: vi.fn(),
  getChatGenerationLeaseState: vi.fn()
}));

vi.mock('@fastgpt/service/core/chat/chatSchema', () => ({
  MongoChat: {
    findOne: vi.fn(),
    updateOne: vi.fn()
  }
}));

vi.mock('@fastgpt/service/core/app/schema', () => ({
  MongoApp: {
    findById: vi.fn()
  }
}));

vi.mock('@fastgpt/service/core/chat/auth', () => ({
  authChatTargetCrud: vi.fn()
}));

vi.mock('@fastgpt/service/core/chat/controller', () => ({
  getChatItems: vi.fn()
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
const appChatQuery = {
  appId,
  $or: [{ sourceType: ChatSourceTypeEnum.app }, { sourceType: { $exists: false } }]
};
const keyOfStream = `stream:resume:data:${teamId}:${ChatSourceTypeEnum.app}:${appId}:${chatId}`;
const rawKeyOfStream = `${FASTGPT_REDIS_PREFIX}${keyOfStream}`;

const createFindOneResult = (data: any) =>
  ({
    lean: () => Promise.resolve(data)
  }) as any;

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
  { headers: reqHeaders }: { headers?: Record<string, string> } = {}
) => {
  const headers: Record<string, string> = {};
  const chunks: string[] = [];
  let statusCode = 200;
  let jsonPayload: any;
  let closeHandler: (() => void) | undefined;

  const req = {
    query,
    headers: reqHeaders ?? {},
    on: vi.fn((event: string, callback: () => void) => {
      if (event === 'close') {
        closeHandler = callback;
      }
    })
  } as any;

  const res = {
    setHeader: vi.fn((key: string, value: string) => {
      headers[key] = value;
    }),
    flushHeaders: vi.fn(),
    write: vi.fn((data: string) => {
      chunks.push(data);
      return true;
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
    vi.mocked(MongoApp.findById).mockReturnValue(createFindOneResult({ type: AppTypeEnum.simple }));
    vi.mocked(addPreviewUrlToChatItems).mockImplementation(async (histories) => histories);
  });

  it('should replay history in batches and then continue with live stream until done', async () => {
    vi.mocked(getChatGenerationStatuses).mockResolvedValue(
      new Map([[chatId, ChatGenerateStatusEnum.generating]])
    );
    vi.mocked(MongoChat.findOne).mockReturnValue(
      createFindOneResult({
        hasBeenRead: false,
        chatGenerateStatus: ChatGenerateStatusEnum.generating
      })
    );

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
    vi.mocked(MongoChat.findOne).mockReturnValue(
      createFindOneResult({
        hasBeenRead: false,
        chatGenerateStatus: ChatGenerateStatusEnum.generating
      })
    );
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

    const { redis, call, blockingRedis } = setupRedisStreamMock({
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
    // Mongo 旧字段仍为 generating，也不能阻止恢复连接结束。
    vi.mocked(MongoChat.findOne).mockReturnValue(
      createFindOneResult({
        hasBeenRead: false,
        chatGenerateStatus: ChatGenerateStatusEnum.generating
      })
    );
    vi.mocked(MongoChat.updateOne).mockResolvedValue({ acknowledged: true } as any);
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
    vi.mocked(MongoChat.findOne).mockReturnValue(createFindOneResult({ hasBeenRead: false }));
    vi.mocked(MongoChat.updateOne).mockResolvedValue({ acknowledged: true } as any);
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
    vi.mocked(MongoChat.findOne).mockReturnValue(
      createFindOneResult({
        hasBeenRead: false,
        chatGenerateStatus: ChatGenerateStatusEnum.done
      })
    );
    vi.mocked(MongoChat.updateOne).mockResolvedValue({ acknowledged: true } as any);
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

    expect(MongoChat.updateOne).toHaveBeenCalledWith(
      { ...appChatQuery, chatId },
      { $set: { hasBeenRead: true } }
    );
    expect(getChatItems).toHaveBeenCalledWith({
      ...appSource,
      chatId,
      field:
        'obj value adminFeedback userGoodFeedback userBadFeedback time hideInUI durationSeconds errorMsg customFeedbacks isFeedbackRead deleteTime',
      limit: 10,
      nodeResponseMode: 'preview',
      nodeResponsePreviewProjection: expect.objectContaining({
        chatItemDataId: 1,
        'data.id': 1,
        'data.errorText': 1
      })
    });
    expect(addPreviewUrlToChatItems).toHaveBeenCalled();
    expect(redis.call).not.toHaveBeenCalled();
  });

  it('should reject non-sse resume requests while the chat is still generating', async () => {
    vi.mocked(getChatGenerationStatuses).mockResolvedValue(
      new Map([[chatId, ChatGenerateStatusEnum.generating]])
    );
    vi.mocked(MongoChat.findOne).mockReturnValue(
      createFindOneResult({
        hasBeenRead: false,
        chatGenerateStatus: ChatGenerateStatusEnum.generating
      })
    );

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
    vi.mocked(MongoChat.findOne).mockReturnValue(
      createFindOneResult({
        hasBeenRead: false,
        chatGenerateStatus: ChatGenerateStatusEnum.done
      })
    );
    vi.mocked(MongoChat.updateOne).mockResolvedValue({ acknowledged: true } as any);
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

    const payload = JSON.parse(chunks[0].replace(/^event: [^\n]+\ndata: /, '').trim()) as any;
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
      vi.mocked(MongoChat.findOne).mockImplementation(() =>
        createFindOneResult(chatStates.shift())
      );
      vi.mocked(MongoChat.updateOne).mockResolvedValue({ acknowledged: true } as any);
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
      const usedMemory = Math.ceil(getStreamResumeRedisMaxmemoryRatio() * 100) + 1;
      redis.info = vi.fn().mockResolvedValue(`used_memory:${usedMemory}\r\nmaxmemory:100\r\n`);

      await getStreamResumeMirror({
        resumeRequestHeaderValue: 'true',
        teamId,
        ...appSource,
        chatId
      });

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

      const payload = JSON.parse(chunks[3].replace(/^event: [^\n]+\ndata: /, '').trim()) as any;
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
      expect(MongoChat.updateOne).toHaveBeenCalledWith(
        { ...appChatQuery, chatId },
        { $set: { hasBeenRead: true } }
      );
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
      vi.mocked(MongoChat.findOne).mockImplementation(() =>
        createFindOneResult({
          hasBeenRead: false,
          chatGenerateStatus: ChatGenerateStatusEnum.generating
        })
      );

      const redis = getRedisRuntime().getCommandConnection() as any;
      const usedMemory = Math.ceil(getStreamResumeRedisMaxmemoryRatio() * 100) + 1;
      redis.info = vi.fn().mockResolvedValue(`used_memory:${usedMemory}\r\nmaxmemory:100\r\n`);

      await getStreamResumeMirror({
        resumeRequestHeaderValue: 'true',
        teamId,
        ...appSource,
        chatId
      });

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
      expect(MongoChat.updateOne).not.toHaveBeenCalled();
      expect(getChatItems).not.toHaveBeenCalled();
      expect(redis.call).not.toHaveBeenCalled();
      expect(redis.duplicate).not.toHaveBeenCalled();
      expect(res.end).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('should forward share-only auth params to authChatTargetCrud when resuming a shared chat', async () => {
    vi.mocked(MongoChat.findOne).mockReturnValue(
      createFindOneResult({
        hasBeenRead: false,
        chatGenerateStatus: ChatGenerateStatusEnum.done
      })
    );
    vi.mocked(MongoChat.updateOne).mockResolvedValue({ acknowledged: true } as any);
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
    vi.mocked(MongoChat.findOne).mockImplementation(() =>
      createFindOneResult({ hasBeenRead: false, chatGenerateStatus: ChatGenerateStatusEnum.done })
    );
    vi.mocked(MongoChat.updateOne).mockResolvedValue({ acknowledged: true } as any);
    vi.mocked(getChatItems).mockImplementation(
      async () =>
        ({ histories: buildHistories(), total: 2, hasMorePrev: false, hasMoreNext: false }) as any
    );
    vi.mocked(addPreviewUrlToChatItems).mockImplementation(async (items) => items as any);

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
    vi.mocked(MongoApp.findById).mockReturnValue(
      createFindOneResult({ type: AppTypeEnum.workflowTool })
    );
    vi.mocked(MongoChat.findOne).mockReturnValue(createFindOneResult({ hasBeenRead: false }));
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
    expect(addPreviewUrlToChatItems).toHaveBeenCalledWith(expect.any(Array), 'workflowTool');
    expect((res.data as any).records.list[0]?.responseData).toEqual([
      expect.objectContaining({
        moduleType: FlowNodeTypeEnum.pluginOutput,
        pluginOutput: { answer: 'ok' }
      })
    ]);
  });

  it('waits for the current round mirror instead of replaying previous round cache while round 2 holds the lease during entry moderation', async () => {
    vi.useFakeTimers();
    const actualLease = await vi.importActual<
      typeof import('@fastgpt/service/core/chat/generationLease')
    >('@fastgpt/service/core/chat/generationLease');
    vi.mocked(getChatGenerationLeaseState).mockImplementation(
      actualLease.getChatGenerationLeaseState
    );
    vi.mocked(MongoChat.findOne).mockImplementation(() =>
      createFindOneResult({ hasBeenRead: false })
    );

    const redis = getRedisRuntime().getCommandConnection() as any;
    const blockingRedis = {
      on: vi.fn().mockReturnThis(),
      call: vi.fn(async () => null),
      quit: vi.fn(async () => 'OK'),
      disconnect: vi.fn()
    };
    redis.duplicate = vi.fn(() => blockingRedis);
    redis.call = vi.fn(async (command: string, key: string, start: string, end: string) => {
      if (command === 'XRANGE') {
        const entries = redis._storage.getStreamEntries(key) as StreamEntry[];
        if (start === '-') return entries;
        if (start === end) return entries.filter(([id]) => id === start);
        if (start.startsWith('(')) {
          const idx = entries.findIndex(([id]) => id === start.slice(1));
          return entries.slice(idx + 1);
        }
        return entries;
      }
      throw new Error(`Unexpected redis command: ${command}`);
    });

    let releaseRound2: (() => Promise<void>) | undefined;
    try {
      // 第 1 轮已结束并保留 30s 缓存
      const mirror1 = mirrorChatStream({
        teamId,
        ...appSource,
        chatId,
        ownerToken: 'round-1-token'
      });
      await mirror1.ready;
      await mirror1.enqueueRaw('event: answer\ndata: {"text":"round-1-stale"}\n\n');
      await mirror1.enqueueRaw('event: done\ndata: [DONE]\n\n');
      await mirror1.flush();
      await mirror1.shrinkTTLAfterComplete();

      // 第 2 轮已抢占生成租约（例如正停留在入口审核），尚未创建本轮镜像
      releaseRound2 = await actualLease.tryStartChatGenerationLease({
        ...appSource,
        chatId,
        responseChatItemId: 'round-2-ai',
        leaseToken: 'round-2-token'
      });
      expect(releaseRound2).toBeDefined();

      const resumePromise = invokeStreamingHandler(
        { teamId, appId, chatId },
        { headers: { accept: 'text/event-stream' } }
      );

      // 推进首轮轮询：不应回放第 1 轮旧内容，也不应提前结束连接
      await vi.advanceTimersByTimeAsync(150);

      // 第 2 轮完成入口审核并创建同轮镜像、写出新帧与 [DONE]
      const mirror2 = mirrorChatStream({
        teamId,
        ...appSource,
        chatId,
        ownerToken: 'round-2-token'
      });
      expect(await mirror2.ready).toBe(true);
      await mirror2.enqueueRaw('event: answer\ndata: {"text":"round-2-fresh"}\n\n');
      await mirror2.enqueueRaw('event: done\ndata: [DONE]\n\n');
      await mirror2.flush();

      await vi.advanceTimersByTimeAsync(150);
      await releaseRound2?.();
      releaseRound2 = undefined;
      await vi.advanceTimersByTimeAsync(150);
      const { chunks, res } = await resumePromise;

      const body = chunks.join('');
      expect(body).toContain('round-2-fresh');
      expect(body).toContain('data: [DONE]');
      expect(body).not.toContain('round-1-stale');
      expect(res.end).toHaveBeenCalledOnce();
    } finally {
      await releaseRound2?.();
      vi.useRealTimers();
    }
  });

  it('does not replay stale round 1 cache when round 2 mirror init fails, and pushes persisted round 2 result once lease ends', async () => {
    resetStreamResumeMirrorGuardForTest();
    vi.useFakeTimers();
    const actualLease = await vi.importActual<
      typeof import('@fastgpt/service/core/chat/generationLease')
    >('@fastgpt/service/core/chat/generationLease');
    vi.mocked(getChatGenerationLeaseState).mockImplementation(
      actualLease.getChatGenerationLeaseState
    );
    vi.mocked(MongoChat.findOne).mockImplementation(() =>
      createFindOneResult({ hasBeenRead: false })
    );
    vi.mocked(MongoChat.updateOne).mockResolvedValue({ acknowledged: true } as any);
    vi.mocked(getChatItems).mockResolvedValue({
      histories: [
        {
          dataId: 'round-2-ai',
          obj: ChatRoleEnum.AI,
          value: [{ text: { content: 'round-2-persisted' } }],
          time: new Date('2026-04-07T12:05:00.000Z')
        }
      ],
      total: 1,
      hasMorePrev: false,
      hasMoreNext: false
    } as any);

    const redis = getRedisRuntime().getCommandConnection() as any;
    redis.info = vi.fn().mockResolvedValue('used_memory:10\r\nmaxmemory:100\r\n');
    const origEval = redis.eval.getMockImplementation();

    let releaseRound2: (() => Promise<void>) | undefined;
    try {
      const mirror1 = mirrorChatStream({
        teamId,
        ...appSource,
        chatId,
        ownerToken: 'round-1-token'
      });
      await mirror1.ready;
      await mirror1.enqueueRaw('event: answer\ndata: {"text":"round-1-stale"}\n\n');
      await mirror1.enqueueRaw('event: done\ndata: [DONE]\n\n');
      await mirror1.flush();
      await mirror1.shrinkTTLAfterComplete();

      releaseRound2 = await actualLease.tryStartChatGenerationLease({
        ...appSource,
        chatId,
        responseChatItemId: 'round-2-ai',
        leaseToken: 'round-2-token'
      });
      expect(releaseRound2).toBeDefined();

      // 模拟第 2 轮镜像初始化失败（旧缓存仍残留在 Redis 中）
      redis.eval.mockRejectedValueOnce(new Error('redis init failed'));
      const evalCallsBeforeInit = redis.eval.mock.calls.length;
      const mirror2 = await getStreamResumeMirror({
        resumeRequestHeaderValue: 'true',
        generationToken: 'round-2-token',
        teamId,
        ...appSource,
        chatId
      });
      expect(mirror2).toBeUndefined();
      expect(redis.eval.mock.calls.length).toBe(evalCallsBeforeInit + 1);

      redis.call = vi.fn();
      const resumePromise = invokeStreamingHandler(
        { teamId, appId, chatId },
        { headers: { accept: 'text/event-stream' } }
      );

      await vi.advanceTimersByTimeAsync(150);
      expect(redis.call).not.toHaveBeenCalled();

      // 第 2 轮落库结束并释放租约后，恢复接口应直接返回最终持久化结果
      await releaseRound2?.();
      releaseRound2 = undefined;

      await vi.advanceTimersByTimeAsync(150);
      const { chunks, res } = await resumePromise;

      const body = chunks.join('');
      expect(body).toContain(`event: ${StreamResumeCompletedEvent}`);
      expect(body).toContain('round-2-persisted');
      expect(body).toContain('data: [DONE]');
      expect(body).not.toContain('round-1-stale');
      expect(redis.call).not.toHaveBeenCalled();
      expect(res.end).toHaveBeenCalledOnce();
    } finally {
      redis.eval.mockImplementation(origEval);
      await releaseRound2?.();
      resetStreamResumeMirrorGuardForTest();
      vi.useRealTimers();
    }
  });

  it('rejects tokenless stale active cache when the current round holds a lease token', async () => {
    vi.useFakeTimers();
    const actualLease = await vi.importActual<
      typeof import('@fastgpt/service/core/chat/generationLease')
    >('@fastgpt/service/core/chat/generationLease');
    vi.mocked(getChatGenerationLeaseState).mockImplementation(
      actualLease.getChatGenerationLeaseState
    );
    vi.mocked(MongoChat.findOne).mockImplementation(() =>
      createFindOneResult({ hasBeenRead: false })
    );

    const redis = getRedisRuntime().getCommandConnection() as any;
    const keys = getStreamResumeRedisKeys({ teamId, ...appSource, chatId });
    const rawActive = `${FASTGPT_REDIS_PREFIX}${keys.keyOfActive}`;
    const blockingRedis = {
      on: vi.fn().mockReturnThis(),
      call: vi.fn(async () => null),
      quit: vi.fn(async () => 'OK'),
      disconnect: vi.fn()
    };
    redis.duplicate = vi.fn(() => blockingRedis);
    redis.call = vi.fn(async (command: string, key: string, start: string, end: string) => {
      if (command === 'XRANGE') {
        const entries = redis._storage.getStreamEntries(key) as StreamEntry[];
        if (start === '-') return entries;
        if (start === end) return entries.filter(([id]) => id === start);
        return entries;
      }
      throw new Error(`Unexpected redis command: ${command}`);
    });

    let releaseRound2: (() => Promise<void>) | undefined;
    try {
      // 模拟不带 token 的旧格式 active 残留
      await redis.set(rawActive, JSON.stringify({ updatedAt: Date.now() }), 'PX', 30_000);
      releaseRound2 = await actualLease.tryStartChatGenerationLease({
        ...appSource,
        chatId,
        responseChatItemId: 'round-2-ai',
        leaseToken: 'round-2-token'
      });

      const resumePromise = invokeStreamingHandler(
        { teamId, appId, chatId },
        { headers: { accept: 'text/event-stream' } }
      );

      await vi.advanceTimersByTimeAsync(150);
      expect(redis.call).not.toHaveBeenCalled();

      const mirror2 = mirrorChatStream({
        teamId,
        ...appSource,
        chatId,
        ownerToken: 'round-2-token'
      });
      await mirror2.ready;
      await mirror2.enqueueRaw('event: answer\ndata: {"text":"round-2-only"}\n\n');
      await mirror2.enqueueRaw('event: done\ndata: [DONE]\n\n');
      await mirror2.flush();

      await vi.advanceTimersByTimeAsync(150);
      await releaseRound2?.();
      releaseRound2 = undefined;
      await vi.advanceTimersByTimeAsync(150);
      const { chunks, res } = await resumePromise;
      const body = chunks.join('');
      expect(body).toContain('round-2-only');
      expect(body).toContain('data: [DONE]');
      expect(res.end).toHaveBeenCalledOnce();
    } finally {
      await releaseRound2?.();
      vi.useRealTimers();
    }
  });

  it('stops forwarding and falls back to persisted history when live XREAD receives frames from a replacement round', async () => {
    const actualLease = await vi.importActual<
      typeof import('@fastgpt/service/core/chat/generationLease')
    >('@fastgpt/service/core/chat/generationLease');
    vi.mocked(getChatGenerationLeaseState).mockImplementation(
      actualLease.getChatGenerationLeaseState
    );
    vi.mocked(MongoChat.findOne).mockImplementation(() =>
      createFindOneResult({ hasBeenRead: false })
    );
    vi.mocked(MongoChat.updateOne).mockResolvedValue({ acknowledged: true } as any);
    vi.mocked(getChatItems).mockResolvedValue({
      histories: [
        {
          dataId: 'round-A-ai',
          obj: ChatRoleEnum.AI,
          value: [{ text: { content: 'round-A-persisted' } }],
          time: new Date('2026-04-07T12:10:00.000Z')
        }
      ],
      total: 1,
      hasMorePrev: false,
      hasMoreNext: false
    } as any);

    const redis = getRedisRuntime().getCommandConnection() as any;
    let releaseA: (() => Promise<void>) | undefined;
    let releaseB: (() => Promise<void>) | undefined;
    try {
      releaseA = await actualLease.tryStartChatGenerationLease({
        ...appSource,
        chatId,
        responseChatItemId: 'round-A-ai',
        leaseToken: 'round-A-token'
      });
      const mirrorA = mirrorChatStream({
        teamId,
        ...appSource,
        chatId,
        ownerToken: 'round-A-token'
      });
      await mirrorA.ready;
      await mirrorA.enqueueRaw('event: answer\ndata: {"text":"round-A-part1"}\n\n');
      await mirrorA.flush();

      const liveEntriesFromB: StreamEntry[] = [
        [
          '2-0',
          ['raw', 'event: answer\ndata: {"text":"round-B-leaked"}\n\n', 'token', 'round-B-token']
        ],
        ['3-0', ['raw', 'event: done\ndata: [DONE]\n\n', 'token', 'round-B-token']]
      ];
      const blockingRedis = {
        on: vi.fn().mockReturnThis(),
        call: vi.fn(async () => {
          // 模拟 A 结束、B 抢锁并写入新帧唤醒 A 的阻塞 XREAD
          await releaseA?.();
          releaseA = undefined;
          releaseB = await actualLease.tryStartChatGenerationLease({
            ...appSource,
            chatId,
            responseChatItemId: 'round-B-ai',
            leaseToken: 'round-B-token'
          });
          return [[rawKeyOfStream, liveEntriesFromB]];
        }),
        quit: vi.fn(async () => 'OK'),
        disconnect: vi.fn()
      };
      redis.duplicate = vi.fn(() => blockingRedis);
      redis.call = vi.fn(async (command: string, key: string, start: string, end: string) => {
        if (command === 'XRANGE') {
          const entries = redis._storage.getStreamEntries(key) as StreamEntry[];
          if (start === '-') return entries;
          if (start === end) return entries.filter(([id]) => id === start);
          return entries;
        }
        throw new Error(`Unexpected redis command: ${command}`);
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
    } finally {
      await releaseA?.();
      await releaseB?.();
    }
  });

  it('completes instead of retargeting to round B when lease changes while waiting for round A mirror', async () => {
    vi.useFakeTimers();
    const actualLease = await vi.importActual<
      typeof import('@fastgpt/service/core/chat/generationLease')
    >('@fastgpt/service/core/chat/generationLease');
    vi.mocked(getChatGenerationLeaseState).mockImplementation(
      actualLease.getChatGenerationLeaseState
    );
    vi.mocked(MongoChat.findOne).mockImplementation(() =>
      createFindOneResult({ hasBeenRead: false })
    );
    vi.mocked(MongoChat.updateOne).mockResolvedValue({ acknowledged: true } as any);
    vi.mocked(getChatItems).mockResolvedValue({
      histories: [
        {
          dataId: 'round-A-ai',
          obj: ChatRoleEnum.AI,
          value: [{ text: { content: 'round-A-final' } }],
          time: new Date('2026-04-07T12:12:00.000Z')
        }
      ],
      total: 1,
      hasMorePrev: false,
      hasMoreNext: false
    } as any);

    const redis = getRedisRuntime().getCommandConnection() as any;
    redis.call = vi.fn();

    let releaseA: (() => Promise<void>) | undefined;
    let releaseB: (() => Promise<void>) | undefined;
    try {
      releaseA = await actualLease.tryStartChatGenerationLease({
        ...appSource,
        chatId,
        responseChatItemId: 'round-A-ai',
        leaseToken: 'round-A-token'
      });

      const resumePromise = invokeStreamingHandler(
        { teamId, appId, chatId },
        { headers: { accept: 'text/event-stream' } }
      );

      await vi.advanceTimersByTimeAsync(50);

      // A 释锁且 B 立刻抢锁并建立 B 镜像
      await releaseA?.();
      releaseA = undefined;
      releaseB = await actualLease.tryStartChatGenerationLease({
        ...appSource,
        chatId,
        responseChatItemId: 'round-B-ai',
        leaseToken: 'round-B-token'
      });
      const mirrorB = mirrorChatStream({
        teamId,
        ...appSource,
        chatId,
        ownerToken: 'round-B-token'
      });
      await mirrorB.ready;
      await mirrorB.enqueueRaw('event: answer\ndata: {"text":"round-B-should-not-replay"}\n\n');
      await mirrorB.flush();

      await vi.advanceTimersByTimeAsync(150);
      const { chunks, res } = await resumePromise;

      const body = chunks.join('');
      expect(body).toContain(`event: ${StreamResumeCompletedEvent}`);
      expect(body).toContain('round-A-final');
      expect(body).not.toContain('round-B-should-not-replay');
      expect(redis.call).not.toHaveBeenCalled();
      expect(res.end).toHaveBeenCalledOnce();
    } finally {
      await releaseA?.();
      await releaseB?.();
      vi.useRealTimers();
    }
  });

  it('waits until the initial generation lease is released before ending the resume response after a live terminal DONE frame', async () => {
    resetStreamResumeMirrorGuardForTest();
    vi.useFakeTimers();
    const actualLease = await vi.importActual<
      typeof import('@fastgpt/service/core/chat/generationLease')
    >('@fastgpt/service/core/chat/generationLease');
    vi.mocked(getChatGenerationLeaseState).mockImplementation(
      actualLease.getChatGenerationLeaseState
    );
    vi.mocked(MongoChat.findOne).mockImplementation(() =>
      createFindOneResult({
        hasBeenRead: false,
        chatGenerateStatus: ChatGenerateStatusEnum.generating
      })
    );

    let releaseA: (() => Promise<void>) | undefined;
    let releaseB: (() => Promise<void>) | undefined;
    try {
      // 独立生成请求 A 持有租约并建立本轮镜像，先写入一条正文帧
      releaseA = await actualLease.tryStartChatGenerationLease({
        ...appSource,
        chatId,
        responseChatItemId: 'round-A-ai',
        leaseToken: 'round-A-token'
      });
      expect(releaseA).toBeDefined();

      const mirrorA = mirrorChatStream({
        teamId,
        ...appSource,
        chatId,
        ownerToken: 'round-A-token'
      });
      expect(await mirrorA.ready).toBe(true);
      await mirrorA.enqueueRaw('event: answer\ndata: {"text":"round-A-chunk"}\n\n');
      await mirrorA.flush();

      const redis = getRedisRuntime().getCommandConnection() as any;
      const entriesAfterFirst = redis._storage.getStreamEntries(rawKeyOfStream) as Array<
        [string, string[]]
      >;
      const firstId = entriesAfterFirst[0][0];

      // 模拟 live XREAD 收到 A 刷出的 [DONE] 帧，但此时生成请求 A 尚未执行 releaseGenerationLeaseOnce
      const blockingRedis = {
        on: vi.fn().mockReturnThis(),
        call: vi.fn(async () => {
          await mirrorA.enqueueRaw('event: done\ndata: [DONE]\n\n');
          await mirrorA.flush();
          const allEntries = redis._storage.getStreamEntries(rawKeyOfStream) as Array<
            [string, string[]]
          >;
          const doneEntry = allEntries[allEntries.length - 1];
          return [[rawKeyOfStream, [doneEntry]]];
        }),
        quit: vi.fn().mockResolvedValue('OK'),
        disconnect: vi.fn()
      };
      redis.call = vi.fn(async (command: string, ...args: unknown[]) => {
        if (command === 'XRANGE') {
          const [, start] = args;
          if (start === '-') return entriesAfterFirst;
          if (start === firstId) return entriesAfterFirst;
          return [];
        }
        throw new Error(`Unexpected command: ${command}`);
      });
      redis.duplicate = vi.fn(() => blockingRedis);

      let resumeSettled = false;
      const resumePromise = invokeStreamingHandler(
        { teamId, appId, chatId },
        { headers: { accept: 'text/event-stream' } }
      ).then((result) => {
        resumeSettled = true;
        return result;
      });

      // 推进计时器：resume 已收到 [DONE]，但因 A 尚未释放租约，恢复连接不能提前 res.end()
      await vi.advanceTimersByTimeAsync(150);
      expect(resumeSettled).toBe(false);
      await expect(
        actualLease.tryStartChatGenerationLease({
          ...appSource,
          chatId,
          responseChatItemId: 'round-B-ai',
          leaseToken: 'round-B-token'
        })
      ).rejects.toMatchObject({
        data: {
          responseChatItemId: 'round-A-ai'
        }
      });

      // 放行生成请求 A 的释锁阶段（finally: flushResume -> releaseGenerationLeaseOnce）
      await releaseA?.();
      releaseA = undefined;

      await vi.advanceTimersByTimeAsync(150);
      const { chunks, res } = await resumePromise;

      const body = chunks.join('');
      expect(resumeSettled).toBe(true);
      expect(body).toContain('round-A-chunk');
      expect(body).toContain('data: [DONE]');
      expect(body).not.toContain(`event: ${StreamResumeCompletedEvent}`);
      expect(res.end).toHaveBeenCalledOnce();

      // 恢复连接 HTTP EOF 之后，前端立刻发起下一轮续聊可正常抢占租约（无 409）
      releaseB = await actualLease.tryStartChatGenerationLease({
        ...appSource,
        chatId,
        responseChatItemId: 'round-B-ai',
        leaseToken: 'round-B-token'
      });
      expect(releaseB).toBeDefined();
    } finally {
      await releaseA?.();
      await releaseB?.();
      vi.useRealTimers();
    }
  });

  it('does not treat literal "data: [DONE]" inside answer payload as terminal and continues replaying following frames', async () => {
    resetStreamResumeMirrorGuardForTest();
    vi.useFakeTimers();
    const actualLease = await vi.importActual<
      typeof import('@fastgpt/service/core/chat/generationLease')
    >('@fastgpt/service/core/chat/generationLease');
    vi.mocked(getChatGenerationLeaseState).mockImplementation(
      actualLease.getChatGenerationLeaseState
    );
    vi.mocked(MongoChat.findOne).mockImplementation(() =>
      createFindOneResult({
        hasBeenRead: false,
        chatGenerateStatus: ChatGenerateStatusEnum.generating
      })
    );

    let releaseA: (() => Promise<void>) | undefined;
    try {
      releaseA = await actualLease.tryStartChatGenerationLease({
        ...appSource,
        chatId,
        responseChatItemId: 'round-literal-done-ai',
        leaseToken: 'round-literal-done-token'
      });
      const mirror = mirrorChatStream({
        teamId,
        ...appSource,
        chatId,
        ownerToken: 'round-literal-done-token'
      });
      expect(await mirror.ready).toBe(true);
      await mirror.enqueueRaw(
        `event: fastAnswer\ndata: ${JSON.stringify({
          choices: [{ delta: { content: 'SSE 协议结束标记示例：data: [DONE]' } }]
        })}\n\n`
      );
      await mirror.enqueueRaw(
        `event: answer\ndata: ${JSON.stringify({
          choices: [{ delta: { content: '后续节点的真实回答' } }]
        })}\n\n`
      );
      await mirror.enqueueRaw('event: answer\ndata: [DONE]\n\n');
      await mirror.flush();

      const redis = getRedisRuntime().getCommandConnection() as any;
      const entries = redis._storage.getStreamEntries(rawKeyOfStream) as StreamEntry[];
      const blockingRedis = {
        on: vi.fn().mockReturnThis(),
        call: vi.fn(async () => null),
        quit: vi.fn().mockResolvedValue('OK'),
        disconnect: vi.fn()
      };
      redis.call = vi.fn(async (command: string, _key: string, start: string) => {
        if (command === 'XRANGE') {
          return start === '-' ? entries : [];
        }
        throw new Error(`Unexpected command: ${command}`);
      });
      redis.duplicate = vi.fn(() => blockingRedis);

      const resumePromise = invokeStreamingHandler(
        { teamId, appId, chatId },
        { headers: { accept: 'text/event-stream' } }
      );

      await vi.advanceTimersByTimeAsync(100);
      await releaseA?.();
      releaseA = undefined;
      await vi.advanceTimersByTimeAsync(100);

      const { chunks, res } = await resumePromise;
      const body = chunks.join('');
      expect(body).toContain('SSE 协议结束标记示例：data: [DONE]');
      expect(body).toContain('后续节点的真实回答');
      expect(body).toContain('event: answer\ndata: [DONE]\n\n');
      expect(blockingRedis.call).not.toHaveBeenCalled();
      expect(res.end).toHaveBeenCalledOnce();
    } finally {
      await releaseA?.();
      vi.useRealTimers();
    }
  });

  it('recognizes raw "event: error" SSE frame as terminal without entering blocking XREAD', async () => {
    resetStreamResumeMirrorGuardForTest();
    vi.useFakeTimers();
    const actualLease = await vi.importActual<
      typeof import('@fastgpt/service/core/chat/generationLease')
    >('@fastgpt/service/core/chat/generationLease');
    vi.mocked(getChatGenerationLeaseState).mockImplementation(
      actualLease.getChatGenerationLeaseState
    );
    vi.mocked(MongoChat.findOne).mockImplementation(() =>
      createFindOneResult({
        hasBeenRead: false,
        chatGenerateStatus: ChatGenerateStatusEnum.generating
      })
    );

    let releaseA: (() => Promise<void>) | undefined;
    try {
      releaseA = await actualLease.tryStartChatGenerationLease({
        ...appSource,
        chatId,
        responseChatItemId: 'round-raw-error-ai',
        leaseToken: 'round-raw-error-token'
      });
      const mirror = mirrorChatStream({
        teamId,
        ...appSource,
        chatId,
        ownerToken: 'round-raw-error-token'
      });
      expect(await mirror.ready).toBe(true);
      await mirror.enqueueRaw(
        `event: error\ndata: ${JSON.stringify({ code: 500, message: 'upstream failed' })}\n\n`
      );
      await mirror.flush();

      const redis = getRedisRuntime().getCommandConnection() as any;
      const entries = redis._storage.getStreamEntries(rawKeyOfStream) as StreamEntry[];
      const blockingRedis = {
        on: vi.fn().mockReturnThis(),
        call: vi.fn(async () => null),
        quit: vi.fn().mockResolvedValue('OK'),
        disconnect: vi.fn()
      };
      redis.call = vi.fn(async (command: string, _key: string, start: string) => {
        if (command === 'XRANGE') {
          return start === '-' ? entries : [];
        }
        throw new Error(`Unexpected command: ${command}`);
      });
      redis.duplicate = vi.fn(() => blockingRedis);

      const resumePromise = invokeStreamingHandler(
        { teamId, appId, chatId },
        { headers: { accept: 'text/event-stream' } }
      );

      await vi.advanceTimersByTimeAsync(100);
      await releaseA?.();
      releaseA = undefined;
      await vi.advanceTimersByTimeAsync(100);

      const { chunks, res } = await resumePromise;
      const body = chunks.join('');
      expect(body).toContain('event: error\ndata: {"code":500,"message":"upstream failed"}\n\n');
      expect(blockingRedis.call).not.toHaveBeenCalled();
      expect(redis.duplicate).not.toHaveBeenCalled();
      expect(res.end).toHaveBeenCalledOnce();
    } finally {
      await releaseA?.();
      vi.useRealTimers();
    }
  });
});

describe('stream resume helpers', () => {
  beforeEach(async () => {
    vi.clearAllMocks();

    const redis = getRedisRuntime().getCommandConnection() as any;
    await redis.flushdb();
    redis.call = vi.fn(async () => '1-0');
  });

  afterEach(() => {
    vi.useRealTimers();
    resetStreamResumeMirrorGuardForTest();
  });

  it('should mirror raw response writes to redis stream in order and throttle ttl refreshes', async () => {
    vi.useFakeTimers();
    try {
      const redis = getRedisRuntime().getCommandConnection() as any;
      redis.eval.mockClear?.();

      const mirror = mirrorChatStream({
        teamId,
        ...appSource,
        chatId
      });

      await mirror.enqueueRaw('event: answer\n');
      await mirror.enqueueRaw('data: hello\n\n');

      await mirror.flush();

      const keys = getStreamResumeRedisKeys({ teamId, ...appSource, chatId });
      const rawStream = `${FASTGPT_REDIS_PREFIX}${keys.keyOfStream}`;
      const rawActive = `${FASTGPT_REDIS_PREFIX}${keys.keyOfActive}`;

      expect(redis._storage.getStreamEntries(rawStream).map(([, fields]: any) => fields)).toEqual([
        ['raw', 'event: answer\n', 'token', expect.any(String)],
        ['raw', 'data: hello\n\n', 'token', expect.any(String)]
      ]);
      const activeAfterFirst = JSON.parse((await redis.get(rawActive)) ?? '{}');
      expect(activeAfterFirst).toEqual({
        updatedAt: expect.any(Number),
        token: expect.any(String)
      });
      // 第 1 次写入触发 touch（args[2]='1'），紧邻的第 2 次写入被节流（args[2]='0'）
      const appendCalls = redis.eval.mock.calls.filter(([script]: [string]) =>
        script.includes('redis.call("XADD", KEYS[2]')
      );
      expect(appendCalls).toHaveLength(2);
      expect(appendCalls[0]?.[6]).toBe('1');
      expect(appendCalls[1]?.[6]).toBe('0');

      vi.advanceTimersByTime(STREAM_RESUME_TTL_TOUCH_INTERVAL_MS);
      await mirror.enqueueRaw('event: done\ndata: [DONE]\n\n');
      await mirror.flush();

      const appendCallsAfterTick = redis.eval.mock.calls.filter(([script]: [string]) =>
        script.includes('redis.call("XADD", KEYS[2]')
      );
      expect(appendCallsAfterTick).toHaveLength(3);
      expect(appendCallsAfterTick[2]?.[6]).toBe('1');
    } finally {
      vi.useRealTimers();
    }
  });

  it('should set short ttl after shrinkTTLAfterComplete', async () => {
    const redis = getRedisRuntime().getCommandConnection() as any;
    const keys = getStreamResumeRedisKeys({ teamId, ...appSource, chatId });
    const rawStream = `${FASTGPT_REDIS_PREFIX}${keys.keyOfStream}`;
    const rawActive = `${FASTGPT_REDIS_PREFIX}${keys.keyOfActive}`;
    const mirror = mirrorChatStream({ teamId, ...appSource, chatId });
    await mirror.enqueueRaw('data: x\n\n');
    await mirror.flush();
    await mirror.shrinkTTLAfterComplete();
    expect(await redis.ttl(rawStream)).toBeLessThanOrEqual(getStreamResumePostCompleteTtlSeconds());
    expect(await redis.ttl(rawActive)).toBeLessThanOrEqual(getStreamResumePostCompleteTtlSeconds());
  });

  it('should clear old redis mirror when mirror starts (before first chunk)', async () => {
    const redis = getRedisRuntime().getCommandConnection() as any;
    const { keyOfStream } = getStreamResumeRedisKeys({
      teamId,
      ...appSource,
      chatId
    });
    const rawStream = `${FASTGPT_REDIS_PREFIX}${keyOfStream}`;

    await redis.set(rawStream, 'legacy');

    const mirror = mirrorChatStream({
      teamId,
      ...appSource,
      chatId
    });

    await mirror.flush();

    expect(await redis.get(rawStream)).toBeFalsy();
    expect(redis._storage.getStreamEntries(rawStream)).toEqual([]);
  });

  it('should continue mirroring chunks after the original response is already closed', async () => {
    const redis = getRedisRuntime().getCommandConnection() as any;

    const mirror = mirrorChatStream({
      teamId,
      ...appSource,
      chatId
    });

    await mirror.enqueueRaw('event: answer\n');
    await mirror.enqueueRaw('data: hello\n\n');

    await mirror.flush();

    const keys = getStreamResumeRedisKeys({ teamId, ...appSource, chatId });
    const rawStream = `${FASTGPT_REDIS_PREFIX}${keys.keyOfStream}`;

    expect(redis._storage.getStreamEntries(rawStream).map(([, fields]: any) => fields)).toEqual([
      ['raw', 'event: answer\n', 'token', expect.any(String)],
      ['raw', 'data: hello\n\n', 'token', expect.any(String)]
    ]);
  });

  it('blocks a delayed previous round from appending DONE or shrinking TTL into an immediate follow-up round', async () => {
    const redis = getRedisRuntime().getCommandConnection() as any;
    const keys = getStreamResumeRedisKeys({ teamId, ...appSource, chatId });
    const rawStream = `${FASTGPT_REDIS_PREFIX}${keys.keyOfStream}`;
    const rawActive = `${FASTGPT_REDIS_PREFIX}${keys.keyOfActive}`;

    const mirrorA = mirrorChatStream({ teamId, ...appSource, chatId });
    await mirrorA.ready;

    // 模拟 A 的写入队列被 Redis 延迟，期间 B 已立即开始并写入首帧。
    const origEval = redis.eval.getMockImplementation();
    const releaseDelayedA = Promise.withResolvers<void>();
    const aWriteStarted = Promise.withResolvers<void>();
    let delayOnce = true;
    redis.eval.mockImplementation(async (script: string, numberOfKeys: number, ...args: any[]) => {
      if (
        delayOnce &&
        script.includes('redis.call("XADD", KEYS[2]') &&
        args[3] === 'data: [DONE]\n\n'
      ) {
        delayOnce = false;
        aWriteStarted.resolve();
        await releaseDelayedA.promise;
      }
      return origEval(script, numberOfKeys, ...args);
    });

    try {
      const aDonePromise = mirrorA.enqueueRaw('data: [DONE]\n\n');
      await aWriteStarted.promise;

      const mirrorB = mirrorChatStream({ teamId, ...appSource, chatId });
      await mirrorB.ready;
      await mirrorB.enqueueRaw('data: B-first\n\n');
      await mirrorB.flush();

      releaseDelayedA.resolve();
      await aDonePromise;
      await mirrorA.shrinkTTLAfterComplete();

      expect(redis._storage.getStreamEntries(rawStream).map(([, fields]: any) => fields)).toEqual([
        ['raw', 'data: B-first\n\n', 'token', expect.any(String)]
      ]);
      expect(await redis.ttl(rawStream)).toBeGreaterThan(getStreamResumePostCompleteTtlSeconds());
      expect(await redis.ttl(rawActive)).toBeGreaterThan(getStreamResumePostCompleteTtlSeconds());
    } finally {
      redis.eval.mockImplementation(origEval);
    }
  });

  it('uses the fixed system defaults for stream recovery', () => {
    expect(getStreamResumeTtlSeconds()).toBe(300);
    expect(getStreamResumePostCompleteTtlSeconds()).toBe(30);
    expect(getStreamResumeRedisMaxmemoryRatio()).toBe(0.5);
  });

  it('caches memory pressure for five seconds and blocks at the fixed 50% watermark', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const redis = getRedisRuntime().getCommandConnection() as any;
    redis.info = vi.fn().mockResolvedValue('used_memory:49\r\nmaxmemory:100\r\n');
    const request = { resumeRequestHeaderValue: '1', teamId, ...appSource, chatId };

    expect(await getStreamResumeMirror(request)).toBeDefined();
    redis.info.mockResolvedValue('used_memory:50\r\nmaxmemory:100\r\n');
    vi.advanceTimersByTime(4_999);
    expect(await getStreamResumeMirror(request)).toBeDefined();
    expect(redis.info).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    expect(await getStreamResumeMirror(request)).toBeUndefined();
    expect(redis.info).toHaveBeenCalledTimes(2);
  });

  it('should require the opt-in header before creating a mirror', async () => {
    const redis = getRedisRuntime().getCommandConnection() as any;
    redis.info = vi.fn().mockResolvedValue('used_memory:10\r\nmaxmemory:100\r\n');

    const withoutHeader = await getStreamResumeMirror({
      resumeRequestHeaderValue: undefined,
      teamId,
      ...appSource,
      chatId
    });
    const withHeader = await getStreamResumeMirror({
      resumeRequestHeaderValue: '1',
      teamId,
      ...appSource,
      chatId
    });

    expect(withoutHeader).toBeUndefined();
    expect(withHeader).toBeDefined();
    expect(redis.info).toHaveBeenCalledTimes(1);
  });

  it('should skip creating a mirror when redis memory usage crosses the watermark', async () => {
    const redis = getRedisRuntime().getCommandConnection() as any;
    const usedMemory = Math.ceil(getStreamResumeRedisMaxmemoryRatio() * 100) + 1;
    redis.set.mockClear?.();
    redis.info = vi.fn().mockResolvedValue(`used_memory:${usedMemory}\r\nmaxmemory:100\r\n`);

    const mirror = await getStreamResumeMirror({
      resumeRequestHeaderValue: 'true',
      teamId,
      ...appSource,
      chatId
    });

    expect(mirror).toBeUndefined();
    expect(redis.info).toHaveBeenCalledTimes(1);
    expect(redis.set).toHaveBeenCalledWith(
      `${FASTGPT_REDIS_PREFIX}${getStreamResumeRedisKeys({ teamId, ...appSource, chatId }).keyOfUnavailable}`,
      JSON.stringify({
        reason: StreamResumeUnavailableReasonEnum.memoryPressure
      }),
      'PX',
      getStreamResumeTtlSeconds() * 1000
    );
  });

  it('should parse truthy stream resume request headers', () => {
    expect(isStreamResumeMirrorRequested('YES')).toBe(true);
    expect(isStreamResumeMirrorRequested('0')).toBe(false);
  });
});
