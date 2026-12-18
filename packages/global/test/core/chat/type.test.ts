import { describe, expect, expectTypeOf, it } from 'vitest';
import { AppChatLogSchema } from '@fastgpt/global/core/app/logs/type';
import { ChatLogItemSchema } from '@fastgpt/global/openapi/core/app/log/api';
import { ChatPublishSourceResponseSchema } from '@fastgpt/global/core/chat/publishSource/type';
import {
  ChatHistoryItemResSchema,
  ChatSchema,
  ToolModuleResponseItemSchema,
  UserChatItemFileItemSchema,
  UserChatItemReadSchema,
  UserChatItemValueItemSchema,
  UserChatItemSchema,
  SystemChatItemValueItemSchema,
  SystemChatItemSchema,
  AdminFbkSchema,
  AIChatItemValueSchema,
  ContextCheckpointValueSchema,
  ToolCiteLinksSchema,
  RuntimeUserPromptSchema
} from '@fastgpt/global/core/chat/type';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { DatasetSearchModeEnum } from '@fastgpt/global/core/dataset/constants';
import { DatasetSearchModeWriteSchema } from '@fastgpt/global/core/dataset/type';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import {
  AgentPlanNodeStatusReadSchema,
  AgentPlanNodeStatusWriteSchema,
  DispatchHistoryPreviewItemReadSchema,
  DispatchHistoryPreviewItemWriteSchema,
  DispatchHistoryPreviewListReadSchema
} from '@fastgpt/global/core/workflow/runtime/type';
import { FlowNodeTypeWriteSchema } from '@fastgpt/global/core/workflow/type/node';
import { GetRecordsV2ResponseSchema } from '@fastgpt/global/openapi/core/chat/record/api';
import { WorkflowDebugBodySchema } from '@fastgpt/global/openapi/core/workflow/api';
import {
  ChatRoleEnum,
  ChatFileTypeEnum,
  ChatGenerateStatusEnum,
  ChatSourceEnum
} from '@fastgpt/global/core/chat/constants';
import {
  ChatFileTypeWriteSchema,
  ChatGenerateStatusReadSchema,
  ChatSourceReadSchema,
  ChatSourceWriteSchema
} from '@fastgpt/global/core/chat/schema';

describe('ChatSchema', () => {
  const chatId = 'chat-1';
  const objectId = '68ee0bd23d17260b7829b137';

  it('should validate chat document and coerce date fields', () => {
    const result = ChatSchema.safeParse({
      _id: objectId,
      chatId,
      userId: objectId,
      teamId: objectId,
      tmbId: objectId,
      appId: objectId,
      createTime: '2026-05-24T00:00:00.000Z',
      updateTime: new Date('2026-05-24T00:00:01.000Z'),
      title: '历史记录',
      customTitle: '',
      top: false,
      source: ChatSourceEnum.online,
      variables: {},
      errorCount: 0,
      chatGenerateStatus: ChatGenerateStatusEnum.done,
      hasBeenRead: false,
      deleteTime: null
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.createTime).toBeInstanceOf(Date);
      expect(result.data.deleteTime).toBeNull();
    }
  });

  it('should normalize an unrecognized chat source to unknown', () => {
    const result = ChatSchema.safeParse({
      _id: objectId,
      chatId,
      userId: objectId,
      teamId: objectId,
      tmbId: objectId,
      appId: objectId,
      createTime: new Date(),
      updateTime: new Date(),
      title: '历史记录',
      customTitle: '',
      top: false,
      source: 'invalid',
      variables: {},
      hasBeenRead: false
    });

    expect(result.success).toBe(true);
    if (result.success) expect(result.data.source).toBe(ChatSourceEnum.unknown);
  });

  it('日常会话、统计桶和日志响应统一兼容无效来源，保留有效来源及渠道信息', () => {
    for (const sources of [
      ChatSchema.pick({ source: true, publishSource: true }),
      AppChatLogSchema.pick({ source: true, publishSource: true }),
      ChatLogItemSchema.pick({ source: true, publishSource: true })
    ]) {
      for (const value of ['历史渠道名', null, '', 0, false, {}]) {
        expect(sources.parse({ source: value, publishSource: { type: value } })).toEqual({
          source: ChatSourceEnum.unknown,
          publishSource: { type: ChatSourceEnum.unknown }
        });
      }
      expect(sources.parse({})).toEqual({ source: ChatSourceEnum.unknown });
      expect(
        sources.parse({ source: 'share', publishSource: { type: 'api', id: objectId } })
      ).toEqual({ source: 'share', publishSource: { type: 'api', id: objectId } });
      expect(() =>
        sources.parse({ source: '历史渠道名', publishSource: { type: 'future', id: 'invalid' } })
      ).toThrow();
    }
    // 可选字段缺失仍表示未记录，不能因为 catch 生成一个虚构的来源。
    expect(ChatPublishSourceResponseSchema.parse({ name: '历史渠道' })).toEqual({
      name: '历史渠道'
    });
    expect(ChatSchema.shape.sourceType.safeParse('future-resource').success).toBe(false);
  });
});

