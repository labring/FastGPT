import { describe, expect, it } from 'vitest';
import {
  GPT2Chat,
  adaptRole_Message2Chat,
  simpleUserContentPart,
  chats2GPTMessages,
  filterToolMessages,
  GPTMessages2Chats,
  chatValue2RuntimePrompt,
  runtimePrompt2ChatsValue,
  getSystemPrompt_ChatItemType,
  mergeAssistantFieldMessages,
  normalizeAIChatValue,
  compactAssistantPlanSnapshots,
  mergeResumedAssistantValues,
  wrapSubAgentToolMessage
} from '@fastgpt/global/core/chat/adapt';
import { ChatRoleEnum, ChatFileTypeEnum } from '@fastgpt/global/core/chat/constants';
import { ChatCompletionRequestMessageRoleEnum } from '@fastgpt/global/core/ai/constants';
import {
  ChatItemMiniSchema,
  SubAgentToolRefSchema,
  type AIChatItemValueItemType,
  type ChatItemMiniType
} from '@fastgpt/global/core/chat/type';
import {
  ChatCompletionMessageParamSchema,
  type ChatCompletionMessageParam,
  type ChatCompletionMessageToolCall,
  type ChatCompletionToolMessageParam
} from '@fastgpt/global/core/ai/llm/type';
import type {
  WorkflowBuilderPreviewInteractive,
  WorkflowBuilderPreviewAction
} from '@fastgpt/global/core/workflow/builder/type';
import { WORKFLOW_BUILDER_PREVIEW_TOOL_NAME } from '@fastgpt/global/core/workflow/builder/constants';
import { getWorkflowBuilderPreviewToolResponse } from '@fastgpt/global/core/workflow/builder/utils';

describe('persisted Agent context boundaries', () => {
  it('restores only the parent tool for a flat child-tool ClientInteractiveCard with parentToolCallId', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            modelResponseId: 'parent-response',
            tools: [
              {
                id: 'parent-call',
                functionName: 'workflow_tool',
                toolName: 'Workflow',
                toolAvatar: '',
                params: '{}',
                response: 'Waiting for child'
              }
            ]
          },
          {
            interactive: {
              type: 'agentAsk',
              interruptId: 'int-child-ask',
              status: 'submitted',
              parentToolCallId: 'parent-call',
              params: {
                toolCallId: 'child-ask',
                arguments: JSON.stringify({
                  reason: 'Choose',
                  blockerType: 'user_choice',
                  questions: [
                    {
                      question: 'Format?',
                      options: [
                        { summary: 'Brief', value: 'Brief' },
                        { summary: 'Full', value: 'Full' }
                      ]
                    }
                  ]
                })
              }
            }
          }
        ]
      },
      {
        obj: ChatRoleEnum.Human,
        value: [
          { select: { type: 'agentAsk', questions: [{ question: 'Format?', value: 'Brief' }] } }
        ]
      },
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            toolResponses: [{ id: 'parent-call', response: 'Actual child result' }],
            hideInUI: true
          }
        ]
      }
    ];
    const before = structuredClone(messages);
    const result = chats2GPTMessages({ messages, reserveTool: true, reserveId: false });
    expect(
      result.flatMap((item) =>
        item.role === 'assistant' ? (item.tool_calls ?? []).map((call) => call.id) : []
      )
    ).toEqual(['parent-call']);
    expect(result.find((item) => item.role === 'tool')).toMatchObject({
      tool_call_id: 'parent-call',
      content: 'Actual child result'
    });
    expect(result.filter((item) => item.role === 'user')).toHaveLength(0);
    expect(messages).toEqual(before);
  });

  it('preserves follow-up user turn after submit-mode child-tool interactive card resumes in place', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'Call subtool and check TAIL_ANCHOR' } }]
      },
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            modelResponseId: 'parent-response-1',
            tools: [
              {
                id: 'parent-call',
                functionName: 'sub_workflow_tool',
                toolName: 'SubWorkflow',
                toolAvatar: '',
                params: '{}',
                response: 'Waiting for user selection'
              }
            ]
          },
          {
            interactive: {
              type: 'userSelect',
              interruptId: 'int-user-select',
              status: 'submitted',
              parentToolCallId: 'parent-call',
              params: {
                description: 'Proceed?',
                userSelectOptions: [{ key: 'proceed', value: 'Proceed' }],
                userSelectedVal: 'Proceed'
              }
            }
          },
          {
            toolResponses: [
              { id: 'parent-call', response: 'spilled preview with spillId=sp_subtool123456' }
            ],
            hideInUI: true
          },
          {
            modelResponseId: 'parent-response-2',
            text: { content: 'TAIL=SUBTOOL_TAIL_123' }
          }
        ]
      },
      {
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'Now query MID_ANCHOR from the snapshot' } }]
      }
    ];

    const result = chats2GPTMessages({ messages, reserveTool: true, reserveId: false });
    expect(result.map((item) => item.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'assistant',
      'user'
    ]);
    expect(result.at(-1)).toMatchObject({
      role: 'user',
      content: 'Now query MID_ANCHOR from the snapshot'
    });
    expect(result.find((item) => item.role === 'tool')).toMatchObject({
      tool_call_id: 'parent-call',
      content: 'spilled preview with spillId=sp_subtool123456'
    });
  });

  it('emits closed synthetic tool response for expired direct agentAsk and preserves next Human message', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            modelResponseId: 'resp-ask-closed',
            toolCallIds: ['ask-closed-1'],
            interactive: {
              type: 'agentAsk',
              interruptId: 'int-ask-closed',
              status: 'expired',
              params: {
                toolCallId: 'ask-closed-1',
                arguments: JSON.stringify({
                  reason: 'Choose',
                  blockerType: 'user_choice',
                  questions: [
                    {
                      question: 'Format?',
                      options: [
                        { summary: 'Brief', value: 'Brief' },
                        { summary: 'Full', value: 'Full' }
                      ]
                    }
                  ]
                })
              }
            }
          }
        ]
      },
      {
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'Start a completely new topic' } }]
      }
    ];

    const result = chats2GPTMessages({ messages, reserveTool: true, reserveId: false });
    expect(result).toEqual([
      {
        dataId: undefined,
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        tool_calls: [
          {
            id: 'ask-closed-1',
            type: 'function',
            function: {
              name: 'ask_user',
              arguments: expect.any(String)
            }
          }
        ]
      },
      {
        dataId: undefined,
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'ask-closed-1',
        content: 'Prompt expired before user replied.'
      },
      {
        dataId: undefined,
        hideInUI: undefined,
        role: ChatCompletionRequestMessageRoleEnum.User,
        content: 'Start a completely new topic'
      }
    ]);
  });

  it('emits closed synthetic tool response for expired direct workflowBuilderPreview and preserves next Human message', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            interactive: {
              type: 'workflowBuilderPreview',
              interruptId: 'int-preview-closed',
              status: 'expired',
              params: {
                toolCallId: 'preview-closed-1',
                arguments: JSON.stringify({
                  title: 'Plan',
                  mermaid: 'flowchart TD\n A-->B',
                  sections: [{ title: 'Goal', content: 'Build' }]
                })
              }
            }
          }
        ]
      },
      {
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'New workflow request' } }]
      }
    ];

    const result = chats2GPTMessages({ messages, reserveTool: true, reserveId: false });
    expect(result).toEqual([
      {
        dataId: undefined,
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        tool_calls: [
          {
            id: 'preview-closed-1',
            type: 'function',
            function: {
              name: WORKFLOW_BUILDER_PREVIEW_TOOL_NAME,
              arguments: expect.any(String)
            }
          }
        ]
      },
      {
        dataId: undefined,
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'preview-closed-1',
        content: 'Prompt expired before user replied.'
      },
      {
        dataId: undefined,
        hideInUI: undefined,
        role: ChatCompletionRequestMessageRoleEnum.User,
        content: 'New workflow request'
      }
    ]);
  });

  it.each([
    { reserveTool: false, reserveSelect: false },
    { reserveTool: true, reserveSelect: true }
  ])('keeps private Agent inputs out of ordinary/transport history: %j', (options) => {
    const messages: ChatItemMiniType[] = [
      { obj: ChatRoleEnum.Human, value: [{ text: { content: 'Original question' } }] },
      {
        obj: ChatRoleEnum.AI,
        value: [
          { inputContext: { content: 'Private prepared input' }, text: { content: 'Answer' } },
          { userMessage: { content: 'Private continuation', source: 'server' }, hideInUI: true },
          { text: { content: 'Final answer' } }
        ]
      }
    ];
    const result = chats2GPTMessages({ messages, reserveId: false, ...options });
    expect(result[0]).toMatchObject({ role: 'user', content: 'Original question' });
    expect(result.filter((item) => item.role === 'user')).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain('Private');
    expect(JSON.stringify(result)).toContain('Final answer');
  });

  it('restores prepared input and hidden server continuations without resetting history', () => {
    const messages: ChatItemMiniType[] = [
      { obj: ChatRoleEnum.Human, value: [{ text: { content: 'Raw input' } }] },
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            modelResponseId: 'first',
            inputContext: { content: 'Prepared input' },
            text: { content: 'First answer' }
          },
          {
            userMessage: { content: 'Continue until delivered', source: 'server' },
            hideInUI: true
          },
          { modelResponseId: 'second', text: { content: 'Delivered' } }
        ]
      }
    ];
    const before = structuredClone(messages);
    const result = chats2GPTMessages({ messages, reserveId: false, reserveTool: true });
    expect(result.map((item) => [item.role, item.content, !!item.hideInUI])).toEqual([
      ['user', 'Prepared input', false],
      ['assistant', 'First answer', false],
      ['user', 'Continue until delivered', true],
      ['assistant', 'Delivered', false]
    ]);
    expect(messages).toEqual(before);
  });

  it.each([false, true])(
    'pairs valid standalone interactive Ask without response metadata: answered=%s',
    (answered) => {
      const messages: ChatItemMiniType[] = [
        { obj: ChatRoleEnum.Human, value: [{ text: { content: 'Choose format' } }] },
        {
          obj: ChatRoleEnum.AI,
          value: [
            {
              interactive: {
                type: 'agentAsk',
                interruptId: 'standalone-ask',
                status: answered ? 'submitted' : 'pending',
                params: {
                  toolCallId: 'standalone-ask',
                  arguments: JSON.stringify({
                    reason: 'Need format',
                    blockerType: 'user_choice',
                    questions: [
                      {
                        question: 'Format?',
                        options: [
                          { summary: 'Brief', value: 'Brief' },
                          { summary: 'Full', value: 'Full' }
                        ]
                      }
                    ]
                  })
                }
              }
            }
          ]
        },
        ...(answered
          ? [{ obj: ChatRoleEnum.Human as const, value: [{ text: { content: 'Full' } }] }]
          : [])
      ];
      const askMessage = messages[1];
      if (askMessage.obj !== ChatRoleEnum.AI) throw new Error('Expected Ask message');
      const interactive = askMessage.value[0].interactive;
      if (interactive?.type !== 'agentAsk') throw new Error('Expected Ask interactive');
      const rawArguments = JSON.stringify(JSON.parse(interactive.params.arguments), null, 2) + '\n';
      interactive.params.arguments = rawArguments;
      const result = chats2GPTMessages({ messages, reserveId: false, reserveTool: true });
      expect(result.find((item) => item.role === 'assistant')?.tool_calls).toEqual([
        expect.objectContaining({
          id: 'standalone-ask',
          function: { name: 'ask_user', arguments: rawArguments }
        })
      ]);
      expect(result.find((item) => item.role === 'tool')).toMatchObject({
        tool_call_id: 'standalone-ask',
        content: answered ? expect.stringContaining('Full') : 'Waiting for user answer.'
      });
      expect(result.filter((item) => item.role === 'user')).toHaveLength(1);
    }
  );
});

describe('GPT2Chat mapping', () => {
  it('should map GPT roles to Chat roles correctly', () => {
    expect(GPT2Chat[ChatCompletionRequestMessageRoleEnum.System]).toBe(ChatRoleEnum.System);
    expect(GPT2Chat[ChatCompletionRequestMessageRoleEnum.User]).toBe(ChatRoleEnum.Human);
    expect(GPT2Chat[ChatCompletionRequestMessageRoleEnum.Assistant]).toBe(ChatRoleEnum.AI);
    expect(GPT2Chat[ChatCompletionRequestMessageRoleEnum.Function]).toBe(ChatRoleEnum.AI);
    expect(GPT2Chat[ChatCompletionRequestMessageRoleEnum.Tool]).toBe(ChatRoleEnum.AI);
  });
});

describe('adaptRole_Message2Chat', () => {
  it('should adapt system role', () => {
    expect(adaptRole_Message2Chat(ChatCompletionRequestMessageRoleEnum.System)).toBe(
      ChatRoleEnum.System
    );
  });

  it('should adapt user role', () => {
    expect(adaptRole_Message2Chat(ChatCompletionRequestMessageRoleEnum.User)).toBe(
      ChatRoleEnum.Human
    );
  });

  it('should adapt assistant role', () => {
    expect(adaptRole_Message2Chat(ChatCompletionRequestMessageRoleEnum.Assistant)).toBe(
      ChatRoleEnum.AI
    );
  });
});

describe('simpleUserContentPart', () => {
  it('should return text string when content has single text item', () => {
    const content = [{ type: 'text' as const, text: 'Hello world' }];
    expect(simpleUserContentPart(content)).toBe('Hello world');
  });

  it('should return array when content has multiple items', () => {
    const content = [
      { type: 'text' as const, text: 'Hello' },
      { type: 'text' as const, text: 'World' }
    ];
    expect(simpleUserContentPart(content)).toEqual(content);
  });

  it('should return array when content has non-text item', () => {
    const content = [
      { type: 'image_url' as const, image_url: { url: 'http://example.com/img.png' } }
    ];
    expect(simpleUserContentPart(content)).toEqual(content);
  });
});

