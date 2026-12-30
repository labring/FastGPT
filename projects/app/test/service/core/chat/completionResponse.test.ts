import { describe, expect, it } from 'vitest';
import {
  ChatItemValueTypeEnum,
  formatCompletionResponseContent,
  getChatItemValueType
} from '@/service/core/chat/utils';
import { sanitizeOutLinkChatHistoryItem } from '@/service/core/chat/publicHistory';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import type { AIChatItemValueItemType, ChatItemMiniType } from '@fastgpt/global/core/chat/type';

describe('getChatItemValueType', () => {
  it('infers every legacy chat value type and keeps text as the highest priority', () => {
    expect(getChatItemValueType({ reasoning: {}, text: {} })).toBe(ChatItemValueTypeEnum.text);
    expect(getChatItemValueType({ file: undefined })).toBe(ChatItemValueTypeEnum.file);
    expect(getChatItemValueType({ tool: {} })).toBe(ChatItemValueTypeEnum.tool);
    expect(getChatItemValueType({ tools: [] })).toBe(ChatItemValueTypeEnum.tool);
    expect(getChatItemValueType({ interactive: {} })).toBe(ChatItemValueTypeEnum.interactive);
    expect(getChatItemValueType({ reasoning: {} })).toBe(ChatItemValueTypeEnum.reasoning);
    expect(getChatItemValueType({})).toBe(ChatItemValueTypeEnum.text);
  });
});