describe('ToolModuleResponseItemSchema', () => {
  it('should validate valid tool response', () => {
    const result = ToolModuleResponseItemSchema.safeParse({
      id: 'tool-1',
      toolName: 'Search Tool',
      toolAvatar: '/avatar.png',
      params: '{"query": "test"}',
      response: 'Search results...',
      functionName: 'search'
    });
    expect(result.success).toBe(true);
  });

  it('should allow null response', () => {
    const result = ToolModuleResponseItemSchema.safeParse({
      id: 'tool-1',
      toolName: 'Search Tool',
      toolAvatar: '/avatar.png',
      params: '{}',
      response: null,
      functionName: 'search'
    });
    expect(result.success).toBe(true);
  });

  it('should reject missing required fields', () => {
    const result = ToolModuleResponseItemSchema.safeParse({
      id: 'tool-1'
    });
    expect(result.success).toBe(false);
  });
});

describe('UserChatItemFileItemSchema', () => {
  it('normalizes a null file key without widening the output type or mutating input', () => {
    const file = { type: ChatFileTypeEnum.image, url: 'https://example.com/image.png', key: null };
    const parsed = UserChatItemFileItemSchema.parse(file);

    expect(parsed.key).toBeUndefined();
    expect(JSON.parse(JSON.stringify(parsed))).toEqual({ type: file.type, url: file.url });
    expect(file.key).toBeNull();
    expectTypeOf(parsed.key).toEqualTypeOf<string | undefined>();
  });

  it.each([undefined, '', 'chat/files/image.png'])('preserves supported file keys: %j', (key) => {
    const file = {
      type: ChatFileTypeEnum.image,
      name: 'image.png',
      url: 'https://example.com/image.png',
      key
    };
    expect(UserChatItemFileItemSchema.parse(file)).toEqual(file);
  });

  it.each([0, false, {}, []])('rejects invalid file keys: %j', (key) => {
    expect(
      UserChatItemFileItemSchema.safeParse({
        type: ChatFileTypeEnum.image,
        url: 'https://example.com/image.png',
        key
      }).success
    ).toBe(false);
  });

  it('should validate image file', () => {
    const result = UserChatItemFileItemSchema.safeParse({
      type: ChatFileTypeEnum.image,
      name: 'test.png',
      url: 'http://example.com/test.png',
      key: 'file-key'
    });
    expect(result.success).toBe(true);
  });

  it('should validate file without name', () => {
    const result = UserChatItemFileItemSchema.safeParse({
      type: ChatFileTypeEnum.file,
      url: 'http://example.com/doc.pdf'
    });
    expect(result.success).toBe(true);
  });

  it('keeps write/debug file types strict while falling back unknown file types on chat record read', () => {
    // 写路径与工作流调试入参必须拒绝缺失或未知附件类型
    expect(
      UserChatItemFileItemSchema.safeParse({
        type: 'future_attachment',
        url: 'http://example.com/test.png'
      }).success
    ).toBe(false);
    expect(
      UserChatItemFileItemSchema.safeParse({
        url: 'http://example.com/test.png'
      }).success
    ).toBe(false);
    expect(
      WorkflowDebugBodySchema.safeParse({
        appId: '68ad85a7463006c963799a05',
        query: [{ file: { type: 'future_attachment', url: 'http://example.com/test.png' } }]
      }).success
    ).toBe(false);
    expect(
      WorkflowDebugBodySchema.safeParse({
        appId: '68ad85a7463006c963799a05',
        history: [
          {
            obj: ChatRoleEnum.Human,
            value: [{ file: { url: 'http://example.com/test.png' } }]
          }
        ]
      }).success
    ).toBe(false);

    // 聊天记录读边界允许未知附件类型回退为 unknown
    const readItem = UserChatItemReadSchema.parse({
      obj: ChatRoleEnum.Human,
      value: [{ file: { type: 'future_attachment', url: 'http://example.com/test.png' } }]
    });
    expect(readItem.value[0]?.file?.type).toBe(ChatFileTypeEnum.unknown);

    const recordsRes = GetRecordsV2ResponseSchema.parse({
      list: [
        {
          dataId: 'd1',
          obj: ChatRoleEnum.Human,
          value: [{ file: { type: 'future_attachment', url: 'http://example.com/test.png' } }]
        }
      ],
      total: 1,
      hasMorePrev: false,
      hasMoreNext: false,
      prevCursor: null,
      nextCursor: null
    });
    const first = recordsRes.list[0];
    expect(first?.obj === ChatRoleEnum.Human ? first.value[0]?.file?.type : undefined).toBe(
      ChatFileTypeEnum.unknown
    );
    expect(ChatFileTypeWriteSchema.safeParse('future_attachment').success).toBe(false);
    expect(ChatFileTypeWriteSchema.parse(ChatFileTypeEnum.image)).toBe(ChatFileTypeEnum.image);
  });

  it('normalizes numeric ChatGenerateStatusReadSchema to done while preserving undefined when optional', () => {
    expect(ChatGenerateStatusReadSchema.parse(ChatGenerateStatusEnum.generating)).toBe(
      ChatGenerateStatusEnum.generating
    );
    expect(ChatGenerateStatusReadSchema.parse(ChatGenerateStatusEnum.done)).toBe(
      ChatGenerateStatusEnum.done
    );
    for (const invalid of [2, -1, 99, 'generating', 'unknown', null]) {
      expect(ChatGenerateStatusReadSchema.parse(invalid)).toBe(ChatGenerateStatusEnum.done);
    }
    expect(ChatGenerateStatusReadSchema.optional().parse(undefined)).toBeUndefined();
    expect(ChatGenerateStatusReadSchema.optional().parse(2)).toBe(ChatGenerateStatusEnum.done);
    expect(ChatSourceWriteSchema.safeParse('future_channel').success).toBe(false);
    expect(ChatSourceReadSchema.unwrap().options).toContain(ChatSourceEnum.unknown);
  });

  it('should reject missing url', () => {
    const result = UserChatItemFileItemSchema.safeParse({
      type: ChatFileTypeEnum.image
    });
    expect(result.success).toBe(false);
  });
});

