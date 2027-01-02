import { ChatCompletionRequestMessageRoleEnum } from '@fastgpt/global/core/ai/constants';
import type { ChatCompletionMessageParam } from '@fastgpt/global/core/ai/llm/type';
import { countGptMessagesTokensBatch } from '@fastgpt/service/common/string/tiktoken/index';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@fastgpt/service/common/string/tiktoken/index', () => {
  const estimateTextTokens = (text: string) => Math.ceil((text?.length ?? 0) / 3);
  return {
    countPromptTokens: vi.fn(async (text = '') => estimateTextTokens(String(text))),
    countGptMessagesTokens: vi.fn(
      async ({ messages = [], tools = [] }: { messages?: unknown[]; tools?: unknown[] }) =>
        estimateTextTokens(JSON.stringify(messages) + JSON.stringify(tools))
    ),
    countGptMessagesTokensBatch: vi.fn(async (groups: unknown[][]) =>
      groups.map((group) => estimateTextTokens(JSON.stringify(group)))
    )
  };
});
import {
  calculateContextBudget,
  createTokenCalibrationTracker,
  estimateMediaHeuristicTokens,
  TOOL_RESPONSE_SPILL_HARD_CAP_TOKENS
} from '@fastgpt/service/core/ai/llm/compress/budget';
import {
  pruneHistoryMessages,
  stripCompletedTurnReasoning
} from '@fastgpt/service/core/ai/llm/compress/prune';
import {
  buildBoundedCheckpointUserPrompt,
  sanitizeCheckpointTailForPersistence,
  splitPrefixAndRetainedTail
} from '@fastgpt/service/core/ai/llm/compress/checkpoint';
import {
  buildEmergencyFallbackCheckpoint,
  formatActiveToolOutputRefsBlock,
  isContextOverflowError
} from '@fastgpt/service/core/ai/llm/compress/overflow';
import {
  filterGPTMessageByMaxContext,
  isContextCheckpointMessage
} from '@fastgpt/service/core/ai/llm/utils';
import { createInMemoryToolOutputSpillStore } from '@fastgpt/service/core/ai/llm/agentLoop/domain/systemTool/toolOutput/store';

