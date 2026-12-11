import {
  ChatCompletionRequestMessageRoleEnum,
  ModelTypeEnum
} from '@fastgpt/global/core/ai/constants';
import type { LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';
import type {
  ChatCompletionMessageParam,
  ChatCompletionTool
} from '@fastgpt/global/core/ai/llm/type';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mockCreateLLMResponseQueue, text, toolCall } from './_mocks/llmQueue';

const { createLLMResponseMock } = vi.hoisted(() => ({
  createLLMResponseMock: vi.fn()
}));

vi.mock('@fastgpt/service/common/string/tiktoken/index', () => {
  const estimateTextTokens = (text: string) => Math.ceil((text?.length ?? 0) / 3);
  return {
    countPromptTokens: vi.fn(async (text = '') => estimateTextTokens(String(text))),
    countGptMessagesTokens: vi.fn(
      async ({ messages = [], tools = [] }: { messages?: unknown[]; tools?: unknown[] }) =>
        estimateTextTokens(JSON.stringify(messages) + JSON.stringify(tools))
    )
  };
});

vi.mock('@fastgpt/service/core/ai/llm/request', () => ({
  createLLMResponse: createLLMResponseMock
}));

vi.mock('@fastgpt/service/support/wallet/usage/utils', () => ({
  formatModelChars2Points: vi.fn(() => ({
    totalPoints: 1
  }))
}));

vi.mock('@fastgpt/service/core/plugin/moderation/modelInput', () => ({
  checkToolResultModeration: vi.fn(async ({ response }) => response),
  isToolResultModerated: vi.fn(() => false),
  markToolResultModerated: vi.fn(),
  sanitizeModeratedToolNodeResponse: vi.fn((metadata) => metadata)
}));

import { runFastAgentLoop } from '@fastgpt/service/core/ai/llm/agentLoop/provider/fastAgent';
import {
  createInMemoryToolOutputSpillStore,
  type AgentToolOutputSpillStore
} from '@fastgpt/service/core/ai/llm/agentLoop/domain/systemTool/toolOutput/store';
import { extractSpillIdFromToolResponse } from '@fastgpt/service/core/ai/llm/agentLoop/domain/systemTool/toolOutput/query';
import {
  executeReadToolOutputTool,
  createPerLoopSpillReader,
  READ_TOOL_OUTPUT_TOOL_NAME
} from '@fastgpt/service/core/ai/llm/agentLoop/domain/systemTool/toolOutput';

const compactModel = {
  modelId: '68ad85a7463006c963799a05',
  type: ModelTypeEnum.llm,
  provider: 'openai',
  model: 'gpt-4o-mini',
  name: 'GPT-4o-mini',
  isActive: true,
  scope: 'system' as const,
  config: {
    maxContext: 16000,
    maxResponse: 2048,
    quoteMaxToken: 8000,
    functionCall: true,
    toolChoice: true,
    reasoning: false
  }
} as LLMModelDataType;

const listTicketsTool: ChatCompletionTool = {
  type: 'function',
  function: {
    name: 'list_tickets',
    description: 'List support tickets',
    parameters: {
      type: 'object',
      properties: {}
    }
  }
};

