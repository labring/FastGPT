import { describe, expect, it } from 'vitest';
import { ChatCompletionRequestMessageRoleEnum } from '@fastgpt/global/core/ai/constants';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import type { ChatItemMiniType } from '@fastgpt/global/core/chat/type';
import {
  chats2GPTMessages,
  formatDataIdPrunedToolKey,
  formatSelfPrunedToolKey
} from '@fastgpt/global/core/chat/adapt';

describe('chats2GPTMessages contextCheckpointTail & contextPrunedToolCalls replay', () => {
  const buildCheckpointHistory = (): ChatItemMiniType[] => [
    {
      dataId: 'old_user',
      obj: ChatRoleEnum.Human,
      value: [{ text: { content: 'old turn before checkpoint' } }]
    },
    {
      dataId: 'ai_checkpoint',
      obj: ChatRoleEnum.AI,
      value: [
        {
          contextCheckpoint: '<context_checkpoint>Old summary</context_checkpoint>',
          contextCheckpointTail: [
            { role: ChatCompletionRequestMessageRoleEnum.User, content: 'retained user turn' },
            {
              role: ChatCompletionRequestMessageRoleEnum.Assistant,
              reasoning_content: 'retained reasoning',
              content: 'calling search',
              tool_calls: [
                {
                  id: 'call_tail_1',
                  type: 'function',
                  function: { name: 'search', arguments: '{"q":"fastgpt"}' }
                }
              ]
            },
            {
              role: ChatCompletionRequestMessageRoleEnum.Tool,
              tool_call_id: 'call_tail_1',
              content: 'retained tool response'
            },
            {
              role: ChatCompletionRequestMessageRoleEnum.Assistant,
              tool_calls: [
                {
                  id: 'call_tail_only',
                  type: 'function',
                  function: { name: 'calc', arguments: '{}' }
                }
              ]
            },
            {
              role: ChatCompletionRequestMessageRoleEnum.Tool,
              tool_call_id: 'call_tail_only',
              content: '42'
            },
            {
              role: ChatCompletionRequestMessageRoleEnum.Assistant,
              content: 'retained final answer'
            }
          ],
          hideInUI: true
        },
        {
          text: { content: 'post-checkpoint assistant output' }
        }
      ]
    },
    {
      dataId: 'new_user',
      obj: ChatRoleEnum.Human,
      value: [{ text: { content: 'next turn question' } }]
    }
  ];

  it('replays checkpoint + full retained tail when reserveTool and reserveReason are true', () => {
    const messages = chats2GPTMessages({
      messages: buildCheckpointHistory(),
      reserveId: false,
      reserveTool: true,
      reserveReason: true
    });

    expect(messages.map((m) => m.role)).toEqual([
      'user', // checkpoint
      'user', // retained user turn
      'assistant', // retained assistant with reasoning + tool_calls
      'tool', // retained tool response
      'assistant', // tool-only assistant
      'tool', // 42
      'assistant', // retained final answer
      'assistant', // post-checkpoint assistant output
      'user' // next turn question
    ]);
    expect(messages[0].content).toBe('<context_checkpoint>Old summary</context_checkpoint>');
    expect(messages[2].reasoning_content).toBe('retained reasoning');
    expect(messages[3]).toMatchObject({ role: 'tool', content: 'retained tool response' });
    expect(messages.at(-1)?.content).toBe('next turn question');
  });

  it('projects retained tail cleanly when reserveTool=false and reserveReason=false', () => {
    const messages = chats2GPTMessages({
      messages: buildCheckpointHistory(),
      reserveId: false,
      reserveTool: false,
      reserveReason: false
    });

    // No tool messages, no tool_calls, no reasoning_content, and tool-only assistant skipped!
    expect(messages.some((m) => m.role === 'tool')).toBe(false);
    expect(messages.some((m) => m.role === 'assistant' && Boolean(m.tool_calls?.length))).toBe(
      false
    );
    expect(messages.some((m) => Boolean(m.reasoning_content))).toBe(false);
    expect(messages.map((m) => m.content)).toEqual([
      '<context_checkpoint>Old summary</context_checkpoint>',
      'retained user turn',
      'calling search',
      'retained final answer',
      'post-checkpoint assistant output',
      'next turn question'
    ]);
  });

  it('replays contextPrunedToolCalls placeholder in Agent mode without affecting reserveSelect UI transfer', () => {
    const histories: ChatItemMiniType[] = [
      {
        dataId: 'h1',
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'run tool' } }]
      },
      {
        dataId: 'a1',
        obj: ChatRoleEnum.AI,
        value: [
          {
            modelResponseId: 'r1',
            toolCallIds: ['call_big'],
            tools: [
              {
                id: 'call_big',
                toolName: 'Search',
                toolAvatar: '',
                functionName: 'search',
                params: '{}',
                response: 'ORIGINAL FULL RESPONSE FOR UI DISPLAY'
              }
            ]
          },
          {
            contextPrunedToolCalls: {
              [formatSelfPrunedToolKey({ callId: 'call_big', occurrence: 0 })]:
                '[Tool output pruned to save context. tool=search, spillId=sp_abc123.]'
            },
            hideInUI: true
          },
          { text: { content: 'Done' } }
        ]
      }
    ];

    const agentMessages = chats2GPTMessages({
      messages: histories,
      reserveId: false,
      reserveTool: true,
      reserveSelect: false
    });
    const toolMsg = agentMessages.find((m) => m.role === 'tool');
    expect(toolMsg?.content).toBe(
      '[Tool output pruned to save context. tool=search, spillId=sp_abc123.]'
    );

    // ChatBox transfer (reserveSelect: true) does not rewrite original response.
    const uiTransferMessages = chats2GPTMessages({
      messages: histories,
      reserveId: false,
      reserveTool: true,
      reserveSelect: true
    });
    const uiToolMsg = uiTransferMessages.find((m) => m.role === 'tool');
    expect(uiToolMsg?.content).toBe('ORIGINAL FULL RESPONSE FOR UI DISPLAY');
  });

  it('scopes pruned tool placeholders to the specific turn and call instance even when call_0 is reused across turns and checkpoint tails', () => {
    const histories: ChatItemMiniType[] = [
      {
        dataId: 'h1',
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'first query' } }]
      },
      {
        dataId: 'a1',
        obj: ChatRoleEnum.AI,
        value: [
          {
            modelResponseId: 'r1',
            toolCallIds: ['call_0'],
            tools: [
              {
                id: 'call_0',
                toolName: 'Search',
                toolAvatar: '',
                functionName: 'search',
                params: '{"q":"one"}',
                response: 'TURN_1_RAW_RESPONSE'
              }
            ]
          },
          { text: { content: 'First answer' } }
        ]
      },
      {
        dataId: 'h2',
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'second query' } }]
      },
      {
        dataId: 'a2',
        obj: ChatRoleEnum.AI,
        value: [
          {
            modelResponseId: 'r2',
            toolCallIds: ['call_0'],
            tools: [
              {
                id: 'call_0',
                toolName: 'Search',
                toolAvatar: '',
                functionName: 'search',
                params: '{"q":"two"}',
                response: 'TURN_2_FRESH_RESPONSE'
              }
            ]
          },
          {
            contextPrunedToolCalls: {
              [formatDataIdPrunedToolKey({ dataId: 'a1', callId: 'call_0', occurrence: 0 })]:
                '[Tool output pruned to save context. tool=search, spillId=sp_turn1.]'
            },
            hideInUI: true
          },
          { text: { content: 'Second answer' } }
        ]
      }
    ];

    const messages = chats2GPTMessages({
      messages: histories,
      reserveId: true,
      reserveTool: true
    });
    const toolMessages = messages.filter((m) => m.role === 'tool');
    expect(toolMessages).toHaveLength(2);
    expect(toolMessages[0].content).toBe(
      '[Tool output pruned to save context. tool=search, spillId=sp_turn1.]'
    );
    expect(toolMessages[1].content).toBe('TURN_2_FRESH_RESPONSE');

    // Checkpoint tail + subsequent turn both reusing call_0 use the exact same instance matching rule.
    const checkpointHistories: ChatItemMiniType[] = [
      {
        dataId: 'a_ckpt',
        obj: ChatRoleEnum.AI,
        value: [
          {
            contextCheckpoint: '<context_checkpoint>summary</context_checkpoint>',
            contextCheckpointTail: [
              { role: ChatCompletionRequestMessageRoleEnum.User, content: 'tail ask' },
              {
                role: ChatCompletionRequestMessageRoleEnum.Assistant,
                tool_calls: [
                  {
                    id: 'call_0',
                    type: 'function',
                    function: { name: 'search', arguments: '{"q":"tail"}' }
                  }
                ]
              },
              {
                role: ChatCompletionRequestMessageRoleEnum.Tool,
                tool_call_id: 'call_0',
                content: 'TAIL_RAW_RESPONSE'
              }
            ],
            hideInUI: true
          }
        ]
      },
      {
        dataId: 'h_after',
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'after checkpoint' } }]
      },
      {
        dataId: 'a_after',
        obj: ChatRoleEnum.AI,
        value: [
          {
            modelResponseId: 'r_after',
            toolCallIds: ['call_0'],
            tools: [
              {
                id: 'call_0',
                toolName: 'Search',
                toolAvatar: '',
                functionName: 'search',
                params: '{"q":"after"}',
                response: 'AFTER_CHECKPOINT_FRESH_RESPONSE'
              }
            ]
          },
          {
            contextPrunedToolCalls: {
              [formatDataIdPrunedToolKey({ dataId: 'a_ckpt', callId: 'call_0', occurrence: 0 })]:
                '[Tool output pruned to save context. tool=search, spillId=sp_tail.]'
            },
            hideInUI: true
          },
          { text: { content: 'After answer' } }
        ]
      }
    ];

    const ckptMessages = chats2GPTMessages({
      messages: checkpointHistories,
      reserveId: true,
      reserveTool: true
    });
    const ckptTools = ckptMessages.filter((m) => m.role === 'tool');
    expect(ckptTools).toHaveLength(2);
    expect(ckptTools[0].content).toBe(
      '[Tool output pruned to save context. tool=search, spillId=sp_tail.]'
    );
    expect(ckptTools[1].content).toBe('AFTER_CHECKPOINT_FRESH_RESPONSE');
  });

  it('remains backward compatible with legacy checkpoints that have no contextCheckpointTail', () => {
    const legacy: ChatItemMiniType[] = [
      {
        dataId: 'a_legacy',
        obj: ChatRoleEnum.AI,
        value: [
          {
            contextCheckpoint: '<context_checkpoint>Legacy summary</context_checkpoint>',
            hideInUI: true
          },
          { text: { content: 'legacy answer' } }
        ]
      }
    ];

    const messages = chats2GPTMessages({
      messages: legacy,
      reserveId: false,
      reserveTool: true
    });
    expect(messages).toEqual([
      {
        role: 'user',
        content: '<context_checkpoint>Legacy summary</context_checkpoint>',
        hideInUI: true
      },
      {
        role: 'assistant',
        content: 'legacy answer'
      }
    ]);
  });
});
