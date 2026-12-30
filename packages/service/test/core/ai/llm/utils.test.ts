import {
  getTestInstanceConfig,
  createDefaultInstanceConfig
} from '@test/utils/instanceConfigSnapshot';

(global as any).systemInstanceConfig = createDefaultInstanceConfig();

import {
  loadRequestMessages,
  filterGPTMessageByMaxContext,
  isSandboxPreviewFileUrl,
  maskImagePlaceholderUrl,
  TOOL_IMAGE_DOWNLOAD_TIMEOUT_MS
} from '@fastgpt/service/core/ai/llm/utils';
import { providerImageMimeTypes } from '@fastgpt/global/common/file/image/utils';
import {
  ChatCompletionContentPartInputAudioSchema,
  type ChatCompletionMessageParam
} from '@fastgpt/global/core/ai/llm/type';
import { ChatCompletionRequestMessageRoleEnum } from '@fastgpt/global/core/ai/constants';
import { ChatFileTypeEnum } from '@fastgpt/global/core/chat/constants';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { Readable } from 'node:stream';
import { encodeExpiresAtMinute } from '@fastgpt-sdk/storage/access-link';

// Mock external dependencies
vi.mock('@fastgpt/service/common/string/tiktoken/index', () => {
  const countGptMessagesTokens = vi.fn();
  return {
    countGptMessagesTokens,
    countGptMessagesTokensBatch: vi.fn((messageGroups: ChatCompletionMessageParam[][]) =>
      Promise.all(messageGroups.map((messages) => countGptMessagesTokens({ messages })))
    )
  };
});

vi.mock('@fastgpt/service/common/file/image/utils', () => ({
  getImageBase64: vi.fn()
}));

vi.mock('@fastgpt/service/common/api/axios', () => ({
  axios: {
    head: vi.fn(),
    get: vi.fn()
  }
}));

vi.mock('@fastgpt/service/common/s3/download', () => ({
  openS3DownloadAliasByUrl: vi.fn()
}));

import { countGptMessagesTokens } from '@fastgpt/service/common/string/tiktoken/index';
import { getImageBase64 } from '@fastgpt/service/common/file/image/utils';
import { axios } from '@fastgpt/service/common/api/axios';
import { openS3DownloadAliasByUrl } from '@fastgpt/service/common/s3/download';
import { createFileClassificationContext } from '@fastgpt/service/common/file/classification';

const mockCountGptMessagesTokens = vi.mocked(countGptMessagesTokens);
const mockGetImageBase64 = vi.mocked(getImageBase64);
const mockAxiosHead = vi.mocked(axios.head);
const mockAxiosGet = vi.mocked(axios.get);
const mockOpenS3DownloadAliasByUrl = vi.mocked(openS3DownloadAliasByUrl);
const originalMultipleDataToBase64 = getTestInstanceConfig().feature.multipleDataToBase64;
const originalPreviewProxyUrl = getTestInstanceConfig().subservice.agentSandbox.proxy.previewUrl;

describe('filterGPTMessageByMaxContext function tests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getTestInstanceConfig().feature.multipleDataToBase64 = originalMultipleDataToBase64;
    getTestInstanceConfig().subservice.agentSandbox.proxy.previewUrl = originalPreviewProxyUrl;
    mockCountGptMessagesTokens.mockResolvedValue(10);
  });

  describe('Basic filtering scenarios', () => {
    it('should return empty array for invalid input', async () => {
      const result = await filterGPTMessageByMaxContext({
        messages: null as any,
        maxContext: 1000
      });
      expect(result).toEqual([]);

      const result2 = await filterGPTMessageByMaxContext({
        messages: undefined as any,
        maxContext: 1000
      });
      expect(result2).toEqual([]);
    });

    it('should return messages unchanged when less than 4 messages', async () => {
      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.System, content: 'You are helpful' },
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Hello' },
        { role: ChatCompletionRequestMessageRoleEnum.Assistant, content: 'Hi there!' }
      ];

      const result = await filterGPTMessageByMaxContext({
        messages,
        maxContext: 1000
      });

      expect(result).toEqual(messages);
    });

    it('should return only system prompts when no chat prompts exist', async () => {
      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.System, content: 'System prompt 1' },
        { role: ChatCompletionRequestMessageRoleEnum.System, content: 'System prompt 2' }
      ];

      const result = await filterGPTMessageByMaxContext({
        messages,
        maxContext: 1000
      });

      expect(result).toEqual(messages);
    });
  });

  describe('System and chat prompt separation', () => {
    it('should correctly separate system prompts from chat prompts', async () => {
      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.System, content: 'System 1' },
        { role: ChatCompletionRequestMessageRoleEnum.System, content: 'System 2' },
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'User 1' },
        { role: ChatCompletionRequestMessageRoleEnum.Assistant, content: 'Assistant 1' },
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'User 2' }
      ];

      mockCountGptMessagesTokens
        .mockResolvedValueOnce(20) // system prompts
        .mockResolvedValueOnce(30) // user 2
        .mockResolvedValueOnce(25) // assistant 1 + user 1
        .mockResolvedValueOnce(15); // user 1

      const result = await filterGPTMessageByMaxContext({
        messages,
        maxContext: 1000
      });

      expect(result).toHaveLength(5);
      expect(
        result.slice(0, 2).every((msg) => msg.role === ChatCompletionRequestMessageRoleEnum.System)
      ).toBe(true);
      expect(
        result.slice(2).every((msg) => msg.role !== ChatCompletionRequestMessageRoleEnum.System)
      ).toBe(true);
    });
  });

  describe('Context limiting behavior', () => {
    it('should filter out messages when context limit is exceeded', async () => {
      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.System, content: 'System' },
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'User 1' },
        { role: ChatCompletionRequestMessageRoleEnum.Assistant, content: 'Assistant 1' },
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'User 2' },
        { role: ChatCompletionRequestMessageRoleEnum.Assistant, content: 'Assistant 2' },
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'User 3' }
      ];

      mockCountGptMessagesTokens
        .mockResolvedValueOnce(50) // system prompts
        .mockResolvedValueOnce(60) // user 3 (exceeds remaining context)
        .mockResolvedValueOnce(40); // assistant 2 + user 2

      const result = await filterGPTMessageByMaxContext({
        messages,
        maxContext: 100
      });

      // Should keep system + last complete conversation that fits
      expect(result).toHaveLength(2);
      expect(result[0].role).toBe(ChatCompletionRequestMessageRoleEnum.System);
      expect(result[1].content).toBe('User 3');
    });

    it('should preserve at least one conversation round even if it exceeds context', async () => {
      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.System, content: 'System' },
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Large user message' },
        {
          role: ChatCompletionRequestMessageRoleEnum.Assistant,
          content: 'Large assistant response'
        }
      ];

      mockCountGptMessagesTokens
        .mockResolvedValueOnce(20) // system prompts
        .mockResolvedValueOnce(200); // user + assistant (exceeds remaining context)

      const result = await filterGPTMessageByMaxContext({
        messages,
        maxContext: 50
      });

      // Should still keep the conversation even though it exceeds context
      expect(result).toHaveLength(3);
      expect(result[1].content).toBe('Large user message');
      expect(result[2].content).toBe('Large assistant response');
    });

    it('should preserve a leading context checkpoint before recent chat messages', async () => {
      const checkpointMessage: ChatCompletionMessageParam = {
        role: ChatCompletionRequestMessageRoleEnum.User,
        content: '<context_checkpoint>old context summary</context_checkpoint>',
        hideInUI: true
      };
      const currentUserMessage: ChatCompletionMessageParam = {
        role: ChatCompletionRequestMessageRoleEnum.User,
        content: 'current user request'
      };
      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.System, content: 'System' },
        { role: ChatCompletionRequestMessageRoleEnum.Developer, content: 'Developer' },
        checkpointMessage,
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'old user request' },
        { role: ChatCompletionRequestMessageRoleEnum.Assistant, content: 'old assistant answer' },
        currentUserMessage
      ];

      mockCountGptMessagesTokens
        .mockResolvedValueOnce(30) // system + developer + checkpoint
        .mockResolvedValueOnce(20) // current user
        .mockResolvedValueOnce(80); // previous full round exceeds remaining context

      const result = await filterGPTMessageByMaxContext({
        messages,
        maxContext: 100
      });

      expect(result).toEqual([
        { role: ChatCompletionRequestMessageRoleEnum.System, content: 'System' },
        { role: ChatCompletionRequestMessageRoleEnum.Developer, content: 'Developer' },
        checkpointMessage,
        currentUserMessage
      ]);
    });

    it('should preserve a leading active plan and context checkpoint message', async () => {
      const compressedContextMessage: ChatCompletionMessageParam = {
        role: ChatCompletionRequestMessageRoleEnum.User,
        content:
          '<active_plan>\n{"planId":"plan_1"}\n</active_plan>\n<context_checkpoint>old context summary</context_checkpoint>',
        hideInUI: true
      };
      const currentUserMessage: ChatCompletionMessageParam = {
        role: ChatCompletionRequestMessageRoleEnum.User,
        content: 'current user request'
      };
      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.System, content: 'System' },
        compressedContextMessage,
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'old user request' },
        { role: ChatCompletionRequestMessageRoleEnum.Assistant, content: 'old assistant answer' },
        currentUserMessage
      ];

      mockCountGptMessagesTokens
        .mockResolvedValueOnce(30)
        .mockResolvedValueOnce(20)
        .mockResolvedValueOnce(80);

      const result = await filterGPTMessageByMaxContext({
        messages,
        maxContext: 100
      });

      expect(result).toEqual([
        { role: ChatCompletionRequestMessageRoleEnum.System, content: 'System' },
        compressedContextMessage,
        currentUserMessage
      ]);
    });

    it('should not treat visible user text containing checkpoint tags as a context checkpoint', async () => {
      const visibleCheckpointLikeMessage: ChatCompletionMessageParam = {
        role: ChatCompletionRequestMessageRoleEnum.User,
        content: 'please explain <context_checkpoint> as plain text'
      };
      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.System, content: 'System' },
        visibleCheckpointLikeMessage,
        { role: ChatCompletionRequestMessageRoleEnum.Assistant, content: 'Assistant 1' },
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'current user request' }
      ];

      mockCountGptMessagesTokens
        .mockResolvedValueOnce(20) // system only, no leading checkpoint is counted here
        .mockResolvedValueOnce(20) // current user
        .mockResolvedValueOnce(120); // visible checkpoint-like user round exceeds remaining context

      const result = await filterGPTMessageByMaxContext({
        messages,
        maxContext: 60
      });

      expect(result).toEqual([
        { role: ChatCompletionRequestMessageRoleEnum.System, content: 'System' },
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'current user request' }
      ]);
      expect(mockCountGptMessagesTokens).toHaveBeenNthCalledWith(1, {
        source: 'chat_context',
        messages: [{ role: ChatCompletionRequestMessageRoleEnum.System, content: 'System' }]
      });
    });

    it('should not preserve malformed hidden checkpoint-like messages as leading checkpoints', async () => {
      const malformedCheckpointMessage: ChatCompletionMessageParam = {
        role: ChatCompletionRequestMessageRoleEnum.User,
        content: 'prefix <context_checkpoint>old context summary</context_checkpoint>',
        hideInUI: true
      };
      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.System, content: 'System' },
        malformedCheckpointMessage,
        { role: ChatCompletionRequestMessageRoleEnum.Assistant, content: 'Assistant 1' },
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'current user request' }
      ];

      mockCountGptMessagesTokens
        .mockResolvedValueOnce(20) // system only, malformed checkpoint is not preserved
        .mockResolvedValueOnce(20) // current user
        .mockResolvedValueOnce(120); // malformed checkpoint round exceeds remaining context

      const result = await filterGPTMessageByMaxContext({
        messages,
        maxContext: 60
      });

      expect(result).toEqual([
        { role: ChatCompletionRequestMessageRoleEnum.System, content: 'System' },
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'current user request' }
      ]);
    });
  });

  describe('Complex conversation patterns', () => {
    it('should handle user-assistant-tool conversation pattern', async () => {
      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.System, content: 'System' },
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'User 1' },
        { role: ChatCompletionRequestMessageRoleEnum.Assistant, content: 'Assistant 1' },
        {
          role: ChatCompletionRequestMessageRoleEnum.Tool,
          tool_call_id: 'call1',
          content: 'Tool 1'
        },
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'User 2' },
        { role: ChatCompletionRequestMessageRoleEnum.Assistant, content: 'Assistant 2' },
        {
          role: ChatCompletionRequestMessageRoleEnum.Tool,
          tool_call_id: 'call2',
          content: 'Tool 2'
        },
        {
          role: ChatCompletionRequestMessageRoleEnum.Tool,
          tool_call_id: 'call3',
          content: 'Tool 3'
        }
      ];

      mockCountGptMessagesTokens
        .mockResolvedValueOnce(20) // system
        .mockResolvedValueOnce(50) // last group: assistant 2 + tool 2 + tool 3 + user 2
        .mockResolvedValueOnce(40); // previous group: assistant 1 + tool 1 + user 1

      const result = await filterGPTMessageByMaxContext({
        messages,
        maxContext: 1000
      });

      expect(result).toHaveLength(8);
      expect(result[0].role).toBe(ChatCompletionRequestMessageRoleEnum.System);
    });

    it('should handle multiple assistant messages in sequence', async () => {
      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'User 1' },
        { role: ChatCompletionRequestMessageRoleEnum.Assistant, content: 'Assistant 1' },
        { role: ChatCompletionRequestMessageRoleEnum.Assistant, content: 'Assistant 2' },
        {
          role: ChatCompletionRequestMessageRoleEnum.Tool,
          tool_call_id: 'call1',
          content: 'Tool result'
        },
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'User 2' }
      ];

      mockCountGptMessagesTokens
        .mockResolvedValueOnce(30) // user 2
        .mockResolvedValueOnce(60); // assistant 1 + assistant 2 + tool + user 1

      const result = await filterGPTMessageByMaxContext({
        messages,
        maxContext: 1000
      });

      expect(result).toHaveLength(5);
    });
  });

  describe('Edge cases', () => {
    it('should handle empty messages array', async () => {
      const result = await filterGPTMessageByMaxContext({
        messages: [],
        maxContext: 1000
      });

      expect(result).toEqual([]);
    });

    it('should handle zero maxContext', async () => {
      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.System, content: 'System' },
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'User' }
      ];

      mockCountGptMessagesTokens
        .mockResolvedValueOnce(10) // system
        .mockResolvedValueOnce(20); // user

      const result = await filterGPTMessageByMaxContext({
        messages,
        maxContext: 0
      });

      // Should still preserve at least one conversation
      expect(result).toHaveLength(2);
    });

    it('should handle negative maxContext', async () => {
      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'User' }
      ];

      mockCountGptMessagesTokens.mockResolvedValueOnce(20);

      const result = await filterGPTMessageByMaxContext({
        messages,
        maxContext: -100
      });

      expect(result).toHaveLength(1);
    });
  });
});