describe('mergeAssistantFieldMessages', () => {
  it('should merge assistant reasoning, text and following tool calls', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'Need external data.'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'I will search first.'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        tool_calls: [
          {
            id: 'call_search',
            type: 'function',
            function: {
              name: 'search_web',
              arguments: '{"query":"FastGPT"}'
            }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_search',
        content: 'compressed result'
      }
    ];

    expect(mergeAssistantFieldMessages(messages)).toEqual([
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'Need external data.',
        content: 'I will search first.',
        tool_calls: [
          {
            id: 'call_search',
            type: 'function',
            function: {
              name: 'search_web',
              arguments: '{"query":"FastGPT"}'
            }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_search',
        content: 'compressed result'
      }
    ]);
  });

  it('should merge reasoning with consecutive content and following tool call', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'Need to explain before tool.'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'Part 1'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: ' Part 2'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        tool_calls: [
          {
            id: 'call_search',
            type: 'function',
            function: {
              name: 'search_web',
              arguments: '{}'
            }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_search',
        content: 'search result'
      }
    ];

    expect(mergeAssistantFieldMessages(messages)).toEqual([
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'Need to explain before tool.',
        content: 'Part 1 Part 2',
        tool_calls: [
          {
            id: 'call_search',
            type: 'function',
            function: {
              name: 'search_web',
              arguments: '{}'
            }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_search',
        content: 'search result'
      }
    ]);
  });

  it('should merge consecutive assistant text fields', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'Part 1'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: ' Part 2'
      }
    ];

    expect(mergeAssistantFieldMessages(messages)).toEqual([
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'Part 1 Part 2'
      }
    ]);
  });

  it('should merge reasoning after content into the same assistant payload', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'Draft answer.'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'Second step thinking.'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'Final answer.'
      }
    ];

    expect(mergeAssistantFieldMessages(messages)).toEqual([
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'Draft answer.Final answer.',
        reasoning_content: 'Second step thinking.'
      }
    ]);
  });

  it('should keep reasoning separate when the next assistant message has different visibility', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'Hidden reasoning.',
        hideInUI: true
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'Visible answer.'
      }
    ];

    expect(mergeAssistantFieldMessages(messages)).toEqual([
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'Hidden reasoning.',
        hideInUI: true
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'Visible answer.'
      }
    ]);
  });

  it('should keep reasoning separate when the next assistant message has different dataId', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        dataId: 'old-ai',
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'Reason from another response.'
      },
      {
        dataId: 'current-ai',
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'Current answer.'
      }
    ];

    expect(mergeAssistantFieldMessages(messages)).toEqual([
      {
        dataId: 'old-ai',
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'Reason from another response.'
      },
      {
        dataId: 'current-ai',
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'Current answer.'
      }
    ]);
  });

  it('should not attach orphan reasoning to tool calls with different dataId', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        dataId: 'old-ai',
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'Reason from another response.'
      },
      {
        dataId: 'current-ai',
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        tool_calls: [
          {
            id: 'call_search',
            type: 'function',
            function: {
              name: 'search_web',
              arguments: '{}'
            }
          }
        ]
      },
      {
        dataId: 'current-ai',
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_search',
        content: '{}'
      }
    ];

    expect(mergeAssistantFieldMessages(messages)).toEqual([
      {
        dataId: 'old-ai',
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'Reason from another response.'
      },
      {
        dataId: 'current-ai',
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        tool_calls: [
          {
            id: 'call_search',
            type: 'function',
            function: {
              name: 'search_web',
              arguments: '{}'
            }
          }
        ]
      },
      {
        dataId: 'current-ai',
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_search',
        content: '{}'
      }
    ]);
  });

  it('should merge consecutive assistant reasoning fields into the next assistant payload', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'reason 1'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'reason 2'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'Final answer.'
      }
    ];

    expect(mergeAssistantFieldMessages(messages)).toEqual([
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'reason 1reason 2',
        content: 'Final answer.'
      }
    ]);
  });

  it('should keep orphan assistant reasoning fields', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'reason only'
      }
    ];

    expect(mergeAssistantFieldMessages(messages)).toEqual([
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'reason only'
      }
    ]);
  });

  it('should keep DeepSeek reasoning on tool call message when there is no answer text', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'Need to call the search tool.'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        tool_calls: [
          {
            id: 'call_search',
            type: 'function',
            function: {
              name: 'search_web',
              arguments: '{"query":"DeepSeek thinking tool call"}'
            }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_search',
        content: 'compressed search result'
      }
    ];

    expect(mergeAssistantFieldMessages(messages)).toEqual([
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'Need to call the search tool.',
        tool_calls: [
          {
            id: 'call_search',
            type: 'function',
            function: {
              name: 'search_web',
              arguments: '{"query":"DeepSeek thinking tool call"}'
            }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_search',
        content: 'compressed search result'
      }
    ]);
  });

  it('should treat empty assistant content on tool call messages as no answer text', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'Need to call a tool.'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: '',
        tool_calls: [
          {
            id: 'call_search',
            type: 'function',
            function: {
              name: 'search_web',
              arguments: '{}'
            }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_search',
        content: 'compressed result'
      }
    ];

    expect(mergeAssistantFieldMessages(messages)).toEqual([
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'Need to call a tool.',
        content: '',
        tool_calls: [
          {
            id: 'call_search',
            type: 'function',
            function: {
              name: 'search_web',
              arguments: '{}'
            }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_search',
        content: 'compressed result'
      }
    ]);
  });

  it('should merge consecutive tool call groups into one assistant message', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'Need weather and time.'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'Checking both tools.'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        tool_calls: [
          {
            id: 'call_weather',
            type: 'function',
            function: {
              name: 'weather',
              arguments: '{"city":"Beijing"}'
            }
          },
          {
            id: 'call_time',
            type: 'function',
            function: {
              name: 'time',
              arguments: '{}'
            }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_weather',
        content: 'compressed weather'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_time',
        content: 'compressed time'
      }
    ];

    expect(mergeAssistantFieldMessages(messages)).toEqual([
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'Need weather and time.',
        content: 'Checking both tools.',
        tool_calls: [
          {
            id: 'call_weather',
            type: 'function',
            function: {
              name: 'weather',
              arguments: '{"city":"Beijing"}'
            }
          },
          {
            id: 'call_time',
            type: 'function',
            function: {
              name: 'time',
              arguments: '{}'
            }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_weather',
        content: 'compressed weather'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_time',
        content: 'compressed time'
      }
    ]);
  });

  it('should attach reasoning to tool call message when tool response is missing', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'Need a tool.'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        tool_calls: [
          {
            id: 'call_search',
            type: 'function',
            function: {
              name: 'search_web',
              arguments: '{}'
            }
          }
        ]
      }
    ];

    expect(mergeAssistantFieldMessages(messages)).toEqual([
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'Need a tool.',
        tool_calls: [
          {
            id: 'call_search',
            type: 'function',
            function: {
              name: 'search_web',
              arguments: '{}'
            }
          }
        ]
      }
    ]);
  });

  it('should keep already merged reasoning and tool calls idempotent', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'Need a tool.',
        tool_calls: [
          {
            id: 'call_search',
            type: 'function',
            function: {
              name: 'search_web',
              arguments: '{}'
            }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_search',
        content: '{}'
      }
    ];

    expect(mergeAssistantFieldMessages(messages)).toEqual(messages);
  });

  it('should keep three consecutive reasoning and tool call turns separate', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'reason 1'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: {
              name: 'get_time',
              arguments: '{}'
            }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_1',
        content: 'time 1'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'reason 2'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        tool_calls: [
          {
            id: 'call_2',
            type: 'function',
            function: {
              name: 'get_time',
              arguments: '{}'
            }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_2',
        content: 'time 2'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'reason 3'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        tool_calls: [
          {
            id: 'call_3',
            type: 'function',
            function: {
              name: 'get_time',
              arguments: '{}'
            }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_3',
        content: 'time 3'
      }
    ];

    expect(mergeAssistantFieldMessages(messages)).toEqual([
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'reason 1',
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: {
              name: 'get_time',
              arguments: '{}'
            }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_1',
        content: 'time 1'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'reason 2',
        tool_calls: [
          {
            id: 'call_2',
            type: 'function',
            function: {
              name: 'get_time',
              arguments: '{}'
            }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_2',
        content: 'time 2'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'reason 3',
        tool_calls: [
          {
            id: 'call_3',
            type: 'function',
            function: {
              name: 'get_time',
              arguments: '{}'
            }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_3',
        content: 'time 3'
      }
    ]);
  });

  it('should merge three consecutive reasoning and content turns together', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'reason 1'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'answer 1'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'reason 2'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'answer 2'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'reason 3'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'answer 3'
      }
    ];

    expect(mergeAssistantFieldMessages(messages)).toEqual([
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'reason 1reason 2reason 3',
        content: 'answer 1answer 2answer 3'
      }
    ]);
  });
});

describe('normalizeAIChatValue', () => {
  it('should merge plain text values and drop empty text placeholders when other values exist', () => {
    expect(
      normalizeAIChatValue([
        { text: { content: '' } },
        { text: { content: '' } },
        { reasoning: { content: 'thinking' }, text: { content: '' } },
        { text: { content: '' } },
        { text: { content: 'Final' } },
        { text: { content: ' answer' } },
        { text: { content: '' } },
        { text: { content: '' } }
      ])
    ).toEqual([
      { reasoning: { content: 'thinking' }, text: { content: '' } },
      { text: { content: 'Final answer' } }
    ]);
  });

  it('should keep one empty text value when all values are empty', () => {
    expect(normalizeAIChatValue([])).toEqual([{ text: { content: '' } }]);
    expect(normalizeAIChatValue([{ text: { content: '' } }, { text: { content: '' } }])).toEqual([
      { text: { content: '' } }
    ]);
  });

  it('should preserve reasoning boundaries for consecutive AI chat nodes', () => {
    expect(
      normalizeAIChatValue([
        {
          reasoning: { content: 'think 1' },
          text: { content: 'answer 1' }
        },
        {
          reasoning: { content: 'think 2' },
          text: { content: 'answer 2' }
        }
      ])
    ).toEqual([
      {
        reasoning: { content: 'think 1' },
        text: { content: 'answer 1' }
      },
      {
        reasoning: { content: 'think 2' },
        text: { content: 'answer 2' }
      }
    ]);
  });

  it('should preserve plan:null and metadata/version fields instead of treating them as pure text', () => {
    const values: AIChatItemValueItemType[] = [
      { text: { content: 'A' } },
      { text: { content: '' }, plan: null },
      { text: { content: 'Cancelled' }, plan: null },
      { text: { content: '' }, toolCallIds: ['c1'] },
      {
        text: { content: '' },
        workflowBuilderVersion: {
          versionNo: 1,
          name: 'v1',
          filename: 'v1.json',
          checksum: `sha256:${'0'.repeat(64)}`,
          generatedAt: '2026-08-12T10:00:00.000Z'
        }
      },
      { text: { content: '' }, chatAgentBuilderVersion: { s3Key: 'k', expiresAt: '2099-01-01' } }
    ];
    expect(normalizeAIChatValue(values)).toEqual(values);
  });
});

describe('compactAssistantPlanSnapshots', () => {
  const plan = (planId: string, status: 'in_progress' | 'done' = 'in_progress', name = planId) => ({
    planId,
    name,
    steps: [{ id: `s_${planId || name}`, name: 'Step', status }]
  });
  const mkTool = (id: string, hideInUI: boolean) => ({
    id,
    toolName: 'Plan',
    toolAvatar: '',
    functionName: 'update_plan',
    params: '{}',
    response: 'Done',
    hideInUI
  });
  const [hiddenTool, visibleTool] = [mkTool('call_plan', true), mkTool('call_vis', false)];

  it('anchors each planId at its first snapshot, retains completed plans, and keeps non-destructive plan:null boundaries', () => {
    const [p1, p1Done, p2] = [plan('p1'), plan('p1', 'done'), plan('p2')];
    expect(
      compactAssistantPlanSnapshots([
        { text: { content: 'start' } },
        { plan: p1 },
        { text: { content: 'mid' } },
        {
          plan: p1Done,
          text: { content: '' },
          modelResponseId: 'r1',
          askId: 'a1',
          hideInUI: false
        },
        { plan: p1Done, toolResponses: [] },
        { plan: p1Done, tools: [hiddenTool] },
        { plan: p2 }
      ])
    ).toEqual([
      { text: { content: 'start' } },
      { plan: p1Done },
      { text: { content: 'mid' } },
      { hideInUI: true, tools: [hiddenTool] },
      { plan: p2 }
    ]);
    expect(compactAssistantPlanSnapshots([{ plan: p1Done, tools: [hiddenTool] }])).toEqual([
      { plan: p1Done, tools: [hiddenTool] }
    ]);
    expect(
      compactAssistantPlanSnapshots([{ plan: p1, tools: [hiddenTool] }, { plan: null }])
    ).toEqual([{ plan: p1, tools: [hiddenTool] }, { plan: null }]);
  });

  it('preserves visible siblings and hides internal-only siblings on stripped snapshots', () => {
    const p1Done = plan('p1', 'done');
    const wfVersion = {
      versionNo: 1,
      name: 'v1',
      filename: 'v1.json',
      checksum: `sha256:${'0'.repeat(64)}`,
      generatedAt: '2026-08-12T10:00:00.000Z'
    };
    const agentVersion = { s3Key: 'k', expiresAt: '2099-01-01' };
    const planUpdate = { id: 'u1', functionName: 'update_plan', params: '{}', response: 'ok' };
    const cases: Array<[AIChatItemValueItemType, boolean]> = [
      [{ tools: [visibleTool] }, false],
      [{ reasoning: { content: 'v' } }, false],
      [{ tool: visibleTool }, false],
      [{ workflowBuilderVersion: wfVersion, inputContext: { content: 'u' } }, false],
      [{ chatAgentBuilderVersion: agentVersion, inputContext: { content: 'u' } }, false],
      [{ reasoning: { content: 's' }, hideReason: true }, true],
      [{ inputContext: { content: 'u' } }, true],
      [{ tool: hiddenTool }, true],
      [{ agentPlanUpdate: planUpdate, text: { content: '' }, hideInUI: false }, true],
      [{ toolResponses: [{ id: 'c1', response: 'r' }] }, true]
    ];

    expect(
      compactAssistantPlanSnapshots([
        { plan: plan('p1') },
        ...cases.map(([sibling]) => ({ plan: p1Done, ...sibling }))
      ])
    ).toEqual([
      { plan: p1Done },
      ...cases.map(([sibling, hide]) => (hide ? { ...sibling, hideInUI: true } : sibling))
    ]);
  });

  it('enforces idempotent plan:null boundaries, interleaved recovery sentinels, displayOnly parity, and legacy eviction', () => {
    const [p1, p1Done, p2, p2Done] = [
      plan('p1'),
      plan('p1', 'done'),
      plan('p2'),
      plan('p2', 'done')
    ];
    const [l1, l2, v1, v2] = [
      plan('', 'done', 'l1'),
      plan('', 'in_progress', 'l2'),
      plan('', 'in_progress', 'v1'),
      plan('', 'done', 'v2')
    ];
    const p1Updated = plan('p1', 'in_progress', 'p1-v2');
    const cases: Array<[AIChatItemValueItemType[], AIChatItemValueItemType[]]> = [
      [
        [
          { plan: p1, displayOnly: true },
          { plan: p1Done },
          { plan: p2 },
          { plan: null },
          { plan: null },
          { plan: p1 },
          { plan: v1 },
          { text: { content: 'mid' } },
          { plan: v2 }
        ],
        [
          { plan: p1, displayOnly: true },
          { plan: p1Done },
          { plan: p2 },
          { plan: null },
          { plan: p1 },
          { plan: v2 },
          { text: { content: 'mid' } }
        ]
      ],
      [
        [{ plan: p1 }, { plan: p2 }, { plan: p1Done }],
        [{ plan: p1Done }, { plan: p2 }, { plan: p1Done, hideInUI: true }]
      ],
      [
        [{ plan: p1 }, { plan: p2 }, { plan: p1Updated, tools: [hiddenTool] }],
        [
          { plan: p1Updated },
          { plan: p2 },
          { tools: [hiddenTool], plan: p1Updated, hideInUI: true }
        ]
      ],
      [
        [{ plan: p1 }, { plan: p2 }, { plan: p1Done, text: { content: 'end' } }],
        [
          { plan: p1Done },
          { plan: p2 },
          { plan: p1Done, hideInUI: true },
          { text: { content: 'end' } }
        ]
      ],
      [
        [{ plan: p1 }, { plan: p2 }, { plan: p1Updated }, { plan: null }],
        [{ plan: p1Updated }, { plan: p2 }, { plan: null }]
      ]
    ];
    for (const [input, expected] of cases) {
      expect(compactAssistantPlanSnapshots(input)).toEqual(expected);
      expect(compactAssistantPlanSnapshots(expected)).toEqual(expected);
    }
    // 后续 p2 接管时自动清理旧恢复哨兵
    expect(compactAssistantPlanSnapshots([...cases[1][1], { plan: p2Done }])).toEqual([
      { plan: p1Done },
      { plan: p2Done }
    ]);
    const unchangedCases: AIChatItemValueItemType[][] = [
      [{ plan: p1Done }, { text: { content: 'done' } }, { plan: null }, { plan: p1 }],
      [{ plan: l1 }, { plan: p2Done }, { plan: l2 }],
      [{ plan: null }]
    ];
    for (const unchanged of unchangedCases) {
      expect(compactAssistantPlanSnapshots(unchanged)).toEqual(unchanged);
    }
  });
});