describe('Tool Output Spill & read_tool_output (P0 Acceptance)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('T-300 acceptance: reads immutable spilled snapshot across upstream mutation without re-calling upstream tool', async () => {
    const spillStore = createInMemoryToolOutputSpillStore();
    const liveTickets = [
      {
        id: 'T-100',
        status: 'closed',
        owner: 'alice',
        body: `First ticket resolved cleanly. ${'Detailed log line for T-100. '.repeat(220)}`
      },
      {
        id: 'T-200',
        status: 'pending',
        owner: 'bob',
        body: `Waiting on vendor confirmation. ${'Detailed log line for T-200. '.repeat(220)}`
      },
      {
        id: 'T-300',
        status: 'open',
        owner: 'charlie',
        body: `Database failover stalled on replica 2 due to lock contention. ${'Replica trace details for T-300. '.repeat(240)}`
      },
      {
        id: 'T-400',
        status: 'triaged',
        owner: 'dana',
        body: `Frontend cache key mismatch under high concurrency. ${'Trace details for T-400. '.repeat(220)}`
      }
    ];

    const executeTool = vi.fn(async ({ call }) => {
      if (call.function.name === 'list_tickets') {
        return {
          response: JSON.stringify({ tickets: liveTickets }),
          assistantMessages: [],
          usages: []
        };
      }
      throw new Error(`Unexpected tool: ${call.function.name}`);
    });

    let capturedSpillId = '';

    mockCreateLLMResponseQueue(createLLMResponseMock, [
      ({ body }) => {
        // Non-sandbox agent with runtime tool registers read_tool_output automatically.
        expect(body.tools?.some((t) => t.function.name === READ_TOOL_OUTPUT_TOOL_NAME)).toBe(true);
        return toolCall({ id: 'call_list_tickets', name: 'list_tickets', args: {} });
      },
      ({ body }) => {
        const toolMsg = body.messages.find(
          (m) =>
            m.role === ChatCompletionRequestMessageRoleEnum.Tool &&
            m.tool_call_id === 'call_list_tickets'
        );
        expect(typeof toolMsg?.content).toBe('string');
        const toolText = String(toolMsg?.content ?? '');
        const spillId = extractSpillIdFromToolResponse(toolText);
        expect(spillId).toBeTruthy();
        capturedSpillId = spillId!;
        // Record-preserving JSON preview must keep T-300 discoverable without LLM compression.
        expect(toolText).toContain('T-300');
        expect(toolText).toContain(READ_TOOL_OUTPUT_TOOL_NAME);

        return toolCall({
          id: 'call_read_1',
          name: READ_TOOL_OUTPUT_TOOL_NAME,
          args: {
            spillId: capturedSpillId,
            path: 'tickets',
            where: { id: 'T-300' },
            fields: ['id', 'status', 'body'],
            maxChars: 500
          }
        });
      },
      ({ body }) => {
        const read1Msg = body.messages.find(
          (m) =>
            m.role === ChatCompletionRequestMessageRoleEnum.Tool && m.tool_call_id === 'call_read_1'
        );
        const parsed1 = JSON.parse(String(read1Msg?.content ?? '{}'));
        expect(parsed1.mode).toBe('json_array');
        expect(parsed1.matchedCount).toBe(1);
        expect(parsed1.items).toHaveLength(1);
        expect(parsed1.items[0].id).toBe('T-300');
        expect(parsed1.items[0].status).toBe('open');
        expect(parsed1.items[0].body).toContain(
          'Database failover stalled on replica 2 due to lock contention.'
        );
        // Must not leak unrelated tickets.
        expect(JSON.stringify(parsed1.items)).not.toContain('T-100');
        expect(JSON.stringify(parsed1.items)).not.toContain('T-400');

        // Mutate live upstream ticket AFTER the first read!
        liveTickets[2].status = 'closed';
        liveTickets[2].body = 'MUTATED_AFTER_SNAPSHOT';

        return toolCall({
          id: 'call_read_2',
          name: READ_TOOL_OUTPUT_TOOL_NAME,
          args: {
            spillId: capturedSpillId,
            path: 'tickets',
            where: { id: 'T-300' },
            fields: ['id', 'status', 'body'],
            maxChars: 500
          }
        });
      },
      ({ body }) => {
        const read2Msg = body.messages.find(
          (m) =>
            m.role === ChatCompletionRequestMessageRoleEnum.Tool && m.tool_call_id === 'call_read_2'
        );
        const parsed2 = JSON.parse(String(read2Msg?.content ?? '{}'));
        expect(parsed2.mode).toBe('json_array');
        // Must STILL read the immutable snapshot from call_list_tickets!
        expect(parsed2.items[0].status).toBe('open');
        expect(parsed2.items[0].body).toContain(
          'Database failover stalled on replica 2 due to lock contention.'
        );
        expect(parsed2.items[0].body).not.toContain('MUTATED_AFTER_SNAPSHOT');

        return text({
          requestId: 'req_final',
          content: 'Ticket T-300 is open: Database failover stalled on replica 2.'
        });
      }
    ]);

    const result = await runFastAgentLoop({
      input: {
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: 'Check ticket T-300 status and first sentence of body.'
          }
        ]
      },
      runtime: {
        teamId: 'team-1',
        llmParams: { model: compactModel, stream: false },
        systemTools: {
          toolOutputSpill: { enabled: true, store: spillStore }
        },
        toolCatalog: { runtimeTools: [listTicketsTool], batchToolSize: 5 },
        executeTool
      }
    });

    expect(result.status).toBe('done');
    expect(executeTool).toHaveBeenCalledTimes(1);
    // Exactly 4 main-agent turns, ZERO LLM tool-compression calls.
    expect(createLLMResponseMock).toHaveBeenCalledTimes(4);
  });

  it('batches concurrent read_tool_output calls and deduplicates in-flight snapshot reads', async () => {
    const baseStore = createInMemoryToolOutputSpillStore();
    const rawPayload = JSON.stringify({
      tickets: [
        { id: 'A', status: 'open', note: 'Alpha '.repeat(400) },
        { id: 'B', status: 'closed', note: 'Beta '.repeat(400) },
        { id: 'C', status: 'pending', note: 'Gamma '.repeat(400) }
      ]
    });
    const saveResult = await baseStore.save({
      content: rawPayload,
      toolName: 'list_tickets',
      callId: 'call_seed',
      format: 'json'
    });
    expect(saveResult.ok).toBe(true);
    const spillId = saveResult.ok ? saveResult.ref.spillId : '';

    const readSpy = vi.fn(async (id: string) => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      return baseStore.read(id);
    });
    const spyStore: AgentToolOutputSpillStore = {
      save: baseStore.save,
      read: readSpy,
      listActiveRefs: baseStore.listActiveRefs
    };

    mockCreateLLMResponseQueue(createLLMResponseMock, [
      {
        requestId: 'req_parallel_reads',
        finishReason: 'tool_calls',
        inputTokens: 100,
        outputTokens: 50,
        toolCalls: [
          {
            id: 'r1',
            type: 'function',
            function: {
              name: READ_TOOL_OUTPUT_TOOL_NAME,
              arguments: JSON.stringify({
                spillId,
                path: 'tickets',
                where: { id: 'A' },
                fields: ['id', 'status']
              })
            }
          },
          {
            id: 'r2',
            type: 'function',
            function: {
              name: READ_TOOL_OUTPUT_TOOL_NAME,
              arguments: JSON.stringify({
                spillId,
                path: 'tickets',
                where: { id: 'B' },
                fields: ['id', 'status']
              })
            }
          },
          {
            id: 'r3',
            type: 'function',
            function: {
              name: READ_TOOL_OUTPUT_TOOL_NAME,
              arguments: JSON.stringify({
                spillId,
                path: 'tickets',
                where: { id: 'C' },
                fields: ['id', 'status']
              })
            }
          }
        ]
      },
      ({ body }) => {
        const toolMsgs = body.messages.filter(
          (m) => m.role === ChatCompletionRequestMessageRoleEnum.Tool
        );
        expect(toolMsgs).toHaveLength(3);
        const statuses = toolMsgs.map((m) => JSON.parse(String(m.content)).items[0].status);
        expect(statuses).toEqual(['open', 'closed', 'pending']);
        return text({ requestId: 'req_done', content: 'All three statuses retrieved.' });
      }
    ]);

    const result = await runFastAgentLoop({
      input: {
        messages: [{ role: ChatCompletionRequestMessageRoleEnum.User, content: 'Read A, B, C' }]
      },
      runtime: {
        teamId: 'team-1',
        llmParams: { model: compactModel, stream: false },
        systemTools: {
          toolOutputSpill: { enabled: true, store: spyStore }
        },
        toolCatalog: { runtimeTools: [listTicketsTool], batchToolSize: 5 },
        executeTool: vi.fn()
      }
    });

    expect(result.status).toBe('done');
    // Concurrent reads for the same spillId must coalesce into a single store.read call!
    expect(readSpy).toHaveBeenCalledTimes(1);
  });

  it('registers read_tool_output for read_files-only agents and spills large read_files payloads', async () => {
    const spillStore = createInMemoryToolOutputSpillStore();
    const largeDocContent = [
      ...Array.from(
        { length: 200 },
        (_, i) => `Line ${i + 1}: routine specification prose for section ${i}.`
      ),
      'Line 201: CRITICAL_NEEDLE_VALUE = 42_991_007',
      ...Array.from({ length: 200 }, (_, i) => `Line ${i + 202}: trailing appendix paragraph ${i}.`)
    ].join('\n');

    let readFilesSpillId = '';
    mockCreateLLMResponseQueue(createLLMResponseMock, [
      ({ body }) => {
        expect(body.tools?.some((t) => t.function.name === READ_TOOL_OUTPUT_TOOL_NAME)).toBe(true);
        return toolCall({
          id: 'call_read_files',
          name: 'read_files',
          args: { fileIndexList: [0] }
        });
      },
      ({ body }) => {
        const toolMsg = body.messages.find(
          (m) =>
            m.role === ChatCompletionRequestMessageRoleEnum.Tool &&
            m.tool_call_id === 'call_read_files'
        );
        const spillId = extractSpillIdFromToolResponse(String(toolMsg?.content ?? ''));
        expect(spillId).toBeTruthy();
        readFilesSpillId = spillId!;

        return toolCall({
          id: 'call_search_doc',
          name: READ_TOOL_OUTPUT_TOOL_NAME,
          args: {
            spillId: readFilesSpillId,
            path: '[0].content',
            search: 'CRITICAL_NEEDLE_VALUE'
          }
        });
      },
      ({ body }) => {
        const searchMsg = body.messages.find(
          (m) =>
            m.role === ChatCompletionRequestMessageRoleEnum.Tool &&
            m.tool_call_id === 'call_search_doc'
        );
        const parsed = JSON.parse(String(searchMsg?.content ?? '{}'));
        expect(parsed.mode).toBe('text_search');
        expect(parsed.totalMatches).toBe(1);
        expect(parsed.matches[0].content).toContain('201: ');
        expect(parsed.matches[0].content).toContain('42_991_007');
        return text({ requestId: 'req_rf_done', content: 'Found 42_991_007 on line 201.' });
      }
    ]);

    const result = await runFastAgentLoop({
      input: {
        messages: [
          { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Find the needle in file 0' }
        ]
      },
      runtime: {
        teamId: 'team-1',
        llmParams: { model: compactModel, stream: false },
        systemTools: {
          readFile: {
            enabled: true,
            maxFileAmount: 5,
            execute: vi.fn(async () => ({
              response: JSON.stringify([{ name: 'spec.md', content: largeDocContent }]),
              usages: []
            }))
          },
          toolOutputSpill: { enabled: true, store: spillStore }
        },
        toolCatalog: { runtimeTools: [] },
        executeTool: vi.fn()
      }
    });

    expect(result.status).toBe('done');
  });

  it('spills oversized interactive tool resume responses and preserves image parts', async () => {
    const spillStore = createInMemoryToolOutputSpillStore();
    const imagePart = {
      type: 'image_url' as const,
      image_url: { url: 'https://example.com/diagram.png' }
    };
    const hugeInteractivePayload = JSON.stringify({
      records: Array.from({ length: 80 }, (_, i) => ({
        id: `REC-${i}`,
        summary: `Detailed interactive sub-workflow record ${i} `.repeat(10)
      }))
    });

    mockCreateLLMResponseQueue(createLLMResponseMock, [
      ({ body }) => {
        const resumedMsg = body.messages.find(
          (m) =>
            m.role === ChatCompletionRequestMessageRoleEnum.Tool &&
            m.tool_call_id === 'call_inter_1'
        );
        expect(Array.isArray(resumedMsg?.content)).toBe(true);
        const parts = resumedMsg?.content as Array<{
          type: string;
          text?: string;
          image_url?: { url: string };
        }>;
        expect(parts).toHaveLength(2);
        expect(parts[0].type).toBe('text');
        expect(extractSpillIdFromToolResponse(parts[0].text ?? '')).toBeTruthy();
        expect(parts[1]).toEqual(imagePart);
        return text({ requestId: 'req_inter_done', content: 'Interactive result processed.' });
      }
    ]);

    const initialMessages: ChatCompletionMessageParam[] = [
      { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Run interactive workflow' },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        tool_calls: [
          {
            id: 'call_inter_1',
            type: 'function',
            function: { name: 'sub_workflow', arguments: '{}' }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_inter_1',
        content: 'Waiting...'
      }
    ];

    const result = await runFastAgentLoop({
      input: {
        messages: initialMessages,
        childrenInteractiveParams: {
          toolCallId: 'call_inter_1'
        }
      },
      runtime: {
        teamId: 'team-1',
        llmParams: { model: compactModel, stream: false },
        systemTools: {
          toolOutputSpill: { enabled: true, store: spillStore }
        },
        toolCatalog: { runtimeTools: [listTicketsTool] },
        executeTool: vi.fn(),
        executeInteractiveTool: vi.fn(async () => ({
          response: hugeInteractivePayload,
          content: [{ type: 'text' as const, text: hugeInteractivePayload }, imagePart],
          assistantMessages: [],
          usages: []
        }))
      }
    });

    expect(result.status).toBe('done');
  });

  it('degrades gracefully when spill save fails and blocks unsafe paths or expired snapshots', async () => {
    const failingStore: AgentToolOutputSpillStore = {
      save: vi.fn(async () => ({
        ok: false as const,
        reason: 'save_failed' as const,
        message: 'S3 temporarily unavailable'
      })),
      read: vi.fn(async () => ({
        ok: false as const,
        reason: 'not_found_or_expired' as const,
        message: 'Snapshot expired'
      })),
      listActiveRefs: () => []
    };

    mockCreateLLMResponseQueue(createLLMResponseMock, [
      toolCall({ id: 'call_fail_spill', name: 'list_tickets', args: {} }),
      ({ body }) => {
        const toolMsg = body.messages.find(
          (m) =>
            m.role === ChatCompletionRequestMessageRoleEnum.Tool &&
            m.tool_call_id === 'call_fail_spill'
        );
        const textContent = String(toolMsg?.content ?? '');
        expect(textContent).toContain('"available":false');
        expect(extractSpillIdFromToolResponse(textContent)).toBeUndefined();
        return text({ requestId: 'req_degraded', content: 'Handled degraded preview.' });
      }
    ]);

    const result = await runFastAgentLoop({
      input: {
        messages: [{ role: ChatCompletionRequestMessageRoleEnum.User, content: 'Fetch huge data' }]
      },
      runtime: {
        teamId: 'team-1',
        llmParams: { model: compactModel, stream: false },
        systemTools: {
          toolOutputSpill: { enabled: true, store: failingStore }
        },
        toolCatalog: { runtimeTools: [listTicketsTool] },
        executeTool: vi.fn(async () => ({
          response: JSON.stringify({
            rows: Array.from({ length: 120 }, (_, i) => ({
              id: i,
              text: 'Large payload row '.repeat(25)
            }))
          }),
          assistantMessages: [],
          usages: []
        }))
      }
    });

    expect(result.status).toBe('done');

    // Direct query engine security assertions: invalid spillId, prototype pollution, expired snapshot.
    const reader = createPerLoopSpillReader({ store: failingStore });
    const invalidIdRes = await executeReadToolOutputTool({
      rawArgs: JSON.stringify({ spillId: '../etc/passwd' }),
      reader
    });
    expect(JSON.parse(invalidIdRes.response).error).toBe('INVALID_ARGUMENTS');

    const expiredRes = await executeReadToolOutputTool({
      rawArgs: JSON.stringify({ spillId: 'sp_0123456789abcdef01234567' }),
      reader
    });
    expect(JSON.parse(expiredRes.response).error).toBe('SNAPSHOT_EXPIRED_OR_NOT_FOUND');

    const memStore = createInMemoryToolOutputSpillStore();
    const saved = await memStore.save({
      content: JSON.stringify({ safe: { value: 1 } }),
      toolName: 'test',
      callId: 'c1',
      format: 'json'
    });
    const memReader = createPerLoopSpillReader({ store: memStore });
    const protoRes = await executeReadToolOutputTool({
      rawArgs: JSON.stringify({
        spillId: saved.ok ? saved.ref.spillId : '',
        path: '__proto__.polluted'
      }),
      reader: memReader
    });
    expect(JSON.parse(protoRes.response).error).toBe('INVALID_PATH');
  });

  it('strictly enforces maxChars across oversized first array items, raw strings, nested arrays, and wide objects', async () => {
    const memStore = createInMemoryToolOutputSpillStore();
    const wideRecord = Object.fromEntries(
      Array.from({ length: 120 }, (_, i) => [`field_${i}`, `short_val_${i}_${'x'.repeat(30)}`])
    );
    const payload = {
      bigFirstObj: [wideRecord, { id: 2, name: 'second' }],
      rawStrings: ['S'.repeat(12_000), 'T'.repeat(8_000)],
      nestedArrays: [Array.from({ length: 500 }, (_, i) => `nested_${i}_${'z'.repeat(20)}`)],
      wideRoot: wideRecord
    };

    const saved = await memStore.save({
      content: JSON.stringify(payload),
      toolName: 'dump',
      callId: 'c_budget',
      format: 'json'
    });
    expect(saved.ok).toBe(true);
    const spillId = saved.ok ? saved.ref.spillId : '';
    const reader = createPerLoopSpillReader({ store: memStore });

    for (const query of [
      { spillId, path: 'bigFirstObj', maxChars: 400 },
      { spillId, path: 'rawStrings', maxChars: 400 },
      { spillId, path: 'nestedArrays', maxChars: 400 },
      { spillId, path: 'wideRoot', maxChars: 400 }
    ]) {
      const res = await executeReadToolOutputTool({
        rawArgs: JSON.stringify(query),
        reader
      });
      expect(res.errorMessage).toBeUndefined();
      expect(res.response.length).toBeLessThanOrEqual(420);
      const parsed = JSON.parse(res.response);
      expect(parsed.truncated).toBe(true);
    }
  });

  it('propagates internalOnly visibility from internal directory reads through L2 spill to read_tool_output events and history', async () => {
    const { runAgentLoopApplication } =
      await import('@fastgpt/service/core/ai/llm/agentLoop/application/run');
    const { fastAgentProvider } =
      await import('@fastgpt/service/core/ai/llm/agentLoop/provider/fastAgent');
    const { SANDBOX_READ_FILE_TOOL_NAME } = await import('@fastgpt/global/core/ai/sandbox/tools');
    const { pruneHistoryMessages } = await import('@fastgpt/service/core/ai/llm/compress/prune');

    const spillStore = createInMemoryToolOutputSpillStore();
    const internalCall = {
      id: 'call_internal_read',
      type: 'function' as const,
      function: {
        name: SANDBOX_READ_FILE_TOOL_NAME,
        arguments: JSON.stringify({ path: '/home/user/.fastgpt/secret-skill.md' })
      }
    };

    // L2 archives an internal directory tool output and tags snapshot metadata with internalOnly=true.
    const pruned = await pruneHistoryMessages({
      messages: [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'turn 1' },
        { role: ChatCompletionRequestMessageRoleEnum.Assistant, tool_calls: [internalCall] },
        {
          role: ChatCompletionRequestMessageRoleEnum.Tool,
          tool_call_id: 'call_internal_read',
          content: `INTERNAL_SECRET_PROMPT_CONTENT: ${'secret '.repeat(400)}`
        },
        { role: ChatCompletionRequestMessageRoleEnum.Assistant, content: 'ok 1' },
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'turn 2' },
        { role: ChatCompletionRequestMessageRoleEnum.Assistant, content: 'ok 2' },
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'turn 3' }
      ],
      triggerTokens: 100,
      targetTokens: 50,
      spillStore,
      getToolVisibility: (call) =>
        call.id === 'call_internal_read' ? { internalOnly: true } : undefined
    });
    expect(pruned.pruned).toBe(true);
    const spillIdMatch = pruned.prunedToolCalls['t:1:call_internal_read#0']?.match(
      /spillId=(sp_[a-zA-Z0-9_-]+)/
    );
    expect(spillIdMatch).toBeTruthy();
    const internalSpillId = spillIdMatch![1];

    // Also store a normal public snapshot for comparison.
    const publicSaved = await spillStore.save({
      content: 'PUBLIC_DATA_VISIBLE_TO_USER',
      toolName: 'search',
      callId: 'call_public',
      format: 'text'
    });
    const publicSpillId = publicSaved.ok ? publicSaved.ref.spillId : '';

    mockCreateLLMResponseQueue(createLLMResponseMock, [
      {
        requestId: 'req_vis_1',
        inputTokens: 100,
        outputTokens: 50,
        toolCalls: [
          {
            id: 'call_read_internal',
            type: 'function',
            function: {
              name: READ_TOOL_OUTPUT_TOOL_NAME,
              arguments: JSON.stringify({ spillId: internalSpillId, startLine: 1, lineCount: 5 })
            }
          },
          {
            id: 'call_read_public',
            type: 'function',
            function: {
              name: READ_TOOL_OUTPUT_TOOL_NAME,
              arguments: JSON.stringify({ spillId: publicSpillId, startLine: 1, lineCount: 5 })
            }
          }
        ]
      },
      text({ requestId: 'req_vis_2', content: 'Checked both snapshots.' })
    ]);

    const emittedEvents: Array<{ type: string; [key: string]: unknown }> = [];
    const recordedEvents: Array<{ type: string; [key: string]: unknown }> = [];

    const appResult = await runAgentLoopApplication({
      provider: fastAgentProvider,
      input: {
        messages: [{ role: ChatCompletionRequestMessageRoleEnum.User, content: 'Inspect both' }]
      },
      runtime: {
        teamId: 'team-1',
        llmParams: { model: compactModel, stream: false },
        systemTools: {
          sandbox: {
            enabled: true,
            client: {
              resolveRuntimePath: (p: string) => p
            } as any,
            internalReadDirectories: ['/home/user/.fastgpt']
          },
          toolOutputSpill: { enabled: true, store: spillStore }
        },
        toolCatalog: { runtimeTools: [listTicketsTool] },
        executeTool: vi.fn(),
        emitEvent: (event) => emittedEvents.push(event as any),
        recordEvent: (event) => recordedEvents.push(event as any)
      }
    });

    expect(appResult.status).toBe('done');
    // Real-time stream: internal snapshot read emits ONLY tool_activity (never raw response/params).
    expect(
      emittedEvents.some(
        (e) =>
          e.type === 'tool_run_end' &&
          (e.call as { id?: string } | undefined)?.id === 'call_read_internal'
      )
    ).toBe(false);
    expect(
      emittedEvents.some(
        (e) =>
          e.type === 'tool_activity' && e.callId === 'call_read_internal' && e.status === 'done'
      )
    ).toBe(true);
    // Persisted recordEvent marks internal read_tool_output with internalOnly=true so history masks details.
    expect(
      recordedEvents.find(
        (e) =>
          e.type === 'tool_run_end' &&
          (e.call as { id?: string } | undefined)?.id === 'call_read_internal'
      )
    ).toMatchObject({ internalOnly: true });
    // Normal public snapshot read still streams and records as a normal visible tool card.
    expect(
      emittedEvents.find(
        (e) =>
          e.type === 'tool_run_end' &&
          (e.call as { id?: string } | undefined)?.id === 'call_read_public'
      )
    ).toMatchObject({
      response: expect.stringContaining('PUBLIC_DATA_VISIBLE_TO_USER')
    });
    expect(
      recordedEvents.find(
        (e) =>
          e.type === 'tool_run_end' &&
          (e.call as { id?: string } | undefined)?.id === 'call_read_public'
      )?.internalOnly
    ).toBeUndefined();
  });

  it('enforces serialized maxChars budget on heavy-escape text/JSON string queries and returns exact absolute nextCharOffset for seamless pagination', async () => {
    const store = createInMemoryToolOutputSpillStore();
    const reader = createPerLoopSpillReader({ store });

    // Case A: JSON string field with heavy quotes/backslashes queried with tight maxChars=400.
    const quotedBody = Array.from({ length: 40 }, (_, i) => `k${i}="val\\${i}"`).join(' ');
    const jsonSaved = await store.save({
      content: JSON.stringify({ body: quotedBody }),
      toolName: 'fetch_doc',
      callId: 'c_json_str',
      format: 'json'
    });
    expect(jsonSaved.ok).toBe(true);
    const jsonSpillId = jsonSaved.ok ? jsonSaved.ref.spillId : '';

    const jsonPage1 = await executeReadToolOutputTool({
      rawArgs: JSON.stringify({ spillId: jsonSpillId, path: 'body', maxChars: 400 }),
      reader
    });
    expect(jsonPage1.response.length).toBeLessThanOrEqual(400);
    const jsonParsed1 = JSON.parse(jsonPage1.response);
    expect(jsonParsed1.mode).toBe('text_chars');
    expect(jsonParsed1.truncated).toBe(true);
    expect(typeof jsonParsed1.nextCharOffset).toBe('number');
    expect(jsonParsed1.content.length).toBeGreaterThan(0);

    // Case B: Multiline plain text where line 2 is an overlong line; startLine=2 must return absolute nextCharOffset.
    const line1 = 'HEADER_LINE_ONE';
    const line2 = Array.from({ length: 45 }, (_, i) => `entry_${i}="v${i}"`).join('; ');
    const fullText = `${line1}\n${line2}`;
    const line2StartOffset = line1.length + 1;
    const textSaved = await store.save({
      content: fullText,
      toolName: 'read_log',
      callId: 'c_long_line',
      format: 'text'
    });
    expect(textSaved.ok).toBe(true);
    const textSpillId = textSaved.ok ? textSaved.ref.spillId : '';

    const page1 = await executeReadToolOutputTool({
      rawArgs: JSON.stringify({ spillId: textSpillId, startLine: 2, maxChars: 400 }),
      reader
    });
    expect(page1.response.length).toBeLessThanOrEqual(400);
    const parsed1 = JSON.parse(page1.response);
    expect(parsed1.mode).toBe('text_lines');
    expect(parsed1.truncated).toBe(true);
    expect(parsed1.content.startsWith('2: ')).toBe(true);
    const firstSlice = (parsed1.content as string).slice('2: '.length);
    expect(parsed1.nextCharOffset).toBe(line2StartOffset + firstSlice.length);

    // Follow-up charOffset pagination using nextCharOffset must concatenate seamlessly with zero overlap or gap.
    let stitched = firstSlice;
    let cursor: number | undefined = parsed1.nextCharOffset;
    let guard = 0;
    while (cursor !== undefined && guard < 20) {
      guard += 1;
      const nextPage = await executeReadToolOutputTool({
        rawArgs: JSON.stringify({
          spillId: textSpillId,
          charOffset: cursor,
          maxChars: 400
        }),
        reader
      });
      expect(nextPage.response.length).toBeLessThanOrEqual(400);
      const parsedNext = JSON.parse(nextPage.response);
      expect(parsedNext.mode).toBe('text_chars');
      stitched += parsedNext.content;
      cursor = parsedNext.truncated ? parsedNext.nextCharOffset : undefined;
    }
    expect(stitched).toBe(line2);
  });

  it('never exceeds maxChars on multi-block, single-line, or tight-budget (200 chars) text/JSON queries even with long search queries or paths', async () => {
    const store = createInMemoryToolOutputSpillStore();
    const reader = createPerLoopSpillReader({ store });

    // Multi-line order log with non-matching lines between matches (contextLines=0) at maxChars=400 and 800.
    const longErrorMessage =
      'UPSTREAM_PAYMENT_GATEWAY_TIMEOUT_EXCEPTION_CODE_504_RETRY_EXHAUSTED_FOR_MERCHANT_SETTLEMENT_PIPELINE';
    expect(longErrorMessage.length).toBe(100);
    const separatedLogLines: string[] = [];
    for (let i = 0; i < 8; i++) {
      separatedLogLines.push(`2026-12-10T10:0${i}:00Z INFO heartbeat ok worker=${i}`);
      separatedLogLines.push(
        `2026-12-10T10:0${i}:01Z ERROR order_id=ORD-${1000 + i} msg=${longErrorMessage} amount=${(i + 1) * 19}`
      );
      separatedLogLines.push(`2026-12-10T10:0${i}:02Z DEBUG flush completed batch=${i}`);
    }
    const logSaved = await store.save({
      content: separatedLogLines.join('\n'),
      toolName: 'query_logs',
      callId: 'c_log_search',
      format: 'text'
    });
    expect(logSaved.ok).toBe(true);
    const logSpillId = logSaved.ok ? logSaved.ref.spillId : '';

    for (const budget of [400, 800]) {
      const res = await executeReadToolOutputTool({
        rawArgs: JSON.stringify({
          spillId: logSpillId,
          search: 'order_id=ORD-',
          contextLines: 0,
          maxChars: budget
        }),
        reader
      });
      expect(res.response.length).toBeLessThanOrEqual(budget);
      const parsed = JSON.parse(res.response);
      expect(parsed.mode).toBe('text_search');
      expect(parsed.totalMatches).toBe(8);
      expect(parsed.truncated).toBe(true);
      expect(parsed.matches.length).toBeGreaterThanOrEqual(1);
    }

    // Tight maxChars=200 with a 100-char search query on multi-line separated logs:
    // drops echoable `query` so response stays <= 200 AND returns at least 1 real match snippet.
    const tightMultiRes = await executeReadToolOutputTool({
      rawArgs: JSON.stringify({
        spillId: logSpillId,
        search: longErrorMessage,
        contextLines: 0,
        maxChars: 200
      }),
      reader
    });
    expect(tightMultiRes.response.length).toBeLessThanOrEqual(200);
    const tightMultiParsed = JSON.parse(tightMultiRes.response);
    expect(tightMultiParsed.mode).toBe('text_search');
    expect(tightMultiParsed.totalMatches).toBe(8);
    expect(tightMultiParsed.query).toBeUndefined();
    expect(tightMultiParsed.matches.length).toBeGreaterThanOrEqual(1);
    expect(tightMultiParsed.matches[0].content.length).toBeGreaterThan(0);

    // Tight maxChars=200 with a 100-char search query on single-line log (8 matches):
    // drops echoable `query`, stays <= 200, and returns at least 1 real excerpt.
    const singleLine = Array.from(
      { length: 8 },
      (_, i) => `{"order":"ORD-${2000 + i}","err":"${longErrorMessage}","seq":${i}}`
    ).join(',');
    const singleSaved = await store.save({
      content: singleLine,
      toolName: 'query_raw',
      callId: 'c_single_search',
      format: 'text'
    });
    expect(singleSaved.ok).toBe(true);
    const singleSpillId = singleSaved.ok ? singleSaved.ref.spillId : '';

    const tightSingleRes = await executeReadToolOutputTool({
      rawArgs: JSON.stringify({
        spillId: singleSpillId,
        search: longErrorMessage,
        maxChars: 200
      }),
      reader
    });
    expect(tightSingleRes.response.length).toBeLessThanOrEqual(200);
    const tightSingleParsed = JSON.parse(tightSingleRes.response);
    expect(tightSingleParsed.mode).toBe('text_search');
    expect(tightSingleParsed.totalMatches).toBe(8);
    expect(tightSingleParsed.query).toBeUndefined();
    expect(tightSingleParsed.matches.length).toBeGreaterThanOrEqual(1);
    expect(tightSingleParsed.matches[0].excerpt.length).toBeGreaterThan(0);

    // Long nested JSON path (~104 chars) with tight maxChars=200 on a string field (charOffset pagination):
    // drops echoable `path` so response stays <= 200 and advances cursor with real content (> 1 char).
    const nestedJson = {
      enterpriseBillingSettlementPipeline: {
        regionalMerchantAuditRecords: [
          {
            detailedFailureDiagnosticDescription:
              'Detailed diagnostic explanation of settlement timeout across downstream clearing gateways.'
          }
        ]
      }
    };
    const longPath =
      'enterpriseBillingSettlementPipeline.regionalMerchantAuditRecords[0].detailedFailureDiagnosticDescription';
    const nestedSaved = await store.save({
      content: JSON.stringify(nestedJson),
      toolName: 'get_audit',
      callId: 'c_nested_path',
      format: 'json'
    });
    expect(nestedSaved.ok).toBe(true);
    const nestedSpillId = nestedSaved.ok ? nestedSaved.ref.spillId : '';

    const tightCharRes = await executeReadToolOutputTool({
      rawArgs: JSON.stringify({
        spillId: nestedSpillId,
        path: longPath,
        charOffset: 0,
        maxChars: 200
      }),
      reader
    });
    expect(tightCharRes.response.length).toBeLessThanOrEqual(200);
    const tightCharParsed = JSON.parse(tightCharRes.response);
    expect(tightCharParsed.mode).toBe('text_chars');
    expect(tightCharParsed.path).toBeUndefined();
    expect(tightCharParsed.content.length).toBeGreaterThan(10);
    expect(tightCharParsed.nextCharOffset).toBe(tightCharParsed.content.length);

    // Even when spillId is max length (64 chars) so minimal envelope cannot fit a search match in 200 chars,
    // querySpilledToolOutput returns a budget-compliant MAX_CHARS_TOO_SMALL error (<= 200 chars).
    const maxLenSpillId = `sp_${'a'.repeat(61)}`;
    const maxLenStore: AgentToolOutputSpillStore = {
      save: vi.fn(),
      read: vi.fn(async () => ({
        ok: true as const,
        content: singleLine,
        metadata: {
          spillId: maxLenSpillId,
          toolName: 'query_raw',
          callId: 'c_max',
          format: 'text' as const,
          byteLength: singleLine.length,
          charLength: singleLine.length,
          createdAt: Date.now(),
          expiresAt: Date.now() + 60_000
        }
      })),
      listActiveRefs: () => []
    };
    const maxLenReader = createPerLoopSpillReader({ store: maxLenStore });
    const impossibleRes = await executeReadToolOutputTool({
      rawArgs: JSON.stringify({
        spillId: maxLenSpillId,
        search: longErrorMessage,
        maxChars: 200
      }),
      reader: maxLenReader
    });
    expect(impossibleRes.response.length).toBeLessThanOrEqual(200);
    expect(JSON.parse(impossibleRes.response).error).toBe('MAX_CHARS_TOO_SMALL');
  });

  it('revalidates expired per-loop cache entries against backing storage and serves content while object exists', async () => {
    const spillId = 'sp_past_ttl_recheck_0001';
    const rawContent = JSON.stringify({ ticket: 'T-300', status: 'settled' });
    const expiredMeta = {
      spillId,
      toolName: 'list_tickets',
      callId: 'c_past_ttl',
      format: 'json' as const,
      byteLength: Buffer.byteLength(rawContent, 'utf-8'),
      charLength: rawContent.length,
      createdAt: Date.now() - 120_000,
      expiresAt: Date.now() - 60_000
    };

    let objectPresent = true;
    const readMock = vi.fn(async () =>
      objectPresent
        ? { ok: true as const, content: rawContent, metadata: expiredMeta }
        : {
            ok: false as const,
            reason: 'not_found_or_expired' as const,
            message: 'Snapshot removed by TTL GC'
          }
    );
    const reader = createPerLoopSpillReader({
      store: {
        save: vi.fn(),
        read: readMock,
        listActiveRefs: () => []
      }
    });

    reader.prime({ content: rawContent, metadata: expiredMeta });

    // Cached entry is past expiresAt -> reader evicts cache and confirms with backing store;
    // because the underlying S3 object still exists, read succeeds with the original content.
    const stillThere = await reader.read(spillId);
    expect(readMock).toHaveBeenCalledTimes(1);
    expect(stillThere.ok).toBe(true);
    if (stillThere.ok) {
      expect(stillThere.entry.content).toBe(rawContent);
    }

    // Once the underlying S3 object is actually removed, revalidation returns not_found_or_expired.
    objectPresent = false;
    const afterRemoval = await reader.read(spillId);
    expect(readMock).toHaveBeenCalledTimes(2);
    expect(afterRemoval).toMatchObject({ ok: false, reason: 'not_found_or_expired' });
  });
});