describe('loadRequestMessages function tests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getTestInstanceConfig().feature.multipleDataToBase64 = originalMultipleDataToBase64;
    // 预览代理地址也被本组用例改动，逐例复位，避免后续用例继承配置。
    getTestInstanceConfig().subservice.agentSandbox.proxy.previewUrl = originalPreviewProxyUrl;
    mockGetImageBase64.mockResolvedValue({
      completeBase64: 'data:image/png;base64,test',
      base64: 'test',
      mime: 'image/png'
    });
    mockAxiosHead.mockResolvedValue({ status: 200 });
  });

  describe('Basic message processing', () => {
    it.each([undefined, '', 'Original reasoning.'])(
      'preserves existing reasoning without changing tool relationships or input: %s',
      async (reasoning) => {
        const messages: ChatCompletionMessageParam[] = [
          { role: 'user', content: 'Continue the task.' },
          {
            role: 'assistant',
            ...(reasoning !== undefined ? { reasoning_content: reasoning } : {}),
            tool_calls: [
              {
                id: 'call_history',
                type: 'function',
                function: { name: 'search', arguments: '{}' }
              }
            ]
          },
          { role: 'tool', tool_call_id: 'call_history', content: 'Tool completed.' },
          {
            role: 'assistant',
            content: 'Task complete.',
            ...(reasoning !== undefined ? { reasoning_content: reasoning } : {})
          }
        ];
        const original = structuredClone(messages);
        const result = await loadRequestMessages({ messages, supportReason: true });
        const serializedResult = JSON.parse(JSON.stringify(result));

        expect(result).toHaveLength(messages.length);
        expect(serializedResult[1]).toEqual(messages[1]);
        expect(result[2]).toMatchObject(messages[2]);
        expect(serializedResult[3]).toEqual(messages[3]);
        expect(result[0]).not.toHaveProperty('reasoning_content');
        expect(result[2]).not.toHaveProperty('reasoning_content');
        expect(messages).toEqual(original);

        const plainResult = await loadRequestMessages({ messages, supportReason: false });
        expect(JSON.parse(JSON.stringify(plainResult[1]))).not.toHaveProperty('reasoning_content');
        expect(JSON.parse(JSON.stringify(plainResult[3]))).not.toHaveProperty('reasoning_content');
      }
    );

    it('should reject empty messages array', async () => {
      await expect(
        loadRequestMessages({
          messages: []
        })
      ).rejects.toMatch('common:core.chat.error.Messages empty');
    });

    it('should process simple conversation', async () => {
      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.System, content: 'You are helpful' },
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Hello' },
        { role: ChatCompletionRequestMessageRoleEnum.Assistant, content: 'Hi there!' }
      ];

      const result = await loadRequestMessages({ messages });

      expect(result).toHaveLength(3);
      expect(result[0].role).toBe(ChatCompletionRequestMessageRoleEnum.System);
      expect(result[0].content).toBe('You are helpful');
      expect(result[1].role).toBe(ChatCompletionRequestMessageRoleEnum.User);
      expect(result[1].content).toBe('Hello');
      expect(result[2].role).toBe(ChatCompletionRequestMessageRoleEnum.Assistant);
      expect(result[2].content).toBe('Hi there!');
    });
  });

  describe('System message processing', () => {
    it('should handle string system content', async () => {
      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.System, content: 'System prompt' }
      ];

      const result = await loadRequestMessages({ messages });

      expect(result).toHaveLength(1);
      expect(result[0].content).toBe('System prompt');
    });

    it('should handle array system content', async () => {
      const messages: ChatCompletionMessageParam[] = [
        {
          role: ChatCompletionRequestMessageRoleEnum.System,
          content: [
            { type: 'text', text: 'Part 1' },
            { type: 'text', text: 'Part 2' }
          ]
        }
      ];

      const result = await loadRequestMessages({ messages });

      expect(result).toHaveLength(1);
      expect(result[0].content).toBe('Part 1\n\nPart 2');
    });

    it('should filter out empty text in system content array', async () => {
      const messages: ChatCompletionMessageParam[] = [
        {
          role: ChatCompletionRequestMessageRoleEnum.System,
          content: [
            { type: 'text', text: 'Valid text' },
            { type: 'text', text: '' },
            { type: 'text', text: 'Another valid text' }
          ]
        }
      ];

      const result = await loadRequestMessages({ messages });

      expect(result).toHaveLength(1);
      expect(result[0].content).toBe('Valid text\n\nAnother valid text');
    });

    it('should skip system message with empty content', async () => {
      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.System, content: '' },
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Hello' }
      ];

      const result = await loadRequestMessages({ messages });

      expect(result).toHaveLength(1);
      expect(result[0].role).toBe(ChatCompletionRequestMessageRoleEnum.User);
    });
  });

  describe('User message processing with vision', () => {
    it('should process simple text user message', async () => {
      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Hello world' }
      ];

      const result = await loadRequestMessages({ messages, useVision: true });

      expect(result).toHaveLength(1);
      expect(result[0].content).toBe('Hello world');
    });

    it('should not extract images from short text by default', async () => {
      const messages: ChatCompletionMessageParam[] = [
        {
          role: ChatCompletionRequestMessageRoleEnum.User,
          content: 'https://example.com/image.png'
        }
      ];

      const result = await loadRequestMessages({ messages, useVision: true });

      expect(result).toHaveLength(1);
      // When useVision is true and text contains image URL, it returns array format
      expect(Array.isArray(result[0].content)).toBe(true);
      const content = result[0].content as any[];
      expect(content.some((item: any) => item.type === 'image_url')).toBe(true);
      expect(content.some((item: any) => item.type === 'text')).toBe(true);
    });

    it('should not extract images when useVision is false', async () => {
      const messages: ChatCompletionMessageParam[] = [
        {
          role: ChatCompletionRequestMessageRoleEnum.User,
          content: 'Look at https://example.com/image.png'
        }
      ];

      const result = await loadRequestMessages({ messages, useVision: false });

      expect(result).toHaveLength(1);
      expect(result[0].content).toBe('Look at https://example.com/image.png');
    });

    it('should extract audio and video links when enabled', async () => {
      getTestInstanceConfig().feature.multipleDataToBase64 = false;

      const messages: ChatCompletionMessageParam[] = [
        {
          role: ChatCompletionRequestMessageRoleEnum.User,
          content:
            'Check https://example.com/audio.mp3, https://example.com/voice.ogg and https://example.com/video.mp4?download=1'
        }
      ];

      const result = await loadRequestMessages({
        messages,
        useAudio: true,
        useVideo: true,
        extractFiles: true
      });

      expect(result).toHaveLength(1);
      expect(Array.isArray(result[0].content)).toBe(true);
      const content = result[0].content as any[];
      expect(content).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'input_audio',
            input_audio: {
              data: 'https://example.com/audio.mp3',
              format: 'mp3'
            }
          }),
          expect.objectContaining({
            type: 'input_audio',
            input_audio: {
              data: 'https://example.com/voice.ogg',
              format: 'ogg'
            }
          }),
          expect.objectContaining({
            type: 'video_url',
            video_url: {
              url: 'https://example.com/video.mp4?download=1'
            }
          }),
          expect.objectContaining({ type: 'text' })
        ])
      );
      expect(content.some((item: any) => item.type === 'file_url')).toBe(false);
      expect(content.some((item: any) => item.type === 'file')).toBe(false);
      expect(mockAxiosGet).not.toHaveBeenCalled();
    });

    it('should convert extracted audio and video links when MULTIPLE_DATA_TO_BASE64 is enabled', async () => {
      getTestInstanceConfig().feature.multipleDataToBase64 = true;
      mockAxiosGet.mockResolvedValue({
        data: Buffer.from('media bytes')
      });
      const audioUrl =
        'http://localhost:9000/fastgpt-private/chat/fastgpt_intro.wav?X-Amz-Signature=test';
      const videoUrl = 'http://127.0.0.1:9000/fastgpt-private/chat/demo.mp4';
      const messages: ChatCompletionMessageParam[] = [
        {
          role: ChatCompletionRequestMessageRoleEnum.User,
          content: `Check ${audioUrl} and ${videoUrl}`
        }
      ];

      const result = await loadRequestMessages({
        messages,
        useAudio: true,
        useVideo: true,
        extractFiles: true
      });

      expect(result).toHaveLength(1);
      const content = result[0].content as any[];
      expect(content).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'input_audio',
            input_audio: {
              data: `data:;base64,${Buffer.from('media bytes').toString('base64')}`,
              format: 'wav'
            }
          }),
          expect.objectContaining({
            type: 'video_url',
            video_url: {
              url: `data:;base64,${Buffer.from('media bytes').toString('base64')}`
            }
          })
        ])
      );
      expect(mockAxiosGet).toHaveBeenCalledWith(audioUrl, {
        responseType: 'arraybuffer',
        timeout: 10000
      });
      expect(mockAxiosGet).toHaveBeenCalledWith(videoUrl, {
        responseType: 'arraybuffer',
        timeout: 10000
      });
    });

    it.each([
      ['https://files.example.com/opaque', '会议录音', undefined],
      ['https://files.example.com/opaque', 'explicit.mp3', 'mp3'],
      ['https://files.example.com/audio.ogg', 'incorrect.wav', 'wav'],
      ['https://files.example.com/audio.mp3', undefined, 'mp3'],
      ['https://files.example.com/audio.bin', '会议录音', undefined]
    ] as const)(
      '显式 audio 类型保持不变，格式优先按名称、再按 URL：%s / %s',
      async (url, name, format) => {
        getTestInstanceConfig().feature.multipleDataToBase64 = false;
        const result = await loadRequestMessages({
          messages: [
            {
              role: ChatCompletionRequestMessageRoleEnum.User,
              content: [
                { type: 'file_url', fileType: ChatFileTypeEnum.audio, url, name },
                { type: 'text', text: '识别录音' }
              ]
            }
          ],
          useAudio: true
        });
        expect(result[0].content).toEqual([
          { type: 'text', text: name ? `[Attached audio: ${name}]` : '[Attached audio]' },
          { type: 'input_audio', input_audio: { data: url, ...(format ? { format } : {}) } },
          { type: 'text', text: '识别录音' }
        ]);
        const content = result[0].content;
        if (Array.isArray(content)) {
          expect(() => ChatCompletionContentPartInputAudioSchema.parse(content[1])).not.toThrow();
        }
        expect(mockAxiosGet).not.toHaveBeenCalled();
      }
    );

    it('无文件名音频转 base64 时仍保留附件，不猜测 format', async () => {
      getTestInstanceConfig().feature.multipleDataToBase64 = true;
      const url = 'https://files.example.com/opaque';
      const buffer = Buffer.from('audio bytes');
      mockAxiosGet.mockResolvedValue({ data: buffer });

      const result = await loadRequestMessages({
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: [{ type: 'file_url', fileType: ChatFileTypeEnum.audio, url }]
          }
        ],
        useAudio: true
      });

      expect(result[0].content).toEqual([
        { type: 'text', text: '[Attached audio]' },
        { type: 'input_audio', input_audio: { data: `data:;base64,${buffer.toString('base64')}` } }
      ]);
      expect(mockAxiosGet).toHaveBeenCalledTimes(1);
    });

    it('强制 base64 时本实例音频短链直读存储，不走 HTTP 自取', async () => {
      getTestInstanceConfig().feature.multipleDataToBase64 = true;
      const activeExp = encodeExpiresAtMinute(new Date(Date.now() + 30 * 60 * 1000));
      const url = `/api/system/file/d/a8bKli8G1GC3GJ4D.${activeExp}.7KkqcmI01iPzNcFr5gsW1B`;
      const buffer = Buffer.from('audio bytes');
      mockOpenS3DownloadAliasByUrl.mockResolvedValueOnce({
        stream: Readable.from([buffer]),
        filename: 'voice.mp3',
        contentType: 'audio/mpeg',
        contentLength: buffer.length
      });

      const result = await loadRequestMessages({
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: [{ type: 'file_url', fileType: ChatFileTypeEnum.audio, url }]
          }
        ],
        useAudio: true
      });

      expect(result[0].content).toEqual([
        { type: 'text', text: '[Attached audio]' },
        { type: 'input_audio', input_audio: { data: `data:;base64,${buffer.toString('base64')}` } }
      ]);
      expect(mockOpenS3DownloadAliasByUrl).toHaveBeenCalledWith({
        url,
        abortSignal: expect.any(AbortSignal)
      });
      expect(mockAxiosGet).not.toHaveBeenCalled();

      // 已知 contentLength 超过响应体上限时，直接销毁流并拒绝，不再消费流数据。
      const oversizedStream = new Readable({ read() {} });
      const destroySpy = vi.spyOn(oversizedStream, 'destroy');
      mockOpenS3DownloadAliasByUrl.mockResolvedValueOnce({
        stream: oversizedStream,
        filename: 'large.mp3',
        contentType: 'audio/mpeg',
        contentLength:
          (getTestInstanceConfig().resource.serviceAxiosMaxContentLength + 1) * 1024 * 1024
      });
      await expect(
        loadRequestMessages({
          messages: [
            {
              role: ChatCompletionRequestMessageRoleEnum.User,
              content: [{ type: 'file_url', fileType: ChatFileTypeEnum.audio, url }]
            }
          ],
          useAudio: true
        })
      ).rejects.toThrow('exceeds maximum allowed size');
      expect(destroySpy).toHaveBeenCalled();
    });

    it.each(
      ([ChatFileTypeEnum.audio, ChatFileTypeEnum.video] as const).flatMap((fileType) =>
        [false, true].map((base64) => ({ fileType, base64 }))
      )
    )(
      '保留显式 $fileType data URL，强制 base64=$base64 时也不重复下载',
      async ({ fileType, base64 }) => {
        getTestInstanceConfig().feature.multipleDataToBase64 = base64;
        const url = `data:${fileType}/${fileType === 'audio' ? 'wav' : 'mp4'};base64,YWJj`;
        const result = await loadRequestMessages({
          messages: [
            {
              role: ChatCompletionRequestMessageRoleEnum.User,
              content: [{ type: 'file_url', fileType, url }]
            }
          ],
          useAudio: true,
          useVideo: true
        });

        expect(result[0].content).toEqual([
          { type: 'text', text: fileType === 'audio' ? '[Attached audio]' : '[Attached video]' },
          fileType === 'audio'
            ? { type: 'input_audio', input_audio: { data: url } }
            : { type: 'video_url', video_url: { url } }
        ]);
        expect(mockAxiosHead).not.toHaveBeenCalled();
        expect(mockAxiosGet).not.toHaveBeenCalled();
      }
    );

    it.each(
      (['file_url', 'video_url'] as const).flatMap((type) =>
        [false, true].map((base64) => [type, base64] as const)
      )
    )('无后缀视频按协议转换，类型=%s、转 base64=%s', async (type, base64) => {
      getTestInstanceConfig().feature.multipleDataToBase64 = base64;
      const url = 'https://files.example.com/opaque?token=video';
      const buffer = Buffer.from('video bytes');
      mockAxiosGet.mockResolvedValue({ data: buffer });

      const result = await loadRequestMessages({
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: [
              type === 'file_url'
                ? { type, fileType: ChatFileTypeEnum.video, url, name: 'misleading.wav' }
                : { type, video_url: { url } }
            ]
          }
        ],
        useVideo: true
      });

      expect(result[0].content).toEqual([
        ...(type === 'file_url'
          ? [{ type: 'text', text: '[Attached video: misleading.wav]' }]
          : []),
        {
          type: 'video_url',
          video_url: { url: base64 ? `data:;base64,${buffer.toString('base64')}` : url }
        }
      ]);
      expect(mockAxiosGet).toHaveBeenCalledTimes(base64 ? 1 : 0);
    });

    it('should ignore file keys and normalize audio and video file_url from existing urls', async () => {
      getTestInstanceConfig().feature.multipleDataToBase64 = false;
      const audioUrl = 'https://cdn.example.com/preview/audio.mp3';
      const videoUrl = 'https://cdn.example.com/preview/video.mp4';
      const messages: ChatCompletionMessageParam[] = [
        {
          role: ChatCompletionRequestMessageRoleEnum.User,
          content: [
            {
              type: 'file_url',
              name: 'audio.mp3',
              url: audioUrl,
              fileType: ChatFileTypeEnum.audio,
              key: 'chat/audio.mp3'
            },
            {
              type: 'file_url',
              name: 'video.mp4',
              url: videoUrl,
              fileType: ChatFileTypeEnum.video,
              key: 'chat/video.mp4'
            },
            {
              type: 'text',
              text: 'Analyze these files'
            }
          ]
        }
      ];

      const result = await loadRequestMessages({
        messages,
        useAudio: true,
        useVideo: true
      });

      expect(result).toHaveLength(1);
      const content = result[0].content as any[];
      expect(content).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'input_audio',
            input_audio: {
              data: audioUrl,
              format: 'mp3'
            }
          }),
          expect.objectContaining({
            type: 'video_url',
            video_url: {
              url: videoUrl
            }
          }),
          expect.objectContaining({ type: 'text', text: 'Analyze these files' })
        ])
      );
      expect(content.some((item: any) => item.type === 'file_url')).toBe(false);
      expect(content.some((item: any) => item.key)).toBe(false);
      expect(mockAxiosGet).not.toHaveBeenCalled();
    });

    it.each([ChatFileTypeEnum.unknown, ChatFileTypeEnum.file] as const)(
      '待分类类型 %s 按传入名称识别媒体，不被下载接口后缀覆盖',
      async (fileType) => {
        getTestInstanceConfig().feature.multipleDataToBase64 = false;
        const result = await loadRequestMessages({
          messages: [
            {
              role: ChatCompletionRequestMessageRoleEnum.User,
              content: [
                {
                  type: 'file_url',
                  fileType,
                  name: 'photo.png',
                  url: 'https://example.com/image.php'
                },
                {
                  type: 'file_url',
                  fileType,
                  name: 'voice.mp3',
                  url: 'https://example.com/audio.php'
                },
                {
                  type: 'file_url',
                  fileType,
                  name: 'movie.mp4',
                  url: 'https://example.com/video.php'
                },
                {
                  type: 'file_url',
                  fileType,
                  name: 'archive.zip',
                  url: 'https://example.com/voice.mp3'
                }
              ]
            }
          ],
          useVision: true,
          useAudio: true,
          useVideo: true
        });
        expect(result[0].content).toEqual([
          { type: 'image_url', image_url: { url: 'https://example.com/image.php' } },
          { type: 'text', text: '[Attached audio: voice.mp3]' },
          {
            type: 'input_audio',
            input_audio: { data: 'https://example.com/audio.php', format: 'mp3' }
          },
          { type: 'text', text: '[Attached video: movie.mp4]' },
          { type: 'video_url', video_url: { url: 'https://example.com/video.php' } }
        ]);
        expect(mockAxiosHead).not.toHaveBeenCalled();
      }
    );

    it('按文件名就地绑定多个音视频附件并清洗非法字符，未出站媒体不生成空锚点', async () => {
      getTestInstanceConfig().feature.multipleDataToBase64 = false;

      const supported = await loadRequestMessages({
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: [
              {
                type: 'file_url',
                fileType: ChatFileTypeEnum.audio,
                name: 'line1]\ninjected.mp3',
                url: 'https://cdn.example.com/a.mp3'
              },
              {
                type: 'file_url',
                fileType: ChatFileTypeEnum.audio,
                name: 'https://cdn.example.com/raw-url-name.mp3',
                url: 'https://cdn.example.com/b.mp3'
              },
              {
                type: 'file_url',
                fileType: ChatFileTypeEnum.audio,
                name: 'dropped-relative.mp3',
                url: '/api/system/file/d/relative-only.mp3'
              },
              {
                type: 'text',
                text: '对比两段音频'
              }
            ]
          }
        ],
        useAudio: true
      });

      expect(supported[0].content).toEqual([
        { type: 'text', text: '[Attached audio: line1 injected.mp3]' },
        {
          type: 'input_audio',
          input_audio: { data: 'https://cdn.example.com/a.mp3', format: 'mp3' }
        },
        { type: 'text', text: '[Attached audio]' },
        {
          type: 'input_audio',
          input_audio: { data: 'https://cdn.example.com/b.mp3', format: 'mp3' }
        },
        { type: 'text', text: '对比两段音频' }
      ]);

      const unsupported = await loadRequestMessages({
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: [
              {
                type: 'file_url',
                fileType: ChatFileTypeEnum.audio,
                name: 'passphrase.mp3',
                url: 'https://cdn.example.com/a.mp3'
              },
              {
                type: 'text',
                text: '这是什么内容'
              }
            ]
          }
        ],
        useAudio: false
      });

      expect(unsupported[0].content).toBe('这是什么内容');
    });

    it('显式文档不会因名称或链接的媒体后缀进入多模态通道', async () => {
      const result = await loadRequestMessages({
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: [
              { type: 'text', text: 'read document' },
              {
                type: 'file_url',
                fileType: ChatFileTypeEnum.document,
                name: 'voice.mp3',
                url: 'https://example.com/voice.mp3'
              }
            ]
          }
        ],
        useVision: true,
        useAudio: true,
        useVideo: true
      });
      expect(result[0].content).toBe('read document');
    });

    it('should preserve legacy vision extraction when extractFiles is omitted', async () => {
      const messages: ChatCompletionMessageParam[] = [
        {
          role: ChatCompletionRequestMessageRoleEnum.User,
          content: 'Look at https://example.com/image.png'
        }
      ];

      const result = await loadRequestMessages({ messages, useVision: true });

      expect(result).toHaveLength(1);
      const content = result[0].content as any[];
      expect(content.some((item: any) => item.type === 'image_url')).toBe(true);
    });

    it('should extract clean image url from markdown link in json-like text', async () => {
      getTestInstanceConfig().feature.multipleDataToBase64 = false;
      const imageUrl =
        'https://proxy.file.fastgpt.io/chat/image.png?X-Amz-Signature=test&x-id=GetObject';
      const messages: ChatCompletionMessageParam[] = [
        {
          role: ChatCompletionRequestMessageRoleEnum.User,
          content: `"url": "[${imageUrl}](${imageUrl})\\"]"`
        }
      ];

      const result = await loadRequestMessages({ messages, useVision: true });

      expect(result).toHaveLength(1);
      const content = result[0].content as any[];
      const imageParts = content.filter((item: any) => item.type === 'image_url');
      expect(imageParts).toHaveLength(1);
      expect(imageParts[0].image_url.url).toBe(imageUrl);
      expect(mockAxiosHead).not.toHaveBeenCalled();
    });

    it('should extract image url before newline terminators', async () => {
      getTestInstanceConfig().feature.multipleDataToBase64 = false;
      const imageUrl =
        'https://proxy.file.fastgpt.io/chat/%E7%AE%80%E5%8E%86.png?X-Amz-Signature=test&x-id=GetObject';
      const messages: ChatCompletionMessageParam[] = [
        {
          role: ChatCompletionRequestMessageRoleEnum.User,
          content: `${imageUrl}\n${imageUrl}\\n`
        }
      ];

      const result = await loadRequestMessages({ messages, useVision: true });

      expect(result).toHaveLength(1);
      const content = result[0].content as any[];
      const imageParts = content.filter((item: any) => item.type === 'image_url');
      expect(imageParts).toHaveLength(1);
      expect(imageParts[0].image_url.url).toBe(imageUrl);
    });

    it('should not extract images from very long text (>500 chars)', async () => {
      const longText = 'A'.repeat(600) + ' https://example.com/image.png';
      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: longText }
      ];

      const result = await loadRequestMessages({ messages, useVision: true });

      expect(result).toHaveLength(1);
      expect(result[0].content).toBe(longText);
    });

    it('should ignore <system-reminder> length and internal URLs when extracting user media links', async () => {
      getTestInstanceConfig().feature.multipleDataToBase64 = false;
      const reminder = `<system-reminder>\n${'Skill description '.repeat(40)}\n<url>https://example.com/already-uploaded.png</url>\n</system-reminder>\n`;
      const userQuestion = '请看这张图 https://example.com/user-question.png';
      const fullContent = `${reminder}${userQuestion}`;

      const result = await loadRequestMessages({
        messages: [{ role: ChatCompletionRequestMessageRoleEnum.User, content: fullContent }],
        useVision: true,
        extractFiles: true
      });

      expect(result).toHaveLength(1);
      expect(result[0].content).toEqual([
        {
          type: 'image_url',
          image_url: { url: 'https://example.com/user-question.png' }
        },
        {
          type: 'text',
          text: fullContent
        }
      ]);
    });

    it('should classify extensionless short links via parseUrlToChatFileType when extracting files', async () => {
      getTestInstanceConfig().feature.multipleDataToBase64 = false;
      const imageShortUrl =
        'https://testdev.fastgpt.cn/api/system/file/d/q7aJkh7F0FB2FI3C.hskff.6JjpblHZ0hOyMbEq4frV0A';
      const audioShortUrl =
        'https://testdev.fastgpt.cn/api/system/file/d/a8bKli8G1GC3GJ4D.hskff.7KkqcmI01iPzNcFr5gsW1B';
      const docShortUrl =
        'https://testdev.fastgpt.cn/api/system/file/d/d9cLmJ9H2HD4HK5E.hskff.8LlrdnJ12jQaOdGs6htX2C';

      mockAxiosHead.mockImplementation(async (targetUrl: string) => {
        if (targetUrl === imageShortUrl) {
          return {
            headers: {
              'content-type': 'image/png',
              'content-disposition': 'inline; filename="chart.png"'
            }
          } as any;
        }
        if (targetUrl === audioShortUrl) {
          return {
            headers: {
              'content-type': 'audio/wav',
              'content-disposition': 'inline; filename="Clip.wav"'
            }
          } as any;
        }
        return {
          headers: {
            'content-type': 'application/pdf',
            'content-disposition': 'inline; filename="report.pdf"'
          }
        } as any;
      });

      const userContent = `分析 ${imageShortUrl} 和 ${audioShortUrl} 以及文档 ${docShortUrl}`;
      const result = await loadRequestMessages({
        messages: [{ role: ChatCompletionRequestMessageRoleEnum.User, content: userContent }],
        useVision: true,
        useAudio: true,
        extractFiles: true
      });

      expect(result).toHaveLength(1);
      expect(result[0].content).toEqual([
        {
          type: 'image_url',
          image_url: { url: imageShortUrl }
        },
        {
          type: 'input_audio',
          input_audio: { data: audioShortUrl, format: 'wav' }
        },
        {
          type: 'text',
          text: userContent
        }
      ]);
    });

    it('should limit to 4 images and return text if more found', async () => {
      const textWithManyImages =
        'Images: ' +
        'https://example.com/1.png ' +
        'https://example.com/2.jpg ' +
        'https://example.com/3.gif ' +
        'https://example.com/4.webp ' +
        'https://example.com/5.png';

      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: textWithManyImages }
      ];

      const result = await loadRequestMessages({ messages, useVision: true });

      expect(result).toHaveLength(1);
      expect(result[0].content).toBe(textWithManyImages);
    });

    it('复用同一 fileContext 的探测结果，独立请求重新探测', async () => {
      mockAxiosHead.mockResolvedValue({ headers: { 'content-type': 'text/html' } });
      const url = 'https://example.com/article';
      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: `总结 ${url}` },
        { role: ChatCompletionRequestMessageRoleEnum.Assistant, content: '回答' },
        { role: ChatCompletionRequestMessageRoleEnum.User, content: `对比 ${url}#section` }
      ];
      const fileContext = createFileClassificationContext();

      expect(await loadRequestMessages({ messages, useVision: true, fileContext })).toEqual(
        messages
      );
      await loadRequestMessages({ messages, useVision: true, fileContext });
      expect(mockAxiosHead).toHaveBeenCalledTimes(1);

      await loadRequestMessages({ messages, useVision: true });
      expect(mockAxiosHead).toHaveBeenCalledTimes(2);
    });

    it.each([
      'https://example.com/photo%231.png',
      'https://example.com/photo%3F1.png',
      'https://example.com/download?filename=photo%231.png',
      'https://example.com/download?filename=photo%3F1.png'
    ])('保留编码了 # 或 ? 的图片文件名后缀：%s', async (imageUrl) => {
      getTestInstanceConfig().feature.multipleDataToBase64 = false;
      const result = await loadRequestMessages({
        messages: [{ role: ChatCompletionRequestMessageRoleEnum.User, content: imageUrl }],
        useVision: true
      });

      expect(result[0].content).toEqual([
        { type: 'image_url', image_url: { url: imageUrl } },
        { type: 'text', text: imageUrl }
      ]);
      expect(mockAxiosHead).not.toHaveBeenCalled();
    });

    it('should handle array content with mixed types', async () => {
      const messages: ChatCompletionMessageParam[] = [
        {
          role: ChatCompletionRequestMessageRoleEnum.User,
          content: [
            { type: 'text', text: 'Hello' },
            { type: 'image_url', image_url: { url: 'https://example.com/image.png' } }
          ]
        }
      ];

      const result = await loadRequestMessages({ messages, useVision: true });

      expect(result).toHaveLength(1);
      // When array content has text and image_url, remains as array
      expect(Array.isArray(result[0].content)).toBe(true);
      const content = result[0].content as any[];
      expect(content.some((item: any) => item.type === 'text')).toBe(true);
    });

    it('should filter out empty text items from array content', async () => {
      const messages: ChatCompletionMessageParam[] = [
        {
          role: ChatCompletionRequestMessageRoleEnum.User,
          content: [
            { type: 'text', text: 'Valid text' },
            { type: 'text', text: '' },
            { type: 'text', text: 'Another text' }
          ]
        }
      ];

      const result = await loadRequestMessages({ messages, useVision: true });

      expect(result).toHaveLength(1);
      const content = result[0].content as any[];
      expect(content).toHaveLength(2);
    });

    it('should keep text content when file_url is filtered out', async () => {
      const messages: ChatCompletionMessageParam[] = [
        {
          role: ChatCompletionRequestMessageRoleEnum.User,
          content: [
            {
              type: 'file_url',
              name: 'a.pdf',
              url: '/private/chat/a.pdf'
            },
            {
              type: 'text',
              text: '<FilesContent>File body</FilesContent>'
            }
          ]
        }
      ];

      const result = await loadRequestMessages({ messages, useVision: true });

      expect(result).toHaveLength(1);
      expect(result[0].content).toBe('<FilesContent>File body</FilesContent>');
    });
  });

  describe('Image processing', () => {
    it('should drop relative media URLs as invalid when multipleDataToBase64 is false', async () => {
      getTestInstanceConfig().feature.multipleDataToBase64 = false;
      const attachedMediaUrls = new Map<string, any>();
      const resolveFile = vi.fn();
      const fileContext = {
        ...createFileClassificationContext(),
        resolveFile
      };
      const activeExp = encodeExpiresAtMinute(new Date(Date.now() + 30 * 60 * 1000));
      const messages: ChatCompletionMessageParam[] = [
        {
          role: ChatCompletionRequestMessageRoleEnum.User,
          content: [
            { type: 'text', text: '分析附件' },
            { type: 'image_url', image_url: { url: '/local/image.png' } },
            {
              type: 'input_audio',
              input_audio: {
                data: `/api/system/file/d/a8bKli8G1GC3GJ4D.${activeExp}.7KkqcmI01iPzNcFr5gsW1B`,
                format: 'mp3'
              }
            },
            {
              type: 'video_url',
              video_url: {
                url: `/api/system/file/d/d9cLmJ9H2HD4HK5E.${activeExp}.8LlrdnJ12jQaOdGs6htX2C`
              }
            },
            {
              type: 'file_url',
              url: `/api/system/file/d/q7aJkh7F0FB2FI3C.${activeExp}.6JjpblHZ0hOyMbEq4frV0A`
            }
          ]
        }
      ];

      const result = await loadRequestMessages({
        messages,
        useVision: true,
        useAudio: true,
        useVideo: true,
        fileContext,
        attachedMediaUrls
      });

      expect(result).toHaveLength(1);
      expect(result[0].content).toBe('分析附件');
      expect(attachedMediaUrls.size).toBe(0);
      expect(resolveFile).not.toHaveBeenCalled();

      const onlyRelative = await loadRequestMessages({
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: [{ type: 'image_url', image_url: { url: '/local/image.png' } }]
          }
        ],
        useVision: true
      });
      expect(onlyRelative).toEqual([
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'null' }
      ]);
      expect(mockGetImageBase64).not.toHaveBeenCalled();
      expect(mockOpenS3DownloadAliasByUrl).not.toHaveBeenCalled();
      expect(mockAxiosGet).not.toHaveBeenCalled();
      expect(mockAxiosHead).not.toHaveBeenCalled();
    });

    it('should load relative image to base64 when multipleDataToBase64 is true', async () => {
      getTestInstanceConfig().feature.multipleDataToBase64 = true;
      const messages: ChatCompletionMessageParam[] = [
        {
          role: ChatCompletionRequestMessageRoleEnum.User,
          content: [{ type: 'image_url', image_url: { url: '/local/image.png' } }]
        }
      ];

      mockGetImageBase64.mockResolvedValue({
        completeBase64: 'data:image/png;base64,localimage',
        base64: 'localimage',
        mime: 'image/png'
      });

      const result = await loadRequestMessages({ messages, useVision: true });

      expect(result).toHaveLength(1);
      const content = result[0].content as any[];
      expect(content[0].image_url.url).toBe('data:image/png;base64,localimage');
    });

    it('should preserve base64 images as-is', async () => {
      const base64Image = 'data:image/png;base64,existingdata';
      const messages: ChatCompletionMessageParam[] = [
        {
          role: ChatCompletionRequestMessageRoleEnum.User,
          content: [{ type: 'image_url', image_url: { url: base64Image } }]
        }
      ];

      const result = await loadRequestMessages({ messages, useVision: true });

      expect(result).toHaveLength(1);
      const content = result[0].content as any[];
      expect(content[0].image_url.url).toBe(base64Image);
      expect(mockGetImageBase64).not.toHaveBeenCalled();
    });

    it('should pass through remote image URLs in array content without axios.head validation', async () => {
      getTestInstanceConfig().feature.multipleDataToBase64 = false;
      const messages: ChatCompletionMessageParam[] = [
        {
          role: ChatCompletionRequestMessageRoleEnum.User,
          content: [
            { type: 'text', text: 'Text' },
            { type: 'image_url', image_url: { url: 'https://example.com/remote-image.png' } }
          ]
        }
      ];

      const result = await loadRequestMessages({ messages, useVision: true });

      expect(result).toHaveLength(1);
      expect(mockAxiosHead).not.toHaveBeenCalled();
      expect(Array.isArray(result[0].content)).toBe(true);
      const content = result[0].content as any[];
      expect(content.some((item: any) => item.type === 'text')).toBe(true);
      expect(content.some((item: any) => item.type === 'image_url')).toBe(true);
    });

    it('should preserve absolute image URLs', async () => {
      getTestInstanceConfig().feature.multipleDataToBase64 = false;
      const messages: ChatCompletionMessageParam[] = [
        {
          role: ChatCompletionRequestMessageRoleEnum.User,
          content: [{ type: 'image_url', image_url: { url: 'https://mysite.com/images/test.png' } }]
        }
      ];

      const result = await loadRequestMessages({
        messages,
        useVision: true
      });

      expect(result).toHaveLength(1);
      expect(result[0].content).toEqual([
        { type: 'image_url', image_url: { url: 'https://mysite.com/images/test.png' } }
      ]);
    });
  });

  describe('Assistant message processing', () => {
    it('should process assistant message with string content', async () => {
      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Hello' },
        { role: ChatCompletionRequestMessageRoleEnum.Assistant, content: 'Hi there!' }
      ];

      const result = await loadRequestMessages({ messages });

      expect(result).toHaveLength(2);
      expect(result[1].content).toBe('Hi there!');
    });

    it('should process assistant message with array content', async () => {
      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Hello' },
        {
          role: ChatCompletionRequestMessageRoleEnum.Assistant,
          content: [
            { type: 'text', text: 'Part 1' },
            { type: 'text', text: 'Part 2' }
          ]
        }
      ];

      const result = await loadRequestMessages({ messages });

      expect(result).toHaveLength(2);
      expect(result[1].content).toBe('Part 1\nPart 2');
    });

    it('should preserve tool_calls and function_call in assistant messages', async () => {
      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Hello' },
        {
          role: ChatCompletionRequestMessageRoleEnum.Assistant,
          content: null,
          tool_calls: [
            {
              id: 'call_123',
              type: 'function',
              function: { name: 'test_tool', arguments: '{}' }
            }
          ]
        }
      ];

      const result = await loadRequestMessages({ messages });

      expect(result).toHaveLength(2);
      expect((result[1] as any).tool_calls).toHaveLength(1);
      expect((result[1] as any).tool_calls![0].function.name).toBe('test_tool');
    });

    it('should handle assistant message with null content', async () => {
      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Hello' },
        { role: ChatCompletionRequestMessageRoleEnum.Assistant, content: null }
      ];

      const result = await loadRequestMessages({ messages });

      expect(result).toHaveLength(2);
      expect(result[1].content).toBe('null');
    });

    it('should handle empty assistant content between other assistants', async () => {
      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Hello' },
        { role: ChatCompletionRequestMessageRoleEnum.Assistant, content: 'First' },
        { role: ChatCompletionRequestMessageRoleEnum.Assistant, content: '' },
        { role: ChatCompletionRequestMessageRoleEnum.Assistant, content: 'Last' }
      ];

      const result = await loadRequestMessages({ messages });

      // Adjacent assistant messages get merged, empty content in middle gets filtered during merge
      expect(result).toHaveLength(2);
      expect(result[1].content).toBe('First\n\nLast');
    });
  });

  describe('Message merging behavior', () => {
    it('merges system, user and assistant text and reasoning without mutating reused history', async () => {
      const messages: ChatCompletionMessageParam[] = [
        { role: 'system', content: 'System 1' },
        { role: 'system', content: 'System 2' },
        { role: 'user', content: 'Question 1' },
        { role: 'user', content: 'Question 2' },
        { role: 'assistant', content: 'Answer 1', reasoning_content: 'Reason 1. ' },
        { role: 'assistant', content: 'Answer 2', reasoning_content: 'Reason 2.' }
      ];
      const original = structuredClone(messages);
      const result = await loadRequestMessages({ messages, supportReason: true });

      expect(result).toMatchObject([
        { role: 'system', content: 'System 1\n\nSystem 2' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Question 1' },
            { type: 'text', text: 'Question 2' }
          ]
        },
        {
          role: 'assistant',
          content: 'Answer 1\nAnswer 2',
          reasoning_content: 'Reason 1. Reason 2.'
        }
      ]);
      expect(messages).toEqual(original);
      expect(await loadRequestMessages({ messages, supportReason: true })).toEqual(result);
    });

    it.each(['modern', 'legacy'] as const)(
      'keeps a %s call on a text-bearing assistant adjacent to plain text',
      async (kind) => {
        const functionCall = { name: 'weather', arguments: '{}' };
        const toolFields =
          kind === 'modern'
            ? { tool_calls: [{ id: 'call1', type: 'function' as const, function: functionCall }] }
            : { function_call: functionCall };
        const toolMessage = {
          role: 'assistant' as const,
          content: 'Checking weather',
          ...toolFields
        };
        const messages: ChatCompletionMessageParam[] = [
          { role: 'user', content: 'Hello' },
          { role: 'assistant', content: 'Text response' },
          toolMessage
        ];

        const result = await loadRequestMessages({ messages });

        expect(result).toHaveLength(3);
        expect(result[1].content).toBe('Text response');
        expect(result[2]).toMatchObject(toolMessage);
      }
    );
  });

  describe('Other message types', () => {
    it('should pass through tool messages unchanged', async () => {
      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Hello' },
        {
          role: ChatCompletionRequestMessageRoleEnum.Tool,
          tool_call_id: 'call1',
          content: 'Tool result'
        }
      ];

      const result = await loadRequestMessages({ messages });

      expect(result).toHaveLength(2);
      expect(result[1].role).toBe(ChatCompletionRequestMessageRoleEnum.Tool);
      expect(result[1].content).toBe('Tool result');
    });

    it('should keep tool text and move image parts into a following user message', async () => {
      getTestInstanceConfig().feature.multipleDataToBase64 = false;
      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Hello' },
        {
          role: ChatCompletionRequestMessageRoleEnum.Tool,
          tool_call_id: 'call1',
          content: [
            { type: 'text', text: 'Look at this image' },
            { type: 'image_url', image_url: { url: 'https://example.com/a.png' } }
          ]
        }
      ];

      const result = await loadRequestMessages({ messages, useVision: true });

      expect(result).toHaveLength(3);
      expect(result[1].role).toBe(ChatCompletionRequestMessageRoleEnum.Tool);
      expect(result[1].content).toBe('Look at this image');
      expect(result[2].role).toBe(ChatCompletionRequestMessageRoleEnum.User);
      expect(result[2].content).toEqual([
        { type: 'image_url', image_url: { url: 'data:image/png;base64,test' } }
      ]);
      expect(mockGetImageBase64).toHaveBeenCalledWith('https://example.com/a.png', {
        timeoutMs: expect.any(Number),
        allowedMimeTypes: providerImageMimeTypes
      });
      expect(mockGetImageBase64.mock.calls[0][1]?.timeoutMs).toBeLessThanOrEqual(
        TOOL_IMAGE_DOWNLOAD_TIMEOUT_MS
      );
    });

    it('keeps each value next to its images in the provider vision message', async () => {
      getTestInstanceConfig().feature.multipleDataToBase64 = false;
      mockGetImageBase64
        .mockResolvedValueOnce({
          completeBase64: 'data:image/png;base64,img1',
          base64: 'img1',
          mime: 'image/png'
        })
        .mockResolvedValueOnce({
          completeBase64: 'data:image/png;base64,img2',
          base64: 'img2',
          mime: 'image/png'
        });
      const content = [
        { type: 'text' as const, text: '{"jobId":"1"}' },
        { type: 'text' as const, text: '[1]' },
        { type: 'image_url' as const, image_url: { url: 'https://example.com/1.png' } },
        { type: 'text' as const, text: '[2]' },
        { type: 'image_url' as const, image_url: { url: 'https://example.com/2.png' } }
      ];
      const result = await loadRequestMessages({
        useVision: true,
        messages: [
          { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Hello' },
          {
            role: ChatCompletionRequestMessageRoleEnum.Tool,
            tool_call_id: 'call1',
            content
          }
        ]
      });
      expect(result[2].content).toEqual([
        { type: 'text', text: '{"jobId":"1"}' },
        { type: 'text', text: '[1]' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,img1' } },
        { type: 'text', text: '[2]' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,img2' } }
      ]);
    });

    it('preserves the order of complete multi-text tool content', async () => {
      getTestInstanceConfig().feature.multipleDataToBase64 = false;
      const image = { type: 'image_url' as const, image_url: { url: 'https://example.com/1.png' } };
      const result = await loadRequestMessages({
        useVision: true,
        messages: [
          { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Hello' },
          {
            role: ChatCompletionRequestMessageRoleEnum.Tool,
            tool_call_id: 'call1',
            content: [{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }, image]
          }
        ]
      });
      expect(result[2].content).toEqual([
        { type: 'text', text: 'one' },
        { type: 'text', text: 'two' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,test' } }
      ]);
    });

    it.each([false, true])(
      'should drop a tool image that fails to load and keep the tool text (multipleDataToBase64=%s)',
      async (multipleDataToBase64) => {
        getTestInstanceConfig().feature.multipleDataToBase64 = multipleDataToBase64;
        mockGetImageBase64.mockRejectedValue(new Error('download failed'));
        const messages: ChatCompletionMessageParam[] = [
          { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Hello' },
          {
            role: ChatCompletionRequestMessageRoleEnum.Tool,
            tool_call_id: 'call1',
            content: [
              { type: 'text', text: 'Look at this image' },
              { type: 'image_url', image_url: { url: 'https://example.com/gone.png' } }
            ]
          }
        ];

        // 无论 multipleDataToBase64 是否开启，工具图片失效都不能让整轮请求失败：静默丢图、保留 tool 文本。
        const result = await loadRequestMessages({ messages, useVision: true });

        expect(result).toHaveLength(2);
        expect(result[1].role).toBe(ChatCompletionRequestMessageRoleEnum.Tool);
        expect(result[1].content).toBe('Look at this image');
        expect(mockGetImageBase64).toHaveBeenCalledWith('https://example.com/gone.png', {
          timeoutMs: expect.any(Number),
          allowedMimeTypes: providerImageMimeTypes
        });
      }
    );

    it('should append tool images after every tool result of the same assistant turn', async () => {
      getTestInstanceConfig().feature.multipleDataToBase64 = false;
      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Hello' },
        {
          role: ChatCompletionRequestMessageRoleEnum.Assistant,
          content: '',
          tool_calls: [
            {
              id: 'call_a',
              type: 'function',
              function: { name: 'get_file_url', arguments: '{}' }
            },
            {
              id: 'call_b',
              type: 'function',
              function: { name: 'get_file_url', arguments: '{}' }
            }
          ]
        },
        {
          role: ChatCompletionRequestMessageRoleEnum.Tool,
          tool_call_id: 'call_a',
          content: [
            { type: 'text', text: 'files' },
            { type: 'image_url', image_url: { url: 'https://example.com/a.png' } }
          ]
        },
        {
          role: ChatCompletionRequestMessageRoleEnum.Tool,
          tool_call_id: 'call_b',
          content: 'plain result'
        }
      ];

      const result = await loadRequestMessages({ messages, useVision: true });

      // 同一轮的全部 tool 结果必须连续回填，图片消息统一追加在其后。
      expect(result.map((item) => item.role)).toEqual([
        ChatCompletionRequestMessageRoleEnum.User,
        ChatCompletionRequestMessageRoleEnum.Assistant,
        ChatCompletionRequestMessageRoleEnum.Tool,
        ChatCompletionRequestMessageRoleEnum.Tool,
        ChatCompletionRequestMessageRoleEnum.User
      ]);
      expect((result[2] as any).tool_call_id).toBe('call_a');
      expect((result[3] as any).tool_call_id).toBe('call_b');
      expect(result[4].content).toEqual([
        { type: 'image_url', image_url: { url: 'data:image/png;base64,test' } }
      ]);
    });

    it('should convert tool image urls to base64 when configured', async () => {
      getTestInstanceConfig().feature.multipleDataToBase64 = true;
      mockGetImageBase64.mockResolvedValue({
        completeBase64: 'data:image/png;base64,converted',
        base64: 'converted',
        mime: 'image/png'
      });

      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Hello' },
        {
          role: ChatCompletionRequestMessageRoleEnum.Tool,
          tool_call_id: 'call1',
          content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }]
        }
      ];

      const result = await loadRequestMessages({ messages, useVision: true });

      expect(result).toHaveLength(3);
      expect(result[1].role).toBe(ChatCompletionRequestMessageRoleEnum.Tool);
      expect(result[1].content).toBe('none');
      expect(result[2].role).toBe(ChatCompletionRequestMessageRoleEnum.User);
      expect(result[2].content).toEqual([
        { type: 'image_url', image_url: { url: 'data:image/png;base64,converted' } }
      ]);
    });

    it('should inline sandbox preview image urls before sending', async () => {
      getTestInstanceConfig().feature.multipleDataToBase64 = false;
      getTestInstanceConfig().subservice.agentSandbox.proxy.previewUrl =
        'https://sandbox-preview.example.com';
      mockGetImageBase64.mockResolvedValue({
        completeBase64: 'data:image/png;base64,inlined',
        base64: 'inlined',
        mime: 'image/png'
      });

      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Hello' },
        {
          role: ChatCompletionRequestMessageRoleEnum.Tool,
          tool_call_id: 'call1',
          content: [
            {
              type: 'image_url',
              image_url: {
                url: 'https://sandbox-preview.example.com/preview/a12345678901234567890123/session-1/a.png'
              }
            }
          ]
        }
      ];

      const result = await loadRequestMessages({ messages, useVision: true });

      expect(result).toHaveLength(3);
      expect(result[2].content).toEqual([
        { type: 'image_url', image_url: { url: 'data:image/png;base64,inlined' } }
      ]);
      // 沙箱预览代理可能在内网，取图时按配置 origin 走受限通道。
      expect(mockGetImageBase64).toHaveBeenCalledWith(
        'https://sandbox-preview.example.com/preview/a12345678901234567890123/session-1/a.png',
        {
          trustedOrigin: 'https://sandbox-preview.example.com',
          timeoutMs: expect.any(Number),
          allowedMimeTypes: providerImageMimeTypes
        }
      );
    });

    it('should recognize preview urls when the configured base carries query or default port', async () => {
      getTestInstanceConfig().feature.multipleDataToBase64 = false;
      // builder 会规范化 base：host 小写、去掉默认端口与 query；识别逻辑必须一致。
      getTestInstanceConfig().subservice.agentSandbox.proxy.previewUrl =
        'https://Sandbox-Preview.Example.com:443/?v=1#x';
      mockGetImageBase64.mockResolvedValue({
        completeBase64: 'data:image/png;base64,inlined',
        base64: 'inlined',
        mime: 'image/png'
      });

      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Hello' },
        {
          role: ChatCompletionRequestMessageRoleEnum.Tool,
          tool_call_id: 'call1',
          content: [
            {
              type: 'image_url',
              image_url: {
                url: 'https://sandbox-preview.example.com/preview/a12345678901234567890123/session-1/a.png'
              }
            }
          ]
        }
      ];

      const result = await loadRequestMessages({ messages, useVision: true });

      expect(result).toHaveLength(3);
      expect(mockGetImageBase64).toHaveBeenCalledWith(
        'https://sandbox-preview.example.com/preview/a12345678901234567890123/session-1/a.png',
        {
          trustedOrigin: 'https://Sandbox-Preview.Example.com:443/?v=1#x',
          timeoutMs: expect.any(Number),
          allowedMimeTypes: providerImageMimeTypes
        }
      );
    });

    it('should drop sandbox preview images when inlining fails', async () => {
      getTestInstanceConfig().feature.multipleDataToBase64 = false;
      getTestInstanceConfig().subservice.agentSandbox.proxy.previewUrl =
        'https://sandbox-preview.example.com';
      mockGetImageBase64.mockRejectedValue(new Error('download failed'));

      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Hello' },
        {
          role: ChatCompletionRequestMessageRoleEnum.Tool,
          tool_call_id: 'call1',
          content: [
            {
              type: 'image_url',
              image_url: {
                url: 'https://sandbox-preview.example.com/preview/a12345678901234567890123/session-1/a.png'
              }
            }
          ]
        }
      ];

      const result = await loadRequestMessages({ messages, useVision: true });

      expect(result).toHaveLength(2);
      expect(result[1].role).toBe(ChatCompletionRequestMessageRoleEnum.Tool);
      expect(result[1].content).toBe('none');
      expect(mockGetImageBase64).toHaveBeenCalledTimes(1);
    });

    it('should inline non-preview remote tool image urls through public fetch without trustedOrigin', async () => {
      getTestInstanceConfig().feature.multipleDataToBase64 = false;
      getTestInstanceConfig().subservice.agentSandbox.proxy.previewUrl =
        'https://sandbox-preview.example.com';

      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Hello' },
        {
          role: ChatCompletionRequestMessageRoleEnum.Tool,
          tool_call_id: 'call1',
          content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }]
        }
      ];

      const result = await loadRequestMessages({ messages, useVision: true });

      expect(result[2].content).toEqual([
        { type: 'image_url', image_url: { url: 'data:image/png;base64,test' } }
      ]);
      // 非沙箱预览地址不得附带 trustedOrigin，继续受公共 SSRF 策略约束。
      expect(mockGetImageBase64).toHaveBeenCalledWith('https://example.com/a.png', {
        timeoutMs: expect.any(Number),
        allowedMimeTypes: providerImageMimeTypes
      });
    });

    it('should fetch updated or recovered images independently for distinct tool calls sharing the same URL', async () => {
      getTestInstanceConfig().feature.multipleDataToBase64 = false;
      const fileContext = createFileClassificationContext();
      mockGetImageBase64
        .mockResolvedValueOnce({
          completeBase64: 'data:image/png;base64,v1',
          base64: 'v1',
          mime: 'image/png'
        })
        .mockResolvedValueOnce({
          completeBase64: 'data:image/png;base64,v2',
          base64: 'v2',
          mime: 'image/png'
        });

      const firstRoundMessages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Render chart' },
        {
          role: ChatCompletionRequestMessageRoleEnum.Tool,
          tool_call_id: 'call_v1',
          content: [
            { type: 'text', text: 'version 1' },
            { type: 'image_url', image_url: { url: 'https://example.com/chart.png' } }
          ]
        }
      ];
      const round1 = await loadRequestMessages({
        messages: firstRoundMessages,
        useVision: true,
        fileContext
      });
      expect(round1[2].content).toEqual([
        { type: 'image_url', image_url: { url: 'data:image/png;base64,v1' } }
      ]);

      // 新工具调用返回同一可更新 URL：历史 call_v1 复用 v1，新 call_v2 独立拉取 v2。
      const secondRoundMessages: ChatCompletionMessageParam[] = [
        ...firstRoundMessages,
        { role: ChatCompletionRequestMessageRoleEnum.Assistant, content: 'Updating chart' },
        {
          role: ChatCompletionRequestMessageRoleEnum.Tool,
          tool_call_id: 'call_v2',
          content: [
            { type: 'text', text: 'version 2' },
            { type: 'image_url', image_url: { url: 'https://example.com/chart.png' } }
          ]
        }
      ];
      const round2 = await loadRequestMessages({
        messages: secondRoundMessages,
        useVision: true,
        fileContext
      });
      expect(mockGetImageBase64).toHaveBeenCalledTimes(2);
      expect(round2[2].content).toEqual([
        { type: 'image_url', image_url: { url: 'data:image/png;base64,v1' } }
      ]);
      expect(round2[5].content).toEqual([
        { type: 'image_url', image_url: { url: 'data:image/png;base64,v2' } }
      ]);

      // 首次下载失败后，新工具调用返回同一 URL 且恢复可用时应能成功拉取。
      mockGetImageBase64.mockRejectedValueOnce(new Error('temporary 503')).mockResolvedValueOnce({
        completeBase64: 'data:image/png;base64,recovered',
        base64: 'recovered',
        mime: 'image/png'
      });
      const retryContext = createFileClassificationContext();
      const failedRound = await loadRequestMessages({
        messages: [
          { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Fetch' },
          {
            role: ChatCompletionRequestMessageRoleEnum.Tool,
            tool_call_id: 'call_fail',
            content: [
              { type: 'text', text: 'attempt 1' },
              { type: 'image_url', image_url: { url: 'https://example.com/retry.png' } }
            ]
          }
        ],
        useVision: true,
        fileContext: retryContext
      });
      expect(failedRound).toHaveLength(2);

      const recoveredRound = await loadRequestMessages({
        messages: [
          { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Fetch' },
          {
            role: ChatCompletionRequestMessageRoleEnum.Tool,
            tool_call_id: 'call_fail',
            content: [
              { type: 'text', text: 'attempt 1' },
              { type: 'image_url', image_url: { url: 'https://example.com/retry.png' } }
            ]
          },
          { role: ChatCompletionRequestMessageRoleEnum.Assistant, content: 'Retrying' },
          {
            role: ChatCompletionRequestMessageRoleEnum.Tool,
            tool_call_id: 'call_ok',
            content: [
              { type: 'text', text: 'attempt 2' },
              { type: 'image_url', image_url: { url: 'https://example.com/retry.png' } }
            ]
          }
        ],
        useVision: true,
        fileContext: retryContext
      });
      expect(recoveredRound[recoveredRound.length - 1].content).toEqual([
        { type: 'image_url', image_url: { url: 'data:image/png;base64,recovered' } }
      ]);
    });

    it('should reuse downloaded tool images within the same fileContext across rounds without cross-session caching', async () => {
      getTestInstanceConfig().feature.multipleDataToBase64 = false;
      const fileContext = createFileClassificationContext();
      const baseMessages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Hello' },
        {
          role: ChatCompletionRequestMessageRoleEnum.Tool,
          tool_call_id: 'call1',
          content: [
            { type: 'text', text: 'chart ready' },
            { type: 'image_url', image_url: { url: 'https://example.com/chart.png' } }
          ]
        }
      ];

      const round1 = await loadRequestMessages({
        messages: baseMessages,
        useVision: true,
        fileContext
      });
      // 第二轮仅追加普通问答，历史 tool 消息中的同一张 PNG 不得重复下载。
      const round2 = await loadRequestMessages({
        messages: [
          ...baseMessages,
          { role: ChatCompletionRequestMessageRoleEnum.Assistant, content: 'Done' },
          { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Follow up' }
        ],
        useVision: true,
        fileContext
      });

      expect(mockGetImageBase64).toHaveBeenCalledTimes(1);
      expect(round1[2].content).toEqual([
        { type: 'image_url', image_url: { url: 'data:image/png;base64,test' } }
      ]);
      expect(round2[2].content).toEqual([
        { type: 'image_url', image_url: { url: 'data:image/png;base64,test' } }
      ]);

      // 新会话使用独立 fileContext，不跨会话共享缓存。
      await loadRequestMessages({
        messages: baseMessages,
        useVision: true,
        fileContext: createFileClassificationContext()
      });
      expect(mockGetImageBase64).toHaveBeenCalledTimes(2);
    });

    it('should limit concurrent tool image downloads across historical tool messages', async () => {
      getTestInstanceConfig().feature.multipleDataToBase64 = false;
      let active = 0;
      let maxActive = 0;
      mockGetImageBase64.mockImplementation(async (url: string) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        active -= 1;
        return {
          completeBase64: `data:image/png;base64,${Buffer.from(url).toString('base64')}`,
          base64: Buffer.from(url).toString('base64'),
          mime: 'image/png'
        };
      });

      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Hello' },
        ...Array.from({ length: 8 }, (_, i) => ({
          role: ChatCompletionRequestMessageRoleEnum.Tool as const,
          tool_call_id: `call_${i}`,
          content: [
            { type: 'image_url' as const, image_url: { url: `https://example.com/img_${i}.png` } }
          ]
        }))
      ];

      const result = await loadRequestMessages({
        messages,
        useVision: true,
        fileContext: createFileClassificationContext()
      });

      expect(mockGetImageBase64).toHaveBeenCalledTimes(8);
      expect(maxActive).toBeLessThanOrEqual(4);
      expect(result[result.length - 1].content).toHaveLength(8);
    });

    it('should normalize uppercase inline tool image data URIs without fetching', async () => {
      getTestInstanceConfig().feature.multipleDataToBase64 = true;
      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Hello' },
        {
          role: ChatCompletionRequestMessageRoleEnum.Tool,
          tool_call_id: 'call1',
          content: [
            {
              type: 'image_url',
              image_url: { url: 'DATA:IMAGE/PNG;BASE64,aW1hZ2U=' }
            }
          ]
        }
      ];

      const result = await loadRequestMessages({ messages, useVision: true });

      expect(result[2].content).toEqual([
        { type: 'image_url', image_url: { url: 'data:image/png;base64,aW1hZ2U=' } }
      ]);
      expect(mockGetImageBase64).not.toHaveBeenCalled();
    });

    it('should cap tool image downloads to maxToolImagePartAmount before loading', async () => {
      getTestInstanceConfig().feature.multipleDataToBase64 = false;
      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Hello' },
        {
          role: ChatCompletionRequestMessageRoleEnum.Tool,
          tool_call_id: 'call1',
          content: Array.from({ length: 6 }, (_, i) => ({
            type: 'image_url' as const,
            image_url: { url: `https://example.com/${i}.png` }
          }))
        }
      ];

      const result = await loadRequestMessages({ messages, useVision: true });

      expect(mockGetImageBase64).toHaveBeenCalledTimes(4);
      expect(result[2].content).toHaveLength(4);
    });

    it('should drop tool images and collapse single text part without vision', async () => {
      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Hello' },
        {
          role: ChatCompletionRequestMessageRoleEnum.Tool,
          tool_call_id: 'call1',
          content: [
            { type: 'text', text: 'Only text survives' },
            { type: 'image_url', image_url: { url: 'https://example.com/a.png' } }
          ]
        }
      ];

      const result = await loadRequestMessages({ messages });

      expect(result[1].content).toBe('Only text survives');
    });

    it('should normalize empty tool content parts to none', async () => {
      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Hello' },
        {
          role: ChatCompletionRequestMessageRoleEnum.Tool,
          tool_call_id: 'call1',
          content: []
        }
      ];

      const result = await loadRequestMessages({ messages });

      expect(result[1].content).toBe('none');
    });

    it('should handle user message with empty content as null', async () => {
      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: '' }
      ];

      const result = await loadRequestMessages({ messages });

      expect(result).toHaveLength(1);
      expect(result[0].content).toBe('null');
    });

    it('should handle undefined user content', async () => {
      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: undefined as any }
      ];

      const result = await loadRequestMessages({ messages });

      expect(result).toHaveLength(1);
      expect(result[0].content).toBe('null');
    });
  });

  describe('Complex scenarios', () => {
    it('should handle mixed conversation with all message types', async () => {
      const messages: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.System, content: 'You are helpful' },
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Hello' },
        { role: ChatCompletionRequestMessageRoleEnum.Assistant, content: 'Hi!' },
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'How are you?' },
        {
          role: ChatCompletionRequestMessageRoleEnum.Assistant,
          content: null,
          tool_calls: [
            { id: 'call1', type: 'function', function: { name: 'check_status', arguments: '{}' } }
          ]
        },
        {
          role: ChatCompletionRequestMessageRoleEnum.Tool,
          tool_call_id: 'call1',
          content: 'Status: OK'
        },
        { role: ChatCompletionRequestMessageRoleEnum.Assistant, content: 'I am doing well!' }
      ];

      const result = await loadRequestMessages({ messages });

      expect(result).toHaveLength(7);
      expect(result.map((msg) => msg.role)).toEqual([
        ChatCompletionRequestMessageRoleEnum.System,
        ChatCompletionRequestMessageRoleEnum.User,
        ChatCompletionRequestMessageRoleEnum.Assistant,
        ChatCompletionRequestMessageRoleEnum.User,
        ChatCompletionRequestMessageRoleEnum.Assistant,
        ChatCompletionRequestMessageRoleEnum.Tool,
        ChatCompletionRequestMessageRoleEnum.Assistant
      ]);
    });

    it('should handle environment variable MULTIPLE_DATA_TO_BASE64', async () => {
      getTestInstanceConfig().feature.multipleDataToBase64 = true;

      const messages: ChatCompletionMessageParam[] = [
        {
          role: ChatCompletionRequestMessageRoleEnum.User,
          content: [{ type: 'image_url', image_url: { url: 'https://example.com/image.png' } }]
        }
      ];

      mockGetImageBase64.mockResolvedValue({
        completeBase64: 'data:image/png;base64,converted',
        base64: 'converted',
        mime: 'image/png'
      });

      const result = await loadRequestMessages({ messages, useVision: true });

      expect(mockGetImageBase64).toHaveBeenCalledWith('https://example.com/image.png');
      expect(result).toHaveLength(1);
      const content = result[0].content as any[];
      expect(content[0].image_url.url).toBe('data:image/png;base64,converted');
    });

    it('should preserve private upload URLs when MULTIPLE_DATA_TO_BASE64 is disabled', async () => {
      getTestInstanceConfig().feature.multipleDataToBase64 = false;
      const imageUrl = 'http://localhost:9000/fastgpt-private/chat/image.png?X-Amz-Signature=test';
      const messages: ChatCompletionMessageParam[] = [
        {
          role: ChatCompletionRequestMessageRoleEnum.User,
          content: [{ type: 'image_url', image_url: { url: imageUrl } }]
        }
      ];
      const result = await loadRequestMessages({
        messages,
        useVision: true
      });

      expect(mockGetImageBase64).not.toHaveBeenCalled();
      expect(mockAxiosHead).not.toHaveBeenCalled();
      expect(result[0].content).toEqual([
        {
          type: 'image_url',
          image_url: { url: imageUrl }
        }
      ]);
    });

    it('records original URLs for short-text extracted media even when converted to base64', async () => {
      getTestInstanceConfig().feature.multipleDataToBase64 = true;
      const extractedUrl = 'https://example.com/extracted.png';
      mockGetImageBase64.mockResolvedValue({
        completeBase64: 'data:image/png;base64,extracted',
        base64: 'extracted',
        mime: 'image/png'
      });
      const attachedMediaUrls = new Map<
        string,
        ChatFileTypeEnum.image | ChatFileTypeEnum.audio | ChatFileTypeEnum.video
      >();

      const result = await loadRequestMessages({
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: `Please check ${extractedUrl}`
          }
        ],
        useVision: true,
        extractFiles: true,
        attachedMediaUrls
      });

      expect(result[0].content).toEqual([
        { type: 'image_url', image_url: { url: 'data:image/png;base64,extracted' } },
        { type: 'text', text: `Please check ${extractedUrl}` }
      ]);
      expect(attachedMediaUrls).toEqual(new Map([[extractedUrl, ChatFileTypeEnum.image]]));
    });

    it('records tool images only when download succeeds and omits dropped tool images', async () => {
      const okUrl = 'https://example.com/tool-ok.png';
      const failedUrl = 'https://example.com/tool-failed.png';
      mockGetImageBase64.mockImplementation(async (url: string) => {
        if (url === okUrl) {
          return {
            completeBase64: 'data:image/png;base64,ok',
            base64: 'ok',
            mime: 'image/png'
          };
        }
        throw new Error('404 Not Found');
      });
      const attachedMediaUrls = new Map<
        string,
        ChatFileTypeEnum.image | ChatFileTypeEnum.audio | ChatFileTypeEnum.video
      >();

      const result = await loadRequestMessages({
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.Assistant,
            content: null,
            tool_calls: [
              {
                id: 'call_tool_img',
                type: 'function',
                function: { name: 'screenshot', arguments: '{}' }
              }
            ]
          },
          {
            role: ChatCompletionRequestMessageRoleEnum.Tool,
            tool_call_id: 'call_tool_img',
            content: [
              { type: 'text', text: 'screenshots captured' },
              { type: 'image_url', image_url: { url: okUrl } },
              { type: 'image_url', image_url: { url: failedUrl } }
            ]
          }
        ],
        useVision: true,
        attachedMediaUrls
      });

      expect(result).toHaveLength(3);
      expect(result[2]).toEqual({
        role: ChatCompletionRequestMessageRoleEnum.User,
        content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,ok' } }]
      });
      expect(attachedMediaUrls).toEqual(new Map([[okUrl, ChatFileTypeEnum.image]]));
      expect(attachedMediaUrls.has(failedUrl)).toBe(false);
    });

    it('drops expired local signed download URLs in history while keeping valid local and external URLs', async () => {
      const originalSitePublicUrl = getTestInstanceConfig().site.publicUrl;
      getTestInstanceConfig().site.publicUrl = 'https://cloud.fastgpt.cn';
      getTestInstanceConfig().feature.multipleDataToBase64 = false;

      try {
        const expiredExp = encodeExpiresAtMinute(new Date(Date.now() - 10 * 60 * 1000));
        const activeExp = encodeExpiresAtMinute(new Date(Date.now() + 30 * 60 * 1000));
        const expiredLocalUrl = `https://cloud.fastgpt.cn/api/system/file/d/v2-q7aJkh7F0FB2FI3C-${expiredExp}-6JjpblHZ0hOyMbEq4frV0A.png`;
        const activeLocalUrl = `https://cloud.fastgpt.cn/api/system/file/d/v2-q7aJkh7F0FB2FI3C-${activeExp}-6JjpblHZ0hOyMbEq4frV0A.png`;
        const externalExpiredLookalikeUrl = `https://other.example.com/api/system/file/d/v2-q7aJkh7F0FB2FI3C-${expiredExp}-6JjpblHZ0hOyMbEq4frV0A.png`;

        const result = await loadRequestMessages({
          messages: [
            {
              role: ChatCompletionRequestMessageRoleEnum.User,
              content: [
                { type: 'text', text: 'history with expired image' },
                { type: 'image_url', image_url: { url: expiredLocalUrl } }
              ]
            },
            {
              role: ChatCompletionRequestMessageRoleEnum.Assistant,
              content: 'ack'
            },
            {
              role: ChatCompletionRequestMessageRoleEnum.User,
              content: [{ type: 'image_url', image_url: { url: expiredLocalUrl } }]
            },
            {
              role: ChatCompletionRequestMessageRoleEnum.Assistant,
              content: 'ack 2'
            },
            {
              role: ChatCompletionRequestMessageRoleEnum.User,
              content: [
                { type: 'image_url', image_url: { url: activeLocalUrl } },
                { type: 'image_url', image_url: { url: externalExpiredLookalikeUrl } }
              ]
            }
          ],
          useVision: true
        });

        expect(result).toEqual([
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: 'history with expired image'
          },
          {
            role: ChatCompletionRequestMessageRoleEnum.Assistant,
            content: 'ack'
          },
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: 'null'
          },
          {
            role: ChatCompletionRequestMessageRoleEnum.Assistant,
            content: 'ack 2'
          },
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: [
              { type: 'image_url', image_url: { url: activeLocalUrl } },
              { type: 'image_url', image_url: { url: externalExpiredLookalikeUrl } }
            ]
          }
        ]);

        // 开启 multipleDataToBase64 时同样在本地直接丢弃过期短链，不触发拉图报错
        getTestInstanceConfig().feature.multipleDataToBase64 = true;
        const base64ModeResult = await loadRequestMessages({
          messages: [
            {
              role: ChatCompletionRequestMessageRoleEnum.User,
              content: [
                { type: 'text', text: 'still works' },
                { type: 'image_url', image_url: { url: expiredLocalUrl } }
              ]
            }
          ],
          useVision: true
        });

        expect(base64ModeResult).toEqual([
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: 'still works'
          }
        ]);
        expect(mockGetImageBase64).not.toHaveBeenCalled();
      } finally {
        getTestInstanceConfig().site.publicUrl = originalSitePublicUrl;
        getTestInstanceConfig().feature.multipleDataToBase64 = originalMultipleDataToBase64;
      }
    });
  });
});