describe('chats2GPTMessages', () => {
  it.each([null, undefined, '', 'chat/file-key'])(
    'keeps historical image and document keys compatible with request validation: %j',
    (key) => {
      const messages: ChatItemMiniType[] = [
        ChatItemMiniSchema.parse({
          obj: ChatRoleEnum.Human,
          value: [ChatFileTypeEnum.image, ChatFileTypeEnum.document].map((type) => ({
            file: { type, name: 'attachment', url: 'https://example.com/download', key }
          }))
        })
      ];

      const transport = chats2GPTMessages({ messages, reserveId: false });
      expect(ChatCompletionMessageParamSchema.array().safeParse(transport).success).toBe(true);
      expect(transport[0].content).toEqual([
        {
          type: 'image_url',
          image_url: { url: 'https://example.com/download' },
          key: key || undefined
        },
        {
          type: 'file_url',
          fileType: ChatFileTypeEnum.document,
          name: 'attachment',
          url: 'https://example.com/download',
          key: key || undefined
        }
      ]);
      expect(messages[0].value[0]).toMatchObject({ file: { key: key ?? undefined } });
    }
  );

  it('should convert system message', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.System,
        value: [{ text: { content: 'You are a helpful assistant' } }]
      }
    ];

    const result = chats2GPTMessages({ messages, reserveId: false });

    expect(result).toHaveLength(1);
    expect(result[0].role).toBe(ChatCompletionRequestMessageRoleEnum.System);
    expect(result[0].content).toBe('You are a helpful assistant');
  });

  it('should skip system message with empty content', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.System,
        value: [{ text: { content: '' } }]
      }
    ];

    const result = chats2GPTMessages({ messages, reserveId: false });

    expect(result).toHaveLength(0);
  });

  it('should convert human message with text', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'Hello' } }]
      }
    ];

    const result = chats2GPTMessages({ messages, reserveId: false });

    expect(result).toHaveLength(1);
    expect(result[0].role).toBe(ChatCompletionRequestMessageRoleEnum.User);
    expect(result[0].content).toBe('Hello');
  });

  it('should convert human message with image', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.Human,
        value: [
          {
            file: {
              type: ChatFileTypeEnum.image,
              name: 'test.png',
              url: 'http://example.com/test.png',
              key: 'test-key'
            }
          }
        ]
      }
    ];

    const result = chats2GPTMessages({ messages, reserveId: false });

    expect(result).toHaveLength(1);
    expect(result[0].role).toBe(ChatCompletionRequestMessageRoleEnum.User);
    expect(Array.isArray(result[0].content)).toBe(true);
    const content = result[0].content as any[];
    expect(content[0].type).toBe('image_url');
    expect(content[0].image_url.url).toBe('http://example.com/test.png');
  });

  it('should convert human message with file', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.Human,
        value: [
          {
            file: {
              type: ChatFileTypeEnum.file,
              name: 'document.pdf',
              url: 'http://example.com/document.pdf',
              key: 'doc-key'
            }
          }
        ]
      }
    ];

    const result = chats2GPTMessages({ messages, reserveId: false });

    expect(result).toHaveLength(1);
    const content = result[0].content as any[];
    expect(content[0].type).toBe('file_url');
    expect(content[0].name).toBe('document.pdf');
  });

  it.each([ChatFileTypeEnum.document, ChatFileTypeEnum.unknown])(
    '文件类型 %s 在聊天与模型消息间往返时保持不变',
    (type) => {
      const messages: ChatItemMiniType[] = [
        {
          obj: ChatRoleEnum.Human,
          value: [{ file: { type, name: 'attachment', url: 'https://example.com/download' } }]
        }
      ];
      const transport = chats2GPTMessages({ messages, reserveId: false });
      expect(transport[0].content).toEqual([
        expect.objectContaining({ type: 'file_url', fileType: type })
      ]);
      expect(GPTMessages2Chats({ messages: transport })[0].value).toEqual(messages[0].value);
    }
  );

  it('should convert AI message with text', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.AI,
        value: [{ text: { content: 'Hello, how can I help?' } }]
      }
    ];

    const result = chats2GPTMessages({ messages, reserveId: false });

    expect(result).toHaveLength(1);
    expect(result[0].role).toBe(ChatCompletionRequestMessageRoleEnum.Assistant);
    expect(result[0].content).toBe('Hello, how can I help?');
  });

  it('should concat multiple AI text values', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.AI,
        value: [{ text: { content: 'Part 1' } }, { text: { content: ' Part 2' } }]
      }
    ];

    const result = chats2GPTMessages({ messages, reserveId: false });

    expect(result).toHaveLength(1);
    expect(result[0].content).toBe('Part 1 Part 2');
  });

  it('should preserve serial tool boundaries inside one AI message', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            tools: [
              {
                id: 'call_1',
                functionName: 'agent_tool',
                params: '{}',
                response: 'result 1'
              }
            ]
          },
          {
            tools: [
              {
                id: 'call_2',
                functionName: 'agent_tool',
                params: '{}',
                response: 'result 2'
              }
            ]
          },
          {
            tools: [
              {
                id: 'call_3',
                functionName: 'agent_tool',
                params: '{}',
                response: 'result 3'
              }
            ]
          }
        ]
      }
    ];

    const result = chats2GPTMessages({ messages, reserveId: false, reserveTool: true });

    expect(result.map((message) => message.role)).toEqual([
      ChatCompletionRequestMessageRoleEnum.Assistant,
      ChatCompletionRequestMessageRoleEnum.Tool,
      ChatCompletionRequestMessageRoleEnum.Assistant,
      ChatCompletionRequestMessageRoleEnum.Tool,
      ChatCompletionRequestMessageRoleEnum.Assistant,
      ChatCompletionRequestMessageRoleEnum.Tool
    ]);
    expect(result.filter((message) => message.role === 'assistant')).toHaveLength(3);
  });

  it('should preserve dataId when reserveId is true', () => {
    const messages: ChatItemMiniType[] = [
      {
        dataId: 'test-data-id',
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'Hello' } }]
      }
    ];

    const result = chats2GPTMessages({ messages, reserveId: true });

    expect(result[0].dataId).toBe('test-data-id');
  });

  it('should not include dataId when reserveId is false', () => {
    const messages: ChatItemMiniType[] = [
      {
        dataId: 'test-data-id',
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'Hello' } }]
      }
    ];

    const result = chats2GPTMessages({ messages, reserveId: false });

    expect(result[0].dataId).toBeUndefined();
  });

  it('should keep all messages unchanged when there is no context checkpoint', () => {
    const messages: ChatItemMiniType[] = [
      {
        dataId: 'system',
        obj: ChatRoleEnum.System,
        value: [{ text: { content: 'system prompt' } }]
      },
      {
        dataId: 'user',
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'hello' } }]
      },
      {
        dataId: 'assistant',
        obj: ChatRoleEnum.AI,
        value: [{ text: { content: 'hi' } }]
      }
    ];

    expect(chats2GPTMessages({ messages, reserveId: true })).toEqual([
      {
        dataId: 'system',
        role: ChatCompletionRequestMessageRoleEnum.System,
        content: 'system prompt'
      },
      {
        dataId: 'user',
        role: ChatCompletionRequestMessageRoleEnum.User,
        content: 'hello'
      },
      {
        dataId: 'assistant',
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'hi'
      }
    ]);
  });

  it('should start from the latest context checkpoint and ignore older history', () => {
    const messages: ChatItemMiniType[] = [
      {
        dataId: 'system',
        obj: ChatRoleEnum.System,
        value: [{ text: { content: 'system prompt' } }]
      },
      {
        dataId: 'old-user',
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'old user request' } }]
      },
      {
        dataId: 'old-ai',
        obj: ChatRoleEnum.AI,
        value: [{ text: { content: 'old assistant answer' } }]
      },
      {
        dataId: 'checkpoint-1',
        obj: ChatRoleEnum.AI,
        value: [
          {
            contextCheckpoint: '<context_checkpoint>first checkpoint</context_checkpoint>'
          }
        ]
      },
      {
        dataId: 'after-first',
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'after first checkpoint' } }]
      },
      {
        dataId: 'checkpoint-2',
        obj: ChatRoleEnum.AI,
        value: [
          {
            contextCheckpoint: '<context_checkpoint>latest checkpoint</context_checkpoint>'
          }
        ]
      },
      {
        dataId: 'current-user',
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'current user request' } }]
      }
    ];

    const result = chats2GPTMessages({ messages, reserveId: true });

    expect(result).toEqual([
      {
        dataId: 'system',
        role: ChatCompletionRequestMessageRoleEnum.System,
        content: 'system prompt'
      },
      {
        dataId: 'checkpoint-2',
        role: ChatCompletionRequestMessageRoleEnum.User,
        content: '<context_checkpoint>latest checkpoint</context_checkpoint>',
        hideInUI: true
      },
      {
        dataId: 'current-user',
        role: ChatCompletionRequestMessageRoleEnum.User,
        content: 'current user request'
      }
    ]);
  });

  it('should restore active plan and checkpoint as one hidden user message', () => {
    const compressedContext =
      '<active_plan>\n{"planId":"plan_1","name":"Plan","steps":[{"id":"step_1","name":"Step","status":"in_progress"}]}\n</active_plan>\n<context_checkpoint>compressed history</context_checkpoint>';
    const messages: ChatItemMiniType[] = [
      {
        dataId: 'compressed-context',
        obj: ChatRoleEnum.AI,
        value: [
          {
            contextCheckpoint: compressedContext,
            hideInUI: true
          }
        ]
      }
    ];

    expect(chats2GPTMessages({ messages, reserveId: true })).toEqual([
      {
        dataId: 'compressed-context',
        role: ChatCompletionRequestMessageRoleEnum.User,
        content: compressedContext,
        hideInUI: true
      }
    ]);
  });

  it('should ignore values before the checkpoint in the same AI history item', () => {
    const messages: ChatItemMiniType[] = [
      {
        dataId: 'old-user',
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'old user request' } }]
      },
      {
        dataId: 'checkpoint-record',
        obj: ChatRoleEnum.AI,
        value: [
          {
            text: {
              content: 'capability response before checkpoint should not leak'
            }
          },
          {
            contextCheckpoint: '<context_checkpoint>checkpoint summary</context_checkpoint>',
            text: {
              content: 'same value text should not be parsed'
            }
          },
          {
            text: {
              content: 'assistant response after checkpoint'
            }
          }
        ]
      }
    ];

    const result = chats2GPTMessages({ messages, reserveId: false });

    expect(result).toEqual([
      {
        dataId: undefined,
        role: ChatCompletionRequestMessageRoleEnum.User,
        content: '<context_checkpoint>checkpoint summary</context_checkpoint>',
        hideInUI: true
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'assistant response after checkpoint'
      }
    ]);
  });

  it('should parse only values after the checkpoint index in a long assistant response list', () => {
    const values = [
      {
        text: {
          content: 'assistant response 0 before checkpoint'
        }
      },
      {
        contextCheckpoint:
          '<context_checkpoint>checkpoint after first response</context_checkpoint>',
        hideInUI: true
      },
      ...Array.from({ length: 10 }, (_, index) => ({
        text: {
          content: `assistant response ${index + 1} after checkpoint`
        }
      }))
    ];
    const messages: ChatItemMiniType[] = [
      {
        dataId: 'old-user',
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'old user request' } }]
      },
      {
        dataId: 'assistant-record',
        obj: ChatRoleEnum.AI,
        value: values
      }
    ];

    const result = chats2GPTMessages({ messages, reserveId: false });

    expect(result[0]).toEqual({
      dataId: undefined,
      role: ChatCompletionRequestMessageRoleEnum.User,
      content: '<context_checkpoint>checkpoint after first response</context_checkpoint>',
      hideInUI: true
    });
    expect(result).not.toContainEqual(
      expect.objectContaining({
        content: 'assistant response 0 before checkpoint'
      })
    );
    const afterCheckpointContent = result
      .slice(1)
      .map((item) => item.content)
      .join('');
    Array.from(
      { length: 10 },
      (_, index) => `assistant response ${index + 1} after checkpoint`
    ).forEach((content) => {
      expect(afterCheckpointContent).toContain(content);
    });
  });

  it('should not attach reasoning that appears before the latest checkpoint', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            reasoning: {
              content: 'Old reasoning before checkpoint'
            }
          },
          {
            contextCheckpoint: '<context_checkpoint>compressed state</context_checkpoint>',
            hideInUI: true
          },
          {
            text: {
              content: 'Answer after checkpoint'
            }
          }
        ]
      }
    ];

    expect(chats2GPTMessages({ messages, reserveId: false })).toEqual([
      {
        role: ChatCompletionRequestMessageRoleEnum.User,
        content: '<context_checkpoint>compressed state</context_checkpoint>',
        hideInUI: true
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'Answer after checkpoint'
      }
    ]);
  });

  it('should handle AI message with tool calls when reserveTool is true', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            tools: [
              {
                id: 'tool-1',
                toolName: 'Search',
                toolAvatar: '',
                functionName: 'search_web',
                params: '{"query": "test"}',
                response: '{"results": []}'
              }
            ]
          }
        ]
      }
    ];

    const result = chats2GPTMessages({ messages, reserveId: false, reserveTool: true });

    expect(result).toHaveLength(2);
    expect(result[0].role).toBe(ChatCompletionRequestMessageRoleEnum.Assistant);
    expect((result[0] as any).tool_calls).toBeDefined();
    expect(result[1].role).toBe(ChatCompletionRequestMessageRoleEnum.Tool);
  });

  it('keeps tool activity in chat history without restoring it as model tool context', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            tools: [
              {
                id: 'skill-reference',
                toolName: 'Read file',
                toolAvatar: '',
                functionName: 'sandbox_read_file',
                params: '',
                response: '',
                hideDetails: true
              }
            ]
          },
          { text: { content: 'Workflow ready' } }
        ]
      }
    ];
    const original = structuredClone(messages);

    expect(chats2GPTMessages({ messages, reserveId: false, reserveTool: true })).toEqual([
      { role: ChatCompletionRequestMessageRoleEnum.Assistant, content: 'Workflow ready' }
    ]);
    expect(messages).toEqual(original);
  });

  it('should normalize empty runtime tool responses to none when reserveTool is true', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            tools: [
              {
                id: 'call_empty',
                toolName: 'Search',
                toolAvatar: '',
                functionName: 'search_web',
                params: '{"query":"empty"}',
                response: ''
              }
            ]
          }
        ]
      }
    ];

    const result = chats2GPTMessages({ messages, reserveId: false, reserveTool: true });

    expect(result[1]).toMatchObject({
      role: ChatCompletionRequestMessageRoleEnum.Tool,
      tool_call_id: 'call_empty',
      content: 'none'
    });
  });

  it('should handle deprecated single tool when reserveTool is true', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            tool: {
              id: 'tool-1',
              toolName: 'Search',
              toolAvatar: '',
              functionName: 'search_web',
              params: '{"query": "test"}',
              response: '{"results": []}'
            }
          }
        ]
      }
    ];

    const result = chats2GPTMessages({ messages, reserveId: false, reserveTool: true });

    expect(result).toHaveLength(2);
    expect(result[0].role).toBe(ChatCompletionRequestMessageRoleEnum.Assistant);
    expect((result[0] as any).tool_calls?.[0].function.name).toBe('search_web');
    expect(result[1].role).toBe(ChatCompletionRequestMessageRoleEnum.Tool);
  });

  it('should normalize empty deprecated single tool responses to none when reserveTool is true', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            tool: {
              id: 'call_legacy_empty',
              toolName: 'Search',
              toolAvatar: '',
              functionName: 'search_web',
              params: '{"query":"empty"}',
              response: ''
            }
          }
        ]
      }
    ];

    const result = chats2GPTMessages({ messages, reserveId: false, reserveTool: true });

    expect(result[1]).toMatchObject({
      role: ChatCompletionRequestMessageRoleEnum.Tool,
      tool_call_id: 'call_legacy_empty',
      content: 'none'
    });
  });

  it('should filter invalid historical tool records when reserveTool is true', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            tools: [
              {
                id: 'call_valid',
                toolName: 'Search',
                toolAvatar: '',
                functionName: 'search_web',
                params: '{"query":"valid"}',
                response: '{"results":[]}'
              },
              {
                id: 'call_empty_name',
                toolName: 'Broken',
                toolAvatar: '',
                functionName: '',
                params: '{"query":"should not leak"}',
                response: 'broken'
              },
              {
                id: '',
                toolName: 'Broken',
                toolAvatar: '',
                functionName: 'search_web',
                params: '{"query":"missing id"}',
                response: 'broken'
              }
            ]
          }
        ]
      }
    ];

    const result = chats2GPTMessages({ messages, reserveId: false, reserveTool: true });

    expect(result).toHaveLength(2);
    expect((result[0] as any).tool_calls).toEqual([
      {
        id: 'call_valid',
        type: 'function',
        function: {
          name: 'search_web',
          arguments: '{"query":"valid"}'
        }
      }
    ]);
    expect(result[1]).toMatchObject({
      role: ChatCompletionRequestMessageRoleEnum.Tool,
      tool_call_id: 'call_valid',
      content: '{"results":[]}'
    });
  });

  it('should not create empty tool_calls when all historical tools are invalid', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.AI,
        value: [
          { reasoning: { content: 'Need a tool' } },
          {
            tools: [
              {
                id: 'call_empty_name',
                toolName: 'Broken',
                toolAvatar: '',
                functionName: '',
                params: '{"query":"broken"}',
                response: 'broken'
              }
            ]
          }
        ]
      }
    ];

    const result = chats2GPTMessages({ messages, reserveId: false, reserveTool: true });

    expect(result).toEqual([
      {
        dataId: undefined,
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'Need a tool'
      }
    ]);
  });

  it('should normalize non-string historical tool params before restoring tool_calls', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            tool: {
              id: 'call_object_params',
              toolName: 'Search',
              toolAvatar: '',
              functionName: 'search_web',
              params: { query: 'object params' },
              response: 'ok'
            } as any
          }
        ]
      }
    ];

    const result = chats2GPTMessages({ messages, reserveId: false, reserveTool: true });

    expect((result[0] as any).tool_calls?.[0].function).toEqual({
      name: 'search_web',
      arguments: '{"query":"object params"}'
    });
    expect(result[1]).toMatchObject({
      role: ChatCompletionRequestMessageRoleEnum.Tool,
      tool_call_id: 'call_object_params',
      content: 'ok'
    });
  });

  it('should fallback to empty object arguments when historical tool params cannot stringify', () => {
    const circularParams: Record<string, unknown> = {};
    circularParams.self = circularParams;
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            tool: {
              id: 'call_circular_params',
              toolName: 'Search',
              toolAvatar: '',
              functionName: 'search_web',
              params: circularParams,
              response: 'ok'
            } as any
          }
        ]
      }
    ];

    const result = chats2GPTMessages({ messages, reserveId: false, reserveTool: true });

    expect((result[0] as any).tool_calls?.[0].function).toEqual({
      name: 'search_web',
      arguments: '{}'
    });
  });

  it('should keep continuous assistant text, reasoning and following tool_calls together', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            text: { content: 'I will search first.' },
            reasoning: { content: 'Need external data.' },
            tools: [
              {
                id: 'call_search',
                toolName: 'Search',
                toolAvatar: '',
                functionName: 'search_web',
                params: '{"query":"FastGPT"}',
                response: 'compressed result'
              }
            ]
          }
        ]
      }
    ];

    const result = chats2GPTMessages({ messages, reserveId: false, reserveTool: true });

    expect(result).toEqual([
      {
        dataId: undefined,
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'I will search first.',
        reasoning_content: 'Need external data.',
        tool_calls: [
          {
            id: 'call_search',
            type: 'function',
            function: {
              name: 'search_web',
              arguments: '{"query":"FastGPT"}'
            }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_search',
        content: 'compressed result'
      }
    ]);
  });

  it('should not skip tool calls when the same value also has empty text', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            text: {
              content: ''
            },
            tools: [
              {
                id: 'call_search',
                toolName: 'Search',
                toolAvatar: '',
                functionName: 'search_web',
                params: '{}',
                response: 'compressed result'
              }
            ]
          },
          {
            text: {
              content: 'Final answer'
            }
          }
        ]
      }
    ];

    expect(chats2GPTMessages({ messages, reserveId: false, reserveTool: true })).toEqual([
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        tool_calls: [
          {
            id: 'call_search',
            type: 'function',
            function: {
              name: 'search_web',
              arguments: '{}'
            }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_search',
        content: 'compressed result'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'Final answer'
      }
    ]);
  });

  it('should skip empty AI text values when there are multiple values', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.AI,
        value: [{ text: { content: '' } }, { text: { content: 'Valid content' } }]
      }
    ];

    const result = chats2GPTMessages({ messages, reserveId: false });

    expect(result).toHaveLength(1);
    expect(result[0].content).toBe('Valid content');
  });

  it('should handle human message with mixed text and files', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.Human,
        value: [
          { text: { content: 'Check this image:' } },
          {
            file: {
              type: ChatFileTypeEnum.image,
              name: 'test.png',
              url: 'http://example.com/test.png'
            }
          }
        ]
      }
    ];

    const result = chats2GPTMessages({ messages, reserveId: false });

    expect(result).toHaveLength(1);
    const content = result[0].content as any[];
    expect(content).toHaveLength(2);
    expect(content[0].type).toBe('text');
    expect(content[1].type).toBe('image_url');
  });

  it('should preserve hideInUI property', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'Hidden message' } }],
        hideInUI: true
      }
    ];

    const result = chats2GPTMessages({ messages, reserveId: false });

    expect((result[0] as any).hideInUI).toBe(true);
  });

  it('should keep hideReason independent from GPT context visibility', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            reasoning: {
              content: 'Hidden in UI but still part of reasoning history'
            },
            text: {
              content: 'Visible answer'
            },
            hideReason: true
          }
        ]
      }
    ];

    expect(chats2GPTMessages({ messages, reserveId: false })).toEqual([
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'Hidden in UI but still part of reasoning history',
        content: 'Visible answer'
      }
    ]);
  });

  it('should keep value-level reasoning separate when hideInUI prevents attaching to visible text', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            reasoning: {
              content: 'Hidden reasoning'
            },
            hideInUI: true
          },
          {
            text: {
              content: 'Visible answer'
            }
          }
        ]
      }
    ];

    const result = chats2GPTMessages({ messages, reserveId: false });

    expect(result).toEqual([
      {
        dataId: undefined,
        hideInUI: true,
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'Hidden reasoning'
      },
      {
        dataId: undefined,
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'Visible answer'
      }
    ]);
  });

  it('should handle interactive agentAsk', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            interactive: {
              type: 'agentAsk',

              params: {
                toolCallId: 'call_ask',
                arguments: JSON.stringify({
                  reason: '',
                  blockerType: 'user_choice',
                  questions: [
                    {
                      question: 'What would you like to know?',
                      options: [
                        { summary: 'Use repo', value: 'Use repo' },
                        { summary: 'Use docs', value: 'Use docs' },
                        { summary: 'Use defaults', value: 'Use defaults' }
                      ]
                    }
                  ]
                })
              }
            }
          } as any
        ]
      }
    ];

    const result = chats2GPTMessages({ messages, reserveId: false });

    expect(result).toHaveLength(0);
  });

  it('should skip plan card when building GPT messages', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            plan: {
              planId: 'plan-1',
              name: 'Search for information',
              description: 'Search the web for relevant data',
              steps: [
                { id: 'step-1', name: 'Step 1: Search', status: 'done' },
                { id: 'step-2', name: 'Step 2: Analyze', status: 'done' }
              ]
            }
          },
          {
            id: 'step-1',
            text: { content: 'Search results here' }
          } as any,
          {
            id: 'step-2',
            text: { content: 'Analysis complete' }
          } as any
        ]
      }
    ];

    const result = chats2GPTMessages({ messages, reserveId: false, reserveTool: true });

    expect(result).toHaveLength(1);
    expect(result[0].role).toBe(ChatCompletionRequestMessageRoleEnum.Assistant);
    expect(result[0].content).toBe('Search results hereAnalysis complete');
  });

  it('should not convert multiple plan cards into GPT tool calls', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            plan: {
              planId: 'plan-1',
              task: 'Task 1',
              description: 'Description 1',
              background: 'Background 1',
              steps: []
            }
          } as any,
          {
            plan: {
              planId: 'plan-2',
              task: 'Task 1 duplicate',
              description: 'Description 1 duplicate',
              background: 'Background 1 duplicate',
              steps: []
            }
          } as any
        ]
      }
    ];

    const result = chats2GPTMessages({ messages, reserveId: false, reserveTool: true });

    expect(result).toHaveLength(0);
  });

  it('should keep AI message with reasoning only', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.AI,
        value: [{ reasoning: { content: 'Let me think...' } }]
      }
    ];

    const result = chats2GPTMessages({ messages, reserveId: false });

    expect(result).toEqual([
      {
        dataId: undefined,
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'Let me think...'
      }
    ]);
  });

  it('should merge reasoning + text into a single assistant message', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.AI,
        value: [
          { reasoning: { content: 'Let me think...' } },
          { text: { content: 'Final answer' } }
        ]
      }
    ];

    const result = chats2GPTMessages({ messages, reserveId: false });

    expect(result).toHaveLength(1);
    expect(result[0].role).toBe(ChatCompletionRequestMessageRoleEnum.Assistant);
    expect((result[0] as any).reasoning_content).toBe('Let me think...');
    expect((result[0] as any).content).toBe('Final answer');
  });

  it('should concatenate continuous reasoning values before attaching to text', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.AI,
        value: [
          { reasoning: { content: 'reason 1' } },
          { reasoning: { content: 'reason 2' } },
          { text: { content: 'Final answer' } }
        ]
      }
    ];

    const result = chats2GPTMessages({ messages, reserveId: false });

    expect(result).toEqual([
      {
        dataId: undefined,
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'reason 1reason 2',
        content: 'Final answer'
      }
    ]);
  });

  it('should remove reasoning when reserveReason is false', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.AI,
        value: [
          { reasoning: { content: 'hidden thought' } },
          { text: { content: 'Visible answer' } }
        ]
      }
    ];

    const result = chats2GPTMessages({ messages, reserveId: false, reserveReason: false });

    expect(result).toEqual([
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'Visible answer'
      }
    ]);
  });

  it('should keep tool calls and remove reasoning when reserveReason is false', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            reasoning: {
              content: 'Do not send this reasoning'
            },
            tools: [
              {
                id: 'tool-1',
                toolName: 'Search',
                toolAvatar: '',
                functionName: 'search_web',
                params: '{"q":"x"}',
                response: '{"ok":true}'
              }
            ]
          }
        ]
      }
    ];

    expect(
      chats2GPTMessages({
        messages,
        reserveId: false,
        reserveTool: true,
        reserveReason: false
      })
    ).toEqual([
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        tool_calls: [
          {
            id: 'tool-1',
            type: 'function',
            function: {
              name: 'search_web',
              arguments: '{"q":"x"}'
            }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'tool-1',
        content: '{"ok":true}'
      }
    ]);
  });

  it('should attach preceding reasoning to following tool_calls', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.AI,
        value: [
          { reasoning: { content: 'Need to call a tool' } },
          {
            tools: [
              {
                id: 'tool-1',
                toolName: 'Search',
                toolAvatar: '',
                functionName: 'search_web',
                params: '{"q":"x"}',
                response: '{}'
              }
            ]
          }
        ]
      }
    ];

    const result = chats2GPTMessages({ messages, reserveId: false, reserveTool: true });

    expect(result).toHaveLength(2);
    expect(result[0].role).toBe(ChatCompletionRequestMessageRoleEnum.Assistant);
    expect((result[0] as any).reasoning_content).toBe('Need to call a tool');
    expect((result[0] as any).tool_calls).toHaveLength(1);
    expect((result[0] as any).tool_calls[0].function.name).toBe('search_web');
    expect(result[1].role).toBe(ChatCompletionRequestMessageRoleEnum.Tool);
  });

  it('should keep preceding text together with following continuous tool_calls', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.AI,
        value: [
          { text: { content: 'Calling tool' } },
          {
            tools: [
              {
                id: 'tool-1',
                toolName: 'Search',
                toolAvatar: '',
                functionName: 'search_web',
                params: '{}',
                response: '{}'
              }
            ]
          }
        ]
      }
    ];

    const result = chats2GPTMessages({ messages, reserveId: false, reserveTool: true });

    expect(result).toHaveLength(2);
    expect((result[0] as any).content).toBe('Calling tool');
    expect((result[0] as any).tool_calls).toHaveLength(1);
    expect((result[0] as any).tool_calls[0].function.name).toBe('search_web');
    expect(result[1].role).toBe(ChatCompletionRequestMessageRoleEnum.Tool);
  });

  it('should not drop later fields when a control field shares the same chat value', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            agentPlanUpdate: {
              id: 'call_plan',
              functionName: 'update_plan',
              params: '{"updates":[]}',
              response: 'Plan updated.'
            },
            text: {
              content: 'continuing after plan'
            }
          }
        ]
      }
    ];

    const result = chats2GPTMessages({ messages, reserveId: false, reserveTool: true });

    expect(result).toEqual([
      {
        dataId: undefined,
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        tool_calls: [
          {
            id: 'call_plan',
            type: 'function',
            function: {
              name: 'update_plan',
              arguments: '{"updates":[]}'
            }
          }
        ]
      },
      {
        dataId: undefined,
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_plan',
        content: 'Plan updated.'
      },
      {
        dataId: undefined,
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'continuing after plan'
      }
    ]);
  });

  it('should drop invalid control tool metadata', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            agentPlanUpdate: {
              id: '',
              functionName: '',
              params: '{}',
              response: 'Plan updated.'
            }
          }
        ]
      }
    ];

    expect(chats2GPTMessages({ messages, reserveId: false, reserveTool: true })).toEqual([]);
  });

  it('should normalize empty agent plan tool response to none when reserving tools', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            agentPlanUpdate: {
              id: 'call_plan_empty',
              functionName: 'update_plan',
              params: '{"updates":[]}',
              response: ''
            }
          }
        ]
      }
    ];

    expect(chats2GPTMessages({ messages, reserveId: false, reserveTool: true })).toEqual([
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        tool_calls: [
          {
            id: 'call_plan_empty',
            type: 'function',
            function: {
              name: 'update_plan',
              arguments: '{"updates":[]}'
            }
          }
        ]
      },
      {
        dataId: undefined,
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_plan_empty',
        content: 'none'
      }
    ]);
  });

  it('should handle multiple reasoning values by merging consecutive assistant entries', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.AI,
        value: [
          { reasoning: { content: 'Step 1 thinking' } },
          { text: { content: 'Intermediate answer' } },
          { reasoning: { content: 'Step 2 thinking' } },
          { text: { content: 'Final answer' } }
        ]
      }
    ];

    const result = chats2GPTMessages({ messages, reserveId: false });

    expect(result).toHaveLength(1);
    expect((result[0] as any).reasoning_content).toBe('Step 1 thinkingStep 2 thinking');
    expect((result[0] as any).content).toBe('Intermediate answerFinal answer');
  });

  it('should keep multi-step reasoning and tool calls attached without reasoning-only messages', () => {
    const messages: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.AI,
        value: [
          { reasoning: { content: 'reason 1' } },
          {
            tools: [
              {
                id: 'call_1',
                toolName: 'Get time',
                toolAvatar: '',
                functionName: 'get_time',
                params: '{}',
                response: '{"time":"17:19:15"}'
              }
            ]
          },
          { reasoning: { content: 'reason 2' } },
          {
            tools: [
              {
                id: 'call_2',
                toolName: 'Get time',
                toolAvatar: '',
                functionName: 'get_time',
                params: '{}',
                response: '{"time":"17:19:16"}'
              }
            ]
          },
          { reasoning: { content: 'reason 3' } },
          { text: { content: 'Final answer' } }
        ]
      }
    ];

    const withTools = chats2GPTMessages({
      messages,
      reserveId: false,
      reserveTool: true,
      reserveReason: true
    });
    const classifyLike = chats2GPTMessages({
      messages,
      reserveId: false,
      reserveTool: false,
      reserveReason: false
    });

    expect(withTools).toEqual([
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'reason 1',
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: {
              name: 'get_time',
              arguments: '{}'
            }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_1',
        content: '{"time":"17:19:15"}'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'reason 2',
        tool_calls: [
          {
            id: 'call_2',
            type: 'function',
            function: {
              name: 'get_time',
              arguments: '{}'
            }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_2',
        content: '{"time":"17:19:16"}'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'reason 3',
        content: 'Final answer'
      }
    ]);
    expect(
      withTools.every(
        (item) =>
          item.role !== ChatCompletionRequestMessageRoleEnum.Assistant ||
          Boolean((item as any).content) ||
          Boolean((item as any).tool_calls)
      )
    ).toBe(true);
    expect(classifyLike).toEqual([
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'Final answer'
      }
    ]);
  });
});

