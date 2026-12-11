import { createAgentLoopCoreAssistantEventCollector } from '@fastgpt/service/core/workflow/dispatch/ai/agentLoopCore/adapter/assistantResponses/eventCollector';
import { describe, expect, it } from 'vitest';
import { compactAssistantPlanSnapshots, chats2GPTMessages } from '@fastgpt/global/core/chat/adapt';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import {
  AIChatItemValueSchema,
  type AIChatItemValueItemType
} from '@fastgpt/global/core/chat/type';
import { attachClientInteractiveCard } from '@fastgpt/global/core/workflow/runtime/utils';
import { readAgentLoopCoreActivePlan } from '@fastgpt/service/core/workflow/dispatch/ai/agentLoopCore/application/context/activePlan';

const call = (id: string, name = 'search', args = '{}') => ({
  id,
  type: 'function' as const,
  function: { name, arguments: args }
});
const end = (requestId: string, toolCalls: ReturnType<typeof call>[] = []) => ({
  type: 'llm_request_end' as const,
  requestId,
  requestIndex: 1,
  modelName: 'Model',
  finishReason: 'stop' as const,
  toolCalls,
  seconds: 0
});
const plan = {
  planId: 'plan',
  name: 'Work',
  steps: [{ id: 'step', name: 'Build', status: 'in_progress' as const }]
};