describe('UserChatItemValueItemSchema', () => {
  it('should validate text content', () => {
    const result = UserChatItemValueItemSchema.safeParse({
      text: { content: 'Hello world' }
    });
    expect(result.success).toBe(true);
  });

  it('should validate file content', () => {
    const result = UserChatItemValueItemSchema.safeParse({
      file: {
        type: ChatFileTypeEnum.image,
        url: 'http://example.com/img.png'
      }
    });
    expect(result.success).toBe(true);
  });

  it('should validate empty object', () => {
    const result = UserChatItemValueItemSchema.safeParse({});
    expect(result.success).toBe(true);
  });
});

describe('UserChatItemSchema', () => {
  it('should validate user chat item', () => {
    const result = UserChatItemSchema.safeParse({
      obj: ChatRoleEnum.Human,
      value: [{ text: { content: 'Hello' } }]
    });
    expect(result.success).toBe(true);
  });

  it('should validate user chat item with hideInUI', () => {
    const result = UserChatItemSchema.safeParse({
      obj: ChatRoleEnum.Human,
      value: [],
      hideInUI: true
    });
    expect(result.success).toBe(true);
  });

  it('should reject wrong role', () => {
    const result = UserChatItemSchema.safeParse({
      obj: ChatRoleEnum.AI,
      value: []
    });
    expect(result.success).toBe(false);
  });
});

