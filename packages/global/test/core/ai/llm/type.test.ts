import { describe, expect, it } from 'vitest';
import { ChatFileTypeEnum } from '../../../../core/chat/constants';
import { AIChatItemValueSchema } from '../../../../core/chat/type';
import {
  ChatCompletionContentPartFileTypeSchema,
  ChatCompletionContentPartImageSchema,
  ChatCompletionContentPartInputAudioSchema,
  ChatCompletionMessageParamReadSchema,
  ChatCompletionMessageParamSchema,
  ChatCompletionToolMessageContentPartReadSchema,
  ChatCompletionToolMessageContentPartSchema,
  ChatCompletionUserMessageParamReadSchema,
  CompletionFinishReasonSchema
} from '../../../../core/ai/llm/type';
import { ChatMessageSchema } from '../../../../openapi/core/ai/api';
import { CompletionsPropsSchema } from '../../../../openapi/core/chat/completion/api';

describe('LLM content part and finish reason enum boundaries', () => {
  it('preserves null, undefined, and known finish reasons while downgrading unknown reasons to undefined', () => {
    expect(CompletionFinishReasonSchema.parse(null)).toBeNull();
    expect(CompletionFinishReasonSchema.parse(undefined)).toBeUndefined();

    for (const reason of [
      'error',
      'close',
      'abnormal_close',
      'stop',
      'length',
      'tool_calls',
      'content_filter',
      'function_call'
    ] as const) {
      expect(CompletionFinishReasonSchema.parse(reason)).toBe(reason);
    }

    expect(CompletionFinishReasonSchema.parse('future_reason')).toBeUndefined();
    expect(CompletionFinishReasonSchema.parse('pause_turn')).toBeUndefined();
  });

  it('strictly rejects unknown detail, audio format, and fileType at real-time chat and tool boundaries', () => {
    // 1. 实时图片分片与工具图片识别：合法 detail 通过，非法 detail="ultra" 必须拒绝
    expect(
      ChatCompletionContentPartImageSchema.parse({
        type: 'image_url',
        image_url: { url: 'https://example.com/a.png', detail: 'high' }
      }).image_url.detail
    ).toBe('high');
    expect(
      ChatCompletionContentPartImageSchema.parse({
        type: 'image_url',
        image_url: { url: 'https://example.com/a.png' }
      }).image_url.detail
    ).toBeUndefined();
    expect(
      ChatCompletionContentPartImageSchema.safeParse({
        type: 'image_url',
        image_url: { url: 'https://example.com/a.png', detail: 'ultra' }
      }).success
    ).toBe(false);
    expect(
      ChatCompletionToolMessageContentPartSchema.safeParse({
        type: 'image_url',
        image_url: { url: 'https://example.com/plot.png', detail: 'ultra' }
      }).success
    ).toBe(false);

    // 2. 实时聊天入口（含历史消息后的纯 flac 音频与文字+flac 混合输入）：必须明确拒绝，防止被后续转换静默丢弃
    const history = [
      { role: 'user' as const, content: '上一轮提问' },
      { role: 'assistant' as const, content: '上一轮回答' }
    ];
    const flacPart = {
      type: 'input_audio' as const,
      input_audio: { data: 'base64data', format: 'flac' }
    };
    const mp3Part = {
      type: 'input_audio' as const,
      input_audio: { data: 'base64data', format: 'mp3' }
    };

    expect(ChatCompletionContentPartInputAudioSchema.parse(mp3Part).input_audio.format).toBe('mp3');
    expect(ChatCompletionContentPartInputAudioSchema.safeParse(flacPart).success).toBe(false);

    // 纯 flac 音频追加在历史之后
    const pureFlacMessages = [...history, { role: 'user' as const, content: [flacPart] }];
    expect(ChatCompletionMessageParamSchema.array().safeParse(pureFlacMessages).success).toBe(
      false
    );
    expect(
      CompletionsPropsSchema.safeParse({
        chatId: 'chat-1',
        messages: pureFlacMessages
      }).success
    ).toBe(false);

    // 文字 + flac 混合输入追加在历史之后
    const mixedFlacMessages = [
      ...history,
      {
        role: 'user' as const,
        content: [{ type: 'text' as const, text: '请听这段音频' }, flacPart]
      }
    ];
    expect(ChatCompletionMessageParamSchema.array().safeParse(mixedFlacMessages).success).toBe(
      false
    );
    expect(
      CompletionsPropsSchema.safeParse({
        chatId: 'chat-1',
        messages: mixedFlacMessages
      }).success
    ).toBe(false);

    // 3. 实时外链文件分片：合法非图片类型通过，image 与未知类型明确拒绝
    for (const fileType of [
      ChatFileTypeEnum.audio,
      ChatFileTypeEnum.video,
      ChatFileTypeEnum.document,
      ChatFileTypeEnum.unknown,
      ChatFileTypeEnum.file
    ]) {
      expect(
        ChatCompletionContentPartFileTypeSchema.parse({
          type: 'file_url',
          url: 'https://example.com/f',
          fileType
        }).fileType
      ).toBe(fileType);
    }
    expect(
      ChatCompletionContentPartFileTypeSchema.safeParse({
        type: 'file_url',
        url: 'https://example.com/f',
        fileType: ChatFileTypeEnum.image
      }).success
    ).toBe(false);
    expect(
      ChatCompletionContentPartFileTypeSchema.safeParse({
        type: 'file_url',
        url: 'https://example.com/f',
        fileType: 'future_file_type'
      }).success
    ).toBe(false);
  });

  it('downgrades unknown persisted multimodal enums to undefined in read schemas and AIChatItemValueSchema', () => {
    const parsedUser = ChatCompletionUserMessageParamReadSchema.parse({
      role: 'user',
      content: [
        { type: 'image_url', image_url: { url: 'https://example.com/a.png', detail: 'ultra' } },
        { type: 'input_audio', input_audio: { data: 'base64data', format: 'flac' } },
        { type: 'file_url', url: 'https://example.com/f', fileType: 'future_file_type' },
        { type: 'file_url', url: 'https://example.com/img', fileType: ChatFileTypeEnum.image }
      ]
    });
    expect(parsedUser.content).toEqual([
      { type: 'image_url', image_url: { url: 'https://example.com/a.png', detail: undefined } },
      { type: 'input_audio', input_audio: { data: 'base64data', format: undefined } },
      { type: 'file_url', url: 'https://example.com/f', fileType: undefined },
      { type: 'file_url', url: 'https://example.com/img', fileType: undefined }
    ]);

    const parsedToolPart = ChatCompletionToolMessageContentPartReadSchema.parse({
      type: 'image_url',
      image_url: { url: 'https://example.com/plot.png', detail: 'ultra' }
    });
    expect(parsedToolPart).toEqual({
      type: 'image_url',
      image_url: { url: 'https://example.com/plot.png', detail: undefined }
    });

    const parsedTail = ChatCompletionMessageParamReadSchema.array().parse([
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: 'https://example.com/a.png', detail: 'ultra' } },
          { type: 'input_audio', input_audio: { data: 'base64data', format: 'flac' } }
        ]
      },
      {
        role: 'tool',
        tool_call_id: 'call_1',
        content: [
          { type: 'image_url', image_url: { url: 'https://example.com/b.png', detail: 'ultra' } }
        ]
      }
    ]);
    expect(parsedTail).toEqual([
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: 'https://example.com/a.png', detail: undefined } },
          { type: 'input_audio', input_audio: { data: 'base64data', format: undefined } }
        ]
      },
      {
        role: 'tool',
        tool_call_id: 'call_1',
        content: [
          { type: 'image_url', image_url: { url: 'https://example.com/b.png', detail: undefined } }
        ]
      }
    ]);

    const parsedAiValue = AIChatItemValueSchema.parse({
      inputContext: {
        content: [
          { type: 'image_url', image_url: { url: 'https://example.com/a.png', detail: 'ultra' } },
          { type: 'file_url', url: 'https://example.com/doc', fileType: 'future_file_type' }
        ]
      },
      tools: [
        {
          id: 'tool-1',
          toolName: 'Chart',
          toolAvatar: '/icon.png',
          params: '{}',
          response: 'ok',
          functionName: 'chart',
          content: [
            {
              type: 'image_url',
              image_url: { url: 'https://example.com/chart.png', detail: 'ultra' }
            }
          ]
        }
      ],
      contextCheckpointTail: [
        {
          role: 'user',
          content: [{ type: 'input_audio', input_audio: { data: 'abc', format: 'flac' } }]
        }
      ]
    });
    expect(parsedAiValue.inputContext?.content).toEqual([
      { type: 'image_url', image_url: { url: 'https://example.com/a.png', detail: undefined } },
      { type: 'file_url', url: 'https://example.com/doc', fileType: undefined }
    ]);
    expect(parsedAiValue.tools?.[0]?.content).toEqual([
      { type: 'image_url', image_url: { url: 'https://example.com/chart.png', detail: undefined } }
    ]);
    expect(parsedAiValue.contextCheckpointTail?.[0]).toEqual({
      role: 'user',
      content: [{ type: 'input_audio', input_audio: { data: 'abc', format: undefined } }]
    });
  });

  it('strictly validates ChatMessageSchema.role at OpenAI request boundaries', () => {
    for (const role of ['user', 'assistant', 'system', 'tool', 'function'] as const) {
      expect(ChatMessageSchema.parse({ role, content: 'hi' }).role).toBe(role);
    }

    expect(ChatMessageSchema.safeParse({ role: 'future_role', content: 'hi' }).success).toBe(false);
    expect(ChatMessageSchema.safeParse({ role: '', content: 'hi' }).success).toBe(false);
  });
});