describe('createAgentLoopCoreAssistantEventCollector', () => {
  it.each([true, false])(
    'persists boolean visibility for reasoning responses: %s',
    (showReasoning) => {
      const collector = createAgentLoopCoreAssistantEventCollector({ showReasoning });
      collector.emitEvent({
        ...end('reasoning', [call('hidden')]),
        reasoningText: 'Reasoning stays visible unless explicitly hidden'
      });
      collector.emitEvent({
        type: 'tool_run_end',
        call: call('hidden'),
        response: 'Internal result',
        hideInUI: true,
        seconds: 0
      });
      const [value] = collector.assistantResponses;
      // Mixed 字段中的 undefined 在 Mongo 写入时可能变成 null，必须保存明确的布尔值。
      expect(value.hideInUI).toBe(!showReasoning);
      expect(AIChatItemValueSchema.safeParse(value).success).toBe(true);
    }
  );

  it('persists structured tool content on the tool card', () => {
    const collector = createAgentLoopCoreAssistantEventCollector();
    const content = [
      { type: 'text' as const, text: 'rendered' },
      {
        type: 'image_url' as const,
        image_url: { url: 'https://example.com/result.png' }
      }
    ];
    collector.emitEvent(end('image', [call('image')]));
    collector.emitEvent({
      type: 'tool_run_end',
      call: call('image'),
      response: 'rendered',
      content,
      seconds: 0
    });

    const tool = collector.assistantResponses[0].tools?.[0];
    expect(tool).toMatchObject({ response: 'rendered', content });
    expect(
      AIChatItemValueSchema.safeParse({
        ...collector.assistantResponses[0],
        tools: [tool]
      }).success
    ).toBe(true);
  });

  it.each([
    ['lowercase', 'data:image/png;base64,'],
    ['uppercase', 'DATA:IMAGE/PNG;BASE64,']
  ])('does not persist oversized %s inline tool images', (_label, prefix) => {
    const collector = createAgentLoopCoreAssistantEventCollector();
    const oversizedUrl = `${prefix}${'A'.repeat(4 * 1024 * 1024 + 1)}`;
    const httpImage = {
      type: 'image_url' as const,
      image_url: { url: 'https://example.com/result.png' }
    };
    collector.emitEvent(end('large-image', [call('large-image')]));
    collector.emitEvent({
      type: 'tool_run_end',
      call: call('large-image'),
      response: 'rendered',
      content: [
        { type: 'text', text: 'rendered' },
        { type: 'image_url', image_url: { url: oversizedUrl } },
        httpImage
      ],
      seconds: 0
    });
    const tool = collector.assistantResponses[0].tools?.[0];
    expect(tool?.content).toEqual([{ type: 'text', text: 'rendered' }, httpImage]);

    const resumedCollector = createAgentLoopCoreAssistantEventCollector();
    resumedCollector.emitEvent({
      type: 'tool_run_end',
      resumed: true,
      call: call('resumed-large-image'),
      response: 'rendered',
      content: [
        { type: 'text', text: 'rendered' },
        { type: 'image_url', image_url: { url: oversizedUrl } },
        httpImage
      ],
      seconds: 0
    });
    expect(resumedCollector.assistantResponses[0].toolResponses?.[0]?.content).toEqual([
      { type: 'text', text: 'rendered' },
      httpImage
    ]);
  });

  it('persists structured content for a resumed child tool result', () => {
    const collector = createAgentLoopCoreAssistantEventCollector();
    const content = [
      {
        type: 'image_url' as const,
        image_url: { url: 'https://example.com/result.png' }
      }
    ];
    collector.emitEvent({
      type: 'tool_run_end',
      resumed: true,
      call: call('child-image'),
      response: 'rendered',
      content,
      seconds: 0
    });

    expect(collector.assistantResponses[0].toolResponses?.[0]).toMatchObject({
      id: 'child-image',
      response: 'rendered',
      content
    });
    expect(AIChatItemValueSchema.safeParse(collector.assistantResponses[0]).success).toBe(true);
  });

  it.each([undefined, 'missing-arguments'])(
    'ignores Ask events without original call data: %s',
    (id) => {
      const collector = createAgentLoopCoreAssistantEventCollector();
      collector.emitEvent({
        type: 'tool_interactive',
        call: {
          id: id,
          type: 'function',
          function: {
            name: 'ask_user',
            arguments: JSON.stringify({
              reason: 'Legacy input',
              blockerType: 'user_choice',
              questions: []
            })
          }
        },
        interactive: {
          type: 'agentAsk',
          params: {
            toolCallId: id,
            arguments: JSON.stringify({
              reason: 'Legacy input',
              blockerType: 'user_choice',
              questions: []
            })
          }
        }
      });
      expect(collector.assistantResponses).toEqual([]);
    }
  );

  it('keeps text, reasoning and streamed tools in one response with final parameters and original call order', () => {
    const collector = createAgentLoopCoreAssistantEventCollector({
      showReasoning: false,
      getToolInfo: (name) => ({ name, avatar: 'icon' })
    });
    collector.emitEvent({
      type: 'llm_request_start',
      responseId: 'response',
      requestIndex: 1,
      modelName: 'Model'
    });
    collector.emitEvent({ type: 'reasoning_delta', text: 'Think' });
    collector.emitEvent({ type: 'answer_delta', text: 'Search' });
    collector.emitEvent({ type: 'tool_call', call: call('a') });
    collector.emitEvent({ type: 'tool_params', callId: 'a', argsDelta: 'partial' });
    collector.emitEvent({
      ...end('request', [call('a'), call('b')]),
      responseId: 'response',
      answerText: 'Search',
      reasoningText: 'Think'
    });
    collector.emitEvent({ type: 'tool_run_end', call: call('b'), response: 'B', seconds: 0 });
    collector.emitEvent({ type: 'tool_run_end', call: call('a'), response: 'A', seconds: 0 });
    collector.emitEvent({ ...end('request'), responseId: 'response', answerText: 'duplicate' });
    expect(collector.assistantResponses).toEqual([
      {
        modelResponseId: 'response',
        hideInUI: false,
        hideReason: true,
        text: { content: 'Search' },
        reasoning: { content: 'Think' },
        toolCallIds: ['a', 'b'],
        tools: [
          expect.objectContaining({ id: 'a', params: '{}', response: 'A' }),
          expect.objectContaining({ id: 'b', response: 'B' })
        ]
      }
    ]);
  });

  it.each([true, false])(
    'persists plan tools and only successful state snapshots: %s',
    (success) => {
      const collector = createAgentLoopCoreAssistantEventCollector({
        metaEventNames: { setPlanToolName: 'custom_set_plan' }
      });
      const base = {
        type: 'plan_operation' as const,
        operation: 'set_plan' as const,
        id: 'plan-call',
        params: '{}',
        message: 'plan result'
      };
      collector.emitEvent(success ? { ...base, success: true, plan } : { ...base, success: false });
      expect(collector.assistantResponses[0]).toMatchObject({
        tools: [{ functionName: 'custom_set_plan', response: 'plan result', hideInUI: true }],
        ...(success ? { plan } : { hideInUI: true })
      });
      if (!success) expect(collector.assistantResponses[0]).not.toHaveProperty('plan');
    }
  );

  it('preserves multiple plans, tool replay order, and trailing ask interactive within one llm_request_end', () => {
    const planB = { ...plan, planId: 'plan-b', name: 'Plan B' };
    const planBUpdated = { ...planB, name: 'Plan B v2' };
    const planADone = { ...plan, steps: [{ id: 'step', name: 'Build', status: 'done' as const }] };
    const askArgs = JSON.stringify({
      reason: 'Confirm',
      blockerType: 'ambiguous_goal',
      questions: [
        {
          question: 'Proceed?',
          options: [
            { summary: 'Yes', value: 'Yes' },
            { summary: 'No', value: 'No' }
          ]
        }
      ]
    });
    const collectWithAsk = (
      askId: string,
      ops: Array<
        ['set_plan' | 'update_steps', string, NonNullable<AIChatItemValueItemType['plan']>]
      >
    ) => {
      const collector = createAgentLoopCoreAssistantEventCollector();
      const toolCalls = [
        ...new Map(ops.map(([, id]) => [id, call(id, 'set_plan')])).values(),
        call(askId, 'ask_user', askArgs)
      ];
      collector.emitEvent({ ...end(askId, toolCalls), responseId: `resp-${askId}` });
      for (const [operation, id, nextPlan] of ops) {
        collector.emitEvent({
          type: 'plan_operation',
          operation,
          id,
          params: '{}',
          success: true,
          message: 'ok',
          plan: nextPlan
        });
      }
      const ask = { type: 'agentAsk' as const, params: { toolCallId: askId, arguments: askArgs } };
      collector.emitEvent({
        type: 'tool_interactive',
        call: call(askId, 'ask_user', askArgs),
        interactive: ask
      });
      attachClientInteractiveCard(collector.assistantResponses, {
        ...ask,
        interruptId: askId,
        continuationMode: 'query',
        status: 'pending'
      });
      const compacted = compactAssistantPlanSnapshots(collector.assistantResponses);
      expect(compacted.at(-1)?.interactive).toMatchObject({
        type: 'agentAsk',
        interruptId: askId,
        status: 'pending',
        params: { toolCallId: askId }
      });
      return compacted;
    };

    const twoPlans = collectWithAsk('ask1', [
      ['set_plan', 'c1', plan],
      ['set_plan', 'c2', planB],
      ['update_steps', 'c2', planBUpdated]
    ]);
    expect(twoPlans).toMatchObject([
      { plan },
      {
        modelResponseId: 'resp-ask1',
        toolCallIds: ['c1', 'c2', 'ask1'],
        plan: planBUpdated,
        interactive: { type: 'agentAsk', params: { toolCallId: 'ask1' } }
      }
    ]);
    expect(
      readAgentLoopCoreActivePlan({ histories: [{ obj: ChatRoleEnum.AI, value: twoPlans }] })
    ).toEqual(planBUpdated);
    expect(
      chats2GPTMessages({
        messages: [
          { obj: ChatRoleEnum.AI, value: twoPlans },
          { obj: ChatRoleEnum.Human, value: [{ text: { content: 'Yes' } }] }
        ],
        reserveId: false,
        reserveTool: true
      }).map((m) => m.role)
    ).toEqual(['assistant', 'tool', 'tool', 'tool']);

    // 交错更新 A 完成并伴随 ask_user：隐藏恢复哨兵置于交互项之前，交互入口与恢复语义同时保真
    const interleaved = collectWithAsk('ask2', [
      ['set_plan', 'c1', plan],
      ['set_plan', 'c2', planB],
      ['update_steps', 'c3', planADone]
    ]);
    expect(interleaved).toMatchObject([
      { plan: planADone },
      { plan: planB },
      { plan: planADone, hideInUI: true },
      { modelResponseId: 'resp-ask2', toolCallIds: ['c1', 'c2', 'c3', 'ask2'] }
    ]);
    expect(
      readAgentLoopCoreActivePlan({ histories: [{ obj: ChatRoleEnum.AI, value: interleaved }] })
    ).toBeUndefined();
  });

  it('marks child display separately, ignores duplicate end events and starts a new parent response', () => {
    const collector = createAgentLoopCoreAssistantEventCollector();
    collector.emitEvent({ ...end('first', [call('parent')]), answerText: 'Before' });
    collector.emitEvent({
      type: 'tool_run_end',
      call: call('parent'),
      response: 'Parent context',
      assistantResponses: [{ text: { content: 'Child display' } }],
      seconds: 0
    });
    collector.emitEvent({
      type: 'tool_run_end',
      call: call('parent'),
      response: 'Duplicate',
      assistantResponses: [{ text: { content: 'Duplicate child' } }],
      seconds: 0
    });
    collector.emitEvent({ ...end('second'), answerText: 'After' });
    expect(collector.assistantResponses).toMatchObject([
      { text: { content: 'Before' }, tools: [{ response: 'Parent context' }] },
      { displayOnly: true, text: { content: 'Child display' } },
      { text: { content: 'After' } }
    ]);
    expect(collector.assistantResponses[0].modelResponseId).not.toBe(
      collector.assistantResponses[2].modelResponseId
    );
  });

  it('persists failures without hiding details from model context', () => {
    const collector = createAgentLoopCoreAssistantEventCollector({ showReasoning: false });
    collector.emitEvent({ type: 'reasoning_delta', text: 'Private reasoning' });
    collector.emitEvent({
      type: 'tool_run_end',
      call: call('invalid', 'ask_user', 'invalid JSON'),
      response: 'Invalid arguments',
      hideInUI: true,
      seconds: 0
    });
    expect(collector.assistantResponses[0]).toMatchObject({
      hideInUI: true,
      tools: [{ params: 'invalid JSON', response: 'Invalid arguments', hideInUI: true }]
    });
    expect(collector.assistantResponses[0].tools?.[0]).not.toHaveProperty('hideDetails');
  });

  it('keeps activity-only records separate from complete model tool context', () => {
    const collector = createAgentLoopCoreAssistantEventCollector();
    collector.emitEvent({ type: 'tool_params', callId: 'unknown', argsDelta: 'ignored' });
    collector.emitEvent({
      type: 'tool_activity',
      callId: 'activity',
      toolName: 'read_file',
      status: 'running'
    });
    collector.emitEvent({
      type: 'tool_activity',
      callId: 'activity',
      toolName: 'read_file',
      status: 'done'
    });
    expect(collector.assistantResponses).toMatchObject([
      { tools: [{ id: 'activity', hideDetails: true, params: '', response: '' }] }
    ]);
  });

  it('stores raw Ask arguments once on tool_interactive', () => {
    const collector = createAgentLoopCoreAssistantEventCollector();
    const ask = {
      reason: 'Need input',
      blockerType: 'ambiguous_goal',
      questions: [
        {
          question: 'Which?',
          options: [
            { summary: 'A', value: 'A' },
            { summary: 'B', value: 'B' }
          ]
        }
      ]
    } as const;
    const argumentsText = JSON.stringify(ask, null, 2);
    const originalCall = call('ask', 'ask_user');
    originalCall.function.arguments = argumentsText;
    collector.emitEvent(end('ask-response', [originalCall]));
    collector.emitEvent({
      type: 'tool_interactive',
      call: {
        id: 'ask',
        type: 'function',
        function: { name: 'ask_user', arguments: argumentsText }
      },
      interactive: { type: 'agentAsk', params: { toolCallId: 'ask', arguments: argumentsText } }
    });
    collector.emitEvent({
      type: 'tool_run_end',
      call: call('ask', 'ask_user'),
      response: 'Waiting',
      seconds: 0
    });
    expect(collector.assistantResponses).toHaveLength(1);
    expect(collector.assistantResponses[0]).toMatchObject({
      interactive: { type: 'agentAsk', params: { toolCallId: 'ask', arguments: argumentsText } }
    });
    expect(collector.assistantResponses[0]).not.toHaveProperty('tools');
    expect(collector.assistantResponses[0]).not.toHaveProperty('agentAsk');
  });

  it('deduplicates checkpoints and separates the next response from compressed history', () => {
    const collector = createAgentLoopCoreAssistantEventCollector();
    collector.emitEvent({ type: 'answer_delta', text: 'Before' });
    const checkpoint = {
      type: 'after_message_compress' as const,
      modelName: 'Model',
      requestIds: ['compress'],
      seconds: 0,
      contextCheckpoint: 'Summary'
    };
    collector.emitEvent(checkpoint);
    collector.emitEvent(checkpoint);
    collector.emitEvent({ type: 'answer_delta', text: 'After' });
    expect(collector.assistantResponses).toMatchObject([
      { text: { content: 'Before' } },
      { contextCheckpoint: 'Summary', hideInUI: true },
      { text: { content: 'After' } }
    ]);
  });

  it.each(['close', 'error', 'content_filter', 'abnormal_close'] as const)(
    'drops unexecuted streaming partial tool cards when llm_request_end confirms empty toolCalls (%s)',
    (finishReason) => {
      const collector = createAgentLoopCoreAssistantEventCollector();
      collector.emitEvent({
        type: 'llm_request_start',
        responseId: finishReason,
        requestIndex: 1,
        modelName: 'Model'
      });
      collector.emitEvent({ type: 'answer_delta', text: 'partial answer' });
      collector.emitEvent({
        type: 'tool_call',
        call: call('partial', 'ask_user', '{"reason":"收集表单数据')
      });
      collector.emitEvent({
        type: 'tool_params',
        callId: 'partial',
        argsDelta: '","blockerType":"missing_required_input"'
      });
      collector.emitEvent({
        ...end(finishReason, []),
        responseId: finishReason,
        finishReason
      });

      expect(collector.assistantResponses).toHaveLength(1);
      expect(collector.assistantResponses[0]).toMatchObject({
        text: { content: 'partial answer' }
      });
      expect(collector.assistantResponses[0]).not.toHaveProperty('tools');
      expect(collector.assistantResponses[0]).not.toHaveProperty('toolCallIds');
      expect(AIChatItemValueSchema.safeParse(collector.assistantResponses[0]).success).toBe(true);
    }
  );

  it('trims dropped partial sibling tools on abnormal_close while keeping confirmed valid tools', () => {
    const collector = createAgentLoopCoreAssistantEventCollector();
    collector.emitEvent({
      type: 'llm_request_start',
      responseId: 'abn',
      requestIndex: 1,
      modelName: 'Model'
    });
    collector.emitEvent({ type: 'tool_call', call: call('good', 'search', '{"q":"ok"}') });
    collector.emitEvent({ type: 'tool_call', call: call('bad', 'search', '{"q":') });
    collector.emitEvent({
      ...end('abn', [call('good', 'search', '{"q":"ok"}')]),
      responseId: 'abn',
      finishReason: 'abnormal_close'
    });

    expect(collector.assistantResponses[0]).toMatchObject({
      toolCallIds: ['good'],
      tools: [expect.objectContaining({ id: 'good', params: '{"q":"ok"}' })]
    });
  });

  it('isolates persisted tool responses, visibility flags, and child values when distinct model steps reuse call_0', () => {
    const collector = createAgentLoopCoreAssistantEventCollector();
    const step1Call = call('call_0', 'search', '{"q":"order-1"}');
    const step2Call = call('call_0', 'read_tool_output', '{"spillId":"sp_1111222233334444"}');

    // Step 1: public tool with id='call_0'
    collector.emitEvent({
      type: 'llm_request_start',
      responseId: 'resp-step-1',
      requestIndex: 1,
      modelName: 'Model'
    });
    collector.emitEvent({ type: 'tool_call', call: step1Call });
    collector.emitEvent({
      ...end('req-step-1', [step1Call]),
      responseId: 'resp-step-1',
      finishReason: 'tool_calls'
    });
    collector.emitEvent({
      type: 'tool_run_end',
      call: step1Call,
      response: 'PUBLIC_STEP_1_RESULT',
      assistantResponses: [{ text: { content: 'Step 1 child' } }],
      seconds: 0
    });

    // Step 2: internal read_tool_output reusing id='call_0'
    collector.emitEvent({
      type: 'llm_request_start',
      responseId: 'resp-step-2',
      requestIndex: 2,
      modelName: 'Model'
    });
    collector.emitEvent({ type: 'tool_call', call: step2Call });
    collector.emitEvent({
      ...end('req-step-2', [step2Call]),
      responseId: 'resp-step-2',
      finishReason: 'tool_calls'
    });
    collector.emitEvent({
      type: 'tool_run_end',
      call: step2Call,
      response: 'INTERNAL_STEP_2_SECRET',
      internalOnly: true,
      seconds: 0
    });
    // Duplicate tool_run_end within Step 2 must still be ignored.
    collector.emitEvent({
      type: 'tool_run_end',
      call: call('call_0', 'read_tool_output', '{"spillId":"sp_1111222233334444"}'),
      response: 'DUPLICATE_IGNORED',
      seconds: 0
    });

    expect(collector.assistantResponses).toHaveLength(3);
    expect(collector.assistantResponses[0]).toMatchObject({
      modelResponseId: 'resp-step-1',
      tools: [
        expect.objectContaining({
          id: 'call_0',
          functionName: 'search',
          params: '{"q":"order-1"}',
          response: 'PUBLIC_STEP_1_RESULT'
        })
      ]
    });
    expect(collector.assistantResponses[0].tools?.[0]?.internalOnly).toBeUndefined();
    expect(collector.assistantResponses[1]).toMatchObject({
      displayOnly: true,
      text: { content: 'Step 1 child' }
    });
    expect(collector.assistantResponses[2]).toMatchObject({
      modelResponseId: 'resp-step-2',
      tools: [
        expect.objectContaining({
          id: 'call_0',
          functionName: 'read_tool_output',
          params: '{"spillId":"sp_1111222233334444"}',
          response: 'INTERNAL_STEP_2_SECRET',
          internalOnly: true
        })
      ]
    });
    expect(
      collector.assistantResponses.every((item) => AIChatItemValueSchema.safeParse(item).success)
    ).toBe(true);
  });

  it('keeps a single persisted text block when L4 silent retry emits after_message_compress mid-response', () => {
    const collector = createAgentLoopCoreAssistantEventCollector();

    collector.emitEvent({
      type: 'llm_request_start',
      responseId: 'resp-l4-retry',
      requestIndex: 1,
      modelName: 'Model'
    });
    collector.emitEvent({
      type: 'after_message_compress',
      modelName: 'Model',
      requestIds: ['req-l4-summary'],
      seconds: 0.2,
      contextCheckpoint: '<context_checkpoint>UI summary.</context_checkpoint>'
    });
    collector.emitEvent({ type: 'answer_delta', text: 'L4_SILENT_OK_' });
    collector.emitEvent({ type: 'answer_delta', text: '7404a0' });
    collector.emitEvent({
      ...end('req-l4-retry-ok', []),
      responseId: 'resp-l4-retry',
      answerText: 'L4_SILENT_OK_7404a0',
      assistantMessage: {
        role: 'assistant',
        content: 'L4_SILENT_OK_7404a0'
      },
      finishReason: 'stop'
    });

    const visibleTextBlocks = collector.assistantResponses.filter(
      (item) => !item.hideInUI && item.text?.content
    );
    expect(visibleTextBlocks).toHaveLength(1);
    expect(collector.assistantResponses).toMatchObject([
      {
        contextCheckpoint: '<context_checkpoint>UI summary.</context_checkpoint>',
        hideInUI: true
      },
      {
        modelResponseId: 'resp-l4-retry',
        text: { content: 'L4_SILENT_OK_7404a0' },
        hideInUI: false
      }
    ]);
    expect(
      collector.assistantResponses.every((item) => AIChatItemValueSchema.safeParse(item).success)
    ).toBe(true);
  });
});