describe('GPTMessages2Chats', () => {
  it('should convert system message', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.System,
        content: 'You are a helpful assistant'
      }
    ];

    const result = GPTMessages2Chats({ messages });

    expect(result).toHaveLength(1);
    expect(result[0].obj).toBe(ChatRoleEnum.System);
    expect(result[0].value[0].text?.content).toBe('You are a helpful assistant');
  });

  it('should convert user message with string content', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.User,
        content: 'Hello'
      }
    ];

    const result = GPTMessages2Chats({ messages });

    expect(result).toHaveLength(1);
    expect(result[0].obj).toBe(ChatRoleEnum.Human);
    expect(result[0].value[0].text?.content).toBe('Hello');
  });

  it('should convert user message with array content', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.User,
        content: [
          { type: 'text', text: 'Hello' },
          { type: 'image_url', image_url: { url: 'http://example.com/img.png' } }
        ]
      }
    ];

    const result = GPTMessages2Chats({ messages });

    expect(result).toHaveLength(1);
    expect(result[0].obj).toBe(ChatRoleEnum.Human);
    expect(result[0].value).toHaveLength(2);
    expect(result[0].value[0].text?.content).toBe('Hello');
    const fileValue = result[0].value[1] as { file?: { type: string } };
    expect(fileValue.file?.type).toBe(ChatFileTypeEnum.image);
  });

  it('should convert assistant message with string content', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'Hello, how can I help?'
      }
    ];

    const result = GPTMessages2Chats({ messages });

    expect(result).toHaveLength(1);
    expect(result[0].obj).toBe(ChatRoleEnum.AI);
    expect(result[0].value[0].text?.content).toBe('Hello, how can I help?');
  });

  it('should handle reasoning text in assistant message', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'Final answer',
        reasoning_content: 'Let me think about this...'
      }
    ];

    const result = GPTMessages2Chats({ messages });

    expect(result).toHaveLength(1);
    expect(result[0].value).toEqual([
      {
        reasoning: {
          content: 'Let me think about this...'
        },
        text: {
          content: 'Final answer'
        }
      }
    ]);
  });

  it('should merge separated reasoning assistant messages before following content', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'reason 1'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'reason 2'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'Final answer'
      }
    ];

    const result = GPTMessages2Chats({ messages });

    expect(result).toHaveLength(1);
    expect(result[0].value).toEqual([
      {
        reasoning: {
          content: 'reason 1reason 2'
        },
        text: {
          content: 'Final answer'
        }
      }
    ]);
  });

  it('should merge separated reasoning before a target that already has reasoning', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'pending reason'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'target reason',
        content: 'Final answer'
      }
    ];

    const result = GPTMessages2Chats({ messages });

    expect(result).toHaveLength(1);
    expect(result[0].value).toEqual([
      {
        reasoning: {
          content: 'pending reasontarget reason'
        },
        text: {
          content: 'Final answer'
        }
      }
    ]);
  });

  it('should ignore separated reasoning across non-assistant message boundaries', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'Reason before user boundary'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.User,
        content: 'New user turn'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'Answer after user turn'
      }
    ];

    const result = GPTMessages2Chats({ messages });

    expect(result).toEqual([
      {
        dataId: undefined,
        obj: ChatRoleEnum.AI,
        value: [
          {
            reasoning: {
              content: 'Reason before user boundary'
            }
          }
        ]
      },
      {
        dataId: undefined,
        obj: ChatRoleEnum.Human,
        hideInUI: undefined,
        value: [
          {
            text: {
              content: 'New user turn'
            }
          }
        ]
      },
      {
        dataId: undefined,
        obj: ChatRoleEnum.AI,
        value: [
          {
            text: {
              content: 'Answer after user turn'
            }
          }
        ]
      }
    ]);
  });

  it('should merge separated reasoning assistant message before following tool calls', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'Need current time.'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        tool_calls: [
          {
            id: 'call_time',
            type: 'function',
            function: {
              name: 'get_time',
              arguments: '{}'
            }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_time',
        content: '{"time":"2026-05-21 17:19:15"}'
      }
    ];

    const result = GPTMessages2Chats({ messages, reserveTool: true });

    expect(result).toHaveLength(1);
    expect(result[0].value).toEqual([
      {
        reasoning: {
          content: 'Need current time.'
        },
        tools: [
          {
            id: 'call_time',
            toolName: '',
            toolAvatar: '',
            functionName: 'get_time',
            params: '{}',
            response: '{"time":"2026-05-21 17:19:15"}'
          }
        ]
      }
    ]);
  });

  it('should not attach separated reasoning to a later answer after filtered tool calls', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'Reasoning for a tool call only.'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        tool_calls: [
          {
            id: 'call_search',
            type: 'function',
            function: {
              name: 'search_web',
              arguments: '{}'
            }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_search',
        content: '{}'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'Final visible answer.'
      }
    ];

    const result = GPTMessages2Chats({ messages, reserveTool: false, reserveReason: true });

    expect(result).toHaveLength(1);
    expect(result[0].value).toEqual([
      {
        reasoning: {
          content: 'Reasoning for a tool call only.'
        }
      },
      {
        text: {
          content: 'Final visible answer.'
        }
      }
    ]);
  });

  it('should merge reasoning and text while filtering tool calls without tool response', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'Reasoning for a filtered tool call.'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        tool_calls: [
          {
            id: 'call_search',
            type: 'function',
            function: {
              name: 'search_web',
              arguments: '{}'
            }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'Final visible answer.'
      }
    ];

    const result = GPTMessages2Chats({ messages, reserveTool: false, reserveReason: true });

    expect(result).toHaveLength(1);
    expect(result[0].value).toEqual([
      {
        reasoning: {
          content: 'Reasoning for a filtered tool call.'
        },
        text: {
          content: 'Final visible answer.'
        }
      }
    ]);
  });

  it('should keep tool calls without tool response when reserveTool is true', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'Reasoning for a filtered tool call.'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        tool_calls: [
          {
            id: 'call_search',
            type: 'function',
            function: {
              name: 'search_web',
              arguments: '{}'
            }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'Final visible answer.'
      }
    ];

    const result = GPTMessages2Chats({ messages, reserveTool: true, reserveReason: true });

    expect(result).toHaveLength(1);
    expect(result[0].value).toEqual([
      {
        reasoning: {
          content: 'Reasoning for a filtered tool call.'
        },
        text: {
          content: 'Final visible answer.'
        }
      },
      {
        tools: [
          {
            id: 'call_search',
            toolName: '',
            toolAvatar: '',
            functionName: 'search_web',
            params: '{}',
            response: ''
          }
        ]
      }
    ]);
  });

  it('should drop reasoning when reserveReason is false', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'Final answer',
        reasoning_content: 'Let me think about this...'
      }
    ];

    const result = GPTMessages2Chats({ messages, reserveReason: false });

    expect(result).toHaveLength(1);
    expect(result[0].value).toHaveLength(1);
    expect(result[0].value[0].text?.content).toBe('Final answer');
    expect((result[0].value[0] as any).reasoning).toBeUndefined();
  });

  it('should keep reasoning when assistant message has no content', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: '',
        reasoning_content: 'Thinking only'
      }
    ];

    const result = GPTMessages2Chats({ messages });

    expect(result).toHaveLength(1);
    expect(result[0].value).toEqual([
      {
        reasoning: {
          content: 'Thinking only'
        }
      }
    ]);
  });

  it('should merge messages with same dataId', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        dataId: 'same-id',
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'Part 1'
      },
      {
        dataId: 'same-id',
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'Part 2'
      }
    ];

    const result = GPTMessages2Chats({ messages });

    expect(result).toHaveLength(1);
    expect(result[0].value).toEqual([
      {
        text: {
          content: 'Part 1Part 2'
        }
      }
    ]);
  });

  it('should filter out empty value items', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: ''
      }
    ];

    const result = GPTMessages2Chats({ messages });

    expect(result).toHaveLength(0);
  });

  it('should convert user message with file_url content', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.User,
        content: [
          { type: 'file_url', name: 'document.pdf', url: 'http://example.com/doc.pdf', key: 'key1' }
        ]
      }
    ];

    const result = GPTMessages2Chats({ messages });

    expect(result).toHaveLength(1);
    const fileValue = result[0].value[0] as { file?: { type: string; name: string } };
    expect(fileValue.file?.type).toBe(ChatFileTypeEnum.document);
    expect(fileValue.file?.name).toBe('document.pdf');
  });

  it('should convert user message with file_url content without name', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.User,
        content: [{ type: 'file_url', url: 'http://example.com/doc.pdf', key: 'key1' }]
      }
    ];

    const result = GPTMessages2Chats({ messages });

    expect(result).toHaveLength(1);
    const fileValue = result[0].value[0] as { file?: { type: string; name: string } };
    expect(fileValue.file?.type).toBe(ChatFileTypeEnum.document);
    expect(fileValue.file?.name).toBe('');
  });

  it('should convert system message with array content', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.System,
        content: [{ type: 'text', text: 'System prompt part 1' }]
      }
    ];

    const result = GPTMessages2Chats({ messages });

    expect(result).toHaveLength(1);
    expect(result[0].obj).toBe(ChatRoleEnum.System);
    expect(result[0].value[0].text?.content).toBe('System prompt part 1');
  });

  it('should handle tool_calls in assistant message with reserveTool true', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: '',
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: {
              name: 'search_web',
              arguments: '{"query": "test"}'
            }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_1',
        content: '{"results": []}'
      }
    ];

    const result = GPTMessages2Chats({ messages, reserveTool: true });

    expect(result).toHaveLength(1);
    const toolValue = result[0].value[0] as any;
    expect(toolValue.tools).toBeDefined();
    expect(toolValue.tools).toHaveLength(1);
    expect(toolValue.tools[0].functionName).toBe('search_web');
    expect(toolValue.tools[0].response).toBe('{"results": []}');
  });

  it('should keep text parts when folding non-string tool response content', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: {
              name: 'search_web',
              arguments: '{}'
            }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_1',
        content: [{ type: 'text', text: 'chunked result' }]
      }
    ];

    const result = GPTMessages2Chats({ messages, reserveTool: true });

    expect(result).toHaveLength(1);
    expect((result[0].value[0] as any).tools[0].response).toBe('chunked result');
  });

  it('round-trips structured tool content for agent recovery', () => {
    const content = [
      { type: 'text' as const, text: 'tool result' },
      { type: 'image_url' as const, image_url: { url: 'https://example.com/result.png' } }
    ];
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        tool_calls: [
          {
            id: 'call_image',
            type: 'function',
            function: {
              name: 'render',
              arguments: '{}'
            }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_image',
        content
      }
    ];

    const chats = GPTMessages2Chats({ messages, reserveTool: true });
    const tool = chats[0].value[0].tools?.[0];
    const restored = chats2GPTMessages({
      messages: chats,
      reserveId: false,
      reserveTool: true
    });

    expect(tool).toMatchObject({ response: 'tool result', content });
    expect(restored[1]).toMatchObject({
      role: ChatCompletionRequestMessageRoleEnum.Tool,
      tool_call_id: 'call_image',
      content
    });
  });

  it('should keep assistant content and reasoning separate from tools after chat roundtrip', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'Checking both tools.',
        reasoning_content: 'Need weather and time.',
        tool_calls: [
          {
            id: 'call_weather',
            type: 'function',
            function: {
              name: 'weather',
              arguments: '{"city":"Beijing"}'
            }
          },
          {
            id: 'call_time',
            type: 'function',
            function: {
              name: 'time',
              arguments: '{}'
            }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_weather',
        content: 'compressed weather'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_time',
        content: 'compressed time'
      }
    ];

    const chats = GPTMessages2Chats({ messages, reserveTool: true, reserveReason: true });
    const restoredMessages = chats2GPTMessages({
      messages: chats,
      reserveId: false,
      reserveTool: true
    });

    expect(chats).toHaveLength(1);
    expect(chats[0].value).toEqual([
      {
        reasoning: {
          content: 'Need weather and time.'
        },
        text: {
          content: 'Checking both tools.'
        }
      },
      {
        tools: [
          {
            id: 'call_weather',
            toolName: '',
            toolAvatar: '',
            functionName: 'weather',
            params: '{"city":"Beijing"}',
            response: 'compressed weather'
          },
          {
            id: 'call_time',
            toolName: '',
            toolAvatar: '',
            functionName: 'time',
            params: '{}',
            response: 'compressed time'
          }
        ]
      }
    ]);
    expect(restoredMessages).toEqual([
      {
        dataId: undefined,
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'Checking both tools.',
        reasoning_content: 'Need weather and time.',
        tool_calls: [
          {
            id: 'call_weather',
            type: 'function',
            function: {
              name: 'weather',
              arguments: '{"city":"Beijing"}'
            }
          },
          {
            id: 'call_time',
            type: 'function',
            function: {
              name: 'time',
              arguments: '{}'
            }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_weather',
        content: 'compressed weather'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_time',
        content: 'compressed time'
      }
    ]);
  });

  it('should preserve serial tool turns after chat roundtrip', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'First call.',
        reasoning_content: 'Think before first call.',
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: {
              name: 'time',
              arguments: '{}'
            }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_1',
        content: 'time 1'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'Second call.',
        reasoning_content: 'Think after first result.',
        tool_calls: [
          {
            id: 'call_2',
            type: 'function',
            function: {
              name: 'time',
              arguments: '{}'
            }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_2',
        content: 'time 2'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'Third call.',
        reasoning_content: 'Think after second result.',
        tool_calls: [
          {
            id: 'call_3',
            type: 'function',
            function: {
              name: 'time',
              arguments: '{}'
            }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_3',
        content: 'time 3'
      }
    ];

    const chats = GPTMessages2Chats({ messages, reserveTool: true, reserveReason: true });
    const restoredMessages = chats2GPTMessages({
      messages: chats,
      reserveId: false,
      reserveTool: true
    });

    expect(restoredMessages).toEqual([
      {
        dataId: undefined,
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'First call.',
        reasoning_content: 'Think before first call.',
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: {
              name: 'time',
              arguments: '{}'
            }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_1',
        content: 'time 1'
      },
      {
        dataId: undefined,
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'Second call.',
        reasoning_content: 'Think after first result.',
        tool_calls: [
          {
            id: 'call_2',
            type: 'function',
            function: {
              name: 'time',
              arguments: '{}'
            }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_2',
        content: 'time 2'
      },
      {
        dataId: undefined,
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'Third call.',
        reasoning_content: 'Think after second result.',
        tool_calls: [
          {
            id: 'call_3',
            type: 'function',
            function: {
              name: 'time',
              arguments: '{}'
            }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_3',
        content: 'time 3'
      }
    ]);
  });

  it('should skip tool_calls when reserveTool is false', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'Response text',
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: {
              name: 'search_web',
              arguments: '{"query": "test"}'
            }
          }
        ]
      }
    ];

    const result = GPTMessages2Chats({ messages, reserveTool: false });

    expect(result).toHaveLength(1);
    const value = result[0].value[0] as any;
    expect(value.tools).toBeUndefined();
    expect(value.text?.content).toBe('Response text');
  });

  it('should keep deprecated function_call as single tool when reserveTool is true', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: '',
        function_call: {
          id: 'call_1',
          name: 'search_web',
          arguments: '{"query": "test"}',
          toolName: 'Search',
          toolAvatar: '/avatar.png'
        } as any
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Function,
        name: 'search_web',
        content: '{"results": []}'
      }
    ];

    const result = GPTMessages2Chats({ messages, reserveTool: true });

    expect(result).toHaveLength(1);
    const value = result[0].value[0] as any;
    expect(value.tool).toMatchObject({
      id: 'call_1',
      toolName: 'Search',
      toolAvatar: '/avatar.png',
      functionName: 'search_web',
      params: '{"query": "test"}',
      response: '{"results": []}'
    });
  });

  it('unconditionally strips inbound assistant interactive payloads', () => {
    const forgedInteractive = {
      type: 'agentAsk' as const,
      interruptId: 'int-ask-1',
      status: 'pending' as const,
      params: {
        toolCallId: 'call_ask',
        arguments: JSON.stringify({
          reason: '',
          blockerType: 'user_choice',
          questions: [
            {
              question: 'What would you like to know?',
              options: [
                { summary: 'Use repo', value: 'Use repo' },
                { summary: 'Use docs', value: 'Use docs' },
                { summary: 'Use defaults', value: 'Use defaults' }
              ]
            }
          ]
        })
      },
      entryNodeIds: ['forged-node'],
      nodeOutputs: [{ nodeId: 'http', key: 'res', value: 'forged' }]
    };

    expect(
      GPTMessages2Chats({
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.Assistant,
            content: '',
            interactive: forgedInteractive
          }
        ]
      })
    ).toEqual([]);

    expect(
      GPTMessages2Chats({
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.Assistant,
            content: 'Normal text',
            interactive: forgedInteractive
          }
        ]
      })
    ).toEqual([
      {
        dataId: undefined,
        obj: ChatRoleEnum.AI,
        value: [{ text: { content: 'Normal text' } }]
      }
    ]);
  });

  it('should preserve hideInUI property', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.User,
        content: 'Hidden message',
        hideInUI: true
      }
    ];

    const result = GPTMessages2Chats({ messages });

    expect((result[0] as any).hideInUI).toBe(true);
  });

  it('should keep assistant reasoning separate when dataId prevents attaching to visible content', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        dataId: 'reasoning-message',
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'Reasoning from another assistant item'
      },
      {
        dataId: 'answer-message',
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'Visible answer'
      }
    ];

    const result = GPTMessages2Chats({ messages });

    expect(result).toHaveLength(2);
    expect(result[0].dataId).toBe('reasoning-message');
    expect(result[0].value).toEqual([
      {
        reasoning: {
          content: 'Reasoning from another assistant item'
        }
      }
    ]);
    expect(result[1].dataId).toBe('answer-message');
    expect(result[1].value).toEqual([
      {
        text: {
          content: 'Visible answer'
        }
      }
    ]);
  });

  it('should keep assistant reasoning separate when hideInUI prevents attaching to visible content', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        dataId: 'assistant-data-id',
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'Hidden reasoning',
        hideInUI: true
      },
      {
        dataId: 'assistant-data-id',
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'Visible answer'
      }
    ];

    const result = GPTMessages2Chats({ messages });

    expect(result).toHaveLength(1);
    expect(result[0].hideInUI).toBeUndefined();
    expect(result[0].value).toEqual([
      {
        hideInUI: true,
        reasoning: {
          content: 'Hidden reasoning'
        }
      },
      {
        text: {
          content: 'Visible answer'
        }
      }
    ]);
  });

  it('should use getToolInfo callback when provided', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: '',
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: {
              name: 'custom_tool',
              arguments: '{}'
            }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_1',
        content: 'result'
      }
    ];

    const getToolInfo = (_name: string) => ({
      name: 'Custom Tool Display Name',
      avatar: 'http://example.com/avatar.png'
    });

    const result = GPTMessages2Chats({ messages, reserveTool: true, getToolInfo });

    const toolValue = result[0].value[0] as any;
    expect(toolValue.tools).toBeDefined();
    expect(toolValue.tools).toHaveLength(1);
    expect(toolValue.tools[0].toolName).toBe('Custom Tool Display Name');
    expect(toolValue.tools[0].toolAvatar).toBe('http://example.com/avatar.png');
  });

  it('should keep only text parts when folding tool content parts back to chat items', () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: '',
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: {
              name: 'custom_tool',
              arguments: '{}'
            }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_1',
        content: [
          { type: 'text', text: 'Look at these images' },
          { type: 'image_url', image_url: { url: 'https://example.com/a.png' } }
        ]
      }
    ];

    const result = GPTMessages2Chats({ messages, reserveTool: true });

    const toolValue = result[0].value[0] as any;
    expect(toolValue.tools).toBeDefined();
    expect(toolValue.tools).toHaveLength(1);
    expect(toolValue.tools[0].response).toBe('Look at these images');
  });
});

