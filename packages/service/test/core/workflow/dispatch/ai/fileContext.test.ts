import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatFileTypeEnum, ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import { chatValue2RuntimePrompt, runtimePrompt2ChatsValue } from '@fastgpt/global/core/chat/adapt';
import type { ChatItemMiniType } from '@fastgpt/global/core/chat/type';
import {
  parseWorkflowAIInputFiles as parseWorkflowAIInputFilesWithoutContext,
  rewriteWorkflowAIHistoryMessageWithFiles as rewriteWorkflowAIHistoryMessageWithFilesWithoutContext,
  rewriteWorkflowAIUserMessageWithFiles as rewriteWorkflowAIUserMessageWithFilesWithoutContext
} from '@fastgpt/service/core/workflow/dispatch/ai/fileContext';
import {
  runWithTestWorkflowContext as runWithContext,
  createTestWorkflowFileContext,
  runInTestWorkflowContext
} from '@fastgpt/service/test/core/workflow/dispatch/context/fixtures';
import type { WorkflowFileContext } from '@fastgpt/service/core/workflow/dispatch/context/file';
import type { LLMAttachedMediaType } from '@fastgpt/service/core/ai/llm/request/types';

const parseWorkflowAIInputFiles: typeof parseWorkflowAIInputFilesWithoutContext = (params) =>
  runInTestWorkflowContext(() => parseWorkflowAIInputFilesWithoutContext(params));
const rewriteWorkflowAIHistoryMessageWithFiles: typeof rewriteWorkflowAIHistoryMessageWithFilesWithoutContext =
  (params) =>
    runInTestWorkflowContext(() => rewriteWorkflowAIHistoryMessageWithFilesWithoutContext(params));
const rewriteWorkflowAIUserMessageWithFiles: typeof rewriteWorkflowAIUserMessageWithFilesWithoutContext =
  (params) =>
    runInTestWorkflowContext(() => rewriteWorkflowAIUserMessageWithFilesWithoutContext(params));

describe('parseWorkflowAIInputFiles', () => {
  it('returns no files when maxFileAmount is zero', async () => {
    expect(
      await parseWorkflowAIInputFiles({
        files: [
          {
            type: ChatFileTypeEnum.file,
            name: 'report.pdf',
            url: 'https://files.example.com/report.pdf'
          }
        ],
        maxFileAmount: 0
      })
    ).toEqual([]);
  });

  it('accepts absolute URLs, deduplicates them and preserves multimodal types', async () => {
    const result = await parseWorkflowAIInputFiles({
      files: [
        {
          type: ChatFileTypeEnum.file,
          name: 'report.pdf',
          url: 'https://files.example.com/report.pdf'
        },
        {
          type: ChatFileTypeEnum.file,
          name: 'report-copy.pdf',
          url: 'https://files.example.com/report.pdf'
        },
        {
          type: ChatFileTypeEnum.image,
          name: 'chart.png',
          url: 'https://files.example.com/chart.png'
        },
        {
          type: ChatFileTypeEnum.audio,
          name: 'ignored.mp3',
          url: 'https://files.example.com/ignored.mp3'
        },
        {
          type: ChatFileTypeEnum.file,
          name: 'invalid.pdf',
          url: 'https://'
        }
      ],
      maxFileAmount: 2
    });

    expect(result).toEqual([
      {
        name: 'report.pdf',
        type: ChatFileTypeEnum.document,
        url: 'https://files.example.com/report.pdf'
      },
      {
        name: 'chart.png',
        type: ChatFileTypeEnum.image,
        url: 'https://files.example.com/chart.png'
      }
    ]);
  });

  it('uses Workflow Context identity and modelUrl for registered files', async () => {
    const inputUrl = 'https://app.example.com/api/system/file/d/signed';
    const modelUrl = 'https://model-files.example.com/report.pdf?signature=1';
    const fileContext: WorkflowFileContext = {
      ...(await createTestWorkflowFileContext()),
      limits: { maxFileAmount: 20, maxBytesPerFile: 1024 },
      resolve: vi.fn((url: string) =>
        url === inputUrl
          ? {
              name: 'report.pdf',
              type: ChatFileTypeEnum.file,
              modelUrl,
              source: { type: 'chatObject' as const, objectKey: 'chat/report.pdf' }
            }
          : undefined
      ),
      resolveChatFile: vi.fn((url: string) =>
        url === inputUrl || url === modelUrl
          ? {
              name: 'report.pdf',
              type: ChatFileTypeEnum.file,
              url: modelUrl
            }
          : undefined
      ),
      getIdentity: vi.fn(() => 'chat:report.pdf'),
      resolveInputFile: vi.fn(),
      derive: vi.fn()
    };

    await runWithContext(
      {
        checkIsStopping: () => false,
        mcpClientMemory: {},
        fileContext
      },
      async () => {
        expect(
          await parseWorkflowAIInputFiles({
            files: [
              {
                type: ChatFileTypeEnum.file,
                name: '',
                url: inputUrl
              }
            ],
            maxFileAmount: 20
          })
        ).toEqual([
          {
            name: 'report.pdf',
            type: ChatFileTypeEnum.document,
            url: modelUrl
          }
        ]);
      }
    );
  });
});