describe('SystemChatItemValueItemSchema', () => {
  it('should validate text content', () => {
    const result = SystemChatItemValueItemSchema.safeParse({
      text: { content: 'System prompt' }
    });
    expect(result.success).toBe(true);
  });

  it('should allow null text', () => {
    const result = SystemChatItemValueItemSchema.safeParse({
      text: null
    });
    expect(result.success).toBe(true);
  });
});

describe('SystemChatItemSchema', () => {
  it('should validate system chat item', () => {
    const result = SystemChatItemSchema.safeParse({
      obj: ChatRoleEnum.System,
      value: [{ text: { content: 'You are a helpful assistant' } }]
    });
    expect(result.success).toBe(true);
  });

  it('should reject wrong role', () => {
    const result = SystemChatItemSchema.safeParse({
      obj: ChatRoleEnum.Human,
      value: []
    });
    expect(result.success).toBe(false);
  });
});

describe('AdminFbkSchema', () => {
  it('should validate admin feedback', () => {
    const result = AdminFbkSchema.safeParse({
      feedbackDataId: 'feedback-1',
      datasetId: 'dataset-1',
      collectionId: 'collection-1',
      q: 'What is AI?',
      a: 'AI is artificial intelligence'
    });
    expect(result.success).toBe(true);
  });

  it('should validate without answer', () => {
    const result = AdminFbkSchema.safeParse({
      feedbackDataId: 'feedback-1',
      datasetId: 'dataset-1',
      collectionId: 'collection-1',
      q: 'What is AI?'
    });
    expect(result.success).toBe(true);
  });
});

describe('AIChatItemValueSchema', () => {
  it('should validate text content', () => {
    const result = AIChatItemValueSchema.safeParse({
      text: { content: 'AI response' }
    });
    expect(result.success).toBe(true);
  });

  it('should validate reasoning content', () => {
    const result = AIChatItemValueSchema.safeParse({
      reasoning: { content: 'Let me think...' }
    });
    expect(result.success).toBe(true);
  });

  it('should validate tool responses', () => {
    const result = AIChatItemValueSchema.safeParse({
      tools: [
        {
          id: 'tool-1',
          toolName: 'Search',
          toolAvatar: '/avatar.png',
          params: '{}',
          response: 'results',
          functionName: 'search'
        }
      ]
    });
    expect(result.success).toBe(true);
  });

  it('should keep deprecated single tool response readable', () => {
    const result = AIChatItemValueSchema.safeParse({
      tool: {
        id: 'tool-1',
        toolName: 'Search',
        toolAvatar: '/avatar.png',
        params: '{}',
        response: 'results',
        functionName: 'search'
      }
    });
    expect(result.success).toBe(true);
  });

  it('should validate context checkpoint value', () => {
    const result = AIChatItemValueSchema.safeParse({
      contextCheckpoint: '<context_checkpoint>\n# Context Checkpoint\n</context_checkpoint>'
    });

    expect(result.success).toBe(true);
  });

  it('should reject non-string context checkpoint value', () => {
    expect(ContextCheckpointValueSchema.safeParse({ content: 'bad' }).success).toBe(false);
  });

  it('should migrate legacy plan names and strip legacy fields', () => {
    const result = AIChatItemValueSchema.parse({
      plan: {
        planId: 'legacy-plan',
        task: 'Legacy plan',
        description: 'Legacy description',
        background: 'Legacy background',
        steps: [
          {
            id: 'legacy-step',
            title: 'Legacy step',
            description: 'Legacy step description',
            status: 'done',
            acceptanceCriteria: ['Legacy criterion'],
            outputSummary: 'Legacy output'
          }
        ]
      }
    });

    expect(result.plan).toEqual({
      planId: 'legacy-plan',
      name: 'Legacy plan',
      description: 'Legacy description',
      steps: [
        {
          id: 'legacy-step',
          name: 'Legacy step',
          description: 'Legacy step description',
          status: 'done'
        }
      ]
    });
  });

  it('should prefer current plan names when legacy fields coexist', () => {
    const result = AIChatItemValueSchema.parse({
      plan: {
        planId: 'current-plan',
        name: 'Current plan',
        task: 'Legacy plan',
        description: null,
        steps: [
          {
            id: 'current-step',
            name: 'Current step',
            title: 'Legacy step',
            status: 'pending'
          }
        ]
      }
    });

    expect(result.plan).toEqual({
      planId: 'current-plan',
      name: 'Current plan',
      description: null,
      steps: [
        {
          id: 'current-step',
          name: 'Current step',
          status: 'pending'
        }
      ]
    });
  });

  it('should strip legacy stepId from AI chat value', () => {
    const result = AIChatItemValueSchema.safeParse({
      stepId: 'step-1',
      text: { content: 'Step result' }
    });
    expect(result.success).toBe(true);
    expect(result.data).toEqual({
      text: { content: 'Step result' }
    });
  });
});