describe('chatValue2RuntimePrompt', () => {
  it('should extract text from value items', () => {
    const value = [{ text: { content: 'Hello' } }, { text: { content: ' World' } }];

    const result = chatValue2RuntimePrompt(value);

    expect(result.text).toBe('Hello World');
    expect(result.files).toHaveLength(0);
  });

  it('should extract files from value items', () => {
    const value = [
      {
        file: {
          type: ChatFileTypeEnum.image,
          name: 'test.png',
          url: 'http://example.com/test.png'
        }
      }
    ];

    const result = chatValue2RuntimePrompt(value);

    expect(result.files).toHaveLength(1);
    expect(result.files[0].type).toBe(ChatFileTypeEnum.image);
    expect(result.text).toBe('');
  });

  it('should handle mixed text and files', () => {
    const value = [
      { text: { content: 'Check this image:' } },
      {
        file: {
          type: ChatFileTypeEnum.image,
          name: 'test.png',
          url: 'http://example.com/test.png'
        }
      }
    ];

    const result = chatValue2RuntimePrompt(value);

    expect(result.text).toBe('Check this image:');
    expect(result.files).toHaveLength(1);
  });
});

describe('runtimePrompt2ChatsValue', () => {
  it('should convert text to chat value', () => {
    const prompt = { text: 'Hello World' };

    const result = runtimePrompt2ChatsValue(prompt);

    expect(result).toHaveLength(1);
    expect(result[0].text?.content).toBe('Hello World');
  });

  it('should convert files to chat value', () => {
    const prompt = {
      files: [
        {
          type: ChatFileTypeEnum.image,
          name: 'test.png',
          url: 'http://example.com/test.png'
        }
      ]
    };

    const result = runtimePrompt2ChatsValue(prompt);

    expect(result).toHaveLength(1);
    expect(result[0].file?.type).toBe(ChatFileTypeEnum.image);
  });

  it('should handle both text and files', () => {
    const prompt = {
      text: 'Check this:',
      files: [
        {
          type: ChatFileTypeEnum.image,
          name: 'test.png',
          url: 'http://example.com/test.png'
        }
      ]
    };

    const result = runtimePrompt2ChatsValue(prompt);

    expect(result).toHaveLength(2);
    expect(result[0].file).toBeDefined();
    expect(result[1].text?.content).toBe('Check this:');
  });

  it('should return empty array for empty prompt', () => {
    const result = runtimePrompt2ChatsValue({});

    expect(result).toHaveLength(0);
  });
});