describe('Context Compression Pipeline (P1 & P2 modules)', () => {
  it('calculates unified budget with explicit maxResponse deduction and 16k hard cap for 1M context', () => {
    const millionBudget = calculateContextBudget({
      maxContext: 1_000_000,
      maxTokens: 16_384
    });
    expect(millionBudget.toolSpillDirectReturnLimit).toBe(TOOL_RESPONSE_SPILL_HARD_CAP_TOKENS);
    expect(millionBudget.effectiveInputLimit).toBeLessThan(1_000_000 - 16_384);
    expect(millionBudget.l2TargetTokens).toBeLessThan(millionBudget.l2TriggerTokens);

    const tightBudget = calculateContextBudget({
      maxContext: 16_000,
      maxTokens: 4_096
    });
    expect(tightBudget.effectiveInputLimit).toBeLessThanOrEqual(16_000 - 4_096);
  });

  it('calibrates upstream prompt_tokens safely and ignores media, continuation, and fallback turns', () => {
    const tracker = createTokenCalibrationTracker();
    expect(tracker.getRatio()).toBe(1);

    // Ignores media turns and continuations.
    tracker.recordUpstreamUsage({
      rawPromptTokens: 4000,
      localTextTokens: 1000,
      hadMedia: true
    });
    expect(tracker.getRatio()).toBe(1);

    tracker.recordUpstreamUsage({
      rawPromptTokens: 4000,
      localTextTokens: 1000,
      hadContinuations: true
    });
    expect(tracker.getRatio()).toBe(1);

    // Pure text turn calibrates smoothly via EMA (clamped to [0.7, 1.8]).
    tracker.recordUpstreamUsage({
      rawPromptTokens: 1500,
      localTextTokens: 1000,
      hadMedia: false,
      hadContinuations: false
    });
    expect(tracker.getRatio()).toBeGreaterThan(1.2);
    expect(tracker.getRatio()).toBeLessThanOrEqual(1.8);

    const estimated = tracker.estimateEffectiveTokens({
      localTextTokens: 1000,
      mediaHeuristicTokens: 2000
    });
    expect(estimated).toBeGreaterThan(3200);

    tracker.reset();
    expect(tracker.getRatio()).toBe(1);
  });

  it('strips reasoning_content only from completed prior turns while keeping current-turn interleaved thinking', () => {
    const messages: ChatCompletionMessageParam[] = [
      { role: ChatCompletionRequestMessageRoleEnum.System, content: 'sys' },
      { role: ChatCompletionRequestMessageRoleEnum.User, content: 'turn 1 question' },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'turn 1 old reasoning',
        content: 'turn 1 answer'
      },
      { role: ChatCompletionRequestMessageRoleEnum.User, content: 'turn 2 question' },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'turn 2 active reasoning',
        tool_calls: [
          {
            id: 'call_active',
            type: 'function',
            function: { name: 'search', arguments: '{}' }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_active',
        content: 'search result'
      }
    ];

    const { messages: stripped, strippedCount } = stripCompletedTurnReasoning({ messages });
    expect(strippedCount).toBe(1);
    expect(stripped[2].reasoning_content).toBeUndefined();
    expect(stripped[4].reasoning_content).toBe('turn 2 active reasoning');
  });

  it('L2 prune backfills spill snapshots, offloads old media, protects recent turns, and handles deep single-turn loops', async () => {
    const spillStore = createInMemoryToolOutputSpillStore();
    const bigToolPayload = JSON.stringify({ data: 'x'.repeat(4000) });

    const multiTurnMessages: ChatCompletionMessageParam[] = [
      { role: ChatCompletionRequestMessageRoleEnum.System, content: 'sys' },
      {
        role: ChatCompletionRequestMessageRoleEnum.User,
        content: [
          { type: 'text', text: 'turn 1 with image' },
          { type: 'image_url', image_url: { url: 'https://example.com/old.png' } }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        tool_calls: [
          { id: 'c_old', type: 'function', function: { name: 'fetch', arguments: '{}' } }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'c_old',
        content: bigToolPayload
      },
      { role: ChatCompletionRequestMessageRoleEnum.Assistant, content: 'turn 1 done' },
      { role: ChatCompletionRequestMessageRoleEnum.User, content: 'turn 2 question' },
      { role: ChatCompletionRequestMessageRoleEnum.Assistant, content: 'turn 2 answer' },
      { role: ChatCompletionRequestMessageRoleEnum.User, content: 'turn 3 current question' }
    ];

    const multiRes = await pruneHistoryMessages({
      messages: multiTurnMessages,
      triggerTokens: 500,
      targetTokens: 200,
      spillStore
    });

    expect(multiRes.pruned).toBe(true);
    expect(multiRes.prunedToolCount).toBe(1);
    expect(multiRes.offloadedMediaCount).toBe(1);
    expect(multiRes.prunedToolCalls['t:1:c_old#0']).toContain('spillId=sp_');
    expect(estimateMediaHeuristicTokens(multiRes.messages)).toBe(0);
    // Protected turns 2 & 3 remain untouched.
    expect(multiRes.messages[5]).toEqual(multiTurnMessages[5]);
    expect(multiRes.messages[7]).toEqual(multiTurnMessages[7]);

    // Single-turn deep tool loop (only 1 user turn, 4 tool steps) still prunes older steps while protecting last 2.
    const deepSingleTurn: ChatCompletionMessageParam[] = [
      { role: ChatCompletionRequestMessageRoleEnum.User, content: 'deep research' },
      ...Array.from({ length: 4 }, (_, i) => [
        {
          role: ChatCompletionRequestMessageRoleEnum.Assistant as const,
          tool_calls: [
            {
              id: `step_${i}`,
              type: 'function' as const,
              function: { name: 'search', arguments: '{}' }
            }
          ]
        },
        {
          role: ChatCompletionRequestMessageRoleEnum.Tool as const,
          tool_call_id: `step_${i}`,
          content: `Huge step ${i} payload: ${'abcdef '.repeat(450)}`
        }
      ]).flat()
    ];

    const singleTurnRes = await pruneHistoryMessages({
      messages: deepSingleTurn,
      triggerTokens: 500,
      targetTokens: 200,
      spillStore
    });
    expect(singleTurnRes.pruned).toBe(true);
    expect(singleTurnRes.prunedToolCalls['t:1:step_0#0']).toContain('spillId=sp_');
    expect(singleTurnRes.prunedToolCalls['t:1:step_1#0']).toContain('spillId=sp_');
    // Last 2 steps (step_2 & step_3) remain protected!
    expect(singleTurnRes.prunedToolCalls['t:1:step_2#0']).toBeUndefined();
    expect(singleTurnRes.prunedToolCalls['t:1:step_3#0']).toBeUndefined();
  });

  it('splits prefix/tail cleanly, sanitizes checkpoint tail (<=128 KiB, strips base64, preserves reasoning_content), and caps summary prompt', async () => {
    const messages: ChatCompletionMessageParam[] = [
      { role: ChatCompletionRequestMessageRoleEnum.User, content: 'turn 1' },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'secret chain of thought',
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }]
      },
      { role: ChatCompletionRequestMessageRoleEnum.Tool, tool_call_id: 'c1', content: 'result 1' },
      { role: ChatCompletionRequestMessageRoleEnum.Assistant, content: 'answer 1' },
      {
        role: ChatCompletionRequestMessageRoleEnum.User,
        content: [
          { type: 'text', text: 'turn 2 with inline image' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA1234' } }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'tail reasoning preserved for tool replay',
        content: 'turn 2 reply'
      }
    ];

    vi.mocked(countGptMessagesTokensBatch).mockClear();
    const { prefixToCompact, retainedTail } = await splitPrefixAndRetainedTail({
      otherMessages: messages,
      retainTailTokens: 400
    });
    // 整段历史只派发一次计数，工具调用与响应必须作为同一个原子组保留。
    expect(countGptMessagesTokensBatch).toHaveBeenCalledExactlyOnceWith(
      [[messages[0]], [messages[1], messages[2]], [messages[3]], [messages[4]], [messages[5]]],
      'agent_compression'
    );
    expect(prefixToCompact.length).toBeGreaterThan(0);
    expect(retainedTail.length).toBeGreaterThan(0);
    expect(retainedTail[0].role).toBe(ChatCompletionRequestMessageRoleEnum.User);

    const sanitized = sanitizeCheckpointTailForPersistence({ messages: retainedTail });
    const serialized = JSON.stringify(sanitized);
    expect(serialized).not.toContain('data:image/png;base64');
    expect(serialized).toContain('tail reasoning preserved for tool replay');
    expect(Buffer.byteLength(serialized, 'utf-8')).toBeLessThanOrEqual(128 * 1024);

    // Oversized reasoning_content on an older tail unit causes that whole unit to be dropped cleanly under maxBytes
    // instead of leaving an assistant message missing reasoning_content.
    const capped = sanitizeCheckpointTailForPersistence({
      messages: [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'old turn' },
        {
          role: ChatCompletionRequestMessageRoleEnum.Assistant,
          reasoning_content: 'R'.repeat(2000),
          content: 'old reply'
        },
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'latest turn' },
        {
          role: ChatCompletionRequestMessageRoleEnum.Assistant,
          reasoning_content: 'short latest reasoning',
          content: 'latest reply'
        }
      ],
      maxBytes: 400
    });
    expect(capped).toEqual([
      { role: ChatCompletionRequestMessageRoleEnum.User, content: 'latest turn' },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'short latest reasoning',
        content: 'latest reply'
      }
    ]);

    // Bounded checkpoint user prompt falls back and truncates cleanly when history is huge.
    const hugePrompt = await buildBoundedCheckpointUserPrompt({
      messages: [{ role: ChatCompletionRequestMessageRoleEnum.User, content: 'A'.repeat(40_000) }],
      maxInputTokens: 600
    });
    expect(hugePrompt.length).toBeLessThan(600 * 6);
  });

  it('classifies real overflow errors accurately while rejecting 429/TPM and max_tokens config errors', () => {
    expect(
      isContextOverflowError(new Error('prompt is too long: 210456 tokens > 200000 maximum'))
    ).toBe(true);
    expect(
      isContextOverflowError({
        status: 400,
        code: 'context_length_exceeded',
        message: 'maximum context length is 128000 tokens'
      })
    ).toBe(true);
    expect(
      isContextOverflowError(
        new Error('input token count exceeds the maximum number of tokens allowed')
      )
    ).toBe(true);
    expect(
      isContextOverflowError({
        status: 400,
        code: 'invalid_request_error',
        type: 'invalid_request_error',
        message:
          "This model's maximum context length is 128000 tokens. However, your messages (including image patches) resulted in 140000 tokens."
      })
    ).toBe(true);
    expect(
      isContextOverflowError({
        status: 400,
        code: 'invalid_request_error',
        type: 'invalid_request_error',
        message: 'After processing image patches, the input token count exceeds the limit.'
      })
    ).toBe(true);

    // Must reject image patch limit errors (deterministic invalidImage, not context overflow).
    expect(
      isContextOverflowError({
        status: 400,
        code: 'invalid_value',
        type: 'invalid_request_error',
        param: 'input',
        message:
          'The image you provided requires 101232 patches after processing, exceeding the limit of 30000.'
      })
    ).toBe(false);

    // Must reject rate limits / TPM / max_tokens parameter errors.
    expect(
      isContextOverflowError({
        status: 429,
        message: 'Rate limit reached for tokens per min (TPM)'
      })
    ).toBe(false);
    expect(isContextOverflowError(new Error('max_tokens must be at most 8192'))).toBe(false);
    expect(isContextOverflowError(new Error('Incorrect API key provided'))).toBe(false);

    const emergency = buildEmergencyFallbackCheckpoint({
      activeSpillRefs: [
        {
          spillId: 'sp_0123456789abcdef01234567',
          toolName: 'list_tickets',
          callId: 'c1',
          format: 'json',
          byteLength: 50000,
          charLength: 50000,
          createdAt: 1,
          expiresAt: 2
        }
      ],
      checkpointContext: '<workflow_context>task_1</workflow_context>',
      latestUserText: 'Find T-300'
    });
    expect(emergency).toContain('<active_tool_output_refs>');
    expect(emergency).toContain('<context_checkpoint>');
    expect(emergency).toContain('<workflow_context>task_1</workflow_context>');
    expect(
      isContextCheckpointMessage({
        role: ChatCompletionRequestMessageRoleEnum.User,
        content: emergency,
        hideInUI: true
      })
    ).toBe(true);
  });

  it('filterGPTMessageByMaxContext preserves leading non-user tail messages after a checkpoint', async () => {
    const checkpointMsg: ChatCompletionMessageParam = {
      role: ChatCompletionRequestMessageRoleEnum.User,
      content: `${formatActiveToolOutputRefsBlock([])}<context_checkpoint>Summary</context_checkpoint>\n<extra>ctx</extra>`,
      hideInUI: true
    };
    const messages: ChatCompletionMessageParam[] = [
      { role: ChatCompletionRequestMessageRoleEnum.System, content: 'sys' },
      checkpointMsg,
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        tool_calls: [
          { id: 'c_tail', type: 'function', function: { name: 'search', arguments: '{}' } }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'c_tail',
        content: 'tail tool result'
      },
      { role: ChatCompletionRequestMessageRoleEnum.Assistant, content: 'tail assistant text' }
    ];

    const filtered = await filterGPTMessageByMaxContext({
      messages,
      maxContext: 10000
    });

    expect(filtered).toHaveLength(5);
    expect(filtered[1]).toEqual(checkpointMsg);
    expect(filtered[2].role).toBe(ChatCompletionRequestMessageRoleEnum.Assistant);
    expect(filtered[3].role).toBe(ChatCompletionRequestMessageRoleEnum.Tool);
    expect(filtered[4].role).toBe(ChatCompletionRequestMessageRoleEnum.Assistant);
  });

  it('sanitizeCheckpointTailForPersistence strips raw base64 input_audio data without data: prefix', () => {
    const rawAudioBase64 = 'UklGRiQAAABXQVZFZm10IBAAAAABAAEA'.repeat(6000);
    const tailMessages: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.User,
        content: [
          { type: 'text', text: 'Please summarize this voice note.' },
          {
            type: 'input_audio',
            input_audio: {
              data: rawAudioBase64,
              format: 'wav'
            }
          }
        ]
      }
    ];

    const sanitized = sanitizeCheckpointTailForPersistence({
      messages: tailMessages
    });

    expect(sanitized).toHaveLength(1);
    const serialized = JSON.stringify(sanitized);
    expect(serialized).toContain('Please summarize this voice note.');
    expect(serialized).toContain('[Inline base64 audio omitted from checkpoint tail]');
    expect(serialized).not.toContain('UklGRiQAAABXQVZF');
    expect(Buffer.byteLength(serialized, 'utf-8')).toBeLessThan(128 * 1024);
  });

  it('moves oversized (>128 KiB) tail messages into prefixToCompact before summary and preserves hidden server continuation user messages', async () => {
    const hugeUserMsg: ChatCompletionMessageParam = {
      role: ChatCompletionRequestMessageRoleEnum.User,
      content: 'X'.repeat(140_000)
    };
    const otherMessages: ChatCompletionMessageParam[] = [
      { role: ChatCompletionRequestMessageRoleEnum.User, content: 'turn 1' },
      { role: ChatCompletionRequestMessageRoleEnum.Assistant, content: 'answer 1' },
      hugeUserMsg
    ];

    const split = await splitPrefixAndRetainedTail({
      otherMessages,
      retainTailTokens: 80_000
    });
    expect(split.sanitizedTail).toEqual([]);
    expect(split.retainedTail).toEqual([]);
    expect(split.prefixToCompact).toContain(hugeUserMsg);

    const tailWithContinuation: ChatCompletionMessageParam[] = [
      {
        role: ChatCompletionRequestMessageRoleEnum.User,
        content: '<context_checkpoint>Old checkpoint to dedupe</context_checkpoint>',
        hideInUI: true
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.User,
        content: '请继续完成候选工作流交付。',
        hideInUI: true
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: '正在交付候选工作流'
      }
    ];
    const sanitized = sanitizeCheckpointTailForPersistence({ messages: tailWithContinuation });
    expect(sanitized).toHaveLength(2);
    expect(sanitized[0]).toMatchObject({
      role: ChatCompletionRequestMessageRoleEnum.User,
      content: '请继续完成候选工作流交付。',
      hideInUI: true
    });
  });

  it('enforces real token budget (including system prompt) on dense Chinese summary prompts', async () => {
    const { countPromptTokens } = await import('@fastgpt/service/common/string/tiktoken');
    const chineseOrders = Array.from(
      { length: 400 },
      (_, i) =>
        `订单编号ORD-${10000 + i}：客户张三采购企业版知识库套餐，金额人民币9800元，状态待审批。`
    ).join('\n');
    const systemPrompt = '你是上下文压缩助手，请输出严格结构化的 checkpoint 摘要。'.repeat(20);
    const maxInputTokens = 4096;

    const userPrompt = await buildBoundedCheckpointUserPrompt({
      messages: [{ role: ChatCompletionRequestMessageRoleEnum.User, content: chineseOrders }],
      outputTokenLimit: 800,
      maxInputTokens,
      systemPrompt
    });

    const totalTokens =
      (await countPromptTokens(systemPrompt)) + (await countPromptTokens(userPrompt));
    expect(totalTokens).toBeLessThanOrEqual(maxInputTokens);
  });
});
