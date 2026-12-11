import { describe, expect, it } from 'vitest';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { applyChatStreamEvent } from '@/components/core/chat/ChatContainer/ChatBox/utils/streamValues';
import type { AIChatItemValueItemType } from '@fastgpt/global/core/chat/type';

describe('applyChatStreamEvent', () => {
  it('merges reasoning, answer text, toolCall, toolParams, and toolResponse with subAgentRef', () => {
    let values: AIChatItemValueItemType[] = [];

    values = applyChatStreamEvent(values, {
      event: SseResponseEventEnum.answer,
      responseValueId: 'v1',
      reasoningText: 'Thinking...'
    });
    values = applyChatStreamEvent(values, {
      event: SseResponseEventEnum.answer,
      responseValueId: 'v1',
      text: 'Calling researcher'
    });
    values = applyChatStreamEvent(values, {
      event: SseResponseEventEnum.toolCall,
      responseValueId: 'call_1',
      tool: {
        id: 'call_1',
        toolName: 'Researcher',
        toolAvatar: '',
        functionName: 'researcher',
        params: ''
      }
    });
    values = applyChatStreamEvent(values, {
      event: SseResponseEventEnum.toolParams,
      tool: { id: 'call_1', params: '{"q":"AI"}' }
    });
    const subAgentRef = {
      subSessionId: '68ad85a7463006c963799a05',
      runSeq: 1,
      status: 'completed' as const
    };
    values = applyChatStreamEvent(values, {
      event: SseResponseEventEnum.toolResponse,
      tool: {
        id: 'call_1',
        response: 'Final summary',
        subAgentRef
      }
    });

    expect(values).toEqual([
      {
        id: 'v1',
        reasoning: { content: 'Thinking...' },
        text: { content: 'Calling researcher' }
      },
      {
        id: 'call_1',
        tools: [
          {
            id: 'call_1',
            toolName: 'Researcher',
            toolAvatar: '',
            functionName: 'researcher',
            params: '{"q":"AI"}',
            response: 'Final summary',
            subAgentRef
          }
        ]
      }
    ]);
  });

  it('upserts plan updates by planId and deduplicates skillCall items', () => {
    let values: AIChatItemValueItemType[] = [];

    values = applyChatStreamEvent(values, {
      event: SseResponseEventEnum.plan,
      responseValueId: 'p1',
      plan: {
        planId: 'plan_1',
        name: 'Research',
        steps: [{ id: 's1', name: 'Step 1', status: 'in_progress' }]
      }
    });
    values = applyChatStreamEvent(values, {
      event: SseResponseEventEnum.plan,
      responseValueId: 'p1',
      plan: {
        planId: 'plan_1',
        name: 'Research',
        steps: [{ id: 's1', name: 'Step 1', status: 'done' }]
      }
    });
    values = applyChatStreamEvent(values, {
      event: SseResponseEventEnum.skillCall,
      responseValueId: 'sk1',
      skill: {
        id: 'sk1',
        skillName: 'Analyzer',
        skillAvatar: '',
        description: 'desc',
        skillMdPath: '/skills/analyzer/SKILL.md'
      }
    });
    values = applyChatStreamEvent(values, {
      event: SseResponseEventEnum.skillCall,
      responseValueId: 'sk1',
      skill: {
        id: 'sk1',
        skillName: 'Analyzer',
        skillAvatar: '',
        description: 'desc',
        skillMdPath: '/skills/analyzer/SKILL.md'
      }
    });

    expect(values).toHaveLength(2);
    expect(values[0].plan?.steps[0].status).toBe('done');
    expect(values[1].skills).toHaveLength(1);
  });

  it('preserves array reference on orphan toolParams/toolResponse deltas', () => {
    const initial: AIChatItemValueItemType[] = [{ text: { content: 'hello' } }];

    const afterParams = applyChatStreamEvent(initial, {
      event: SseResponseEventEnum.toolParams,
      tool: { id: 'missing_tool', params: '{"a":1}' }
    });
    const afterResponse = applyChatStreamEvent(initial, {
      event: SseResponseEventEnum.toolResponse,
      tool: { id: 'missing_tool', response: 'ok' }
    });

    expect(afterParams).toBe(initial);
    expect(afterResponse).toBe(initial);
  });

  it('updates existing toolCall in-place on interactive resume without duplicate keys and clears paused placeholder response', () => {
    const subAgentRef = {
      subSessionId: '68ad85a7463006c963799a05',
      runSeq: 1,
      status: 'completed' as const
    };
    let values: AIChatItemValueItemType[] = [
      {
        id: 'call_form_1',
        tools: [
          {
            id: 'call_form_1',
            toolName: 'Workflow-Form',
            toolAvatar: 'avatar.png',
            functionName: 'workflow_form',
            params: '{"step":1}',
            response: 'none'
          }
        ]
      }
    ];

    // 交互恢复重推同一 callId 的 toolCall，再紧跟真实 toolResponse + subAgentRef
    values = applyChatStreamEvent(values, {
      event: SseResponseEventEnum.toolCall,
      responseValueId: 'new_resp_id',
      tool: {
        id: 'call_form_1',
        toolName: 'Workflow-Form',
        toolAvatar: '',
        functionName: 'workflow_form',
        params: '{"step":1}'
      }
    });
    values = applyChatStreamEvent(values, {
      event: SseResponseEventEnum.toolResponse,
      tool: {
        id: 'call_form_1',
        response: 'Approved',
        subAgentRef
      }
    });

    expect(values).toHaveLength(1);
    expect(values[0].tools).toEqual([
      {
        id: 'call_form_1',
        toolName: 'Workflow-Form',
        toolAvatar: 'avatar.png',
        functionName: 'workflow_form',
        params: '{"step":1}',
        response: 'Approved',
        subAgentRef
      }
    ]);
  });
});