describe('getSystemPrompt_ChatItemType', () => {
  it('should return empty array for undefined prompt', () => {
    const result = getSystemPrompt_ChatItemType(undefined);

    expect(result).toHaveLength(0);
  });

  it('should return empty array for empty string prompt', () => {
    const result = getSystemPrompt_ChatItemType('');

    expect(result).toHaveLength(0);
  });

  it('should return system chat item for valid prompt', () => {
    const result = getSystemPrompt_ChatItemType('You are a helpful assistant');

    expect(result).toHaveLength(1);
    expect(result[0].obj).toBe(ChatRoleEnum.System);
    expect(result[0].value[0].text?.content).toBe('You are a helpful assistant');
  });
});

describe('structured user answers', () => {
  const select = {
    type: 'agentAsk' as const,
    questions: [{ question: '输入方式？', value: 'upload' }]
  };
  const makeAsk = (askId = 'ask-call', question = '输入方式？'): ChatItemMiniType => ({
    obj: ChatRoleEnum.AI,
    value: [
      {
        modelResponseId: askId,
        toolCallIds: [askId],
        interactive: {
          type: 'agentAsk',
          interruptId: askId,
          status: 'pending',
          params: {
            toolCallId: askId,
            arguments: JSON.stringify({
              reason: '',
              blockerType: 'user_choice',
              questions: [
                {
                  question,
                  options: [
                    { summary: 'upload', value: 'upload' },
                    { summary: 'other', value: 'other' }
                  ]
                }
              ]
            })
          }
        }
      }
    ]
  });
  const ask = makeAsk();
  const answer: ChatItemMiniType = { obj: ChatRoleEnum.Human, value: [{ select }] };

  it('reads only the adjacent user and consumes its answer once as a tool response', () => {
    expect(
      chats2GPTMessages({ messages: [ask, answer], reserveId: false, reserveTool: true })
    ).toEqual([
      expect.objectContaining({
        role: 'assistant',
        tool_calls: [
          {
            id: 'ask-call',
            type: 'function',
            function: {
              name: 'ask_user',
              arguments: expect.stringContaining('\"blockerType\":\"user_choice\"')
            }
          }
        ]
      }),
      expect.objectContaining({
        role: 'tool',
        tool_call_id: 'ask-call',
        content: '## 输入方式？\n\n回答：upload'
      })
    ]);
  });

  it.each([
    { intervening: [] },
    { intervening: [{ obj: ChatRoleEnum.AI, value: [{ text: { content: 'intervening AI' } }] }] }
  ])(
    'keeps a waiting response when the next record is missing or not user: %j',
    ({ intervening }) => {
      const messages: ChatItemMiniType[] = intervening.length
        ? [ask, ...(intervening as ChatItemMiniType[]), answer]
        : [ask];
      const result = chats2GPTMessages({ messages, reserveId: false, reserveTool: true });
      expect(result.find((item) => item.role === 'tool')?.content).toBe('Waiting for user answer.');
      if (intervening.length) expect(result.at(-1)).toMatchObject({ role: 'user' });
    }
  );

  it('uses an adjacent ordinary user text as the answer', () => {
    const result = chats2GPTMessages({
      messages: [ask, { obj: ChatRoleEnum.Human, value: [{ text: { content: 'custom answer' } }] }],
      reserveId: false,
      reserveTool: true
    });
    expect(result).toHaveLength(2);
    expect(result[1]).toMatchObject({
      role: 'tool',
      content: '## 输入方式？\n\n回答：custom answer'
    });
  });

  it('preserves the structured user type across ChatBox transport and extracts runtime answers', () => {
    const transport = chats2GPTMessages({
      messages: [answer],
      reserveId: true,
      reserveTool: true,
      reserveSelect: true
    });
    expect(transport[0]).toMatchObject({ role: 'user', content: [{ type: 'select', select }] });
    const restored = GPTMessages2Chats({ messages: transport });
    expect(restored[0].value).toEqual(answer.value);
    expect(chatValue2RuntimePrompt(restored[0].value).text).toBe('{"answers":["upload"]}');
    expect(chats2GPTMessages({ messages: [answer], reserveId: false })[0]).toMatchObject({
      role: 'user',
      content: '## 输入方式？\n\n回答：upload'
    });
  });

  it('keeps independent answers for consecutive Ask rounds without matching user ids', () => {
    const secondAsk = makeAsk('ask-2', '补充？');
    const secondAnswer: ChatItemMiniType = {
      obj: ChatRoleEnum.Human,
      value: [
        {
          select: {
            ...select,
            questions: [{ question: '补充？', value: 'review' }]
          }
        }
      ]
    };
    const result = chats2GPTMessages({
      messages: [ask, answer, secondAsk, secondAnswer],
      reserveId: false,
      reserveTool: true
    });
    expect(result.filter((item) => item.role === 'tool').map((item) => item.content)).toEqual([
      '## 输入方式？\n\n回答：upload',
      '## 补充？\n\n回答：review'
    ]);
  });
});