describe('formatCompletionResponseContent', () => {
  it.each([false, true])(
    'projects public values without leaking Agent restore data: v1=%s',
    (includeLegacyType) => {
      const tool = {
        id: 'call',
        toolName: 'Read',
        toolAvatar: '',
        functionName: 'read',
        params: 'private-params',
        response: 'private-result',
        internalOnly: true
      };
      const responseContent: AIChatItemValueItemType[] = [
        {
          text: { content: 'Visible answer' },
          inputContext: { content: 'private-input' },
          modelResponseId: 'private-response-id',
          toolCallIds: ['private-call-id'],
          toolResponses: [{ id: 'call', response: 'private-resume-result' }]
        },
        {
          contextCheckpoint: 'private-checkpoint',
          contextCheckpointTail: [{ role: 'user', content: 'private-tail-message' }],
          contextPrunedToolCalls: { call: 'private-pruned-placeholder' }
        },
        { userMessage: { source: 'server', content: 'private-continuation' }, hideInUI: true },
        { text: { content: 'private-hidden-text' }, hideInUI: true },
        { tools: [tool, { ...tool, id: 'hidden', hideInUI: true }] },
        { displayOnly: true, text: { content: 'Visible child output' } }
      ];
      const before = structuredClone(responseContent);
      const result = formatCompletionResponseContent({
        responseContent,
        detail: true,
        includeLegacyType
      });
      const legacyType = (type: ChatItemValueTypeEnum) => (includeLegacyType ? { type } : {});
      expect(result).toEqual([
        { text: { content: 'Visible answer' }, ...legacyType(ChatItemValueTypeEnum.text) },
        {
          tools: [
            {
              id: 'call',
              toolName: 'Read',
              toolAvatar: '',
              functionName: 'read',
              params: '',
              response: '',
              hideDetails: true
            }
          ],
          ...legacyType(ChatItemValueTypeEnum.tool)
        },
        { text: { content: 'Visible child output' }, ...legacyType(ChatItemValueTypeEnum.text) }
      ]);
      expect(JSON.stringify(result)).not.toContain('private-');
      expect(responseContent).toEqual(before);
      expect(
        formatCompletionResponseContent({ responseContent, detail: false, includeLegacyType })
      ).toEqual({ reasoning: '', content: 'Visible answer\nVisible child output' });
    }
  );

  it('keeps plain single text response OpenAI compatible', () => {
    const result = formatCompletionResponseContent({
      detail: true,
      includeLegacyType: false,
      responseContent: [
        {
          text: {
            content: 'hello'
          }
        }
      ]
    });

    expect(result).toEqual({
      reasoning: undefined,
      content: 'hello'
    });
  });

  it('adds type to v1 interactive detail values', () => {
    const interactive: NonNullable<AIChatItemValueItemType['interactive']> = {
      type: 'userSelect',
      interruptId: 'int-v1-select',
      status: 'pending',
      params: {
        description: '请选择',
        userSelectOptions: [{ key: 'opt_a', value: 'A' }]
      }
    };

    const result = formatCompletionResponseContent({
      detail: true,
      includeLegacyType: true,
      responseContent: [
        {
          interactive
        }
      ]
    });

    expect(result).toEqual([
      {
        type: 'interactive',
        interactive: {
          type: 'userSelect',
          interruptId: 'int-v1-select',
          status: 'pending',
          params: interactive.params
        }
      }
    ]);
  });

  it('adds type to v1 mixed text and tool detail values', () => {
    const tool = {
      id: 'call_1',
      toolName: 'Test tool',
      toolAvatar: '',
      functionName: 'test_tool',
      params: '{}',
      response: 'ok'
    };

    const result = formatCompletionResponseContent({
      detail: true,
      includeLegacyType: true,
      responseContent: [
        {
          reasoning: { content: 'Need to call a tool' },
          text: { content: 'Calling tool' }
        },
        {
          tools: [tool]
        },
        {
          reasoning: { content: 'Tool call completed' },
          text: { content: 'Done' }
        }
      ]
    });

    expect(result).toEqual([
      {
        type: 'text',
        reasoning: { content: 'Need to call a tool' },
        text: { content: 'Calling tool' }
      },
      {
        type: 'tool',
        tools: [tool]
      },
      {
        type: 'text',
        reasoning: { content: 'Tool call completed' },
        text: { content: 'Done' }
      }
    ]);
  });

  it('keeps v2 mixed detail values without type', () => {
    const tool = {
      id: 'call_v2',
      toolName: 'V2 tool',
      toolAvatar: '',
      functionName: 'v2_tool',
      params: '{}',
      response: 'ok'
    };

    const result = formatCompletionResponseContent({
      detail: true,
      includeLegacyType: false,
      responseContent: [
        {
          reasoning: { content: 'Need to call a tool' },
          text: { content: 'Calling tool' }
        },
        {
          tools: [tool]
        }
      ]
    });

    expect(result).toEqual([
      {
        reasoning: { content: 'Need to call a tool' },
        text: { content: 'Calling tool' }
      },
      {
        tools: [tool]
      }
    ]);
  });

  it('projects public ClientInteractiveCard fields via toClientInteractiveCard, strips internal/extra fields, and ignores invalid cards while keeping visible content', () => {
    const pendingFormCard: AIChatItemValueItemType['interactive'] = {
      type: 'userInput',
      interruptId: 'int-card-1',
      status: 'pending',
      nodeName: 'Form Branch',
      parentToolCallId: 'tool_call_1',
      params: {
        description: '填写信息',
        inputForm: []
      }
    };
    const submittedFormCard: AIChatItemValueItemType['interactive'] = {
      type: 'userInput',
      interruptId: 'int-card-2',
      status: 'submitted',
      parentToolCallId: 'tool_call_2',
      params: {
        description: '已填表单',
        inputForm: []
      }
    };
    const pendingSelectCard: AIChatItemValueItemType['interactive'] = {
      type: 'userSelect',
      interruptId: 'int-card-3',
      status: 'pending',
      nodeName: 'Select Branch',
      params: Object.assign(
        {
          description: '请选择',
          userSelectOptions: [{ key: 'opt_1', value: 'A' }]
        },
        { probe: 'undeclared-extra-field' }
      )
    };
    const invalidCard: AIChatItemValueItemType['interactive'] = JSON.parse(
      '{"type":"userSelect","interruptId":"","status":"pending","params":{}}'
    );

    const v2Result = formatCompletionResponseContent({
      detail: true,
      includeLegacyType: false,
      responseContent: [
        { interactive: pendingFormCard },
        { interactive: submittedFormCard },
        { interactive: pendingSelectCard },
        { text: { content: '保留可见文本' }, interactive: invalidCard },
        { hideInUI: true, interactive: invalidCard }
      ]
    });

    expect(v2Result).toEqual([
      {
        interactive: {
          type: 'userInput',
          interruptId: 'int-card-1',
          status: 'pending',
          nodeName: 'Form Branch',
          params: {
            description: '填写信息',
            inputForm: []
          }
        }
      },
      {
        interactive: {
          type: 'userInput',
          interruptId: 'int-card-2',
          status: 'submitted',
          params: {
            description: '已填表单',
            inputForm: [],
            submitted: true
          }
        }
      },
      {
        interactive: {
          type: 'userSelect',
          interruptId: 'int-card-3',
          status: 'pending',
          nodeName: 'Select Branch',
          params: {
            description: '请选择',
            userSelectOptions: [{ key: 'opt_1', value: 'A' }]
          }
        }
      },
      {
        text: { content: '保留可见文本' }
      }
    ]);
    expect(JSON.stringify(v2Result)).not.toContain('parentToolCallId');
    expect(JSON.stringify(v2Result)).not.toContain('undeclared-extra-field');

    // 并行双 call_0 工具与双直调 agentAsk(call_0) 在非流式 v1/v2 detail=true 保持精确归属且剥离 parentModelResponseId
    const askArgs = JSON.stringify({
      reason: 'Confirm',
      blockerType: 'user_choice',
      questions: [
        {
          question: 'Pick?',
          options: [
            { summary: 'Y', value: 'yes' },
            { summary: 'N', value: 'no' }
          ]
        }
      ]
    });
    const parallelValues: AIChatItemValueItemType[] = [
      {
        modelResponseId: 'resp-a',
        toolCallIds: ['call_0'],
        tools: [
          {
            id: 'call_0',
            toolName: 'Sub',
            toolAvatar: '',
            functionName: 'sub_tool',
            params: '{"branch":"A"}',
            response: 'res-A'
          }
        ]
      },
      {
        modelResponseId: 'resp-b',
        toolCallIds: ['call_0'],
        tools: [
          {
            id: 'call_0',
            toolName: 'Sub',
            toolAvatar: '',
            functionName: 'sub_tool',
            params: '{"branch":"B"}',
            response: 'res-B'
          }
        ]
      },
      {
        modelResponseId: 'resp-ask-a',
        toolCallIds: ['call_0'],
        interactive: {
          type: 'agentAsk',
          interruptId: 'int-ask-a',
          parentModelResponseId: 'resp-ask-a',
          status: 'pending',
          params: { toolCallId: 'call_0', arguments: askArgs }
        }
      },
      {
        modelResponseId: 'resp-ask-b',
        toolCallIds: ['call_0'],
        interactive: {
          type: 'agentAsk',
          interruptId: 'int-ask-b',
          parentModelResponseId: 'resp-ask-b',
          status: 'pending',
          params: { toolCallId: 'call_0', arguments: askArgs }
        }
      }
    ];
    for (const includeLegacyType of [false, true]) {
      const formatted = formatCompletionResponseContent({
        detail: true,
        includeLegacyType,
        responseContent: parallelValues
      });
      expect(Array.isArray(formatted)).toBe(true);
      if (!Array.isArray(formatted)) throw new Error('expected detail array');
      expect(formatted[0].tools?.[0]).toMatchObject({
        params: '{"branch":"A"}',
        response: 'res-A'
      });
      expect(formatted[1].tools?.[0]).toMatchObject({
        params: '{"branch":"B"}',
        response: 'res-B'
      });
      expect(formatted[2].interactive).toMatchObject({ interruptId: 'int-ask-a' });
      expect(formatted[3].interactive).toMatchObject({ interruptId: 'int-ask-b' });
      expect(JSON.stringify(formatted)).not.toContain('parentModelResponseId');
    }

    const v1Result = formatCompletionResponseContent({
      detail: true,
      includeLegacyType: true,
      responseContent: [
        { interactive: pendingFormCard },
        { interactive: pendingSelectCard },
        { text: { content: '保留可见文本' }, interactive: invalidCard }
      ]
    });

    expect(v1Result).toEqual([
      {
        type: 'interactive',
        interactive: {
          type: 'userInput',
          interruptId: 'int-card-1',
          status: 'pending',
          nodeName: 'Form Branch',
          params: {
            description: '填写信息',
            inputForm: []
          }
        }
      },
      {
        type: 'interactive',
        interactive: {
          type: 'userSelect',
          interruptId: 'int-card-3',
          status: 'pending',
          nodeName: 'Select Branch',
          params: {
            description: '请选择',
            userSelectOptions: [{ key: 'opt_1', value: 'A' }]
          }
        }
      },
      {
        type: 'text',
        text: { content: '保留可见文本' }
      }
    ]);
    expect(JSON.stringify(v1Result)).not.toContain('undeclared-extra-field');
  });

  it('preserves interactive payload while hiding silent text and reasoning when hideInUI is true', () => {
    const interactive: AIChatItemValueItemType['interactive'] = {
      type: 'agentAsk',
      interruptId: 'call_ask_silent',
      status: 'pending',
      params: {
        toolCallId: 'call_ask_silent',
        arguments:
          '{"reason":"Need choice","blockerType":"user_choice","questions":[{"question":"Pick one","options":[{"summary":"A","value":"A"},{"summary":"B","value":"B"}]}]}'
      }
    };

    const result = formatCompletionResponseContent({
      detail: true,
      includeLegacyType: false,
      responseContent: [
        {
          hideInUI: true,
          reasoning: { content: 'hidden reasoning' },
          text: { content: 'hidden answer' },
          interactive
        }
      ]
    });

    expect(result).toEqual([
      {
        interactive: {
          type: 'agentAsk',
          interruptId: 'call_ask_silent',
          status: 'pending',
          params: interactive.params
        }
      }
    ]);
  });

  it('joins multiple text and reasoning values when detail is disabled', () => {
    const result = formatCompletionResponseContent({
      detail: false,
      includeLegacyType: false,
      responseContent: [
        {
          reasoning: {
            content: 'think 1'
          },
          text: {
            content: 'hello'
          }
        },
        {
          reasoning: {
            content: 'think 2'
          },
          text: {
            content: 'world'
          }
        }
      ]
    });

    expect(result).toEqual({
      reasoning: 'think 1\nthink 2',
      content: 'hello\nworld'
    });
  });

  it('strips contextCheckpointTail and contextPrunedToolCalls from outLink chat history items without mutating input', () => {
    const original: ChatItemMiniType = {
      dataId: 'ai-outlink',
      obj: ChatRoleEnum.AI,
      value: [
        {
          contextCheckpoint: 'summary',
          contextCheckpointTail: [{ role: 'user', content: 'private tail' }],
          contextPrunedToolCalls: { call_1: '[Pruned]' },
          hideInUI: true
        },
        {
          text: { content: 'public answer' }
        }
      ]
    };

    const sanitized = sanitizeOutLinkChatHistoryItem(original, false);
    expect(sanitized.obj).toBe(ChatRoleEnum.AI);
    if (sanitized.obj === ChatRoleEnum.AI) {
      expect(sanitized.value[0]).not.toHaveProperty('contextCheckpointTail');
      expect(sanitized.value[0]).not.toHaveProperty('contextPrunedToolCalls');
      expect(sanitized.value[1]).toEqual({ text: { content: 'public answer' } });
    }
    // Original item must not be mutated.
    expect(original.value[0]).toHaveProperty('contextCheckpointTail');
    expect(original.value[0]).toHaveProperty('contextPrunedToolCalls');
  });
});
