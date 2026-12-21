import { describe, expect, it } from 'vitest';
import { chats2GPTMessages } from '@fastgpt/global/core/chat/adapt';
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
});