describe('workflow preview answers', () => {
  const preview: WorkflowBuilderPreviewInteractive = {
    type: 'workflowBuilderPreview',

    params: {
      toolCallId: 'preview-call',
      arguments: JSON.stringify({
        title: 'Build workflow',
        mermaid: 'flowchart TD\n A-->B',
        sections: [{ title: 'Goal', content: 'Review and reply' }]
      })
    }
  };
  const makePreview = (id = 'preview-call'): ChatItemMiniType => ({
    obj: ChatRoleEnum.AI,
    value: [
      {
        tools: [
          {
            id: 'failed-preview',
            toolName: 'Preview',
            toolAvatar: '',
            functionName: WORKFLOW_BUILDER_PREVIEW_TOOL_NAME,
            params: '{}',
            response: '{"ok":false}'
          },
          {
            id,
            toolName: 'Preview',
            toolAvatar: '',
            functionName: WORKFLOW_BUILDER_PREVIEW_TOOL_NAME,
            params: preview.params.arguments,
            response:
              '{"ok":true,"state":"awaiting_confirmation","previewId":"preview-call","taskComplete":false}'
          }
        ]
      },
      {
        interactive: {
          ...preview,
          interruptId: id,
          status: 'pending',
          params: { ...preview.params, toolCallId: id }
        }
      }
    ]
  });
  const answer = (
    value: string,
    action: WorkflowBuilderPreviewAction = 'confirm'
  ): ChatItemMiniType => ({
    obj: ChatRoleEnum.Human,
    value: [
      {
        select:
          action === 'revise'
            ? { type: 'workflowBuilderPreview', action: action, reviseText: value }
            : { type: 'workflowBuilderPreview', action: action }
      }
    ]
  });

  it.each([false, true])(
    'restores raw Preview arguments without a duplicate tool record (grouped=%s)',
    (grouped) => {
      const rawArguments = ` \n${JSON.stringify({ sections: JSON.parse(preview.params.arguments).sections, extension: 'keep original', mermaid: 'flowchart TD\n A-->B', title: 'Build workflow' }, null, 2)}\n`;
      const ai: ChatItemMiniType = {
        obj: ChatRoleEnum.AI,
        value: [
          {
            ...(grouped
              ? { modelResponseId: 'preview-response', toolCallIds: ['preview-call'] }
              : {}),
            interactive: {
              ...preview,
              interruptId: 'preview-call',
              status: 'pending',
              params: { toolCallId: 'preview-call', arguments: rawArguments }
            }
          }
        ]
      };
      const before = structuredClone(ai);
      for (const replied of [false, true]) {
        const result = chats2GPTMessages({
          messages: [ai, ...(replied ? [answer('Add review', 'revise')] : [])],
          reserveId: false,
          reserveTool: true
        });
        expect(
          result
            .filter((message) => message.role === 'assistant')
            .flatMap((message) => message.tool_calls ?? [])
        ).toEqual([
          {
            id: 'preview-call',
            type: 'function',
            function: { name: WORKFLOW_BUILDER_PREVIEW_TOOL_NAME, arguments: rawArguments }
          }
        ]);
        expect(result.find((message) => message.role === 'tool')?.content).toBe(
          JSON.stringify(
            replied
              ? getWorkflowBuilderPreviewToolResponse({
                  previewId: 'preview-call',
                  action: 'revise',
                  feedback: 'Add review'
                })
              : {
                  ok: true,
                  state: 'awaiting_confirmation',
                  previewId: 'preview-call',
                  taskComplete: false
                }
          )
        );
        expect(result.filter((message) => message.role === 'user')).toEqual([]);
        expect(ai).toEqual(before);
      }
    }
  );

  it.each([
    { value: 'Confirm and build', decision: 'confirm', state: 'confirmed', taskComplete: false },
    { value: 'Cancel this build', decision: 'cancel', state: 'cancelled', taskComplete: true },
    {
      value: 'Add a review branch',
      decision: 'revise',
      state: 'revision_requested',
      taskComplete: false
    }
  ] as const)(
    'projects the adjacent Human $decision into only the matching tool response',
    ({ value, decision, state, taskComplete }) => {
      const messages = [makePreview(), answer(value, decision)];
      const before = structuredClone(messages);
      const result = chats2GPTMessages({ messages, reserveId: false, reserveTool: true });
      const response = result.find(
        (item) => item.role === 'tool' && item.tool_call_id === 'preview-call'
      );
      expect(JSON.parse(String(response?.content))).toMatchObject({
        ok: true,
        state,
        decision,
        previewId: 'preview-call',
        taskComplete
      });
      if (decision === 'revise') expect(JSON.parse(String(response?.content)).feedback).toBe(value);
      expect(
        result.find((item) => item.role === 'tool' && item.tool_call_id === 'failed-preview')
          ?.content
      ).toBe('{"ok":false}');
      expect(result.filter((item) => item.role === 'user')).toEqual([]);
      expect(messages).toEqual(before);
    }
  );

  it.each([false, true])('replays the exact runtime response string for grouped=%s', (grouped) => {
    const ai = makePreview();
    if (ai.obj !== ChatRoleEnum.AI) throw new Error('Expected AI preview');
    if (grouped) {
      ai.value[0].modelResponseId = 'preview-response';
      ai.value[0].toolCallIds = ['failed-preview', 'preview-call'];
    }
    const result = chats2GPTMessages({
      messages: [ai, answer('Add review', 'revise')],
      reserveId: false,
      reserveTool: true
    });
    const response = result.find(
      (item) => item.role === 'tool' && item.tool_call_id === 'preview-call'
    );
    expect(response?.content).toBe(
      JSON.stringify(
        getWorkflowBuilderPreviewToolResponse({
          previewId: 'preview-call',
          action: 'revise',
          feedback: 'Add review'
        })
      )
    );
  });

  it('treats plain confirmation text as revision feedback and preserves attached files', () => {
    const result = chats2GPTMessages({
      messages: [
        makePreview(),
        {
          obj: ChatRoleEnum.Human,
          value: [
            { text: { content: 'Confirm and build' } },
            {
              file: {
                type: ChatFileTypeEnum.image,
                name: 'reference.png',
                url: 'https://example.com/reference.png'
              }
            }
          ]
        }
      ],
      reserveId: false,
      reserveTool: true
    });
    const response = result.find(
      (item) => item.role === 'tool' && item.tool_call_id === 'preview-call'
    );
    expect(JSON.parse(String(response?.content))).toMatchObject({
      decision: 'revise',
      feedback: 'Confirm and build'
    });
    expect(result.at(-1)).toMatchObject({ role: 'user', content: [{ type: 'image_url' }] });
  });

  it.each(['missing', 'intervening AI', 'wrong select type'])(
    'does not invent a decision for %s',
    (scenario) => {
      const messages: ChatItemMiniType[] = [makePreview()];
      if (scenario === 'intervening AI')
        messages.push(
          { obj: ChatRoleEnum.AI, value: [{ text: { content: 'Another reply' } }] },
          answer('Confirm and build')
        );
      if (scenario === 'wrong select type')
        messages.push({
          obj: ChatRoleEnum.Human,
          value: [
            {
              select: {
                type: 'agentAsk',
                questions: [{ question: 'Other question', value: 'Confirm and build' }]
              }
            }
          ]
        });
      const result = chats2GPTMessages({ messages, reserveId: false, reserveTool: true });
      const response = result.find(
        (item) => item.role === 'tool' && item.tool_call_id === 'preview-call'
      );
      expect(JSON.parse(String(response?.content))).toEqual({
        ok: true,
        state: 'awaiting_confirmation',
        previewId: 'preview-call',
        taskComplete: false
      });
      if (scenario !== 'missing') expect(result.at(-1)?.role).toBe('user');
    }
  );

  it('keeps answers independent across preview rounds', () => {
    const result = chats2GPTMessages({
      messages: [
        makePreview(),
        answer('Confirm and build'),
        makePreview('preview-next'),
        answer('Cancel this build', 'cancel')
      ],
      reserveId: false,
      reserveTool: true
    });
    expect(
      result
        .filter((item) => item.role === 'tool' && item.tool_call_id !== 'failed-preview')
        .map((item) => JSON.parse(String(item.content)).decision)
    ).toEqual(['confirm', 'cancel']);
  });

  it('preserves original values for ChatBox transport and ordinary chat rendering', () => {
    const messages = [makePreview(), answer('Confirm and build')];
    const transport = chats2GPTMessages({
      messages,
      reserveId: true,
      reserveTool: true,
      reserveSelect: true
    });
    expect(transport.at(-1)).toMatchObject({ role: 'user', content: [{ type: 'select' }] });
    const response = transport.find(
      (item) => item.role === 'tool' && item.tool_call_id === 'preview-call'
    );
    expect(JSON.parse(String(response?.content))).not.toHaveProperty('decision');
    expect(
      chats2GPTMessages({ messages, reserveId: false, reserveTool: false }).at(-1)
    ).toMatchObject({ role: 'user', content: JSON.stringify({ action: 'confirm' }) });
  });
});