describe('ToolCiteLinksSchema', () => {
  it('should validate cite link', () => {
    const result = ToolCiteLinksSchema.safeParse({
      name: 'Reference',
      url: 'http://example.com/doc'
    });
    expect(result.success).toBe(true);
  });

  it('should reject missing name', () => {
    const result = ToolCiteLinksSchema.safeParse({
      url: 'http://example.com/doc'
    });
    expect(result.success).toBe(false);
  });

  it('should reject missing url', () => {
    const result = ToolCiteLinksSchema.safeParse({
      name: 'Reference'
    });
    expect(result.success).toBe(false);
  });
});

describe('RuntimeUserPromptSchema', () => {
  it('should validate runtime prompt', () => {
    const result = RuntimeUserPromptSchema.safeParse({
      files: [],
      text: 'Hello'
    });
    expect(result.success).toBe(true);
  });

  it('should validate with files', () => {
    const result = RuntimeUserPromptSchema.safeParse({
      files: [
        {
          type: ChatFileTypeEnum.image,
          url: 'http://example.com/img.png'
        }
      ],
      text: 'Check this image'
    });
    expect(result.success).toBe(true);
  });

  it('should reject missing text', () => {
    const result = RuntimeUserPromptSchema.safeParse({
      files: []
    });
    expect(result.success).toBe(false);
  });
});

