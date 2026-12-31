import { UsageItemTypeEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { UsageMeterWriteSchema } from '@fastgpt/global/support/wallet/usage/task';
import {
  modelCallCharges,
  sumUsageTokens,
  usageTokens
} from '@fastgpt/global/support/wallet/usage/tools';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import type {
  ChatCompletionMessageParam,
  ChatCompletionMessageToolCall,
  StreamResponseType
} from '@fastgpt/global/core/ai/llm/type';
import {
  ChatCompletionRequestMessageRoleEnum,
  ModelScopeEnum,
  ModelTypeEnum
} from '@fastgpt/global/core/ai/constants';
import { getErrText, UserConfigError } from '@fastgpt/global/common/error/utils';
import {
  MODERATION_BLOCKED_ERROR_MESSAGE,
  ModerationActionEnum
} from '@fastgpt/global/core/plugin/moderation/constants';
import type { LLMModelConfigType, LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';

// Mock dependencies
vi.mock('@fastgpt/service/core/ai/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/ai/config')>()),
  getAIApi: vi.fn(),
  getAiproxyScopeHeaders: vi.fn(() => ({}))
}));

vi.mock('@fastgpt/service/core/ai/llm/utils', () => ({
  loadRequestMessages: vi.fn()
}));

vi.mock('@fastgpt/service/common/string/tiktoken/index', () => ({
  countGptMessagesTokens: vi.fn()
}));

vi.mock('@fastgpt/service/core/ai/llm/promptCall', () => ({
  parsePromptToolCall: vi.fn((content: string) => ({
    answer: content,
    streamAnswer: '',
    toolCalls: undefined
  })),
  promptToolCallMessageRewrite: vi.fn((messages: any) => messages)
}));

vi.mock('@fastgpt/service/core/ai/record/controller', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/ai/record/controller')>()),
  createLLMRequestId: vi.fn(() => 'test-request-id'),
  saveLLMRequestRecord: vi.fn()
}));

vi.mock('@fastgpt/service/core/plugin/moderation/output', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@fastgpt/service/core/plugin/moderation/output')>();
  return {
    ...actual,
    checkOutputTextModeration: vi.fn(async () => ({ isPass: true })),
    checkToolParamsModeration: vi.fn(
      (...args: Parameters<typeof actual.checkToolParamsModeration>) =>
        actual.checkToolParamsModeration(...args)
    ),
    createStreamModerationBuffer: vi.fn(
      (...args: Parameters<typeof actual.createStreamModerationBuffer>) =>
        actual.createStreamModerationBuffer(...args)
    )
  };
});

vi.mock('@fastgpt/global/core/ai/llm/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/global/core/ai/llm/utils')>()),
  removeDatasetCiteText: vi.fn((text: string) => text),
  normalizeToolResponseContent: vi.fn((content: unknown) =>
    typeof content === 'string' ? content : JSON.stringify(content)
  ),
  getLLMSupportParams: vi.fn(() => ({
    vision: false,
    audio: false,
    video: false,
    multimodal: false,
    temperature: true,
    reasoning: false,
    reasoningEffort: false,
    reasoningEffortList: [],
    topP: true,
    stop: true,
    responseFormat: false,
    supportToolCall: true
  }))
}));

vi.mock('@fastgpt/service/core/ai/utils', () => ({
  computedMaxToken: vi.fn(({ maxToken }: { maxToken?: number }) => maxToken || 4096),
  computedTemperature: vi.fn(({ temperature }: { temperature: number }) => temperature),
  parseLLMStreamResponse: vi.fn(),
  parseReasoningContent: vi.fn((content: string) => ['', content])
}));

// Import mocked modules
import { getAIApi } from '@fastgpt/service/core/ai/config';
import { loadRequestMessages } from '@fastgpt/service/core/ai/llm/utils';
import { buildMediaAttachmentAnchorPart } from '@fastgpt/service/core/ai/llm/mediaAttachmentAnchor';
import { countGptMessagesTokens } from '@fastgpt/service/common/string/tiktoken/index';
import { parseLLMStreamResponse, parseReasoningContent } from '@fastgpt/service/core/ai/utils';
import { getLLMSupportParams } from '@fastgpt/global/core/ai/llm/utils';
import { promptToolCallMessageRewrite } from '@fastgpt/service/core/ai/llm/promptCall';
import { saveLLMRequestRecord } from '@fastgpt/service/core/ai/record/controller';
import {
  checkOutputTextModeration,
  checkToolParamsModeration
} from '@fastgpt/service/core/plugin/moderation/output';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';

import { createLLMResponse as rawCreateLLMResponse } from '@fastgpt/service/core/ai/llm/request';

const mockGetAIApi = vi.mocked(getAIApi);
const mockLoadRequestMessages = vi.mocked(loadRequestMessages);
const mockCountGptMessagesTokens = vi.mocked(countGptMessagesTokens);
const mockParseLLMStreamResponse = vi.mocked(parseLLMStreamResponse);
const mockParseReasoningContent = vi.mocked(parseReasoningContent);
const mockGetLLMSupportParams = vi.mocked(getLLMSupportParams);
const mockPromptToolCallMessageRewrite = vi.mocked(promptToolCallMessageRewrite);
const mockSaveLLMRequestRecord = vi.mocked(saveLLMRequestRecord);
const mockCheckOutputTextModeration = vi.mocked(checkOutputTextModeration);

/** 为请求测试补齐默认团队，同时保留生产入口其余参数的真实类型约束。 */
const createLLMResponse = (
  args: Omit<Parameters<typeof rawCreateLLMResponse>[0], 'teamId'> & { teamId?: string }
) => rawCreateLLMResponse({ ...args, teamId: args.teamId ?? 'team_1' });

const createMockAIApiResult = (
  ai: any,
  requestMeta = {
    usedUserOpenAIKey: false,
    baseUrl: 'https://system.example.com/v1'
  }
) =>
  ({
    ai,
    requestMeta
  }) as any;

const defaultSupportParams = {
  vision: false,
  audio: false,
  video: false,
  multimodal: false,
  temperature: true,
  reasoning: false,
  reasoningEffort: false,
  reasoningEffortList: [] as ('none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh')[],
  topP: true,
  stop: true,
  responseFormat: false,
  supportToolCall: true
};

// Helper to create mock model data
const createMockModelData = (
  overrides?: Partial<Omit<LLMModelDataType, 'config'>> & {
    config?: Partial<LLMModelConfigType>;
  }
): LLMModelDataType => ({
  modelId: '68ad85a7463006c963799a05',
  type: ModelTypeEnum.llm,
  provider: 'openai',
  model: 'gpt-4',
  name: 'GPT-4',
  isActive: true,
  scope: ModelScopeEnum.system,
  ...overrides,
  config: {
    maxContext: 128000,
    maxResponse: 4096,
    quoteMaxToken: 60000,
    functionCall: true,
    toolChoice: true,
    reasoning: false,
    ...overrides?.config
  }
});

// Helper to create async generator for stream response
async function* createAsyncGenerator<T>(items: T[]): AsyncGenerator<T, void, unknown> {
  for (const item of items) {
    yield item;
  }
}

// Helper to create mock stream response
const wrapMockStreamResponse = (
  generator: AsyncGenerator<any, void, unknown>
): StreamResponseType => {
  const controller = new AbortController();
  vi.spyOn(controller, 'abort');
  const partial: Partial<StreamResponseType> = Object.assign(generator, { controller });
  return partial as StreamResponseType;
};

const createMockStreamResponse = (chunks: any[]): StreamResponseType =>
  wrapMockStreamResponse(createAsyncGenerator(chunks));