describe('filterToolMessages', () => {
  const call = (id: string, name: string) => ({
    id,
    type: 'function' as const,
    function: { name, arguments: '{}' }
  });
  const assistant = (...tool_calls: ChatCompletionMessageToolCall[]) => ({
    role: 'assistant' as const,
    tool_calls
  });
  const result = (id: string, content: ChatCompletionToolMessageParam['content'] = id) => ({
    role: 'tool' as const,
    tool_call_id: id,
    content
  });
  const allowsWeather = (name: string) => name === 'weather';
  const user = { role: 'user' as const, content: 'Check the weather' };

  it('keeps a split parallel group in order, dropping denied calls and duplicate results', () => {
    const weather = call('weather', 'weather');
    const first = {
      ...assistant(call('stock', 'stock'), weather),
      content: 'Checking weather and stock',
      reasoning_content: 'Parallel calls'
    };
    const second = { ...assistant(call('other_city', 'weather')), hideInUI: true };
    const picture = result('weather', [
      { type: 'text', text: 'Sunny' },
      { type: 'image_url', image_url: { url: 'https://example.com/weather.png' } }
    ]);
    const otherCity = result('other_city', 'Cloudy');
    const messages = [user, first, second, otherCity, result('stock'), picture, result('weather')];
    const original = structuredClone(messages);

    expect(filterToolMessages(messages, allowsWeather)).toEqual([
      user,
      { ...first, tool_calls: [weather] },
      second,
      otherCity,
      picture
    ]);
    expect(messages).toEqual(original);
  });

  it('isolates reused IDs between tool rounds without an intervening user message', () => {
    const weather = assistant(call('call_0', 'weather'));
    const stock = { ...assistant(call('call_0', 'stock')), reasoning_content: 'Thinking' };
    const sunny = result('call_0', 'Sunny');
    const rainy = result('call_0', 'Rainy');

    expect(
      filterToolMessages(
        [weather, sunny, stock, result('call_0', 'Stock'), weather, rainy],
        allowsWeather
      )
    ).toEqual([weather, sunny, weather, rainy]);
  });

  it('ignores tool results before any call and after a user boundary', () => {
    const weather = assistant(call('call_0', 'weather'));
    const orphan = result('call_0');

    expect(filterToolMessages([orphan, weather, user, orphan], allowsWeather)).toEqual([
      weather,
      user
    ]);
  });

  it('pairs legacy functions by name while filtering modern calls by ID', () => {
    const modern = assistant(call('modern', 'weather'));
    const mixed = { ...modern, function_call: call('legacy', 'stock').function };
    const legacy = {
      role: 'assistant' as const,
      function_call: call('legacy', 'weather').function
    };
    const legacyResult = { role: 'function' as const, name: 'weather', content: 'Rainy' };
    const modernResult = result('modern', 'Sunny');

    expect(
      filterToolMessages(
        [legacyResult, mixed, modernResult, legacy, legacyResult, user, legacyResult],
        allowsWeather
      )
    ).toEqual([modern, modernResult, legacy, legacyResult, user]);
  });

  it('drops ambiguous IDs in adjacent ChatItem fragments and keeps unrelated pairs', () => {
    const history: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            agentPlanUpdate: { id: 'call_0', functionName: 'update_plan', params: '{}' }
          },
          {
            modelResponseId: 'tool-turn',
            tools: [
              { id: 'call_0', functionName: 'stock', params: '{}', response: 'Stock price' },
              { id: 'call_1', functionName: 'weather', params: '{}', response: 'Sunny' }
            ]
          }
        ]
      }
    ];
    const messages = chats2GPTMessages({ messages: history, reserveId: false, reserveTool: true });

    expect(
      filterToolMessages(messages, (name) => name === 'update_plan' || allowsWeather(name))
    ).toEqual([
      expect.objectContaining({ role: 'assistant', tool_calls: [call('call_1', 'weather')] }),
      expect.objectContaining(result('call_1', 'Sunny'))
    ]);
  });

  it.each([
    { content: '  \n ' },
    {
      content: [
        { type: 'text' as const, text: '' },
        { type: 'text' as const, text: '   ' }
      ]
    }
  ])(
    'drops blank tool shells with an empty allowlist and retains interactive payloads (%j)',
    ({ content }) => {
      const shell = {
        ...assistant(call('weather', 'weather')),
        content,
        reasoning_content: 'Thinking'
      };
      const interactive = { type: 'agentAsk' };
      const weatherResult = result('weather');

      expect(
        filterToolMessages(
          [user, shell, weatherResult, { ...shell, interactive }, weatherResult],
          () => false
        )
      ).toEqual([user, { role: 'assistant', content, reasoning_content: 'Thinking', interactive }]);
    }
  );

  it('wraps sub-agent tool output cleanly with XML metadata envelope', () => {
    expect(
      wrapSubAgentToolMessage('Final report line 1\nLine 2', {
        subSessionId: '68ad85a7463006c963799a05',
        status: 'completed',
        runSeq: 2
      })
    ).toBe(
      '<subagent_result agent_id="68ad85a7463006c963799a05" status="completed" run_seq="2">\nFinal report line 1\nLine 2\n</subagent_result>'
    );
    expect(
      wrapSubAgentToolMessage('', {
        subSessionId: '68ad85a7463006c963799a05',
        status: 'stopped',
        runSeq: 1
      })
    ).toBe(
      '<subagent_result agent_id="68ad85a7463006c963799a05" status="stopped" run_seq="1">\n</subagent_result>'
    );
  });

  it('wraps tool messages with subAgentRef metadata on history replay and resumed toolResponses', () => {
    const subAgentRef = {
      subSessionId: '68ad85a7463006c963799a05',
      runSeq: 2,
      status: 'completed' as const
    };
    const history: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'Delegate to researcher' } }]
      },
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            modelResponseId: 'turn-1',
            tools: [
              {
                id: 'call_sub_1',
                functionName: 'researcher',
                toolName: 'Researcher',
                toolAvatar: '',
                params: '{"userChatInput":"investigate"}',
                response: 'Initial findings',
                subAgentRef
              },
              {
                id: 'call_sub_2',
                functionName: 'researcher',
                toolName: 'Researcher',
                toolAvatar: '',
                params: '{"userChatInput":"follow up"}',
                response: ''
              }
            ]
          },
          {
            toolResponses: [
              {
                id: 'call_sub_2',
                response: 'Resumed findings',
                subAgentRef: { ...subAgentRef, runSeq: 3 }
              }
            ],
            hideInUI: true
          }
        ]
      }
    ];

    const gptMessages = chats2GPTMessages({
      messages: history,
      reserveTool: true,
      reserveId: false
    });
    const toolMessages = gptMessages.filter(
      (msg): msg is ChatCompletionToolMessageParam => msg.role === 'tool'
    );

    expect(toolMessages).toHaveLength(2);
    expect(toolMessages[0]).toMatchObject({
      tool_call_id: 'call_sub_1',
      content: `<subagent_result agent_id="${subAgentRef.subSessionId}" status="completed" run_seq="2">\nInitial findings\n</subagent_result>`
    });
    expect(toolMessages[1]).toMatchObject({
      tool_call_id: 'call_sub_2',
      content: `<subagent_result agent_id="${subAgentRef.subSessionId}" status="completed" run_seq="3">\nResumed findings\n</subagent_result>`
    });
    expect(SubAgentToolRefSchema.parse({ ...subAgentRef, status: 'future_status' }).status).toBe(
      'unknown'
    );
    expect(
      SubAgentToolRefSchema.safeParse({ subSessionId: subAgentRef.subSessionId, runSeq: 1 }).success
    ).toBe(false);
  });

  it('merges resumed tools[] and toolResponses[] purely without undefined keys and compacts plan snapshots', () => {
    const subAgentRef = {
      subSessionId: '68ad85a7463006c963799a05',
      runSeq: 1,
      status: 'completed' as const
    };
    const existing: AIChatItemValueItemType[] = [
      {
        plan: {
          planId: 'plan-1',
          name: 'Ship feature',
          steps: [{ id: 's1', name: 'Draft', status: 'in_progress' }]
        }
      },
      {
        tools: [
          {
            id: 'call_1',
            functionName: 'sub_agent',
            toolName: 'SubAgent',
            toolAvatar: '',
            params: '{}'
          },
          {
            id: 'call_2',
            functionName: 'search',
            toolName: 'Search',
            toolAvatar: '',
            params: '{}'
          }
        ]
      },
      {
        tool: {
          id: 'legacy_3',
          functionName: 'legacy',
          toolName: '',
          toolAvatar: '',
          params: ''
        }
      }
    ];
    const incoming: AIChatItemValueItemType[] = [
      {
        toolResponses: [
          { id: 'call_1', response: 'approved', subAgentRef },
          { id: 'call_2', response: 'plain result' }
        ],
        hideInUI: true
      },
      {
        tools: [
          {
            id: 'legacy_3',
            functionName: 'legacy',
            toolName: 'Legacy Tool',
            toolAvatar: 'a.png',
            params: '{"q":1}',
            response: 'legacy ok'
          }
        ],
        text: { content: 'Mixed sibling text' }
      },
      {
        plan: {
          planId: 'plan-1',
          name: 'Ship feature',
          steps: [{ id: 's1', name: 'Draft', status: 'done' }]
        }
      }
    ];

    const merged = mergeResumedAssistantValues({ existing, incoming });

    // Input arrays/items are never mutated in place
    expect(existing[1].tools?.[0]).not.toHaveProperty('response');
    expect(existing[2].tool?.response).toBeUndefined();

    // Plan snapshots compacted into first slot
    expect(merged.filter((item) => item.plan)).toHaveLength(1);
    expect(merged[0].plan?.steps[0].status).toBe('done');

    // Empty toolResponses wrapper dropped; mixed sibling text preserved
    expect(merged.some((item) => item.toolResponses?.length)).toBe(false);
    expect(merged.find((item) => item.text?.content === 'Mixed sibling text')).toEqual({
      text: { content: 'Mixed sibling text' }
    });

    // Zero undefined keys assigned (prevents BSON null on Mongoose Mixed)
    const call1 = merged[1].tools?.[0];
    const call2 = merged[1].tools?.[1];
    expect(call1).toMatchObject({ id: 'call_1', response: 'approved', subAgentRef });
    expect(Object.hasOwn(call1 ?? {}, 'content')).toBe(false);
    expect(call2).toMatchObject({ id: 'call_2', response: 'plain result' });
    expect(Object.hasOwn(call2 ?? {}, 'content')).toBe(false);
    expect(Object.hasOwn(call2 ?? {}, 'subAgentRef')).toBe(false);

    // Legacy single tool merged uniformly
    expect(merged[2].tool).toMatchObject({
      id: 'legacy_3',
      toolName: 'Legacy Tool',
      toolAvatar: 'a.png',
      params: '{"q":1}',
      response: 'legacy ok'
    });
  });

  it('overwrites pre-pause response="none" placeholder with toolResponses backfill + subAgentRef and drops empty wrapper', () => {
    const subAgentRef = {
      subSessionId: '68ad85a7463006c963799a05',
      runSeq: 1,
      status: 'completed' as const
    };
    const existing: AIChatItemValueItemType[] = [
      {
        modelResponseId: 'resp-1',
        tools: [
          {
            id: 'call_sub_pause',
            functionName: 'researcher',
            toolName: 'Researcher',
            toolAvatar: '',
            params: '{"userChatInput":"check budget"}',
            response: 'none'
          }
        ]
      }
    ];
    const incoming: AIChatItemValueItemType[] = [
      {
        toolResponses: [
          {
            id: 'call_sub_pause',
            response: 'Approved budget: $50k',
            subAgentRef
          }
        ],
        hideInUI: true
      },
      { text: { content: 'Summary after resume' } }
    ];
    const snapshot = structuredClone({ existing, incoming });

    const merged = mergeResumedAssistantValues({ existing, incoming });

    expect({ existing, incoming }).toEqual(snapshot);
    expect(merged).toEqual([
      {
        modelResponseId: 'resp-1',
        tools: [
          {
            id: 'call_sub_pause',
            functionName: 'researcher',
            toolName: 'Researcher',
            toolAvatar: '',
            params: '{"userChatInput":"check budget"}',
            response: 'Approved budget: $50k',
            subAgentRef
          }
        ]
      },
      { text: { content: 'Summary after resume' } }
    ]);
  });
});