describe('ChatHistoryItemResSchema and runtime enum boundaries', () => {
  const baseNodeResponse = {
    nodeId: 'node-1',
    id: 'res-1',
    moduleType: FlowNodeTypeEnum.datasetSearchNode,
    moduleName: 'Dataset Search'
  };

  it('keeps moduleType strict while degrading read-side runtime enums and rejecting invalid writes on the same inputs', () => {
    // moduleType 在 ChatHistoryItemResSchema 上保持严格 FlowNodeTypeWriteSchema，不遮蔽 DAL 读侧 .catch(undefined)。
    const invalidModuleType = ChatHistoryItemResSchema.safeParse({
      ...baseNodeResponse,
      moduleType: 'removedLegacyNodeType'
    });
    expect(invalidModuleType.success).toBe(false);
    if (!invalidModuleType.success) {
      expect(invalidModuleType.error.issues[0]?.path).toEqual(['moduleType']);
    }
    expect(FlowNodeTypeWriteSchema.safeParse('removedLegacyNodeType').success).toBe(false);

    // 省略可选枚举时不得虚构 unknown。
    const minimal = ChatHistoryItemResSchema.parse(baseNodeResponse);
    expect(Object.hasOwn(minimal, 'agentPlanStatus')).toBe(false);
    expect(Object.hasOwn(minimal, 'searchMode')).toBe(false);
    expect(Object.hasOwn(minimal, 'historyPreview')).toBe(false);

    // 同输入读宽写严对照：agentPlanStatus、historyPreview[].obj、searchMode。
    const unknownAgentPlanStatus = 'pause_plan';
    const unknownHistoryRole = 'Tool';
    const unknownSearchMode = 'futureHybridRecall';

    const parsedRead = ChatHistoryItemResSchema.parse({
      ...baseNodeResponse,
      agentPlanStatus: unknownAgentPlanStatus,
      searchMode: unknownSearchMode,
      historyPreview: [
        { obj: ChatRoleEnum.Human, value: 'hi' },
        { obj: unknownHistoryRole, value: 'tool output' }
      ]
    });
    expect(parsedRead.agentPlanStatus).toBeUndefined();
    expect(parsedRead.searchMode).toBe(UNKNOWN_ENUM_VALUE);
    expect(parsedRead.historyPreview).toEqual([
      { obj: ChatRoleEnum.Human, value: 'hi' },
      { obj: UNKNOWN_ENUM_VALUE, value: 'tool output' }
    ]);

    expect(AgentPlanNodeStatusReadSchema.parse(unknownAgentPlanStatus)).toBeUndefined();
    expect(AgentPlanNodeStatusWriteSchema.safeParse(unknownAgentPlanStatus).success).toBe(false);
    expect(AgentPlanNodeStatusWriteSchema.parse('set_plan')).toBe('set_plan');

    expect(
      DispatchHistoryPreviewItemReadSchema.parse({ obj: unknownHistoryRole, value: 'tool output' })
    ).toEqual({ obj: UNKNOWN_ENUM_VALUE, value: 'tool output' });
    for (const rejectedRole of ['', null, undefined, 123]) {
      expect(
        DispatchHistoryPreviewItemReadSchema.safeParse({ obj: rejectedRole, value: 'x' }).success
      ).toBe(false);
    }
    expect(
      DispatchHistoryPreviewItemWriteSchema.safeParse({ obj: unknownHistoryRole, value: 'x' })
        .success
    ).toBe(false);
    expect(
      DispatchHistoryPreviewItemWriteSchema.safeParse({ obj: UNKNOWN_ENUM_VALUE, value: 'x' })
        .success
    ).toBe(false);
    expect(
      DispatchHistoryPreviewItemWriteSchema.parse({ obj: ChatRoleEnum.AI, value: 'ok' })
    ).toEqual({ obj: ChatRoleEnum.AI, value: 'ok' });

    expect(
      DispatchHistoryPreviewListReadSchema.parse([
        null,
        { obj: '', value: 'bad' },
        { obj: 'FutureRole', value: 'hi' },
        { obj: ChatRoleEnum.Human, value: '提问' },
        'corrupt',
        { obj: ChatRoleEnum.Human, value: 123 }
      ])
    ).toEqual([
      { obj: UNKNOWN_ENUM_VALUE, value: 'hi' },
      { obj: ChatRoleEnum.Human, value: '提问' }
    ]);
    expect(DispatchHistoryPreviewListReadSchema.parse(null)).toBeUndefined();
    expect(DispatchHistoryPreviewListReadSchema.parse(undefined)).toBeUndefined();
    expect(DispatchHistoryPreviewListReadSchema.parse('not-an-array')).toBeUndefined();

    expect(DatasetSearchModeWriteSchema.safeParse(unknownSearchMode).success).toBe(false);
    expect(DatasetSearchModeWriteSchema.safeParse(UNKNOWN_ENUM_VALUE).success).toBe(false);
    expect(DatasetSearchModeWriteSchema.parse(DatasetSearchModeEnum.mixedRecall)).toBe(
      DatasetSearchModeEnum.mixedRecall
    );
  });
});
