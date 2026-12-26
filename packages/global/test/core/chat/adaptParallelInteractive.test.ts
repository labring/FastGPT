import { describe, expect, it } from 'vitest';
import { chats2GPTMessages, mergeResumedAssistantValues } from '@fastgpt/global/core/chat/adapt';
import { ChatCompletionRequestMessageRoleEnum } from '@fastgpt/global/core/ai/constants';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import type { AIChatItemValueItemType } from '@fastgpt/global/core/chat/type';
import type { InteractiveCardStatus } from '@fastgpt/global/core/workflow/template/system/interactive/type';

const mkAgentAskValue = ({
  suffix,
  status,
  question,
  options
}: {
  suffix: string;
  status: InteractiveCardStatus;
  question: string;
  options: Array<{ value: string; summary: string }>;
}): AIChatItemValueItemType => ({
  modelResponseId: `resp-ask-${suffix}`,
  toolCallIds: [`call_ask_${suffix}`],
  interactive: {
    type: 'agentAsk',
    interruptId: `int-ask-${suffix}`,
    status,
    params: {
      toolCallId: `call_ask_${suffix}`,
      arguments: JSON.stringify({
        reason: `Reason ${suffix}`,
        blockerType: 'user_choice',
        questions: [{ question, options }]
      })
    }
  }
});

const regionOpts = [
  { value: 'cn', summary: 'CN' },
  { value: 'us', summary: 'US' }
];
const tierOpts = [
  { value: 'pro', summary: 'Pro' },
  { value: 'std', summary: 'Standard' }
];