describe('rewriteWorkflowAIUserMessageWithFiles', () => {
  it.each([
    ['application/pdf', 'report.pdf', 'document'],
    ['application/zip', 'archive.zip', 'unknown']
  ])(
    'classifies opaque download URLs using the probed filename: %s',
    async (mime, filename, type) => {
      const { axios } = await import('@fastgpt/service/common/api/axios');
      vi.mocked(axios.head).mockResolvedValueOnce({
        headers: {
          'content-type': mime,
          'content-disposition': `attachment; filename="${filename}"`
        }
      } as any);
      const { message, files } = await rewriteWorkflowAIUserMessageWithFiles({
        message: {
          obj: ChatRoleEnum.Human,
          value: runtimePrompt2ChatsValue({
            files: [
              {
                name: 'display',
                type: ChatFileTypeEnum.file,
                url: 'https://files.example.com/download'
              }
            ]
          })
        },
        maxFileAmount: 1
      });
      expect(files[0].filename).toBe(filename);
      expect(chatValue2RuntimePrompt(message.value).text).toContain(`<type>${type}</type>`);
      expect(chatValue2RuntimePrompt(message.value).files).toEqual([]);
      expect(axios.head).toHaveBeenCalledTimes(1);
    }
  );

  it('moves documents into the reminder and keeps multimodal URLs as message files', async () => {
    const message: ChatItemMiniType = {
      obj: ChatRoleEnum.Human,
      value: runtimePrompt2ChatsValue({
        text: 'analyze all inputs',
        files: [
          {
            type: ChatFileTypeEnum.file,
            name: 'report.pdf',
            url: 'https://files.example.com/report.pdf'
          },
          {
            type: ChatFileTypeEnum.image,
            name: 'chart.png',
            url: 'https://files.example.com/chart.png'
          },
          {
            type: ChatFileTypeEnum.audio,
            name: 'voice.mp3',
            url: 'https://files.example.com/voice.mp3'
          },
          {
            type: ChatFileTypeEnum.video,
            name: 'demo.mp4',
            url: 'https://files.example.com/demo.mp4'
          }
        ]
      })
    };

    const { message: result, files: inputFiles } = await rewriteWorkflowAIUserMessageWithFiles({
      message,
      maxFileAmount: 20
    });
    const { text, files } = chatValue2RuntimePrompt(result.value);

    expect(inputFiles).toHaveLength(4);
    expect(files.map((file) => file.type)).toEqual([
      ChatFileTypeEnum.image,
      ChatFileTypeEnum.audio,
      ChatFileTypeEnum.video
    ]);
    expect(text).toContain('analyze all inputs');
    expect(text).toContain('<url>https://files.example.com/report.pdf</url>');
    expect(text).toContain('<url>https://files.example.com/chart.png</url>');
    expect(text).not.toContain('<id>');
    expect(text).not.toContain('<attached>');
    expect(text).not.toContain('read_files');
  });

  it('keeps historical file reminder invariant and outbound media authoritative across vision capability switch (without inputContext)', async () => {
    const { chats2GPTMessages } = await import('@fastgpt/global/core/chat/adapt');
    const { loadRequestMessages } = await import('@fastgpt/service/core/ai/llm/utils');
    const { getMultipleDataToBase64 } = await import('@fastgpt/service/common/system/constants');
    const pngUrl = 'https://files.example.com/chart.png';
    const historyHuman: ChatItemMiniType = {
      obj: ChatRoleEnum.Human,
      value: runtimePrompt2ChatsValue({
        text: 'describe this chart',
        files: [
          {
            type: ChatFileTypeEnum.image,
            name: 'chart.png',
            url: pngUrl
          }
        ]
      })
    };

    const { message: rewrittenHistory } = await rewriteWorkflowAIHistoryMessageWithFiles({
      message: historyHuman,
      maxFileAmount: 20,
      parseHistoryFiles: true
    });
    const { text: historyText } = chatValue2RuntimePrompt(rewrittenHistory.value);
    expect(historyText).toContain('<name>chart.png</name>');
    expect(historyText).toContain('<type>image</type>');
    expect(historyText).toContain(`<url>${pngUrl}</url>`);
    expect(historyText).not.toContain('<attached>');
    expect(historyText).not.toContain('read_files');

    // Replay the exact same rewritten history under vision=true and vision=false without mutating reminder text.
    const gptMessages = chats2GPTMessages({
      messages: [rewrittenHistory],
      reserveId: false,
      reserveTool: true
    });
    expect(getMultipleDataToBase64()).toBe(false);

    const attachedWhenVisionOn = new Map<string, LLMAttachedMediaType>();
    const outboundVisionOn = await loadRequestMessages({
      messages: gptMessages,
      useVision: true,
      attachedMediaUrls: attachedWhenVisionOn
    });
    expect(attachedWhenVisionOn.get(pngUrl)).toBe('image');
    expect(Array.isArray(outboundVisionOn[0].content)).toBe(true);

    const attachedWhenVisionOff = new Map<string, LLMAttachedMediaType>();
    const outboundVisionOff = await loadRequestMessages({
      messages: gptMessages,
      useVision: false,
      attachedMediaUrls: attachedWhenVisionOff
    });
    expect(attachedWhenVisionOff.size).toBe(0);
    // Outbound text matches Turn 1's pure metadata text verbatim, without claiming the image is attached.
    expect(outboundVisionOff[0].content).toBe(historyText);
  });

  it('avoids contradictory attached assertions when replaying persisted inputContext after switching vision off', async () => {
    const { chats2GPTMessages } = await import('@fastgpt/global/core/chat/adapt');
    const { loadRequestMessages } = await import('@fastgpt/service/core/ai/llm/utils');
    const pngUrl = 'https://files.example.com/chart.png';
    const turn1Human: ChatItemMiniType = {
      obj: ChatRoleEnum.Human,
      value: runtimePrompt2ChatsValue({
        text: 'describe this chart',
        files: [
          {
            type: ChatFileTypeEnum.image,
            name: 'chart.png',
            url: pngUrl
          }
        ]
      })
    };

    // Turn 1 builds current user message and persists its content in AI.inputContext.
    const { message: turn1Rewritten } = await rewriteWorkflowAIUserMessageWithFiles({
      message: turn1Human,
      maxFileAmount: 20
    });
    const [turn1GptUser] = chats2GPTMessages({
      messages: [turn1Rewritten],
      reserveId: false,
      reserveTool: true
    });
    if (turn1GptUser.role !== 'user') {
      throw new Error('Expected rewritten turn 1 message to be a user message');
    }
    const persistedHistories: ChatItemMiniType[] = [
      turn1Human,
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            inputContext: {
              content: turn1GptUser.content
            },
            text: { content: 'It shows a bar chart.' }
          }
        ]
      }
    ];

    // Turn 2 replays persisted inputContext under vision=false.
    const replayedGptMessages = chats2GPTMessages({
      messages: persistedHistories,
      reserveId: false,
      reserveTool: true
    });
    const attachedWhenVisionOff = new Map<string, LLMAttachedMediaType>();
    const outboundVisionOff = await loadRequestMessages({
      messages: replayedGptMessages,
      useVision: false,
      attachedMediaUrls: attachedWhenVisionOff
    });

    expect(attachedWhenVisionOff.size).toBe(0);
    expect(typeof outboundVisionOff[0].content).toBe('string');
    const replayedText = outboundVisionOff[0].content as string;
    expect(replayedText).toContain('<name>chart.png</name>');
    expect(replayedText).toContain(`<url>${pngUrl}</url>`);
    expect(replayedText).not.toContain('<attached>');
    expect(replayedText).not.toContain('已直接包含在本条消息中');
    expect(replayedText).not.toContain('read_files');
  });

  it('preserves authorized chatObject key into persisted AI.inputContext and refreshes expired URL on next turn', async () => {
    const { encodeExpiresAtMinute } = await import('@fastgpt-sdk/storage/access-link');
    const { getTestInstanceConfig } = await import('@test/utils/instanceConfigSnapshot');
    const { chats2GPTMessages } = await import('@fastgpt/global/core/chat/adapt');
    const { ChatSourceTypeEnum } = await import('@fastgpt/global/core/chat/constants');
    const { addPreviewUrlToChatItems } = await import('@fastgpt/service/core/chat/utils');
    const { loadRequestMessages } = await import('@fastgpt/service/core/ai/llm/utils');
    const { prepareWorkflowFileContext } =
      await import('@fastgpt/service/core/workflow/dispatch/context/file');

    const prevSiteUrl = getTestInstanceConfig().site.publicUrl;
    const prevBase64 = getTestInstanceConfig().feature.multipleDataToBase64;
    getTestInstanceConfig().site.publicUrl = 'https://cloud.fastgpt.cn';
    getTestInstanceConfig().feature.multipleDataToBase64 = false;

    try {
      const chatKey = 'chat/app/507f1f77bcf86cd799439011/user-1/chat-1/chart.png';
      // 模拟首轮签发的短链在第二轮时已过期，第二轮重新签发未过期新短链
      const expiredTurn1Url = `https://cloud.fastgpt.cn/api/system/file/d/v2-q7aJkh7F0FB2FI3C-${encodeExpiresAtMinute(new Date(Date.now() - 3 * 60 * 60 * 1000))}-6JjpblHZ0hOyMbEq4frV0A.png`;
      const freshTurn2Url = `https://cloud.fastgpt.cn/api/system/file/d/v2-q7aJkh7F0FB2FI3C-${encodeExpiresAtMinute(new Date(Date.now() + 60 * 60 * 1000))}-6JjpblHZ0hOyMbEq4frV0A.png`;

      const scope = {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: '507f1f77bcf86cd799439011',
        uid: 'user-1',
        chatId: 'chat-1'
      };

      // Turn 1: 走真实 prepareWorkflowFileContext -> rewriteWorkflowAIUserMessageWithFiles -> chats2GPTMessages 写入 AI.inputContext
      const turn1Prepared = await prepareWorkflowFileContext({
        query: [
          {
            file: {
              type: ChatFileTypeEnum.image,
              name: 'chart.png',
              key: chatKey,
              url: expiredTurn1Url
            }
          },
          { text: { content: 'describe this chart' } }
        ],
        histories: [],
        scope,
        maxFileAmount: 20,
        getPreviewUrl: async () => expiredTurn1Url
      });

      const turn1Human: ChatItemMiniType = {
        obj: ChatRoleEnum.Human,
        value: turn1Prepared.query
      };
      const turn1Rewritten = await runWithContext(
        {
          checkIsStopping: () => false,
          mcpClientMemory: {},
          fileContext: turn1Prepared.fileContext
        },
        () =>
          rewriteWorkflowAIUserMessageWithFilesWithoutContext({
            message: turn1Human,
            maxFileAmount: 20
          })
      );
      const [turn1GptUser] = chats2GPTMessages({
        messages: [turn1Rewritten.message],
        reserveId: false,
        reserveTool: true
      });
      if (turn1GptUser.role !== 'user' || !Array.isArray(turn1GptUser.content)) {
        throw new Error('Expected rewritten turn 1 user message with array content');
      }
      // 验证真实改写后的快照已自动保留受授权的 chatObject key（无需手工填写）
      expect(turn1GptUser.content).toContainEqual({
        type: 'image_url',
        key: chatKey,
        image_url: { url: expiredTurn1Url }
      });

      const persistedHistories: ChatItemMiniType[] = [
        turn1Human,
        {
          obj: ChatRoleEnum.AI,
          value: [
            {
              inputContext: { content: turn1GptUser.content },
              text: { content: 'It shows a bar chart.' }
            }
          ]
        }
      ];

      // Turn 2（3 小时后）：经真实 prepareWorkflowFileContext + addPreviewUrlToChatItems 续签并回放给模型
      const turn2Prepared = await prepareWorkflowFileContext({
        query: [{ text: { content: 'what is the max value?' } }],
        histories: persistedHistories,
        scope,
        maxFileAmount: 20,
        getPreviewUrl: async () => freshTurn2Url
      });
      const runtimeHistories = await addPreviewUrlToChatItems({
        histories: turn2Prepared.histories,
        type: 'chatFlow',
        getPreviewUrl: turn2Prepared.getPreviewUrl
      });
      const replayedGptMessages = chats2GPTMessages({
        messages: runtimeHistories,
        reserveId: false,
        reserveTool: true
      });
      const outbound = await loadRequestMessages({
        messages: replayedGptMessages,
        useVision: true
      });

      expect(outbound[0].role).toBe('user');
      expect(outbound[0].content).toEqual(
        expect.arrayContaining([
          {
            type: 'image_url',
            image_url: { url: freshTurn2Url }
          }
        ])
      );
    } finally {
      getTestInstanceConfig().site.publicUrl = prevSiteUrl;
      getTestInstanceConfig().feature.multipleDataToBase64 = prevBase64;
    }
  });
});