describe('createLLMResponse', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    // Default mock setup
    mockLoadRequestMessages.mockImplementation(async ({ messages }: any) => messages as any);
    mockCountGptMessagesTokens.mockResolvedValue(100);
    mockParseReasoningContent.mockImplementation((content: string) => ['', content]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('User key routing', () => {
    it('preserves the actual user-key classification and partial output after a stream read fails', async () => {
      const { parseLLMStreamResponse } = await vi.importActual<
        typeof import('@fastgpt/service/core/ai/utils')
      >('@fastgpt/service/core/ai/utils');
      mockParseLLMStreamResponse.mockImplementationOnce(parseLLMStreamResponse);
      const error = new Error('upstream disconnected');
      async function* chunks() {
        yield { choices: [{ delta: { content: 'partial' }, finish_reason: null }] };
        throw error;
      }
      const response = Object.assign(chunks(), { controller: { abort: vi.fn() } });
      mockGetAIApi.mockReturnValue(
        createMockAIApiResult(
          { chat: { completions: { create: vi.fn().mockResolvedValue(response) } } },
          { usedUserOpenAIKey: true, baseUrl: 'https://user.example.com/v1' }
        )
      );

      const result = await createLLMResponse({
        throwError: false,
        saveLLMResponseRecord: false,
        body: { model: createMockModelData(), messages: [], stream: true }
      });

      expect(result.error).toBeInstanceOf(UserConfigError);
      expect(result.error.cause).toBe(error);
      expect(result.answerText).toBe('partial');
      expect(result.usage.usedUserOpenAIKey).toBe(true);
      expect(result.finish_reason).toBe('error');
    });

    const mockTextResponse = {
      choices: [
        {
          message: {
            role: 'assistant',
            content: 'ok'
          },
          finish_reason: 'stop'
        }
      ],
      usage: {
        prompt_tokens: 1,
        completion_tokens: 1,
        total_tokens: 2
      }
    };

    it('should ignore user baseUrl when user key is missing', async () => {
      const modelData = createMockModelData({
        requestUrl: 'https://model.example.com/v1/chat/completions',
        requestAuth: 'model-key'
      });
      const createMock = vi.fn().mockResolvedValue(mockTextResponse);
      mockGetAIApi.mockReturnValue(
        createMockAIApiResult(
          {
            chat: {
              completions: {
                create: createMock
              }
            }
          },
          {
            usedUserOpenAIKey: false,
            baseUrl: 'https://model.example.com/v1'
          }
        )
      );

      const result = await createLLMResponse({
        userKey: {
          baseUrl: 'https://user.example.com/v1'
        } as any,
        body: {
          model: modelData,
          messages: [{ role: ChatCompletionRequestMessageRoleEnum.User, content: 'hi' }],
          stream: false
        }
      });

      expect(result.usage.usedUserOpenAIKey).toBe(false);
      expect(mockGetAIApi).toHaveBeenCalledWith({
        userKey: {
          baseUrl: 'https://user.example.com/v1'
        },
        timeout: 600000
      });
      expect(createMock.mock.calls[0][1]).toMatchObject({
        path: 'https://model.example.com/v1/chat/completions',
        headers: {
          Authorization: 'Bearer model-key'
        }
      });
      expect(mockSaveLLMRequestRecord).toHaveBeenCalledWith(
        expect.objectContaining({
          response: expect.objectContaining({
            usage: expect.not.objectContaining({
              usedUserOpenAIKey: expect.anything()
            })
          })
        })
      );
    });

    it('should use user key and default OpenAI baseUrl when only user key is provided', async () => {
      const createMock = vi.fn().mockResolvedValue(mockTextResponse);
      mockGetAIApi.mockReturnValue(
        createMockAIApiResult(
          {
            chat: {
              completions: {
                create: createMock
              }
            }
          },
          {
            usedUserOpenAIKey: true,
            baseUrl: 'https://api.openai.com/v1'
          }
        )
      );

      const result = await createLLMResponse({
        userKey: {
          key: 'user-key'
        } as any,
        body: {
          model: createMockModelData(),
          messages: [{ role: ChatCompletionRequestMessageRoleEnum.User, content: 'hi' }],
          stream: false
        }
      });

      expect(result.usage.usedUserOpenAIKey).toBe(true);
      expect(mockGetAIApi).toHaveBeenCalledWith({
        userKey: {
          key: 'user-key'
        },
        timeout: 600000
      });
      expect(createMock.mock.calls[0][1]).not.toHaveProperty('path');
      expect(createMock.mock.calls[0][1].headers).not.toHaveProperty('Authorization');
      expect(mockSaveLLMRequestRecord).toHaveBeenCalledWith(
        expect.objectContaining({
          response: expect.objectContaining({
            usage: expect.not.objectContaining({
              usedUserOpenAIKey: expect.anything()
            })
          })
        })
      );
    });

    it('should pass custom timeout to the AI client', async () => {
      const createMock = vi.fn().mockResolvedValue(mockTextResponse);
      mockGetAIApi.mockReturnValue(
        createMockAIApiResult({
          chat: {
            completions: {
              create: createMock
            }
          }
        })
      );

      await createLLMResponse({
        timeout: 15_000,
        body: {
          model: createMockModelData(),
          messages: [{ role: ChatCompletionRequestMessageRoleEnum.User, content: 'hi' }],
          stream: false
        }
      });

      expect(mockGetAIApi).toHaveBeenCalledWith({
        userKey: undefined,
        timeout: 15_000
      });
    });

    it('should not save usage when user request fails', async () => {
      const createMock = vi.fn().mockRejectedValue(new Error('upstream failed'));
      mockGetAIApi.mockReturnValue(
        createMockAIApiResult(
          {
            chat: {
              completions: {
                create: createMock
              }
            }
          },
          {
            usedUserOpenAIKey: true,
            baseUrl: 'https://api.openai.com/v1'
          }
        )
      );

      const result = await createLLMResponse({
        throwError: false,
        userKey: {
          key: 'user-key'
        } as any,
        body: {
          model: createMockModelData(),
          messages: [{ role: ChatCompletionRequestMessageRoleEnum.User, content: 'hi' }],
          stream: false
        }
      });

      expect(result.usage).toEqual({
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: undefined,
        cacheCreationTokens: undefined,
        usedUserOpenAIKey: false
      });
      expect(mockSaveLLMRequestRecord).toHaveBeenCalledWith(
        expect.objectContaining({
          response: expect.objectContaining({
            error: expect.stringContaining('您的 OpenAI key 出错了')
          })
        })
      );
      expect(mockSaveLLMRequestRecord.mock.calls[0][0].response).not.toHaveProperty('usage');
    });

    it('should skip saving error record when saveLLMResponseRecord is false', async () => {
      const createMock = vi.fn().mockRejectedValue(new Error('upstream failed'));
      mockGetAIApi.mockReturnValue(
        createMockAIApiResult({
          chat: {
            completions: {
              create: createMock
            }
          }
        })
      );

      const result = await createLLMResponse({
        throwError: false,
        saveLLMResponseRecord: false,
        body: {
          model: createMockModelData(),
          messages: [{ role: ChatCompletionRequestMessageRoleEnum.User, content: 'hi' }],
          stream: false
        }
      });

      expect(result.finish_reason).toBe('error');
      expect(mockSaveLLMRequestRecord).not.toHaveBeenCalled();
    });
  });

  describe('Non-stream text output', () => {
    it.each([false, true])(
      'should redact empty-response logs and persisted hints with user key=%s',
      async (usedUserOpenAIKey) => {
        const logger = getLogger(LogCategories.MODULE.AI.LLM);
        const log = vi
          .spyOn(logger, usedUserOpenAIKey ? 'warn' : 'error')
          .mockImplementation(() => {});
        const base64 = 'A'.repeat(1_000_000);
        const messages: ChatCompletionMessageParam[] = [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Analyze these media files.' },
              { type: 'image_url', image_url: { url: `data:image/png;base64,${base64}` } },
              { type: 'input_audio', input_audio: { data: base64, format: 'wav' } },
              { type: 'video_url', video_url: { url: `data:video/mp4;base64,${base64}` } }
            ]
          }
        ];
        const create = vi.fn().mockResolvedValue({
          choices: [{ message: { role: 'assistant', content: null }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 20, completion_tokens: 0, total_tokens: 20 }
        });
        mockGetAIApi.mockReturnValue(
          createMockAIApiResult(
            { chat: { completions: { create } } },
            { usedUserOpenAIKey, baseUrl: 'https://system.example.com/v1' }
          )
        );
        const result = await createLLMResponse({
          body: { model: createMockModelData(), messages, stream: false }
        });
        const expectedMessages = [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Analyze these media files.' },
              { type: 'image_url', image_url: { url: 'data:image/png;base64,[base64 omitted]' } },
              { type: 'input_audio', input_audio: { data: '[base64 omitted]', format: 'wav' } },
              { type: 'video_url', video_url: { url: 'data:video/mp4;base64,[base64 omitted]' } }
            ]
          }
        ];
        expect(log).toHaveBeenCalledExactlyOnceWith(
          usedUserOpenAIKey ? 'User LLM response empty' : 'LLM response empty',
          expect.objectContaining({
            [usedUserOpenAIKey ? 'requestBody' : 'data']: expect.objectContaining({
              messages: expectedMessages
            }),
            finish_reason: 'stop'
          })
        );
        expect(JSON.stringify(log.mock.calls)).not.toContain(base64);
        expect(result.responseEmptyTip).toEqual(
          usedUserOpenAIKey ? '您的 OpenAI key 没有响应' : 'chat:LLM_model_response_empty'
        );
        expect(result.responseEmptyTip).not.toContain(base64);
        expect(mockSaveLLMRequestRecord).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            response: expect.objectContaining({ error: result.responseEmptyTip })
          })
        );
        expect(JSON.stringify(mockSaveLLMRequestRecord.mock.calls[0][0].response)).not.toContain(
          base64
        );
        expect(create.mock.calls[0][0].messages).toEqual(messages);
      }
    );

    it.each([
      [{ prompt_tokens: 7, completion_tokens: 0 }, 7, 100],
      [{ prompt_tokens: 7, completion_tokens: 0, total_tokens: 7 }, 7, 100],
      [{ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }, 100, 100],
      [{ prompt_tokens: 7 }, 7, 100],
      [{ total_tokens: 37 }, 100, 100],
      [{ total_tokens: 0 }, 100, 100],
      [{ prompt_tokens: 0, completion_tokens: 2 }, 100, 2],
      [{ completion_tokens: 0 }, 100, 100]
    ] as const)(
      'records the final pricing counts when the model uses estimates %j',
      async (usage, inputTokens, outputTokens) => {
        const create = vi.fn().mockResolvedValue({
          choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage
        });
        mockGetAIApi.mockReturnValue(createMockAIApiResult({ chat: { completions: { create } } }));
        const result = await createLLMResponse({
          body: {
            model: createMockModelData(),
            messages: [{ role: 'user', content: 'Hi' }],
            stream: false
          }
        });
        expect(result.usage).toMatchObject({
          inputTokens,
          outputTokens
        });
        const rows = modelCallCharges(result.usage, 3);
        expect(rows).toMatchObject([{ inputTokens, outputTokens, totalPoints: 3 }]);
        expect(sumUsageTokens(rows)).toBe(inputTokens + outputTokens);
      }
    );
    it('keeps an upstream total when pricing uses both reported directions', async () => {
      const usage = { prompt_tokens: 5, completion_tokens: 2, total_tokens: 12 };
      const create = vi.fn().mockResolvedValue({
        choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage
      });
      mockGetAIApi.mockReturnValue(createMockAIApiResult({ chat: { completions: { create } } }));
      const result = await createLLMResponse({
        body: {
          model: createMockModelData(),
          messages: [{ role: 'user', content: 'Hi' }],
          stream: false
        }
      });
      expect(result.usage.calls).toMatchObject([{ totalTokens: usage.total_tokens }]);
    });
    it('should normalize split assistant fields before sending request', async () => {
      const mockResponse = {
        choices: [
          {
            message: {
              role: 'assistant',
              content: 'ok'
            },
            finish_reason: 'stop'
          }
        ],
        usage: {
          prompt_tokens: 10,
          completion_tokens: 2,
          total_tokens: 12
        }
      };
      const createMock = vi.fn().mockResolvedValue(mockResponse);
      mockGetAIApi.mockReturnValue(
        createMockAIApiResult({
          chat: {
            completions: {
              create: createMock
            }
          }
        })
      );

      const toolCall: ChatCompletionMessageToolCall = {
        id: 'call_update_plan',
        type: 'function',
        function: {
          name: 'update_plan',
          arguments: '{"updates":[]}'
        }
      };

      await createLLMResponse({
        body: {
          model: createMockModelData(),
          messages: [
            { role: ChatCompletionRequestMessageRoleEnum.User, content: 'make a plan' },
            {
              role: ChatCompletionRequestMessageRoleEnum.Assistant,
              reasoning_content: 'Need to create a plan.'
            },
            {
              role: ChatCompletionRequestMessageRoleEnum.Assistant,
              tool_calls: [toolCall]
            },
            {
              role: ChatCompletionRequestMessageRoleEnum.Tool,
              tool_call_id: 'call_update_plan',
              content: 'Created active plan.'
            }
          ],
          tools: [
            {
              type: 'function',
              function: {
                name: 'update_plan',
                description: 'Update plan',
                parameters: {
                  type: 'object',
                  properties: {}
                }
              }
            }
          ],
          stream: false
        }
      });

      expect(createMock.mock.calls[0][0].messages).toEqual([
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'make a plan' },
        {
          role: ChatCompletionRequestMessageRoleEnum.Assistant,
          reasoning_content: 'Need to create a plan.',
          tool_calls: [toolCall]
        },
        {
          role: ChatCompletionRequestMessageRoleEnum.Tool,
          tool_call_id: 'call_update_plan',
          content: 'Created active plan.'
        }
      ]);
    });

    it('should handle simple non-stream text response', async () => {
      const mockResponse = {
        choices: [
          {
            message: {
              role: 'assistant',
              content: 'Hello! How can I help you?'
            },
            finish_reason: 'stop'
          }
        ],
        usage: {
          prompt_tokens: 10,
          completion_tokens: 8,
          total_tokens: 18
        }
      };

      const mockAI = {
        chat: {
          completions: {
            create: vi.fn().mockResolvedValue(mockResponse)
          }
        }
      };
      mockGetAIApi.mockReturnValue(createMockAIApiResult(mockAI));

      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Hello' }
      ];

      let streamedText = '';
      const result = await createLLMResponse({
        body: {
          model: createMockModelData(),
          messages,
          stream: false
        },
        onStreaming: ({ text }) => {
          streamedText += text;
        }
      });

      expect(result.isStreamResponse).toBe(false);
      expect(result.answerText).toBe('Hello! How can I help you?');
      expect(result.reasoningText).toBe('');
      expect(result.finish_reason).toBe('stop');
      expect(result.toolCalls).toBeUndefined();
      expect(streamedText).toBe('Hello! How can I help you?');
    });

    it('should skip saving request record when saveLLMResponseRecord is false', async () => {
      const mockResponse = {
        choices: [
          {
            message: {
              role: 'assistant',
              content: 'Internal helper response'
            },
            finish_reason: 'stop'
          }
        ],
        usage: {
          prompt_tokens: 5,
          completion_tokens: 3,
          total_tokens: 8
        }
      };

      const mockAI = {
        chat: {
          completions: {
            create: vi.fn().mockResolvedValue(mockResponse)
          }
        }
      };
      mockGetAIApi.mockReturnValue(createMockAIApiResult(mockAI));

      const result = await createLLMResponse({
        saveLLMResponseRecord: false,
        body: {
          model: createMockModelData(),
          messages: [
            { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Generate title' }
          ],
          stream: false
        }
      });

      expect(result.answerText).toBe('Internal helper response');
      expect(result.usage).toEqual({
        inputTokens: 5,
        outputTokens: 3,
        cacheReadTokens: undefined,
        cacheCreationTokens: undefined,
        usedUserOpenAIKey: false
      });
      expect(mockSaveLLMRequestRecord).not.toHaveBeenCalled();
    });

    it('should fill stop finish reason for non-stream response when finish reason is missing', async () => {
      const mockResponse = {
        choices: [
          {
            message: {
              role: 'assistant',
              content: 'Hello without finish reason'
            },
            finish_reason: null
          }
        ],
        usage: {
          prompt_tokens: 10,
          completion_tokens: 4,
          total_tokens: 14
        }
      };

      const mockAI = {
        chat: {
          completions: {
            create: vi.fn().mockResolvedValue(mockResponse)
          }
        }
      };
      mockGetAIApi.mockReturnValue(createMockAIApiResult(mockAI));

      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Hello' }
      ];

      const result = await createLLMResponse({
        body: {
          model: createMockModelData(),
          messages,
          stream: false
        }
      });

      expect(result.answerText).toBe('Hello without finish reason');
      expect(result.finish_reason).toBe('stop');
      expect(result.error).toBeUndefined();
      expect(mockSaveLLMRequestRecord).toHaveBeenCalledWith(
        expect.objectContaining({
          response: expect.objectContaining({
            answerText: 'Hello without finish reason',
            finish_reason: 'stop',
            error: undefined
          })
        })
      );
    });

    it('should handle non-stream response with null content', async () => {
      const mockResponse = {
        choices: [
          {
            message: {
              role: 'assistant',
              content: null
            },
            finish_reason: 'stop'
          }
        ],
        usage: {
          prompt_tokens: 10,
          completion_tokens: 0,
          total_tokens: 10
        }
      };

      const mockAI = {
        chat: {
          completions: {
            create: vi.fn().mockResolvedValue(mockResponse)
          }
        }
      };
      mockGetAIApi.mockReturnValue(createMockAIApiResult(mockAI));

      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Hello' }
      ];

      const result = await createLLMResponse({
        body: {
          model: createMockModelData(),
          messages,
          stream: false
        }
      });

      expect(result.answerText).toBe('');
      expect(result.responseEmptyTip).toBeDefined();
    });
  });

  describe('Stream text output', () => {
    it.each([
      { rounds: [undefined], totals: [200] },
      { rounds: [{ prompt_tokens: 7, completion_tokens: 3 }, {}], totals: [10, undefined] },
      { rounds: [{ prompt_tokens: 7, completion_tokens: 3, total_tokens: null }], totals: [10] },
      { rounds: [{ prompt_tokens: 7.5, completion_tokens: 3 }], totals: [103] },
      { rounds: [{ prompt_tokens: 7, completion_tokens: -1 }], totals: [107] },
      { rounds: [{ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }], totals: [200] },
      { rounds: [{ prompt_tokens: 7 }], totals: [107] },
      { rounds: [{ prompt_tokens: 7, completion_tokens: 0 }], totals: [107] },
      { rounds: [undefined, { total_tokens: 14 }], totals: [undefined, 200] },
      { rounds: [undefined, undefined], totals: [undefined, 200] },
      { rounds: [{ total_tokens: 0 }, {}], totals: [0, 200] },
      { rounds: [{ prompt_tokens: 7, completion_tokens: 0 }, {}], totals: [7, 100] },
      { rounds: [{ completion_tokens: 5 }, { completion_tokens: 3 }], totals: [5, 103] },
      {
        rounds: [
          { prompt_tokens: 7, completion_tokens: 0, total_tokens: 7 },
          { prompt_tokens: 5, completion_tokens: 0, total_tokens: 5 }
        ],
        totals: [7, 105]
      }
    ])(
      'meters stream usage frames independently of text chunks: $rounds',
      async ({ rounds, totals }) => {
        const { parseLLMStreamResponse } = await vi.importActual<
          typeof import('@fastgpt/service/core/ai/utils')
        >('@fastgpt/service/core/ai/utils');
        const create = vi.fn();
        rounds.forEach((usage, index) => {
          mockParseLLMStreamResponse.mockImplementationOnce(parseLLMStreamResponse);
          const finish_reason = index === rounds.length - 1 ? 'stop' : 'length';
          create.mockResolvedValueOnce(
            createMockStreamResponse([
              { choices: [{ delta: { content: 'ok' }, finish_reason: null }], usage: null },
              { choices: [{ delta: {}, finish_reason }] },
              ...(usage ? [{ choices: [], usage }] : [])
            ])
          );
        });
        mockGetAIApi.mockReturnValue(createMockAIApiResult({ chat: { completions: { create } } }));
        const result = await createLLMResponse({
          maxContinuations: rounds.length,
          body: {
            model: createMockModelData(),
            messages: [{ role: 'user', content: 'Hi' }],
            stream: true
          }
        });
        expect(result.answerText).toBe('ok'.repeat(rounds.length));
        const rows = modelCallCharges(result.usage, 3);
        expect(rows.map(usageTokens)).toEqual(totals);
        for (const row of rows) {
          expect(row.cacheReadTokens).toBeUndefined();
          expect(row.cacheCreationTokens).toBeUndefined();
          UsageMeterWriteSchema.parse({
            ...row,
            itemType: UsageItemTypeEnum.chat,
            modelId: 'model'
          });
        }
        expect(sumUsageTokens(rows)).toBe(
          totals.reduce<number>((sum, value) => sum + (value ?? 0), 0)
        );
      }
    );

    it('should handle simple stream text response', async () => {
      const chunks = [
        {
          choices: [{ delta: { role: 'assistant', content: 'Hello' }, finish_reason: null }]
        },
        {
          choices: [{ delta: { content: ' World' }, finish_reason: null }]
        },
        {
          choices: [{ delta: { content: '!' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 }
        }
      ];

      const mockStreamResponse = createMockStreamResponse(chunks);
      const mockAI = {
        chat: {
          completions: {
            create: vi.fn().mockResolvedValue(mockStreamResponse)
          }
        }
      };
      mockGetAIApi.mockReturnValue(createMockAIApiResult(mockAI));

      // Mock parseLLMStreamResponse
      let contentBuffer = '';
      mockParseLLMStreamResponse.mockReturnValue({
        parsePart: ({ part }: { part: any }) => {
          const content = part.choices?.[0]?.delta?.content || '';
          contentBuffer += content;
          return {
            reasoningContent: '',
            content,
            responseContent: content,
            finishReason: part.choices?.[0]?.finish_reason || null
          };
        },
        getResponseData: () => ({
          error: undefined,
          reasoningContent: '',
          content: contentBuffer,
          finish_reason: 'stop' as const,
          usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 }
        }),
        updateFinishReason: vi.fn(),
        updateError: vi.fn()
      });

      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Hi' }
      ];

      let streamedText = '';
      const result = await createLLMResponse({
        body: {
          model: createMockModelData(),
          messages,
          stream: true
        },
        onStreaming: ({ text }) => {
          streamedText += text;
        }
      });

      expect(result.isStreamResponse).toBe(true);
      expect(result.answerText).toBe('Hello World!');
      expect(result.finish_reason).toBe('stop');
      expect(streamedText).toBe('Hello World!');
    });

    it('should fill abnormal close finish reason for partial stream response when finish reason is missing', async () => {
      const chunks = [
        {
          choices: [
            { delta: { role: 'assistant', content: 'Partial answer' }, finish_reason: null }
          ]
        }
      ];

      const mockStreamResponse = createMockStreamResponse(chunks);
      const mockAI = {
        chat: {
          completions: {
            create: vi.fn().mockResolvedValue(mockStreamResponse)
          }
        }
      };
      mockGetAIApi.mockReturnValue(createMockAIApiResult(mockAI));

      let contentBuffer = '';
      mockParseLLMStreamResponse.mockReturnValue({
        parsePart: ({ part }: { part: any }) => {
          const content = part.choices?.[0]?.delta?.content || '';
          contentBuffer += content;
          return {
            reasoningContent: '',
            content,
            responseContent: content,
            finishReason: part.choices?.[0]?.finish_reason || null
          };
        },
        getResponseData: () => ({
          error: undefined,
          reasoningContent: '',
          content: contentBuffer,
          finish_reason: null,
          usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 }
        }),
        updateFinishReason: vi.fn(),
        updateError: vi.fn()
      });

      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Hi' }
      ];

      let streamedText = '';
      const result = await createLLMResponse({
        throwError: false,
        body: {
          model: createMockModelData(),
          messages,
          stream: true
        },
        onStreaming: ({ text }) => {
          streamedText += text;
        }
      });

      expect(result.answerText).toBe('Partial answer');
      expect(result.finish_reason).toBe('abnormal_close');
      expect(result.error).toBeUndefined();
      expect(result.responseEmptyTip).toBeUndefined();
      expect(streamedText).toBe('Partial answer');
      expect(mockSaveLLMRequestRecord).toHaveBeenCalledWith(
        expect.objectContaining({
          response: expect.objectContaining({
            answerText: 'Partial answer',
            finish_reason: 'abnormal_close',
            error: undefined
          })
        })
      );
    });

    it('should handle stream response abort', async () => {
      const chunks = [
        {
          choices: [{ delta: { role: 'assistant', content: 'Hello' }, finish_reason: null }]
        },
        {
          choices: [{ delta: { content: ' World' }, finish_reason: null }]
        }
      ];

      const mockStreamResponse = createMockStreamResponse(chunks);
      const mockAI = {
        chat: {
          completions: {
            create: vi.fn().mockResolvedValue(mockStreamResponse)
          }
        }
      };
      mockGetAIApi.mockReturnValue(createMockAIApiResult(mockAI));

      let contentBuffer = '';
      let currentFinishReason: any = null;
      mockParseLLMStreamResponse.mockReturnValue({
        parsePart: ({ part }: { part: any }) => {
          const content = part.choices?.[0]?.delta?.content || '';
          contentBuffer += content;
          return {
            reasoningContent: '',
            content,
            responseContent: content,
            finishReason: part.choices?.[0]?.finish_reason || null
          };
        },
        getResponseData: () => ({
          error: undefined,
          reasoningContent: '',
          content: contentBuffer,
          finish_reason: currentFinishReason,
          usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 }
        }),
        updateFinishReason: (reason: any) => {
          currentFinishReason = reason;
        },
        updateError: vi.fn()
      });

      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Hi' }
      ];

      let callCount = 0;
      const result = await createLLMResponse({
        body: {
          model: createMockModelData(),
          messages,
          stream: true
        },
        isAborted: () => {
          callCount++;
          return callCount > 1; // Abort after first chunk
        }
      });

      expect(result.finish_reason).toBe('close');
    });
  });

  describe('Reasoning (thinking) output', () => {
    it('should handle non-stream response with reasoning_content', async () => {
      const mockResponse = {
        choices: [
          {
            message: {
              role: 'assistant',
              content: 'The answer is 4.',
              reasoning_content: 'Let me think... 2 + 2 = 4'
            },
            finish_reason: 'stop'
          }
        ],
        usage: {
          prompt_tokens: 10,
          completion_tokens: 20,
          total_tokens: 30
        }
      };

      const mockAI = {
        chat: {
          completions: {
            create: vi.fn().mockResolvedValue(mockResponse)
          }
        }
      };
      mockGetAIApi.mockReturnValue(createMockAIApiResult(mockAI));

      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'What is 2 + 2?' }
      ];

      let reasoningText = '';
      let answerText = '';
      const result = await createLLMResponse({
        body: {
          model: createMockModelData(),
          messages,
          stream: false
        },
        onReasoning: ({ text }) => {
          reasoningText += text;
        },
        onStreaming: ({ text }) => {
          answerText += text;
        }
      });

      expect(result.answerText).toBe('The answer is 4.');
      expect(result.reasoningText).toBe('Let me think... 2 + 2 = 4');
      expect(reasoningText).toBe('Let me think... 2 + 2 = 4');
      expect(answerText).toBe('The answer is 4.');
    });

    it('should handle non-stream response with think tag in content', async () => {
      mockParseReasoningContent.mockReturnValue(['Thinking process here', 'Final answer']);

      const mockResponse = {
        choices: [
          {
            message: {
              role: 'assistant',
              content: '<think>Thinking process here</think>Final answer'
            },
            finish_reason: 'stop'
          }
        ],
        usage: {
          prompt_tokens: 10,
          completion_tokens: 15,
          total_tokens: 25
        }
      };

      const mockAI = {
        chat: {
          completions: {
            create: vi.fn().mockResolvedValue(mockResponse)
          }
        }
      };
      mockGetAIApi.mockReturnValue(createMockAIApiResult(mockAI));

      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Think about this' }
      ];

      const result = await createLLMResponse({
        body: {
          model: createMockModelData({ config: { reasoning: true } }),
          messages,
          stream: false
        }
      });

      expect(result.answerText).toBe('Final answer');
      expect(result.reasoningText).toBe('Thinking process here');
    });

    it('should handle stream response with reasoning_content', async () => {
      const chunks = [
        {
          choices: [
            { delta: { role: 'assistant', reasoning_content: 'Let me ' }, finish_reason: null }
          ]
        },
        {
          choices: [{ delta: { reasoning_content: 'think...' }, finish_reason: null }]
        },
        {
          choices: [{ delta: { content: 'The answer ' }, finish_reason: null }]
        },
        {
          choices: [{ delta: { content: 'is 4.' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 15, total_tokens: 25 }
        }
      ];

      const mockStreamResponse = createMockStreamResponse(chunks);
      const mockAI = {
        chat: {
          completions: {
            create: vi.fn().mockResolvedValue(mockStreamResponse)
          }
        }
      };
      mockGetAIApi.mockReturnValue(createMockAIApiResult(mockAI));

      let contentBuffer = '';
      let reasoningBuffer = '';
      mockParseLLMStreamResponse.mockReturnValue({
        parsePart: ({ part }: { part: any }) => {
          const content = part.choices?.[0]?.delta?.content || '';
          const reasoning = part.choices?.[0]?.delta?.reasoning_content || '';
          contentBuffer += content;
          reasoningBuffer += reasoning;
          return {
            reasoningContent: reasoning,
            content,
            responseContent: content,
            finishReason: part.choices?.[0]?.finish_reason || null
          };
        },
        getResponseData: () => ({
          error: undefined,
          reasoningContent: reasoningBuffer,
          content: contentBuffer,
          finish_reason: 'stop' as const,
          usage: { prompt_tokens: 10, completion_tokens: 15, total_tokens: 25 }
        }),
        updateFinishReason: vi.fn(),
        updateError: vi.fn()
      });

      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'What is 2 + 2?' }
      ];

      let reasoningText = '';
      let answerText = '';
      const result = await createLLMResponse({
        body: {
          model: createMockModelData(),
          messages,
          stream: true
        },
        onReasoning: ({ text }) => {
          reasoningText += text;
        },
        onStreaming: ({ text }) => {
          answerText += text;
        }
      });

      expect(result.answerText).toBe('The answer is 4.');
      expect(result.reasoningText).toBe('Let me think...');
      expect(reasoningText).toBe('Let me think...');
      expect(answerText).toBe('The answer is 4.');
    });
  });

  describe('Tool call output', () => {
    it('should handle non-stream tool call response', async () => {
      const mockToolCalls: ChatCompletionMessageToolCall[] = [
        {
          id: 'call_123',
          type: 'function',
          function: {
            name: 'get_weather',
            arguments: '{"location": "Beijing"}'
          }
        }
      ];

      const mockResponse = {
        choices: [
          {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: mockToolCalls
            },
            finish_reason: 'tool_calls'
          }
        ],
        usage: {
          prompt_tokens: 20,
          completion_tokens: 15,
          total_tokens: 35
        }
      };

      const mockAI = {
        chat: {
          completions: {
            create: vi.fn().mockResolvedValue(mockResponse)
          }
        }
      };
      mockGetAIApi.mockReturnValue(createMockAIApiResult(mockAI));

      const tools = [
        {
          type: 'function' as const,
          function: {
            name: 'get_weather',
            description: 'Get weather information',
            parameters: {
              type: 'object',
              properties: {
                location: { type: 'string' }
              }
            }
          }
        }
      ];

      const messages: ChatCompletionMessageParam[] = [
        {
          role: ChatCompletionRequestMessageRoleEnum.User,
          content: "What's the weather in Beijing?"
        }
      ];

      const toolCallResults: ChatCompletionMessageToolCall[] = [];
      const result = await createLLMResponse({
        body: {
          model: createMockModelData(),
          messages,
          tools,
          stream: false
        },
        onToolCall: ({ call }) => {
          toolCallResults.push(call);
        }
      });

      expect(result.toolCalls).toHaveLength(1);
      expect(result.toolCalls![0].function.name).toBe('get_weather');
      expect(result.toolCalls![0].function.arguments).toBe('{"location": "Beijing"}');
      expect(result.finish_reason).toBe('tool_calls');
      expect(toolCallResults).toHaveLength(1);
    });

    it('should handle stream tool call response', async () => {
      const chunks = [
        {
          choices: [
            {
              delta: {
                role: 'assistant',
                tool_calls: [{ index: 0, function: { name: 'get_weather', arguments: '' } }]
              },
              finish_reason: null
            }
          ]
        },
        {
          choices: [
            {
              delta: {
                tool_calls: [{ index: 0, function: { arguments: '{"loc' } }]
              },
              finish_reason: null
            }
          ]
        },
        {
          choices: [
            {
              delta: {
                tool_calls: [{ index: 0, function: { arguments: 'ation":' } }]
              },
              finish_reason: null
            }
          ]
        },
        {
          choices: [
            {
              delta: {
                tool_calls: [{ index: 0, function: { arguments: '"Beijing"}' } }]
              },
              finish_reason: 'tool_calls'
            }
          ],
          usage: { prompt_tokens: 20, completion_tokens: 15, total_tokens: 35 }
        }
      ];

      const mockStreamResponse = createMockStreamResponse(chunks);
      const mockAI = {
        chat: {
          completions: {
            create: vi.fn().mockResolvedValue(mockStreamResponse)
          }
        }
      };
      mockGetAIApi.mockReturnValue(createMockAIApiResult(mockAI));

      mockParseLLMStreamResponse.mockReturnValue({
        parsePart: ({ part }: { part: any }) => {
          return {
            reasoningContent: '',
            content: '',
            responseContent: '',
            finishReason: part.choices?.[0]?.finish_reason || null
          };
        },
        getResponseData: () => ({
          error: undefined,
          reasoningContent: '',
          content: '',
          finish_reason: 'tool_calls' as const,
          usage: { prompt_tokens: 20, completion_tokens: 15, total_tokens: 35 }
        }),
        updateFinishReason: vi.fn(),
        updateError: vi.fn()
      });

      const tools = [
        {
          type: 'function' as const,
          function: {
            name: 'get_weather',
            description: 'Get weather information',
            parameters: {
              type: 'object',
              properties: {
                location: { type: 'string' }
              }
            }
          }
        }
      ];

      const messages: ChatCompletionMessageParam[] = [
        {
          role: ChatCompletionRequestMessageRoleEnum.User,
          content: "What's the weather in Beijing?"
        }
      ];

      const toolCallResults: ChatCompletionMessageToolCall[] = [];
      const toolParamResults: string[] = [];
      const result = await createLLMResponse({
        body: {
          model: createMockModelData(),
          messages,
          tools,
          stream: true
        },
        onToolCall: ({ call }) => {
          toolCallResults.push(call);
        },
        onToolParam: ({ argsDelta }) => {
          toolParamResults.push(argsDelta);
        }
      });

      expect(result.toolCalls).toHaveLength(1);
      expect(result.toolCalls![0].function.name).toBe('get_weather');
      expect(result.finish_reason).toBe('tool_calls');
      expect(toolCallResults.length).toBeGreaterThan(0);
    });

    it('should log missing tool calls even when request records are disabled', async () => {
      const logError = vi
        .spyOn(getLogger(LogCategories.MODULE.AI.LLM), 'error')
        .mockImplementation(() => {});
      mockGetAIApi.mockReturnValue(
        createMockAIApiResult({
          chat: {
            completions: {
              create: vi.fn().mockResolvedValue({
                choices: [
                  {
                    message: { role: 'assistant', content: null, tool_calls: [] },
                    finish_reason: 'tool_calls'
                  }
                ]
              })
            }
          }
        })
      );

      const result = await createLLMResponse({
        throwError: false,
        saveLLMResponseRecord: false,
        body: { model: createMockModelData(), messages: [], stream: false }
      });

      expect(result.finish_reason).toBe('tool_calls');
      expect(result.error.message).toBe(
        'LLM tool call error: no valid tool calls matched the requested tools.'
      );
      expect(result.responseEmptyTip).toBeUndefined();
      expect(logError).toHaveBeenCalledExactlyOnceWith('LLM tool calls missing', {
        requestBody: expect.any(Object),
        message: result.error.message
      });
      expect(mockSaveLLMRequestRecord).not.toHaveBeenCalled();
    });

    it('should redact media and persist only the final tool result for invalid tool output', async () => {
      const controller = await vi.importActual<
        typeof import('@fastgpt/service/core/ai/record/controller')
      >('@fastgpt/service/core/ai/record/controller');
      mockSaveLLMRequestRecord.mockImplementationOnce(controller.saveLLMRequestRecord);
      const logError = vi
        .spyOn(getLogger(LogCategories.MODULE.AI.LLM), 'error')
        .mockImplementation(() => {});
      const imageUrl = `data:image/png;base64,${'A'.repeat(2_000_000)}`;
      const messages: ChatCompletionMessageParam[] = [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Describe this image.' },
            { type: 'image_url', image_url: { url: imageUrl } }
          ]
        }
      ];
      const toolCalls: ChatCompletionMessageToolCall[] = [
        {
          id: 'original_invalid_call',
          type: 'function',
          function: { name: 'unknown_tool', arguments: ' \t' }
        }
      ];
      const response = {
        choices: [
          {
            message: { role: 'assistant', content: 'original model answer', tool_calls: toolCalls },
            finish_reason: 'tool_calls'
          }
        ],
        usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 }
      };
      const originalResponse = structuredClone(response);
      const mockCreate = vi.fn().mockResolvedValue(response);
      mockGetAIApi.mockReturnValue(
        createMockAIApiResult({ chat: { completions: { create: mockCreate } } })
      );
      const result = await createLLMResponse({
        teamId: '507f1f77bcf86cd799439011',
        throwError: false,
        body: {
          model: createMockModelData(),
          messages,
          tools: [
            { type: 'function', function: { name: 'search', parameters: { type: 'object' } } }
          ],
          stream: false
        }
      });
      expect(result.finish_reason).toBe('tool_calls');
      expect(logError).toHaveBeenCalledExactlyOnceWith('LLM tool calls missing', {
        requestBody: expect.objectContaining({
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'Describe this image.' },
                {
                  type: 'image_url',
                  image_url: { url: 'data:image/png;base64,[base64 omitted]' }
                }
              ]
            }
          ]
        }),
        message: result.error.message
      });
      expect(mockCreate.mock.calls[0][0].messages).toEqual(messages);
      expect(JSON.stringify(logError.mock.calls)).not.toContain(imageUrl);
      await mockSaveLLMRequestRecord.mock.results[0].value;
      const record = await controller.getLLMRequestRecord(
        result.requestId,
        '507f1f77bcf86cd799439011'
      );
      expect(record?.response).toMatchObject({
        answerText: 'original model answer',
        finish_reason: 'tool_calls',
        usage: { inputTokens: 20, outputTokens: 5 }
      });
      expect(record?.response?.usage).not.toHaveProperty('cacheReadTokens');
      expect(record?.response?.usage).not.toHaveProperty('cacheCreationTokens');
      expect(record?.response).not.toHaveProperty('error');
      expect(record?.response).not.toHaveProperty('toolCalls');
      expect(record?.body.messages[0].content[1].image_url.url).toBe(
        'data:image/png;base64,[base64 omitted]'
      );
      expect(response).toEqual(originalResponse);
    });

    it('should log only the request body and message when continued tool outputs are invalid', async () => {
      const logError = vi
        .spyOn(getLogger(LogCategories.MODULE.AI.LLM), 'error')
        .mockImplementation(() => {});
      const calls = ['unknown_first', 'unknown_tool'].map<ChatCompletionMessageToolCall>(
        (name, i) => ({
          id: `call_${i}`,
          type: 'function',
          function: { name, arguments: i === 0 ? '{"q":1}' : ' \t' }
        })
      );
      const create = vi.fn();
      calls.forEach((call, i) => {
        create.mockResolvedValueOnce({
          choices: [
            {
              message: { role: 'assistant', content: `part ${i}`, tool_calls: [call] },
              finish_reason: i === 0 ? 'length' : 'tool_calls'
            }
          ],
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }
        });
      });
      mockGetAIApi.mockReturnValue(createMockAIApiResult({ chat: { completions: { create } } }));
      const messages: ChatCompletionMessageParam[] = [{ role: 'user', content: 'Search.' }];
      const result = await createLLMResponse({
        throwError: false,
        maxContinuations: 2,
        body: {
          model: createMockModelData(),
          messages,
          tools: [
            { type: 'function', function: { name: 'search', parameters: { type: 'object' } } }
          ],
          stream: false
        }
      });

      expect(result.finish_reason).toBe('tool_calls');
      expect(result.error.message).toBe(
        'LLM tool call error: no valid tool calls matched the requested tools.'
      );
      expect(create).toHaveBeenCalledTimes(2);
      expect(logError).toHaveBeenCalledExactlyOnceWith('LLM tool calls missing', {
        requestBody: expect.objectContaining({ messages }),
        message: result.error.message
      });
      expect(mockSaveLLMRequestRecord).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          body: expect.objectContaining({ messages }),
          response: expect.objectContaining({
            finish_reason: 'tool_calls',
            error: undefined,
            usage: {
              inputTokens: 20,
              outputTokens: 4,
              cacheReadTokens: undefined,
              cacheCreationTokens: undefined
            }
          })
        })
      );
      expect(mockSaveLLMRequestRecord.mock.calls[0][0].response).not.toHaveProperty('toolCalls');
    });

    it('should handle multiple tool calls in non-stream response', async () => {
      const mockToolCalls: ChatCompletionMessageToolCall[] = [
        {
          id: 'call_1',
          type: 'function',
          function: {
            name: 'get_weather',
            arguments: '{"location": "Beijing"}'
          }
        },
        {
          id: 'call_2',
          type: 'function',
          function: {
            name: 'get_time',
            arguments: '{"timezone": "Asia/Shanghai"}'
          }
        }
      ];

      const mockResponse = {
        choices: [
          {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: mockToolCalls
            },
            finish_reason: 'tool_calls'
          }
        ],
        usage: {
          prompt_tokens: 25,
          completion_tokens: 30,
          total_tokens: 55
        }
      };

      const mockAI = {
        chat: {
          completions: {
            create: vi.fn().mockResolvedValue(mockResponse)
          }
        }
      };
      mockGetAIApi.mockReturnValue(createMockAIApiResult(mockAI));

      const tools = [
        {
          type: 'function' as const,
          function: {
            name: 'get_weather',
            description: 'Get weather',
            parameters: { type: 'object', properties: { location: { type: 'string' } } }
          }
        },
        {
          type: 'function' as const,
          function: {
            name: 'get_time',
            description: 'Get time',
            parameters: { type: 'object', properties: { timezone: { type: 'string' } } }
          }
        }
      ];

      const messages: ChatCompletionMessageParam[] = [
        {
          role: ChatCompletionRequestMessageRoleEnum.User,
          content: "What's the weather and time in Beijing?"
        }
      ];

      const result = await createLLMResponse({
        body: {
          model: createMockModelData(),
          messages,
          tools,
          stream: false
        }
      });

      expect(result.toolCalls).toHaveLength(2);
      expect(result.toolCalls![0].function.name).toBe('get_weather');
      expect(result.toolCalls![1].function.name).toBe('get_time');
    });
  });

  describe('Mixed output (text + tool calls)', () => {
    it('should handle response with both text and tool calls', async () => {
      const mockToolCalls: ChatCompletionMessageToolCall[] = [
        {
          id: 'call_123',
          type: 'function',
          function: {
            name: 'search',
            arguments: '{"query": "AI news"}'
          }
        }
      ];

      const mockResponse = {
        choices: [
          {
            message: {
              role: 'assistant',
              content: 'Let me search for that.',
              tool_calls: mockToolCalls
            },
            finish_reason: 'tool_calls'
          }
        ],
        usage: {
          prompt_tokens: 15,
          completion_tokens: 20,
          total_tokens: 35
        }
      };

      const mockAI = {
        chat: {
          completions: {
            create: vi.fn().mockResolvedValue(mockResponse)
          }
        }
      };
      mockGetAIApi.mockReturnValue(createMockAIApiResult(mockAI));

      const tools = [
        {
          type: 'function' as const,
          function: {
            name: 'search',
            description: 'Search the web',
            parameters: { type: 'object', properties: { query: { type: 'string' } } }
          }
        }
      ];

      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Search for AI news' }
      ];

      const result = await createLLMResponse({
        body: {
          model: createMockModelData(),
          messages,
          tools,
          stream: false
        }
      });

      expect(result.answerText).toBe('Let me search for that.');
      expect(result.toolCalls).toHaveLength(1);
      expect(result.toolCalls![0].function.name).toBe('search');
    });
  });

  describe('Error handling', () => {
    it('should handle API error with throwError=true', async () => {
      const mockAI = {
        chat: {
          completions: {
            create: vi.fn().mockRejectedValue(new Error('API Error'))
          }
        }
      };
      mockGetAIApi.mockReturnValue(createMockAIApiResult(mockAI));

      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Hello' }
      ];

      await expect(
        createLLMResponse({
          throwError: true,
          body: {
            model: createMockModelData(),
            messages,
            stream: false
          }
        })
      ).rejects.toThrow();
    });

    it.each(
      [
        { kind: 'Error instance', error: new Error('upstream quota exhausted') },
        {
          kind: 'API object',
          error: { message: 'upstream quota exhausted', code: 'quota_exceeded' }
        },
        { kind: 'API string', error: 'upstream quota exhausted' }
      ].flatMap((scenario) => [undefined, false].map((throwError) => ({ ...scenario, throwError })))
    )(
      'should expose $kind ahead of the known tool error with throwError=$throwError',
      async ({ error, throwError }) => {
        const logError = vi
          .spyOn(getLogger(LogCategories.MODULE.AI.LLM), 'error')
          .mockImplementation(() => {});
        const create = vi.fn().mockResolvedValue({
          choices: [
            {
              message: {
                role: 'assistant',
                content: 'partial model answer',
                tool_calls: [
                  {
                    id: 'invalid_call',
                    type: 'function',
                    function: { name: 'unknown_tool', arguments: '{}' }
                  }
                ]
              },
              finish_reason: 'tool_calls'
            }
          ],
          error,
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }
        });
        mockGetAIApi.mockReturnValue(createMockAIApiResult({ chat: { completions: { create } } }));
        const messages: ChatCompletionMessageParam[] = [{ role: 'user', content: 'Search.' }];
        const request = createLLMResponse({
          throwError,
          body: {
            model: createMockModelData(),
            messages,
            tools: [
              { type: 'function', function: { name: 'search', parameters: { type: 'object' } } }
            ],
            stream: false
          }
        });

        if (throwError === false) {
          const result = await request;
          expect(result.error).toBe(error);
          expect(getErrText(result.error)).toBe('upstream quota exhausted');
          expect(result.finish_reason).toBe('error');
          expect(result.answerText).toBe('partial model answer');
          expect(result.usage).toMatchObject({ inputTokens: 10, outputTokens: 2 });
        } else {
          await expect(request).rejects.toBe(error);
        }
        expect(mockSaveLLMRequestRecord).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            response: expect.objectContaining({
              error,
              usage: {
                inputTokens: 10,
                outputTokens: 2,
                cacheReadTokens: undefined,
                cacheCreationTokens: undefined
              }
            })
          })
        );
        expect(logError).not.toHaveBeenCalled();
      }
    );

    it('should not save duplicate error record when response error is rethrown', async () => {
      const mockResponse = {
        choices: [
          {
            message: {
              role: 'assistant',
              content: ''
            },
            finish_reason: 'stop'
          }
        ],
        error: new Error('Some error'),
        usage: {
          prompt_tokens: 10,
          completion_tokens: 2,
          total_tokens: 12
        }
      };

      const mockAI = {
        chat: {
          completions: {
            create: vi.fn().mockResolvedValue(mockResponse)
          }
        }
      };
      mockGetAIApi.mockReturnValue(createMockAIApiResult(mockAI));

      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Hello' }
      ];

      await expect(
        createLLMResponse({
          throwError: true,
          body: {
            model: createMockModelData(),
            messages,
            stream: false
          }
        })
      ).rejects.toThrow('Some error');

      expect(mockSaveLLMRequestRecord).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          requestId: 'test-request-id',
          response: expect.objectContaining({
            finish_reason: 'error',
            usage: {
              inputTokens: 10,
              outputTokens: 2,
              cacheReadTokens: undefined,
              cacheCreationTokens: undefined
            },
            error: expect.any(Error)
          })
        })
      );
    });

    it('should keep usage when stream is interrupted with partial response', async () => {
      const logError = vi
        .spyOn(getLogger(LogCategories.MODULE.AI.LLM), 'error')
        .mockImplementation(() => {});
      const errorChunks = [
        {
          choices: [{ delta: { content: 'Hello' }, finish_reason: null }]
        }
      ];

      const generator = (async function* () {
        for (const chunk of errorChunks) {
          yield chunk;
        }
        throw new Error('Stream interrupted');
      })();

      const mockStreamResponse = wrapMockStreamResponse(generator);

      const mockAI = {
        chat: {
          completions: {
            create: vi.fn().mockResolvedValue(mockStreamResponse)
          }
        }
      };
      mockGetAIApi.mockReturnValue(createMockAIApiResult(mockAI));

      let capturedError: any = null;
      mockParseLLMStreamResponse.mockReturnValue({
        parsePart: ({ part }: { part: any }) => {
          return {
            reasoningContent: '',
            content: part.choices?.[0]?.delta?.content || '',
            responseContent: part.choices?.[0]?.delta?.content || '',
            finishReason: part.choices?.[0]?.finish_reason || null
          };
        },
        getResponseData: () => ({
          error: capturedError,
          reasoningContent: '',
          content: 'Hello',
          finish_reason: null,
          usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 }
        }),
        updateFinishReason: vi.fn(),
        updateError: (error: any) => {
          capturedError = error;
        }
      });

      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Hello' }
      ];

      const result = await createLLMResponse({
        throwError: false,
        body: {
          model: createMockModelData(),
          messages,
          stream: true
        }
      });

      expect(result.answerText).toBe('Hello');
      expect(result.finish_reason).toBe('error');
      expect(result.error).toBe(capturedError);
      expect(result.usage.inputTokens).toBe(5);
      expect(result.usage.outputTokens).toBe(1);
      expect(logError).not.toHaveBeenCalled();
      expect(mockSaveLLMRequestRecord).toHaveBeenCalledWith(
        expect.objectContaining({
          response: expect.objectContaining({
            answerText: 'Hello',
            finish_reason: 'error',
            error: expect.any(Error)
          })
        })
      );
    });
  });

  describe('Usage calculation', () => {
    it('should correctly calculate token usage from response', async () => {
      const mockResponse = {
        choices: [
          {
            message: {
              role: 'assistant',
              content: 'Response text'
            },
            finish_reason: 'stop'
          }
        ],
        usage: {
          prompt_tokens: 50,
          completion_tokens: 30,
          total_tokens: 80
        }
      };

      const mockAI = {
        chat: {
          completions: {
            create: vi.fn().mockResolvedValue(mockResponse)
          }
        }
      };
      mockGetAIApi.mockReturnValue(createMockAIApiResult(mockAI));

      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Hello' }
      ];

      const result = await createLLMResponse({
        body: {
          model: createMockModelData(),
          messages,
          stream: false
        }
      });

      expect(result.usage.inputTokens).toBe(50);
      expect(result.usage.outputTokens).toBe(30);
    });

    it('should fallback to token counting when usage not provided', async () => {
      mockCountGptMessagesTokens
        .mockResolvedValueOnce(45) // Input tokens
        .mockResolvedValueOnce(25); // Output tokens

      const mockResponse = {
        choices: [
          {
            message: {
              role: 'assistant',
              content: 'Response text'
            },
            finish_reason: 'stop'
          }
        ]
        // No usage field
      };

      const mockAI = {
        chat: {
          completions: {
            create: vi.fn().mockResolvedValue(mockResponse)
          }
        }
      };
      mockGetAIApi.mockReturnValue(createMockAIApiResult(mockAI));

      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Hello' }
      ];

      const result = await createLLMResponse({
        body: {
          model: createMockModelData(),
          messages,
          stream: false
        }
      });

      expect(result.usage.inputTokens).toBe(45);
      expect(result.usage.outputTokens).toBe(25);
    });
  });

  describe('Message continuation (length limit)', () => {
    it.each(
      (['text', 'reasoning', 'tool'] as const).flatMap((previousOutput) =>
        (['stop', 'tool_calls'] as const).map((finishReason) => ({
          previousOutput,
          finishReason
        }))
      )
    )(
      'should consider accumulated $previousOutput when the last round is empty with $finishReason',
      async ({ previousOutput, finishReason }) => {
        const logError = vi
          .spyOn(getLogger(LogCategories.MODULE.AI.LLM), 'error')
          .mockImplementation(() => {});
        const previousToolCalls: ChatCompletionMessageToolCall[] = [
          { id: 'call_1', type: 'function', function: { name: 'search', arguments: '{"q":1}' } }
        ];
        const create = vi.fn().mockResolvedValueOnce({
          choices: [
            {
              message: {
                role: 'assistant',
                content: previousOutput === 'text' ? 'prior answer' : null,
                reasoning_content: previousOutput === 'reasoning' ? 'prior thought' : undefined,
                tool_calls: previousOutput === 'tool' ? previousToolCalls : undefined
              },
              finish_reason: 'length'
            }
          ],
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }
        });
        create.mockResolvedValueOnce({
          choices: [
            {
              message: { role: 'assistant', content: null, tool_calls: [] },
              finish_reason: finishReason
            }
          ],
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }
        });
        mockGetAIApi.mockReturnValue(createMockAIApiResult({ chat: { completions: { create } } }));

        const result = await createLLMResponse({
          throwError: false,
          maxContinuations: 2,
          body: {
            model: createMockModelData(),
            messages: [{ role: 'user', content: 'Search.' }],
            tools: [
              { type: 'function', function: { name: 'search', parameters: { type: 'object' } } }
            ],
            stream: false
          }
        });

        expect(create).toHaveBeenCalledTimes(2);
        expect(result.answerText).toBe(previousOutput === 'text' ? 'prior answer' : '');
        expect(result.reasoningText).toBe(previousOutput === 'reasoning' ? 'prior thought' : '');
        // 首轮因 length 截断产生的工具调用会立即改写为 '{}' 并保持 blocked，不能因后续轮正常结束而变为可执行。
        expect(result.toolCalls ?? []).toEqual(
          previousOutput === 'tool'
            ? [{ id: 'call_1', type: 'function', function: { name: 'search', arguments: '{}' } }]
            : []
        );
        if (previousOutput === 'tool') {
          expect(result.blockedToolCalls).toEqual({ call_1: 'length' });
        }
        expect(result.responseEmptyTip).toBeUndefined();
        expect(result.usage).toMatchObject({ inputTokens: 20, outputTokens: 4 });

        if (finishReason === 'tool_calls' && previousOutput !== 'tool') {
          expect(result.finish_reason).toBe('tool_calls');
          expect(result.error).toBeInstanceOf(Error);
          expect(result.error.message).toBe(
            'LLM tool call error: no valid tool calls matched the requested tools.'
          );
          expect(logError).toHaveBeenCalledExactlyOnceWith('LLM tool calls missing', {
            requestBody: expect.any(Object),
            message: result.error.message
          });
        } else {
          expect(result.finish_reason).toBe(finishReason);
          expect(result.error).toBeUndefined();
          expect(logError).not.toHaveBeenCalled();
        }
      }
    );

    it('should continue when finish_reason is length', async () => {
      const mockResponse1 = {
        choices: [
          {
            message: {
              role: 'assistant',
              content: 'Part 1 of the response...'
            },
            finish_reason: 'length'
          }
        ],
        usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 }
      };

      const mockResponse2 = {
        choices: [
          {
            message: {
              role: 'assistant',
              content: 'Part 2 completed.'
            },
            finish_reason: 'stop'
          }
        ],
        usage: { prompt_tokens: 35, completion_tokens: 15, total_tokens: 50 }
      };

      const mockCreate = vi
        .fn()
        .mockResolvedValueOnce(mockResponse1)
        .mockResolvedValueOnce(mockResponse2);

      const mockAI = {
        chat: {
          completions: {
            create: mockCreate
          }
        }
      };
      mockGetAIApi.mockReturnValue(createMockAIApiResult(mockAI));

      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Write a long story' }
      ];

      const result = await createLLMResponse({
        body: {
          model: createMockModelData(),
          messages,
          stream: false
        },
        maxContinuations: 5
      });

      expect(mockCreate).toHaveBeenCalledTimes(2);
      expect(result.answerText).toBe('Part 1 of the response...Part 2 completed.');
      expect(result.finish_reason).toBe('stop');
      expect(result.usage.inputTokens).toBe(45); // 10 + 35
      expect(result.usage.outputTokens).toBe(35); // 20 + 15
    });

    it('should respect maxContinuations limit', async () => {
      const createLengthResponse = (part: number) => ({
        choices: [
          {
            message: {
              role: 'assistant',
              content: `Part ${part}...`
            },
            finish_reason: 'length'
          }
        ],
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 }
      });

      const mockCreate = vi.fn().mockResolvedValue(createLengthResponse(1));

      const mockAI = {
        chat: {
          completions: {
            create: mockCreate
          }
        }
      };
      mockGetAIApi.mockReturnValue(createMockAIApiResult(mockAI));

      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Write forever' }
      ];

      const result = await createLLMResponse({
        body: {
          model: createMockModelData(),
          messages,
          stream: false
        },
        maxContinuations: 3
      });

      expect(mockCreate).toHaveBeenCalledTimes(3);
      expect(result.finish_reason).toBe('length');
    });
  });

  describe('reasoning_effort handling', () => {
    const buildOkResponse = () => ({
      choices: [
        {
          message: { role: 'assistant', content: 'ok' },
          finish_reason: 'stop'
        }
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
    });

    it('should preserve reasoning_effort when model supports it', async () => {
      mockGetLLMSupportParams.mockReturnValueOnce({
        ...defaultSupportParams,
        reasoning: true,
        reasoningEffort: true,
        reasoningEffortList: ['low', 'medium', 'high']
      });

      const mockCreate = vi.fn().mockResolvedValue(buildOkResponse());
      mockGetAIApi.mockReturnValue(
        createMockAIApiResult({
          chat: { completions: { create: mockCreate } }
        })
      );

      await createLLMResponse({
        body: {
          model: createMockModelData(),
          messages: [{ role: ChatCompletionRequestMessageRoleEnum.User, content: 'hi' }],
          reasoning_effort: 'high',
          stream: false
        }
      });

      expect(mockCreate).toHaveBeenCalledTimes(1);
      expect(mockCreate.mock.calls[0][0].reasoning_effort).toBe('high');
      expect(mockSaveLLMRequestRecord).toHaveBeenCalledWith(
        expect.objectContaining({
          requestId: 'test-request-id',
          body: expect.objectContaining({
            reasoning_effort: 'high'
          }),
          response: expect.objectContaining({
            finish_reason: 'stop'
          })
        })
      );
    });

    it('should strip reasoning_effort when model does not support it', async () => {
      mockGetLLMSupportParams.mockReturnValueOnce({
        ...defaultSupportParams,
        reasoningEffort: false
      });

      const mockCreate = vi.fn().mockResolvedValue(buildOkResponse());
      mockGetAIApi.mockReturnValue(
        createMockAIApiResult({
          chat: { completions: { create: mockCreate } }
        })
      );

      await createLLMResponse({
        body: {
          model: createMockModelData(),
          messages: [{ role: ChatCompletionRequestMessageRoleEnum.User, content: 'hi' }],
          reasoning_effort: 'high',
          stream: false
        }
      });

      expect(mockCreate).toHaveBeenCalledTimes(1);
      expect(mockCreate.mock.calls[0][0]).not.toHaveProperty('reasoning_effort');
      expect(mockSaveLLMRequestRecord).toHaveBeenCalledWith(
        expect.objectContaining({
          body: expect.not.objectContaining({
            reasoning_effort: expect.anything()
          }),
          response: expect.not.objectContaining({
            reasoning_effort: expect.anything()
          })
        })
      );
    });
  });

  describe('Error handling - requestMessages provenance', () => {
    it('should return prompt-rewritten requestMessages on API error', async () => {
      const loaded: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.System, content: 'sys' },
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'q' }
      ];
      const rewritten: ChatCompletionMessageParam[] = [
        ...loaded,
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'rewritten-suffix' }
      ];

      mockLoadRequestMessages.mockResolvedValueOnce(loaded as any);
      mockPromptToolCallMessageRewrite.mockReturnValueOnce(rewritten as any);

      const mockAI = {
        chat: {
          completions: {
            create: vi.fn().mockRejectedValue(new Error('boom'))
          }
        }
      };
      mockGetAIApi.mockReturnValue(createMockAIApiResult(mockAI));

      const result = await createLLMResponse({
        throwError: false,
        body: {
          model: createMockModelData(),
          messages: [{ role: ChatCompletionRequestMessageRoleEnum.User, content: 'q' }],
          tools: [
            {
              type: 'function' as const,
              function: {
                name: 'noop',
                description: 'n',
                parameters: { type: 'object', properties: {} }
              }
            }
          ],
          toolCallMode: 'prompt',
          stream: false
        }
      });

      expect(result.error).toBeDefined();
      expect(result.requestMessages).toEqual(rewritten);
      expect(result.completeMessages).toEqual(rewritten);
    });

    it('should return normalized requestMessages on API error', async () => {
      const mockAI = {
        chat: {
          completions: {
            create: vi.fn().mockRejectedValue(new Error('boom'))
          }
        }
      };
      mockGetAIApi.mockReturnValue(createMockAIApiResult(mockAI));

      const toolCall: ChatCompletionMessageToolCall = {
        id: 'call_search',
        type: 'function',
        function: {
          name: 'search',
          arguments: '{"q":"x"}'
        }
      };

      const result = await createLLMResponse({
        throwError: false,
        body: {
          model: createMockModelData(),
          messages: [
            { role: ChatCompletionRequestMessageRoleEnum.User, content: 'q' },
            {
              role: ChatCompletionRequestMessageRoleEnum.Assistant,
              reasoning_content: 'Need search.'
            },
            {
              role: ChatCompletionRequestMessageRoleEnum.Assistant,
              tool_calls: [toolCall]
            }
          ],
          stream: false
        }
      });

      expect(result.error).toBeDefined();
      expect(result.requestMessages).toEqual([
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'q' },
        {
          role: ChatCompletionRequestMessageRoleEnum.Assistant,
          reasoning_content: 'Need search.',
          tool_calls: [toolCall]
        }
      ]);
      expect(result.completeMessages).toEqual(result.requestMessages);
    });

    it('should normalize mid-stream fixed upstream moderation error to ModelErrEnum without logging error', async () => {
      const logger = getLogger(LogCategories.MODULE.AI.LLM);
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});

      const moderationError = Object.assign(
        new Error('400 Input text data may contain inappropriate content.'),
        {
          status: 400,
          code: 'data_inspection_failed',
          type: 'data_inspection_failed'
        }
      );

      const generator = (async function* () {
        yield {
          id: '1',
          choices: [{ index: 0, delta: { content: 'Hi' }, finish_reason: null }]
        };
        throw moderationError;
      })();

      const mockStreamResponse = wrapMockStreamResponse(generator);

      mockGetAIApi.mockReturnValue(
        createMockAIApiResult({
          chat: { completions: { create: vi.fn().mockResolvedValue(mockStreamResponse) } }
        })
      );

      let capturedError: any = null;
      mockParseLLMStreamResponse.mockReturnValue({
        parsePart: ({ part }: { part: any }) => ({
          reasoningContent: '',
          content: part.choices?.[0]?.delta?.content || '',
          responseContent: part.choices?.[0]?.delta?.content || '',
          finishReason: part.choices?.[0]?.finish_reason || null
        }),
        getResponseData: () => ({
          error: capturedError,
          reasoningContent: '',
          content: 'Hi',
          finish_reason: null,
          usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 }
        }),
        updateFinishReason: vi.fn(),
        updateError: (error: any) => {
          capturedError = error;
        }
      });

      const result = await createLLMResponse({
        throwError: false,
        body: {
          model: createMockModelData(),
          messages: [
            { role: ChatCompletionRequestMessageRoleEnum.User, content: 'sensitive-stream-prompt' }
          ],
          stream: true
        }
      });

      expect(result.error).toMatchObject({
        name: 'ModelRequestError',
        message: 'modelContentBlocked',
        cause: moderationError
      });
      expect(warnSpy).toHaveBeenCalledWith('LLM upstream error', {
        requestId: result.requestId,
        model: 'gpt-4',
        errorCategory: 'contentModeration',
        errorCode: 'modelContentBlocked',
        upstreamStatus: 400,
        upstreamCode: 'data_inspection_failed',
        upstreamType: 'data_inspection_failed'
      });
      const loggedWarnText = JSON.stringify(warnSpy.mock.calls);
      expect(loggedWarnText).not.toContain('sensitive-stream-prompt');
      expect(loggedWarnText).not.toContain('inappropriate content');
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('should preserve local output moderation UserError instead of reclassifying it as upstream error', async () => {
      const logger = getLogger(LogCategories.MODULE.AI.LLM);
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

      mockGetAIApi.mockReturnValue(
        createMockAIApiResult({
          chat: {
            completions: {
              create: vi.fn().mockResolvedValue({
                choices: [{ message: { content: 'blocked answer' }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 }
              })
            }
          }
        })
      );
      mockCheckOutputTextModeration.mockResolvedValueOnce({
        isPass: false,
        action: ModerationActionEnum.block,
        text: 'blocked answer',
        blockErrorMessage: '内容安全审核未通过'
      });

      const result = await createLLMResponse({
        throwError: false,
        body: {
          model: createMockModelData(),
          messages: [{ role: ChatCompletionRequestMessageRoleEnum.User, content: 'hello' }],
          stream: false
        }
      });

      expect(result.error).toMatchObject({
        name: 'UserError',
        message: '内容安全审核未通过'
      });
      expect(warnSpy).not.toHaveBeenCalledWith('LLM upstream error', expect.anything());
    });
  });

  describe('User abort before response vs continuation rounds', () => {
    const searchTool = {
      type: 'function' as const,
      function: { name: 'search', parameters: { type: 'object' } }
    };

    const mockCompletion = (
      impl: (...args: any[]) => any,
      meta?: Parameters<typeof createMockAIApiResult>[1]
    ) => {
      const create = vi.fn(impl);
      mockGetAIApi.mockReturnValue(
        createMockAIApiResult({ chat: { completions: { create } } }, meta)
      );
      return create;
    };

    const callLLM = (
      signal: AbortSignal,
      {
        stream = false,
        prompt = 'test',
        tools,
        ...rest
      }: {
        stream?: boolean;
        prompt?: string;
        tools?: any[];
        [key: string]: any;
      } = {}
    ) =>
      createLLMResponse({
        signal,
        ...rest,
        body: {
          model: createMockModelData(),
          messages: [{ role: ChatCompletionRequestMessageRoleEnum.User, content: prompt }],
          ...(tools ? { tools } : {}),
          stream
        }
      });

    it.each([
      {
        name: 'round 0 create() throws on abort',
        stream: true,
        createImpl: (ac: AbortController) => async () => {
          ac.abort();
          throw new Error('Request was aborted.');
        }
      },
      {
        name: 'outer-catch body read aborts with empty usage',
        stream: false,
        createImpl: (ac: AbortController) => async () => ({
          get choices() {
            ac.abort();
            throw new Error('Body read aborted.');
          }
        })
      }
    ])(
      'returns zero tokens, preserves userKey flag, and skips record persistence when $name',
      async ({ stream, createImpl }) => {
        const abortController = new AbortController();
        mockCompletion(createImpl(abortController), {
          usedUserOpenAIKey: true,
          baseUrl: 'https://user.example.com/v1'
        });

        const result = await callLLM(abortController.signal, {
          stream,
          userKey: { key: 'sk-user-owned' }
        });

        expect(result.finish_reason).toBe('close');
        expect(result.error).toBeUndefined();
        expect(result.rawUsage).toBeUndefined();
        expect(result.usage).toEqual({
          inputTokens: 0,
          outputTokens: 0,
          usedUserOpenAIKey: true
        });
        expect(mockCountGptMessagesTokens).not.toHaveBeenCalled();
        expect(mockSaveLLMRequestRecord).not.toHaveBeenCalled();
      }
    );

    it('preserves accumulated round-0 output and token usage when continuation round is aborted', async () => {
      const abortController = new AbortController();
      let round = 0;
      mockCompletion(async () => {
        round += 1;
        if (round === 1) {
          return {
            choices: [
              { message: { role: 'assistant', content: 'Part 1 ' }, finish_reason: 'length' }
            ],
            usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 }
          };
        }
        abortController.abort();
        throw new Error('Request was aborted.');
      });

      const result = await callLLM(abortController.signal, { maxContinuations: 2 });

      expect(result.finish_reason).toBe('close');
      expect(result.answerText).toBe('Part 1 ');
      expect(result.error).toBeUndefined();
      expect(result.usage).toEqual({
        inputTokens: 12,
        outputTokens: 8,
        cacheReadTokens: undefined,
        cacheCreationTokens: undefined,
        usedUserOpenAIKey: false
      });
    });

    it('rethrows moderation block error when moderation already blocked concurrently with abort', async () => {
      const abortController = new AbortController();
      mockCheckOutputTextModeration.mockImplementationOnce(async () => {
        abortController.abort();
        return {
          isPass: false,
          action: ModerationActionEnum.block,
          text: '',
          blockErrorMessage: MODERATION_BLOCKED_ERROR_MESSAGE
        };
      });
      mockCompletion(async () => ({
        choices: [
          { message: { role: 'assistant', content: 'sensitive output' }, finish_reason: 'stop' }
        ],
        usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 }
      }));

      await expect(callLLM(abortController.signal)).rejects.toThrow(
        MODERATION_BLOCKED_ERROR_MESSAGE
      );
    });

    it('skips output moderation flush on user abort and keeps only approvedText', async () => {
      const { parseLLMStreamResponse } = await vi.importActual<
        typeof import('@fastgpt/service/core/ai/utils')
      >('@fastgpt/service/core/ai/utils');
      mockParseLLMStreamResponse.mockImplementationOnce(parseLLMStreamResponse);
      const abortController = new AbortController();
      const flushMock = vi.fn(async () => undefined);
      const discardPendingMock = vi.fn();
      const { createStreamModerationBuffer } =
        await import('@fastgpt/service/core/plugin/moderation/output');
      let approvedText = '';
      vi.mocked(createStreamModerationBuffer).mockImplementationOnce(
        async ({ onApprovedText }: any) =>
          ({
            enabled: true,
            blocked: false,
            get approvedText() {
              return approvedText;
            },
            push: vi.fn(async (text: string) => {
              if (text === 'approved-') {
                approvedText += text;
                onApprovedText(text);
              } else {
                // 模拟尾缓冲滞留并触发用户停止
                abortController.abort();
              }
            }),
            flush: flushMock,
            discardPending: discardPendingMock
          }) as any
      );

      const streamController = new AbortController();
      async function* mockChunks() {
        yield { choices: [{ delta: { content: 'approved-' }, finish_reason: null }] };
        yield { choices: [{ delta: { content: 'unapproved-tail' }, finish_reason: null }] };
        yield { choices: [{ delta: { content: 'never-seen' }, finish_reason: null }] };
      }
      mockCompletion(async () => Object.assign(mockChunks(), { controller: streamController }));

      const streamed: string[] = [];
      const result = await callLLM(abortController.signal, {
        stream: true,
        onStreaming: ({ text }: { text: string }) => streamed.push(text)
      });

      expect(flushMock).not.toHaveBeenCalled();
      expect(discardPendingMock).toHaveBeenCalledTimes(1);
      expect(streamController.signal.aborted).toBe(true);
      expect(streamed).toEqual(['approved-']);
      expect(result.answerText).toBe('approved-');
      expect(result.finish_reason).toBe('close');
      expect(result.error).toBeUndefined();
    });

    it('discards non-stream in-moderation output immediately when aborted', async () => {
      const abortController = new AbortController();
      mockCheckOutputTextModeration.mockImplementationOnce(async () => {
        abortController.abort();
        return { isPass: false, aborted: true, text: '' } as any;
      });
      mockCompletion(async () => ({
        choices: [
          {
            message: { role: 'assistant', content: 'unapproved complete text' },
            finish_reason: 'stop'
          }
        ],
        usage: { prompt_tokens: 10, completion_tokens: 6, total_tokens: 16 }
      }));

      const result = await callLLM(abortController.signal);

      expect(result.answerText).toBe('');
      expect(result.finish_reason).toBe('close');
      expect(result.error).toBeUndefined();
    });

    it('preserves emitted round-0 tool calls and omits rawUsage when stream aborts before usage chunk', async () => {
      const { parseLLMStreamResponse } = await vi.importActual<
        typeof import('@fastgpt/service/core/ai/utils')
      >('@fastgpt/service/core/ai/utils');
      mockParseLLMStreamResponse.mockImplementationOnce(parseLLMStreamResponse);
      const abortController = new AbortController();
      const mockStream = createMockStreamResponse([
        {
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_abort_1',
                    type: 'function',
                    function: { name: 'search', arguments: '{"q":"hi"}' }
                  }
                ]
              },
              finish_reason: null
            }
          ]
        }
      ]);
      mockCompletion(async () => mockStream);
      mockCountGptMessagesTokens.mockImplementationOnce(async () => {
        abortController.abort();
        throw new Error('Request was aborted.');
      });

      const result = await callLLM(abortController.signal, { stream: true, tools: [searchTool] });

      expect(result.finish_reason).toBe('close');
      expect(result.error).toBeUndefined();
      expect(result.rawUsage).toBeUndefined();
      expect(result.toolCalls).toEqual([
        {
          id: 'call_abort_1',
          type: 'function',
          function: { name: 'search', arguments: '{"q":"hi"}' }
        }
      ]);
    });

    it('drops unmoderated tool calls and skips onToolCall when tool-params moderation aborts', async () => {
      const abortController = new AbortController();
      const onToolCall = vi.fn();
      vi.mocked(checkToolParamsModeration).mockImplementationOnce(async () => {
        abortController.abort();
        return { isPass: false, aborted: true };
      });
      mockCompletion(async () => ({
        choices: [
          {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'call_mod_abort_1',
                  type: 'function',
                  function: { name: 'search', arguments: '{"q":"secret"}' }
                }
              ]
            },
            finish_reason: 'tool_calls'
          }
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
      }));

      const result = await callLLM(abortController.signal, { onToolCall, tools: [searchTool] });

      expect(result.finish_reason).toBe('close');
      expect(result.toolCalls).toEqual([]);
      expect(onToolCall).not.toHaveBeenCalled();
    });

    it('keeps generated media anchors in requestMessages while stripping them by origin from completeMessages', async () => {
      const generatedAudioAnchor = buildMediaAttachmentAnchorPart('audio', 'sample-3s.mp3');
      const generatedVideoAnchor = buildMediaAttachmentAnchorPart('video', 'demo.mp4');
      const userLiteralAnchorText = {
        type: 'text' as const,
        text: '[Attached audio: user-literal.mp3] 原文提问'
      };
      const outboundMessages: ChatCompletionMessageParam[] = [
        {
          role: ChatCompletionRequestMessageRoleEnum.User,
          content: [
            generatedAudioAnchor,
            {
              type: 'input_audio',
              input_audio: { data: 'https://cdn.example.com/sample-3s.mp3', format: 'mp3' }
            },
            generatedVideoAnchor,
            {
              type: 'video_url',
              video_url: { url: 'https://cdn.example.com/demo.mp4' }
            },
            userLiteralAnchorText
          ]
        }
      ];
      mockLoadRequestMessages.mockResolvedValueOnce(outboundMessages);
      const createSpy = vi.fn(async (_request: { messages?: ChatCompletionMessageParam[] }) => ({
        choices: [
          {
            message: { role: 'assistant', content: 'done' },
            finish_reason: 'stop'
          }
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
      }));
      mockCompletion(createSpy);

      const result = await createLLMResponse({
        teamId: 'team-1',
        saveLLMResponseRecord: false,
        body: {
          model: createMockModelData(),
          stream: false,
          messages: outboundMessages
        }
      });

      // 供应商请求与 requestMessages 完整保留生成锚点
      expect(createSpy.mock.calls[0]?.[0]?.messages).toEqual(outboundMessages);
      expect(result.requestMessages).toEqual(outboundMessages);

      // 可复用 completeMessages 按来源仅剥离生成锚点，保留用户同前缀原文
      expect(result.completeMessages).toEqual([
        {
          role: ChatCompletionRequestMessageRoleEnum.User,
          content: [
            {
              type: 'input_audio',
              input_audio: { data: 'https://cdn.example.com/sample-3s.mp3', format: 'mp3' }
            },
            {
              type: 'video_url',
              video_url: { url: 'https://cdn.example.com/demo.mp4' }
            },
            userLiteralAnchorText
          ]
        },
        {
          role: ChatCompletionRequestMessageRoleEnum.Assistant,
          content: 'done'
        }
      ]);
    });

    it('preserves anchor origin across real promptToolCallMessageRewrite in prompt tool mode', async () => {
      const { promptToolCallMessageRewrite: actualPromptToolCallMessageRewrite } =
        await vi.importActual<typeof import('@fastgpt/service/core/ai/llm/promptCall')>(
          '@fastgpt/service/core/ai/llm/promptCall'
        );
      vi.mocked(promptToolCallMessageRewrite).mockImplementationOnce(
        actualPromptToolCallMessageRewrite
      );

      const generatedAudioAnchor = buildMediaAttachmentAnchorPart('audio', 'sample-3s.mp3');
      const generatedVideoAnchor = buildMediaAttachmentAnchorPart('video', 'demo.mp4');
      const userLiteralAnchorText = {
        type: 'text' as const,
        text: '[Attached audio: user-literal.mp3] 原文提问'
      };
      const originalSystemContent = [{ type: 'text' as const, text: 'system prompt' }];
      const outboundMessages: ChatCompletionMessageParam[] = [
        {
          role: ChatCompletionRequestMessageRoleEnum.System,
          content: originalSystemContent
        },
        {
          role: ChatCompletionRequestMessageRoleEnum.User,
          content: [
            generatedAudioAnchor,
            {
              type: 'input_audio',
              input_audio: { data: 'https://cdn.example.com/sample-3s.mp3', format: 'mp3' }
            },
            generatedVideoAnchor,
            {
              type: 'video_url',
              video_url: { url: 'https://cdn.example.com/demo.mp4' }
            },
            userLiteralAnchorText
          ]
        }
      ];
      mockLoadRequestMessages.mockResolvedValueOnce(outboundMessages);
      const createSpy = vi.fn(async (_request: { messages?: ChatCompletionMessageParam[] }) => ({
        choices: [
          {
            message: { role: 'assistant', content: '0: done' },
            finish_reason: 'stop'
          }
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
      }));
      mockCompletion(createSpy);

      const result = await createLLMResponse({
        teamId: 'team-1',
        saveLLMResponseRecord: false,
        body: {
          model: createMockModelData(),
          stream: false,
          toolCallMode: 'prompt',
          tools: [searchTool],
          messages: outboundMessages
        }
      });

      // 不原地修改传入的 system content 数组
      expect(originalSystemContent).toHaveLength(1);

      // 供应商请求与 requestMessages 完整保留生成锚点
      const sentUserMessage = createSpy.mock.calls[0]?.[0]?.messages?.find(
        (msg) => msg.role === ChatCompletionRequestMessageRoleEnum.User
      );
      expect(sentUserMessage?.content).toEqual(outboundMessages[1].content);
      expect(result.requestMessages[1]?.content).toEqual(outboundMessages[1].content);

      // 经过真实 prompt 改写后，completeMessages 仍按来源剥离自动生成锚点，并保留用户同前缀原文
      const historyUserMessage = result.completeMessages.find(
        (msg) => msg.role === ChatCompletionRequestMessageRoleEnum.User
      );
      expect(historyUserMessage?.content).toEqual([
        {
          type: 'input_audio',
          input_audio: { data: 'https://cdn.example.com/sample-3s.mp3', format: 'mp3' }
        },
        {
          type: 'video_url',
          video_url: { url: 'https://cdn.example.com/demo.mp4' }
        },
        userLiteralAnchorText
      ]);
    });
  });
});