describe('chats2GPTMessages parallel query + submit interactive coexistence', () => {
  it('consumes direct agentAsk reply without duplicating bare user message when a parallel submit card trails in AI values', () => {
    const messages = chats2GPTMessages({
      messages: [
        { obj: ChatRoleEnum.Human, value: [{ text: { content: 'Run parallel flow' } }] },
        {
          obj: ChatRoleEnum.AI,
          value: [
            mkAgentAskValue({
              suffix: '1',
              status: 'submitted',
              question: 'Env?',
              options: [
                { value: 'prod', summary: 'Prod' },
                { value: 'staging', summary: 'Staging' }
              ]
            }),
            {
              interactive: {
                type: 'userInput',
                interruptId: 'int-form-1',
                status: 'pending',
                params: { description: 'Parallel form', inputForm: [] }
              }
            }
          ]
        },
        {
          obj: ChatRoleEnum.Human,
          value: [
            { select: { type: 'agentAsk', questions: [{ question: 'Env?', value: 'prod' }] } }
          ]
        }
      ],
      reserveId: false,
      reserveTool: true
    });

    const userMessages = messages.filter(
      (msg) => msg.role === ChatCompletionRequestMessageRoleEnum.User
    );
    const toolMessages = messages.filter(
      (msg) => msg.role === ChatCompletionRequestMessageRoleEnum.Tool
    );
    expect(userMessages).toHaveLength(1);
    expect(toolMessages).toHaveLength(1);
    expect(toolMessages[0]).toMatchObject({ tool_call_id: 'call_ask_1' });
  });

  it('keeps later direct agentAsk superseding an earlier workflowBuilderPreview in the same AI message', () => {
    const messages = chats2GPTMessages({
      messages: [
        { obj: ChatRoleEnum.Human, value: [{ text: { content: 'Build workflow' } }] },
        {
          obj: ChatRoleEnum.AI,
          value: [
            {
              modelResponseId: 'resp-preview-1',
              toolCallIds: ['call_preview_1'],
              interactive: {
                type: 'workflowBuilderPreview',
                interruptId: 'int-preview-1',
                status: 'pending',
                params: {
                  toolCallId: 'call_preview_1',
                  arguments: JSON.stringify({
                    title: 'Plan',
                    mermaid: 'flowchart TD; A-->B',
                    sections: [{ title: 'Goal', content: 'Build' }]
                  })
                }
              }
            },
            mkAgentAskValue({
              suffix: '2',
              status: 'submitted',
              question: 'Mode?',
              options: [
                { value: 'fast', summary: 'Fast' },
                { value: 'safe', summary: 'Safe' }
              ]
            })
          ]
        },
        {
          obj: ChatRoleEnum.Human,
          value: [
            { select: { type: 'agentAsk', questions: [{ question: 'Mode?', value: 'fast' }] } }
          ]
        }
      ],
      reserveId: false,
      reserveTool: true
    });

    const toolMessages = messages.filter(
      (msg) => msg.role === ChatCompletionRequestMessageRoleEnum.Tool
    );
    expect(toolMessages.some((msg) => msg.tool_call_id === 'call_ask_2')).toBe(true);
    expect(toolMessages.some((msg) => msg.tool_call_id === 'call_preview_1')).toBe(false);
  });

  it('consumes answered first parallel direct agentAsk without duplicating user message when trailing sibling agentAsk is expired', () => {
    const messages = chats2GPTMessages({
      messages: [
        { obj: ChatRoleEnum.Human, value: [{ text: { content: 'Run dual root agents' } }] },
        {
          obj: ChatRoleEnum.AI,
          value: [
            mkAgentAskValue({
              suffix: 'a',
              status: 'submitted',
              question: 'Region?',
              options: regionOpts
            }),
            mkAgentAskValue({
              suffix: 'b',
              status: 'expired',
              question: 'Tier?',
              options: tierOpts
            })
          ]
        },
        {
          obj: ChatRoleEnum.Human,
          value: [
            { select: { type: 'agentAsk', questions: [{ question: 'Region?', value: 'cn' }] } }
          ]
        }
      ],
      reserveId: false,
      reserveTool: true
    });

    const userMessages = messages.filter(
      (msg) => msg.role === ChatCompletionRequestMessageRoleEnum.User
    );
    const toolMessages = messages.filter(
      (msg) => msg.role === ChatCompletionRequestMessageRoleEnum.Tool
    );
    expect(userMessages).toHaveLength(1);
    expect(toolMessages.map((msg) => msg.tool_call_id)).toEqual(['call_ask_a', 'call_ask_b']);
    expect(String(toolMessages[0].content)).toContain('cn');
    expect(toolMessages[1].content).toBe('Prompt expired before user replied.');
  });

  it('preserves follow-up user message as a new turn when all direct query cards in the AI message are expired', () => {
    const messages = chats2GPTMessages({
      messages: [
        { obj: ChatRoleEnum.Human, value: [{ text: { content: 'Run dual root agents' } }] },
        {
          obj: ChatRoleEnum.AI,
          value: [
            mkAgentAskValue({
              suffix: 'a',
              status: 'expired',
              question: 'Region?',
              options: regionOpts
            }),
            mkAgentAskValue({
              suffix: 'b',
              status: 'expired',
              question: 'Tier?',
              options: tierOpts
            })
          ]
        },
        { obj: ChatRoleEnum.Human, value: [{ text: { content: 'Start a brand new topic' } }] }
      ],
      reserveId: false,
      reserveTool: true
    });

    const userMessages = messages.filter(
      (msg) => msg.role === ChatCompletionRequestMessageRoleEnum.User
    );
    expect(userMessages).toHaveLength(2);
    expect(userMessages[1].content).toBe('Start a brand new topic');
  });

  it('preserves completed tools with reused call_0 and skips displayOnly child tools when backfilling toolResponses', () => {
    const subAgentRef = {
      subSessionId: '68ad85a7463006c963799a05',
      runSeq: 1,
      status: 'completed' as const
    };
    const merged = mergeResumedAssistantValues({
      existing: [
        {
          tools: [
            {
              id: 'call_0',
              functionName: 'weather',
              toolName: 'Weather',
              toolAvatar: '',
              params: '{}',
              response: 'Sunny'
            }
          ]
        },
        {
          displayOnly: true,
          tools: [
            {
              id: 'call_parent',
              functionName: 'child',
              toolName: 'Child',
              toolAvatar: '',
              params: '{}',
              response: ''
            }
          ]
        },
        {
          tools: [
            {
              id: 'call_parent',
              functionName: 'parent',
              toolName: 'Parent',
              toolAvatar: '',
              params: '{}',
              response: ''
            }
          ]
        }
      ],
      incoming: [
        {
          tools: [
            {
              id: 'call_0',
              functionName: 'stock',
              toolName: 'Stock',
              toolAvatar: '',
              params: '{}',
              response: '$200'
            }
          ]
        },
        {
          hideInUI: true,
          toolResponses: [{ id: 'call_parent', response: 'parent-ok', subAgentRef }]
        }
      ]
    });

    expect(merged[0].tools?.[0]).toMatchObject({ id: 'call_0', response: 'Sunny' });
    expect(merged[1].tools?.[0]).toMatchObject({ id: 'call_parent', response: '' });
    expect(merged[2].tools?.[0]).toMatchObject({
      id: 'call_parent',
      response: 'parent-ok',
      subAgentRef
    });
    expect(merged[3].tools?.[0]).toMatchObject({ id: 'call_0', response: '$200' });

    // incoming 侧对称守卫：displayOnly 子工具不覆盖暂停中的父工具，不同 modelResponseId 或 functionName 不覆盖仍暂停的兄弟 call_0
    const guarded = mergeResumedAssistantValues({
      existing: [
        {
          modelResponseId: 'resp-branch-a',
          tools: [
            {
              id: 'call_0',
              functionName: 'weather',
              toolName: 'Weather',
              toolAvatar: '',
              params: '{}',
              response: ''
            }
          ]
        }
      ],
      incoming: [
        {
          displayOnly: true,
          tools: [
            {
              id: 'call_0',
              functionName: 'weather',
              toolName: 'ChildWeather',
              toolAvatar: '',
              params: '{}',
              response: 'child-should-not-overwrite'
            }
          ]
        },
        {
          modelResponseId: 'resp-branch-b',
          tools: [
            {
              id: 'call_0',
              functionName: 'weather',
              toolName: 'BranchBWeather',
              toolAvatar: '',
              params: '{}',
              response: 'other-response-id'
            }
          ]
        },
        {
          modelResponseId: 'resp-branch-a',
          tools: [
            {
              id: 'call_0',
              functionName: 'stock',
              toolName: 'Stock',
              toolAvatar: '',
              params: '{}',
              response: 'other-fn'
            }
          ]
        }
      ]
    });
    expect(guarded).toHaveLength(4);
    expect(guarded[0].tools?.[0]).toMatchObject({ id: 'call_0', response: '' });
    expect(guarded[1]).toMatchObject({ displayOnly: true });
    expect(guarded[2].tools?.[0]).toMatchObject({ response: 'other-response-id' });
    expect(guarded[3].tools?.[0]).toMatchObject({ functionName: 'stock', response: 'other-fn' });
  });

  it('backfills parallel same-call_0 branches out of order [B, A] by modelResponseId and isolates dual provisional agentAsk(call_0)', () => {
    const refA = {
      subSessionId: '68ad85a7463006c963799a01',
      runSeq: 1,
      status: 'completed' as const
    };
    const refB = {
      subSessionId: '68ad85a7463006c963799a02',
      runSeq: 1,
      status: 'completed' as const
    };
    const wave1: AIChatItemValueItemType[] = [
      {
        modelResponseId: 'resp-agent-a',
        toolCallIds: ['call_0'],
        tools: [
          {
            id: 'call_0',
            functionName: 'sub_worker',
            toolName: 'SubWorker',
            toolAvatar: '',
            params: '{"branch":"A"}'
          }
        ]
      },
      {
        modelResponseId: 'resp-agent-b',
        toolCallIds: ['call_0'],
        tools: [
          {
            id: 'call_0',
            functionName: 'sub_worker',
            toolName: 'SubWorker',
            toolAvatar: '',
            params: '{"branch":"B"}'
          }
        ]
      }
    ];

    // 先恢复 B，再恢复 A：按 modelResponseId 精确归属，绝不串写 response 或 subAgentRef
    const afterB = mergeResumedAssistantValues({
      existing: wave1,
      incoming: [
        {
          modelResponseId: 'resp-agent-b',
          hideInUI: true,
          toolResponses: [
            { id: 'call_0', functionName: 'sub_worker', response: 'result-B', subAgentRef: refB }
          ]
        }
      ]
    });
    expect(afterB[0].tools?.[0].response).toBeUndefined();
    expect(afterB[0].tools?.[0].subAgentRef).toBeUndefined();
    expect(afterB[1].tools?.[0]).toMatchObject({
      id: 'call_0',
      response: 'result-B',
      subAgentRef: refB
    });

    const afterA = mergeResumedAssistantValues({
      existing: afterB,
      incoming: [
        {
          modelResponseId: 'resp-agent-a',
          hideInUI: true,
          toolResponses: [
            { id: 'call_0', functionName: 'sub_worker', response: 'result-A', subAgentRef: refA }
          ]
        }
      ]
    });
    expect(afterA[0].tools?.[0]).toMatchObject({
      id: 'call_0',
      response: 'result-A',
      subAgentRef: refA
    });
    expect(afterA[1].tools?.[0]).toMatchObject({
      id: 'call_0',
      response: 'result-B',
      subAgentRef: refB
    });

    // 并行双 Agent 同发临时 agentAsk(interruptId='call_0')：不同 modelResponseId 绝不互相覆盖
    const askA = mkAgentAskValue({
      suffix: 'a',
      status: 'pending',
      question: 'Region?',
      options: regionOpts
    });
    const askB = mkAgentAskValue({
      suffix: 'b',
      status: 'pending',
      question: 'Tier?',
      options: tierOpts
    });
    const mergedProvisional = mergeResumedAssistantValues({
      existing: [
        {
          ...askA,
          modelResponseId: 'resp-ask-a',
          toolCallIds: ['call_0'],
          interactive: askA.interactive
            ? { ...askA.interactive, interruptId: 'call_0', parentModelResponseId: 'resp-ask-a' }
            : undefined
        }
      ],
      incoming: [
        {
          ...askB,
          modelResponseId: 'resp-ask-b',
          toolCallIds: ['call_0'],
          interactive: askB.interactive
            ? { ...askB.interactive, interruptId: 'call_0', parentModelResponseId: 'resp-ask-b' }
            : undefined
        }
      ]
    });
    expect(mergedProvisional).toHaveLength(2);
    expect(mergedProvisional.map((v) => v.modelResponseId)).toEqual(['resp-ask-a', 'resp-ask-b']);
  });

  it('scopes chats2GPTMessages resumed toolResponses by modelResponseId and ignores trailing expired sibling child-tool cards', () => {
    const messages = chats2GPTMessages({
      messages: [
        { obj: ChatRoleEnum.Human, value: [{ text: { content: 'Run multi-step call_0' } }] },
        {
          obj: ChatRoleEnum.AI,
          value: [
            {
              modelResponseId: 'resp-0',
              tools: [
                {
                  id: 'call_0',
                  functionName: 'weather',
                  toolName: 'Weather',
                  toolAvatar: '',
                  params: '{}',
                  response: 'SUNNY'
                }
              ]
            },
            {
              modelResponseId: 'resp-a',
              tools: [
                {
                  id: 'call_0',
                  functionName: 'sub_agent',
                  toolName: 'SubA',
                  toolAvatar: '',
                  params: '{"b":"A"}',
                  response: 'none'
                }
              ]
            },
            {
              modelResponseId: 'resp-b',
              tools: [
                {
                  id: 'call_0',
                  functionName: 'sub_agent',
                  toolName: 'SubB',
                  toolAvatar: '',
                  params: '{"b":"B"}',
                  response: 'none'
                }
              ]
            },
            {
              interactive: {
                type: 'agentAsk',
                interruptId: 'int-child-a',
                parentToolCallId: 'call_0',
                status: 'submitted',
                params: {
                  toolCallId: 'child-ask-a',
                  arguments: JSON.stringify({
                    reason: 'A',
                    blockerType: 'user_choice',
                    questions: [{ question: 'Region?', options: regionOpts }]
                  })
                }
              }
            },
            {
              interactive: {
                type: 'agentAsk',
                interruptId: 'int-child-b',
                parentToolCallId: 'call_0',
                status: 'expired',
                params: {
                  toolCallId: 'child-ask-b',
                  arguments: JSON.stringify({
                    reason: 'B',
                    blockerType: 'user_choice',
                    questions: [{ question: 'Tier?', options: tierOpts }]
                  })
                }
              }
            }
          ]
        },
        {
          obj: ChatRoleEnum.Human,
          value: [
            { select: { type: 'agentAsk', questions: [{ question: 'Region?', value: 'cn' }] } }
          ]
        },
        {
          obj: ChatRoleEnum.AI,
          value: [
            {
              modelResponseId: 'resp-a',
              hideInUI: true,
              toolResponses: [{ id: 'call_0', functionName: 'sub_agent', response: 'RES_A' }]
            }
          ]
        },
        {
          obj: ChatRoleEnum.AI,
          value: [
            {
              modelResponseId: 'resp-b',
              hideInUI: true,
              toolResponses: [{ id: 'call_0', functionName: 'sub_agent', response: 'RES_B' }]
            }
          ]
        }
      ],
      reserveId: false,
      reserveTool: true
    });

    const toolContents = messages
      .filter((m) => m.role === ChatCompletionRequestMessageRoleEnum.Tool)
      .map((m) => m.content);
    const userMessages = messages.filter(
      (m) => m.role === ChatCompletionRequestMessageRoleEnum.User
    );
    expect(toolContents).toEqual(['SUNNY', 'RES_A', 'RES_B']);
    expect(userMessages).toHaveLength(1);
  });

  it('overwrites transient non-empty pre-pause tool output on exact modelResponseId, treats response=null as unresolved, and preserves rolling-upgrade mixed query turns', () => {
    // 1. 精确命中 modelResponseId 时允许 toolResponses 原位覆盖暂停前暂态输出，同时不泄漏 toolResponses；response=null 判未决
    const merged = mergeResumedAssistantValues({
      existing: [
        {
          modelResponseId: 'resp-plugin',
          toolCallIds: ['call_0'],
          tools: [
            {
              id: 'call_0',
              functionName: 'plugin_sub',
              toolName: 'PluginSub',
              toolAvatar: '',
              params: '{}',
              response: 'Waiting for confirmation'
            }
          ]
        },
        {
          tools: [
            {
              id: 'call_null',
              functionName: 'legacy_sub',
              toolName: 'LegacySub',
              toolAvatar: '',
              params: '{}',
              response: null
            }
          ]
        }
      ],
      incoming: [
        {
          modelResponseId: 'resp-plugin',
          hideInUI: true,
          toolResponses: [{ id: 'call_0', functionName: 'plugin_sub', response: 'FINAL_PLUGIN' }]
        },
        {
          hideInUI: true,
          toolResponses: [{ id: 'call_null', response: 'FINAL_NULL' }]
        }
      ]
    });
    expect(merged).toHaveLength(2);
    expect(merged.some((item) => item.toolResponses?.length)).toBe(false);
    expect(merged[0].tools?.[0].response).toBe('FINAL_PLUGIN');
    expect(merged[1].tools?.[0].response).toBe('FINAL_NULL');

    // 2. 滚动升级混跑期：Turn 1 存量无 modelResponseId 的 query 续跑 + Turn 2 新版带 modelResponseId 的 query 续跑复用 call_0
    const mixedHistory = chats2GPTMessages({
      messages: [
        { obj: ChatRoleEnum.Human, value: [{ text: { content: 'Turn 1' } }] },
        {
          obj: ChatRoleEnum.AI,
          value: [
            {
              tools: [
                {
                  id: 'call_0',
                  functionName: 'sub_agent',
                  toolName: 'Sub',
                  toolAvatar: '',
                  params: '{"turn":1}',
                  response: 'none'
                }
              ]
            }
          ]
        },
        {
          obj: ChatRoleEnum.AI,
          value: [
            {
              hideInUI: true,
              toolResponses: [{ id: 'call_0', response: 'RES_1' }]
            }
          ]
        },
        { obj: ChatRoleEnum.Human, value: [{ text: { content: 'Turn 2' } }] },
        {
          obj: ChatRoleEnum.AI,
          value: [
            {
              modelResponseId: 'resp-2',
              tools: [
                {
                  id: 'call_0',
                  functionName: 'sub_agent',
                  toolName: 'Sub',
                  toolAvatar: '',
                  params: '{"turn":2}',
                  response: 'none'
                }
              ]
            }
          ]
        },
        {
          obj: ChatRoleEnum.AI,
          value: [
            {
              modelResponseId: 'resp-2',
              hideInUI: true,
              toolResponses: [{ id: 'call_0', functionName: 'sub_agent', response: 'RES_2' }]
            }
          ]
        }
      ],
      reserveId: false,
      reserveTool: true
    });
    const mixedToolContents = mixedHistory
      .filter((m) => m.role === ChatCompletionRequestMessageRoleEnum.Tool)
      .map((m) => m.content);
    expect(mixedToolContents).toEqual(['RES_1', 'RES_2']);
  });

  it('skips superseded migrated expired agentAsk on AI_1 and disambiguates duplicate call_0 across dual parallel agentAsk turns', () => {
    const mkSameCallIdAsk = ({
      interruptId,
      status,
      question,
      options,
      modelResponseId
    }: {
      interruptId: string;
      status: InteractiveCardStatus;
      question: string;
      options: Array<{ value: string; summary: string }>;
      modelResponseId: string;
    }): AIChatItemValueItemType => ({
      modelResponseId,
      toolCallIds: ['call_0'],
      interactive: {
        type: 'agentAsk',
        interruptId,
        status,
        params: {
          toolCallId: 'call_0',
          arguments: JSON.stringify({
            reason: `Ask ${interruptId}`,
            blockerType: 'user_choice',
            questions: [{ question, options }]
          })
        }
      }
    });

    const messages = chats2GPTMessages({
      messages: [
        { obj: ChatRoleEnum.Human, value: [{ text: { content: 'Start dual agents' } }] },
        {
          obj: ChatRoleEnum.AI,
          value: [
            mkSameCallIdAsk({
              interruptId: 'int-ask-a',
              status: 'submitted',
              question: 'Region?',
              options: regionOpts,
              modelResponseId: 'resp-a'
            }),
            mkSameCallIdAsk({
              interruptId: 'int-ask-b',
              status: 'expired',
              question: 'Tier?',
              options: tierOpts,
              modelResponseId: 'resp-b'
            })
          ]
        },
        {
          obj: ChatRoleEnum.Human,
          value: [
            { select: { type: 'agentAsk', questions: [{ question: 'Region?', value: 'cn' }] } }
          ]
        },
        {
          obj: ChatRoleEnum.AI,
          value: [
            mkSameCallIdAsk({
              interruptId: 'int-ask-b',
              status: 'submitted',
              question: 'Tier?',
              options: tierOpts,
              modelResponseId: 'resp-b'
            })
          ]
        },
        {
          obj: ChatRoleEnum.Human,
          value: [
            { select: { type: 'agentAsk', questions: [{ question: 'Tier?', value: 'pro' }] } }
          ]
        }
      ],
      reserveId: false,
      reserveTool: true
    });

    const toolMessages = messages.filter(
      (msg) => msg.role === ChatCompletionRequestMessageRoleEnum.Tool
    );
    const assistantToolCallIds = messages
      .filter((msg) => msg.role === ChatCompletionRequestMessageRoleEnum.Assistant)
      .flatMap((msg) => ('tool_calls' in msg && msg.tool_calls ? msg.tool_calls : []))
      .map((tc) => tc.id);
    const toolResultCallIds = toolMessages.map((msg) => msg.tool_call_id);

    // 1. 已被 AI_2 接管的 AI_1 过期 ask_B 不再注入 "Prompt expired before user replied."
    expect(toolMessages.some((m) => String(m.content).includes('Prompt expired'))).toBe(false);
    // 2. 两次均使用原始 call_0 时，第二张按 interruptId 去重，避免相邻/跨轮重复 tool_call_id
    expect(toolMessages).toHaveLength(2);
    expect(new Set(toolResultCallIds).size).toBe(2);
    expect(assistantToolCallIds).toEqual(toolResultCallIds);
    expect(String(toolMessages[0].content)).toContain('cn');
    expect(String(toolMessages[1].content)).toContain('pro');

    // 3. AI_1 expired + AI_2 expired 双过期迁移卡只保留最后一次，且重映射后的 ask_user 严格按原始 toolCallIds 顺序排序
    const doubleExpired = chats2GPTMessages({
      messages: [
        { obj: ChatRoleEnum.Human, value: [{ text: { content: 'Dual expired & ordered' } }] },
        {
          obj: ChatRoleEnum.AI,
          value: [
            mkSameCallIdAsk({
              interruptId: 'int-exp-a',
              status: 'submitted',
              question: 'Region?',
              options: regionOpts,
              modelResponseId: 'resp-exp-a'
            }),
            mkSameCallIdAsk({
              interruptId: 'int-exp-b',
              status: 'expired',
              question: 'Tier?',
              options: tierOpts,
              modelResponseId: 'resp-exp-b1'
            })
          ]
        },
        {
          obj: ChatRoleEnum.Human,
          value: [
            { select: { type: 'agentAsk', questions: [{ question: 'Region?', value: 'cn' }] } }
          ]
        },
        {
          obj: ChatRoleEnum.AI,
          value: [
            {
              ...mkSameCallIdAsk({
                interruptId: 'int-exp-b',
                status: 'expired',
                question: 'Tier?',
                options: tierOpts,
                modelResponseId: 'resp-exp-b2'
              }),
              toolCallIds: ['call_other', 'call_0'],
              tools: [
                {
                  id: 'call_other',
                  functionName: 'lookup',
                  toolName: 'Lookup',
                  toolAvatar: '',
                  params: '{}',
                  response: 'looked-up'
                }
              ]
            }
          ]
        }
      ],
      reserveId: false,
      reserveTool: true
    });
    const doubleExpiredTools = doubleExpired.filter(
      (msg) => msg.role === ChatCompletionRequestMessageRoleEnum.Tool
    );
    expect(
      doubleExpiredTools.filter((m) => String(m.content).includes('Prompt expired'))
    ).toHaveLength(1);
    const orderedAssistant = doubleExpired
      .filter((msg) => msg.role === ChatCompletionRequestMessageRoleEnum.Assistant)
      .at(-1);
    expect(
      orderedAssistant && 'tool_calls' in orderedAssistant
        ? orderedAssistant.tool_calls?.map((tc) => tc.id)
        : []
    ).toEqual(['call_other', 'call_0__int-exp-b']);
  });
});