describe('asynchronous classification ordering', () => {
  it('assigns duplicate filenames in input order even when the second probe finishes first', async () => {
    const { axios } = await import('@fastgpt/service/common/api/axios');
    let releaseFirst!: () => void;
    const first = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const urls = ['https://files.example.com/first', 'https://files.example.com/second'];
    const spy = vi.spyOn(axios, 'head').mockImplementation(async (url) => {
      if (url === urls[0]) await first;
      return { headers: { 'content-type': 'application/pdf' } };
    });
    try {
      const result = parseWorkflowAIInputFiles({
        files: urls.map((url) => ({ name: 'report', type: ChatFileTypeEnum.file, url })),
        maxFileAmount: 2
      });
      await Promise.resolve();
      releaseFirst();
      expect(await result).toEqual([
        {
          name: 'report',
          filename: 'first.pdf',
          type: ChatFileTypeEnum.document,
          url: urls[0]
        },
        {
          name: 'report-1',
          filename: 'second.pdf',
          type: ChatFileTypeEnum.document,
          url: urls[1]
        }
      ]);
    } finally {
      spy.mockRestore();
    }
  });
});

// 分类测试隔离外部服务，避免无后缀样例发出真实网络请求。
beforeEach(async () => {
  const { axios } = await import('@fastgpt/service/common/api/axios');
  vi.spyOn(axios, 'head').mockResolvedValue({
    headers: { 'content-type': 'application/octet-stream' }
  } as any);
});
afterEach(() => vi.restoreAllMocks());