describe('sandbox preview url helpers', () => {
  beforeEach(() => {
    getTestInstanceConfig().subservice.agentSandbox.proxy.previewUrl = originalPreviewProxyUrl;
  });

  it('should detect sandbox preview file urls by env prefix', () => {
    getTestInstanceConfig().subservice.agentSandbox.proxy.previewUrl =
      'https://sandbox-preview.example.com/';

    expect(
      isSandboxPreviewFileUrl(
        'https://sandbox-preview.example.com/preview/a12345678901234567890123/a/b.png'
      )
    ).toBe(true);
    expect(isSandboxPreviewFileUrl('https://sandbox-preview.example.com/other/a.png')).toBe(false);
    expect(isSandboxPreviewFileUrl('https://example.com/a.png')).toBe(false);
  });

  it('should treat every url as non-preview when the env is unset', () => {
    getTestInstanceConfig().subservice.agentSandbox.proxy.previewUrl = '';

    expect(
      isSandboxPreviewFileUrl(
        'https://sandbox-preview.example.com/preview/a12345678901234567890123/a/b.png'
      )
    ).toBe(false);
  });

  it('should mask sandbox preview urls in image placeholders', () => {
    getTestInstanceConfig().subservice.agentSandbox.proxy.previewUrl =
      'https://sandbox-preview.example.com';

    expect(
      maskImagePlaceholderUrl(
        'https://sandbox-preview.example.com/preview/a12345678901234567890123/a/b.png'
      )
    ).toBe('sandbox preview file');
    expect(maskImagePlaceholderUrl('https://example.com/a.png')).toBe('https://example.com/a.png');
  });

  it('should leave remote urls untouched in image placeholders when the env is unset', () => {
    getTestInstanceConfig().subservice.agentSandbox.proxy.previewUrl = '';

    expect(maskImagePlaceholderUrl('https://example.com/a.png')).toBe('https://example.com/a.png');
  });
});
