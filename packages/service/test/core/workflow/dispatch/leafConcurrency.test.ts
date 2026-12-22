import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  ChatCompletionRequestMessageRoleEnum,
  ModelScopeEnum,
  ModelTypeEnum
} from '@fastgpt/global/core/ai/constants';
import type {
  ChatCompletionMessageParam,
  ChatCompletionMessageToolCall,
  ChatCompletionTool
} from '@fastgpt/global/core/ai/llm/type';
import type { LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { NodeInputKeyEnum, WorkflowIOValueTypeEnum } from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { runWorkflow } from '@fastgpt/service/core/workflow/dispatch';
import { callbackMap } from '@fastgpt/service/core/workflow/dispatch/constants';
import {
  getWorkflowContext,
  getWorkflowLeafConcurrencyLimiter,
  pushWorkflowCallFrame,
  runWithContext
} from '@fastgpt/service/core/workflow/dispatch/context';
import { createWorkflowAgentLoopRuntime } from '@fastgpt/service/core/workflow/dispatch/ai/agent/adapter/runtime';
import { runToolCall } from '@fastgpt/service/core/workflow/dispatch/ai/toolcall/toolCall';
import type { DispatchToolModuleProps } from '@fastgpt/service/core/workflow/dispatch/ai/toolcall/type';
import type { AgentLoopEvent } from '@fastgpt/service/core/ai/llm/agentLoop/domain/event';
import { AgentUsageModuleName } from '@fastgpt/service/core/ai/llm/agentLoop/domain/usage';
import { runAgentLoop } from '@fastgpt/service/core/ai/llm/agentLoop/interface/run';
import {
  createNodeSummary,
  createWorkflowRuntimeSummary
} from '@fastgpt/service/core/workflow/dispatch/utils/summary';
import type { RunWorkflowProps } from '@fastgpt/service/core/workflow/dispatch/type';
import {
  createTestRuntimeControl,
  createTestWorkflowFileContext,
  runWithTestWorkflowContext
} from './context/fixtures';
import { createEdge, createNode } from '../utils';

const { createLLMResponseMock, compressToolResponseMock, compressRequestMessagesMock } = vi.hoisted(
  () => ({
    createLLMResponseMock: vi.fn(),
    compressToolResponseMock: vi.fn(),
    compressRequestMessagesMock: vi.fn()
  })
);

vi.mock('@fastgpt/service/core/ai/llm/request', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/ai/llm/request')>()),
  createLLMResponse: createLLMResponseMock
}));

vi.mock('@fastgpt/service/core/ai/llm/compress', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/ai/llm/compress')>()),
  compressToolResponse: compressToolResponseMock,
  compressRequestMessages: compressRequestMessagesMock
}));

vi.mock('@fastgpt/service/support/wallet/usage/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/support/wallet/usage/utils')>()),
  formatModelChars2Points: () => ({ totalPoints: 0 })
}));

vi.mock('@fastgpt/service/common/string/tiktoken/index', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/common/string/tiktoken/index')>()),
  countGptMessagesTokens: vi.fn(async () => 20),
  countGptMessagesTokensBatch: vi.fn(async (groups: unknown[]) => groups.map(() => 20)),
  countMessagesTokens: vi.fn(async () => 20),
  countPromptTokens: vi.fn(async () => 20),
  countPromptTokensBatch: vi.fn(async (prompts: unknown[]) => prompts.map(() => 20))
}));

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const TEST_MODEL: LLMModelDataType = {
  modelId: '68ad85a7463006c963799a66',
  model: 'gpt-test',
  name: 'GPT Test',
  provider: 'OpenAI',
  scope: ModelScopeEnum.system,
  type: ModelTypeEnum.llm,
  isActive: true,
  config: {
    maxContext: 128000,
    maxResponse: 4096,
    quoteMaxToken: 32000,
    toolChoice: true,
    functionCall: false,
    vision: false,
    reasoning: false
  }
};

const createProps = (nodes: RunWorkflowProps['runtimeNodes']): RunWorkflowProps => ({
  runningAppInfo: {
    sourceType: ChatSourceTypeEnum.app,
    sourceId: '67e0d5535c02d1d5cdede721',
    teamId: '654a4107c32f3bf5f998452f',
    tmbId: '65ab7007462ada7dbb899948',
    name: 'Leaf concurrency test'
  },
  runningUserInfo: {
    teamId: '654a4107c32f3bf5f998452f',
    tmbId: '65ab7007462ada7dbb899948',
    username: 'user',
    teamName: 'team',
    memberName: 'member',
    contact: ''
  },
  uid: 'leaf-concurrency-user',
  chatId: 'leaf-concurrency-chat',
  responseChatItemId: 'leaf-concurrency-response',
  timezone: 'Asia/Shanghai',
  externalProvider: {},
  histories: [],
  query: [],
  stream: false,
  runtimeNodes: nodes,
  runtimeEdges: []
});

const createToolSchema = (name: string): ChatCompletionTool => ({
  type: 'function',
  function: {
    name,
    description: `${name} tool`,
    parameters: { type: 'object', properties: {} }
  }
});

const createUserInput = (content: string): { messages: ChatCompletionMessageParam[] } => ({
  messages: [{ role: ChatCompletionRequestMessageRoleEnum.User, content }]
});

const createToolResult = (response: string) => ({
  response,
  usages: [],
  nodeResponse: undefined,
  interactive: undefined,
  stop: false,
  nodeSummary: undefined
});

const createLLMResult = ({
  requestId,
  completeMessages = [],
  answerText = '',
  toolCalls,
  error
}: {
  requestId: string;
  completeMessages?: unknown[];
  answerText?: string;
  toolCalls?: ChatCompletionMessageToolCall[];
  error?: Error;
}) => ({
  completeMessages,
  ...(error
    ? {}
    : {
        assistantMessage: {
          role: ChatCompletionRequestMessageRoleEnum.Assistant,
          content: toolCalls ? null : answerText,
          ...(toolCalls ? { tool_calls: toolCalls } : {})
        }
      }),
  answerText,
  finish_reason: toolCalls ? 'tool_calls' : 'stop',
  requestId,
  ...(toolCalls ? { toolCalls } : {}),
  ...(error ? { error } : {}),
  usage: { inputTokens: 10, outputTokens: error ? 0 : 10, usedUserOpenAIKey: false }
});

const createAgentRuntimeForTest = ({
  nodeId,
  prompt,
  toolNames = [],
  executeTool
}: {
  nodeId: string;
  prompt: string;
  toolNames?: string[];
  executeTool?: (params: {
    callId: string;
    toolId: string;
    args: string;
  }) => Promise<ReturnType<typeof createToolResult>>;
}) => {
  const baseProps = createProps([]);
  const agentNode = createNode(nodeId, FlowNodeTypeEnum.agent);
  return createWorkflowAgentLoopRuntime({
    context: {
      ...baseProps,
      runtimeNodesMap: new Map([[agentNode.nodeId, agentNode]]),
      node: { nodeId: agentNode.nodeId, flowNodeType: FlowNodeTypeEnum.agent },
      params: {
        modelId: TEST_MODEL.modelId,
        userChatInput: prompt,
        [NodeInputKeyEnum.aiSystemPrompt]: ''
      },
      modelData: TEST_MODEL,
      completionTools: toolNames.map(createToolSchema),
      getSubAppInfo: (name) => ({ name, avatar: '' }),
      getSubApp: () => undefined,
      currentFiles: []
    },
    usagePush: vi.fn(),
    ...(executeTool ? { executeToolFactory: () => executeTool } : {})
  }).runtime;
};

const runInConcurrencyContext = async <T>(
  options: { maxLeafConcurrency: number; stopController?: AbortController },
  fn: (limiter: ReturnType<typeof getWorkflowLeafConcurrencyLimiter>) => Promise<T>
) => {
  const fileContext = await createTestWorkflowFileContext();
  const runtimeControl = createTestRuntimeControl({
    mode: 'chat',
    maxRunTimes: 100,
    maxLeafConcurrency: options.maxLeafConcurrency
  });
  const limiter = getWorkflowLeafConcurrencyLimiter(runtimeControl);
  return runWithTestWorkflowContext(
    {
      fileContext,
      runtimeControl,
      stopSignal: options.stopController?.signal,
      checkIsStopping: () => Boolean(options.stopController?.signal.aborted),
      mcpClientMemory: {}
    },
    () => fn(limiter)
  );
};

describe('workflow request-level leaf concurrency limit', () => {
  beforeEach(() => {
    createLLMResponseMock.mockReset();
    compressToolResponseMock.mockReset();
    compressToolResponseMock.mockImplementation(async ({ response }: { response: string }) => ({
      compressed: response,
      isLossy: false
    }));
    compressRequestMessagesMock.mockReset();
    compressRequestMessagesMock.mockImplementation(
      async ({ messages }: { messages: ChatCompletionMessageParam[] }) => ({
        messages,
        messageTokens: 20
      })
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('跨多层嵌套子工作流全局限制叶子节点并发数，且父容器占满名额时不发生死锁', async () => {
    const maxLeafConcurrency = 3;
    const start = createNode('start', FlowNodeTypeEnum.textEditor);
    start.isEntry = true;
    const containers = Array.from({ length: 4 }, (_, i) =>
      createNode(`container-${i}`, FlowNodeTypeEnum.textEditor)
    );
    const props = createProps([start, ...containers]);
    props.runtimeEdges = containers.map((node) =>
      createEdge({ source: 'start', target: node.nodeId })
    );

    let activeLeaves = 0;
    let peakLeaves = 0;
    let completedLeaves = 0;

    const callback = vi
      .spyOn(callbackMap, FlowNodeTypeEnum.textEditor)
      .mockImplementation(async ({ node }) => {
        if (node.nodeId === 'start') return {};
        if (node.nodeId.startsWith('container-')) {
          const branchId = node.nodeId.slice('container-'.length);
          const ctx = getWorkflowContext();
          const childStart = createNode(`sub-start-${branchId}`, FlowNodeTypeEnum.textEditor);
          childStart.isEntry = true;
          const childLeaves = Array.from({ length: 4 }, (_, j) =>
            createNode(`leaf-${branchId}-${j}`, FlowNodeTypeEnum.textEditor)
          );
          const childProps = createProps([childStart, ...childLeaves]);
          childProps.runtimeEdges = childLeaves.map((leaf) =>
            createEdge({ source: childStart.nodeId, target: leaf.nodeId })
          );
          const childCtx = ctx.getChildContext({
            runtimeControl: {
              callStack: pushWorkflowCallFrame(ctx.runtimeControl, { kind: 'container' })
            },
            nodeResponseSink: ctx.nodeResponseSink.getChildContext({
              workflowRuntimeSummary: createWorkflowRuntimeSummary()
            })
          });
          await runWithContext(childCtx, () => runWorkflow(childProps));
          return {};
        }
        if (node.nodeId.startsWith('leaf-')) {
          peakLeaves = Math.max(peakLeaves, ++activeLeaves);
          try {
            await delay(20);
            completedLeaves += 1;
          } finally {
            activeLeaves -= 1;
          }
        }
        return {};
      });

    try {
      await runInConcurrencyContext({ maxLeafConcurrency }, async (limiter) => {
        await runWorkflow(props);
        expect(completedLeaves).toBe(16);
        expect(peakLeaves).toBe(maxLeafConcurrency);
        expect(limiter.activeCount).toBe(0);
        expect(limiter.pendingCount).toBe(0);
      });
    } finally {
      callback.mockRestore();
    }
  });

  it('排队等待并发名额的节点在收到 stopSignal 后立即退出，不执行节点回调且不泄漏名额', async () => {
    const stopController = new AbortController();
    const start = createNode('start', FlowNodeTypeEnum.textEditor);
    start.isEntry = true;
    const leaves = Array.from({ length: 4 }, (_, i) =>
      createNode(`leaf-${i}`, FlowNodeTypeEnum.textEditor)
    );
    const props = createProps([start, ...leaves]);
    props.runtimeEdges = leaves.map((leaf) => createEdge({ source: 'start', target: leaf.nodeId }));

    const startedLeaves: string[] = [];
    const callback = vi
      .spyOn(callbackMap, FlowNodeTypeEnum.textEditor)
      .mockImplementation(async ({ node }) => {
        if (node.nodeId === 'start') return {};
        startedLeaves.push(node.nodeId);
        await delay(25);
        stopController.abort();
        return {};
      });

    try {
      await runInConcurrencyContext({ maxLeafConcurrency: 1, stopController }, async (limiter) => {
        await runWorkflow(props);
        expect(startedLeaves).toHaveLength(1);
        expect(limiter.activeCount).toBe(0);
        expect(limiter.pendingCount).toBe(0);
      });
    } finally {
      callback.mockRestore();
    }
  });

  it('真实 Agent 与 ToolCall 适配器共享同一请求预算：约束模型与工具总峰值，子工作流工具提前让卡不死锁', async () => {
    const maxLeafConcurrency = 2;
    let activeLeafOps = 0;
    let peakLeafOps = 0;
    let completedSubLeaves = 0;
    let agentTurn = 0;
    let toolCallTurn = 0;

    const trackLeaf = async <T>(fn: () => Promise<T>): Promise<T> => {
      peakLeafOps = Math.max(peakLeafOps, ++activeLeafOps);
      try {
        return await fn();
      } finally {
        activeLeafOps -= 1;
      }
    };

    createLLMResponseMock.mockImplementation(
      async ({
        body
      }: {
        body: { messages: Array<{ content?: unknown }>; tools?: ChatCompletionTool[] };
      }) =>
        trackLeaf(async () => {
          await delay(20);
          if (JSON.stringify(body.messages).includes('AGENT_ROUTE')) {
            if (++agentTurn === 1) {
              return createLLMResult({
                requestId: 'agent-llm-1',
                completeMessages: body.messages,
                toolCalls: [
                  {
                    id: 'agent-call-sub',
                    type: 'function',
                    function: { name: 'sub_workflow_tool', arguments: '{}' }
                  },
                  {
                    id: 'agent-call-leaf-1',
                    type: 'function',
                    function: { name: 'leaf_tool', arguments: '{}' }
                  },
                  {
                    id: 'agent-call-leaf-2',
                    type: 'function',
                    function: { name: 'leaf_tool', arguments: '{}' }
                  }
                ]
              });
            }
            return createLLMResult({
              requestId: 'agent-llm-2',
              completeMessages: body.messages,
              answerText: 'agent-done'
            });
          }

          if (++toolCallTurn === 1) {
            const wfToolSchema = body.tools?.find((t) => t.function.name === 'wf_tool_node');
            expect(wfToolSchema).toBeDefined();
            return createLLMResult({
              requestId: 'tc-llm-1',
              completeMessages: body.messages,
              toolCalls: [
                {
                  id: 'tc-call-wf',
                  type: 'function',
                  function: {
                    name: wfToolSchema!.function.name,
                    arguments: JSON.stringify({ [NodeInputKeyEnum.textareaInput]: 'hi' })
                  }
                }
              ]
            });
          }
          return createLLMResult({
            requestId: 'tc-llm-2',
            completeMessages: body.messages,
            answerText: 'toolcall-done'
          });
        })
    );

    const callbackSpy = vi
      .spyOn(callbackMap, FlowNodeTypeEnum.textEditor)
      .mockImplementation(async ({ node }) => {
        if (node.nodeId.startsWith('sub-start-')) return {};
        await trackLeaf(async () => {
          await delay(20);
          completedSubLeaves += 1;
        });
        return { data: { text: `ok:${node.nodeId}` } };
      });

    try {
      await runInConcurrencyContext({ maxLeafConcurrency }, async (limiter) => {
        const agentRuntime = createAgentRuntimeForTest({
          nodeId: 'agent_node',
          prompt: 'AGENT_ROUTE',
          toolNames: ['sub_workflow_tool', 'leaf_tool'],
          executeTool: async ({ toolId }) => {
            if (toolId === 'sub_workflow_tool') {
              const ctx = getWorkflowContext();
              const childStart = createNode('sub-start-agent', FlowNodeTypeEnum.textEditor);
              childStart.isEntry = true;
              const childLeaves = [
                createNode('agent-sub-leaf-1', FlowNodeTypeEnum.textEditor),
                createNode('agent-sub-leaf-2', FlowNodeTypeEnum.textEditor)
              ];
              const childProps = createProps([childStart, ...childLeaves]);
              childProps.runtimeEdges = childLeaves.map((leaf) =>
                createEdge({ source: childStart.nodeId, target: leaf.nodeId })
              );
              const childCtx = ctx.getChildContext({
                runtimeControl: {
                  callStack: pushWorkflowCallFrame(ctx.runtimeControl, { kind: 'tool' })
                },
                nodeResponseSink: ctx.nodeResponseSink.getChildContext({
                  workflowRuntimeSummary: createWorkflowRuntimeSummary()
                })
              });
              await runWithContext(childCtx, () => runWorkflow(childProps));
              return createToolResult('sub-workflow-ok');
            }
            await trackLeaf(() => delay(20));
            return createToolResult('leaf-tool-ok');
          }
        });

        const tcNode = createNode('toolcall_node', FlowNodeTypeEnum.toolCall);
        const wfToolNode = createNode('wf_tool_node', FlowNodeTypeEnum.textEditor);
        wfToolNode.intro = 'workflow leaf tool';
        wfToolNode.inputs = [
          {
            key: NodeInputKeyEnum.textareaInput,
            label: 'text',
            renderTypeList: [FlowNodeInputTypeEnum.input],
            valueType: WorkflowIOValueTypeEnum.string,
            value: 'hi',
            toolDescription: 'input text'
          }
        ];
        const tcProps: DispatchToolModuleProps = {
          ...createProps([tcNode, wfToolNode]),
          runtimeNodesMap: new Map([
            [tcNode.nodeId, tcNode],
            [wfToolNode.nodeId, wfToolNode]
          ]),
          runtimeEdges: [
            {
              source: tcNode.nodeId,
              target: wfToolNode.nodeId,
              sourceHandle: 'selectedTools',
              targetHandle: 'selectedTools',
              status: 'waiting'
            }
          ],
          node: tcNode,
          nodeSummary: createNodeSummary(),
          usagePush: vi.fn(),
          messages: createUserInput('TOOLCALL_ROUTE').messages,
          toolNodes: [wfToolNode],
          toolModel: TEST_MODEL,
          currentInputFiles: [],
          params: {
            modelId: TEST_MODEL.modelId,
            [NodeInputKeyEnum.userChatInput]: 'TOOLCALL_ROUTE',
            [NodeInputKeyEnum.aiSystemPrompt]: '',
            [NodeInputKeyEnum.aiChatTemperature]: 0,
            [NodeInputKeyEnum.aiChatMaxToken]: 4096
          }
        };

        const [agentResult, toolCallResult] = await Promise.all([
          runAgentLoop({ input: createUserInput('AGENT_ROUTE'), runtime: agentRuntime }),
          runToolCall(tcProps)
        ]);

        expect(agentResult.error).toBeUndefined();
        expect(agentResult.status).toBe('done');
        expect(toolCallResult.error).toBeUndefined();
        expect(toolCallResult.finish_reason).toBe('stop');
        expect(completedSubLeaves).toBe(3); // Agent 子图 2 叶子 + ToolCall 子图 1 叶子
        expect(peakLeafOps).toBe(maxLeafConcurrency);
        expect(limiter.activeCount).toBe(0);
        expect(limiter.pendingCount).toBe(0);
      });
    } finally {
      callbackSpy.mockRestore();
    }
  });

  it('真实 FastAgent 循环：名额移交后同步触发停止时不进入模型调用且计数归零', async () => {
    const stopController = new AbortController();

    await runInConcurrencyContext({ maxLeafConcurrency: 1, stopController }, async (limiter) => {
      let heldLeasePromise: ReturnType<typeof limiter.acquire> | undefined;
      const l3Started = Promise.withResolvers<void>();
      compressRequestMessagesMock.mockImplementationOnce(
        async ({ messages }: { messages: ChatCompletionMessageParam[] }) => {
          // L3 持槽期间排入外部占位，使 L3 归还名额后立刻被外部接手，确保后续模型调用真正进入排队。
          heldLeasePromise = limiter.acquire();
          l3Started.resolve();
          return { messages, messageTokens: 20 };
        }
      );

      const runtime = createAgentRuntimeForTest({ nodeId: 'agent_stop_race', prompt: 'stop race' });
      const loopPromise = runAgentLoop({ input: createUserInput('stop race'), runtime });

      await l3Started.promise;
      const heldLease = await heldLeasePromise;
      expect(heldLease).toBeDefined();

      for (let i = 0; i < 20 && limiter.pendingCount === 0; i++) {
        await Promise.resolve();
      }
      expect(limiter.pendingCount).toBe(1);

      heldLease!.release();
      stopController.abort();

      const res = await loopPromise;
      expect(res.status).toBe('aborted');
      expect(compressRequestMessagesMock).toHaveBeenCalledTimes(1);
      expect(createLLMResponseMock).not.toHaveBeenCalled();
      expect(limiter.activeCount).toBe(0);
      expect(limiter.pendingCount).toBe(0);
    });
  });

  it('真实 FastAgent 循环：模型/L4重试/工具/L1压缩耗时扣除并发排队时间，开始事件在获准时触发且 L4 仅发一次', async () => {
    vi.useFakeTimers();
    const events: AgentLoopEvent[] = [];
    let llmAttempt = 0;
    let l3Checked = false;
    let l4CompressDone = false;
    let toolExecDone = false;

    createLLMResponseMock.mockImplementation(
      async ({ onStreaming }: { onStreaming?: (e: { text: string }) => void }) => {
        llmAttempt += 1;
        if (llmAttempt === 1) {
          await delay(400);
          return createLLMResult({
            requestId: 'llm-overflow-1',
            error: new Error(
              'This model maximum context length is 8192 tokens, however your messages resulted in 12000 tokens.'
            )
          });
        }
        if (llmAttempt === 2) {
          await delay(100);
          onStreaming?.({ text: 't' });
          await delay(500);
          return createLLMResult({
            requestId: 'llm-retry-2',
            toolCalls: [
              {
                id: 'call-timed-1',
                type: 'function',
                function: { name: 'timed_tool', arguments: '{}' }
              }
            ]
          });
        }
        await delay(50);
        onStreaming?.({ text: 'ok' });
        return createLLMResult({ requestId: 'llm-final-3', answerText: 'ok' });
      }
    );

    compressRequestMessagesMock.mockImplementation(
      async ({ messages, force }: { messages: ChatCompletionMessageParam[]; force?: boolean }) => {
        if (!force) {
          l3Checked = true;
          return { messages, hasCompressed: false, messageTokens: 20 };
        }
        await delay(100);
        l4CompressDone = true;
        return {
          messages: createUserInput('compressed').messages,
          hasCompressed: true,
          usage: { inputTokens: 5, outputTokens: 5, totalPoints: 0 },
          requestIds: ['l4-compress-1']
        };
      }
    );

    compressToolResponseMock.mockImplementation(async () => {
      await delay(150);
      return {
        compressed: 'short-tool-res',
        isLossy: false,
        requestIds: ['l1-compress-1'],
        usage: {
          moduleName: AgentUsageModuleName.toolResponseCompress,
          model: TEST_MODEL.model,
          inputTokens: 5,
          outputTokens: 5,
          totalPoints: 0
        }
      };
    });

    await runInConcurrencyContext({ maxLeafConcurrency: 1 }, async (limiter) => {
      const runtime = createAgentRuntimeForTest({
        nodeId: 'agent_timing',
        prompt: 'timing check',
        toolNames: ['timed_tool'],
        executeTool: async () => {
          await delay(200);
          toolExecDone = true;
          return createToolResult('raw-tool-res');
        }
      });

      const baseRun = runtime.runWithLeafConcurrency!;
      const stageGates = {
        attempt1: Promise.withResolvers<Awaited<ReturnType<typeof limiter.acquire>>>(),
        retry2: Promise.withResolvers<Awaited<ReturnType<typeof limiter.acquire>>>(),
        tool: Promise.withResolvers<Awaited<ReturnType<typeof limiter.acquire>>>(),
        l1: Promise.withResolvers<Awaited<ReturnType<typeof limiter.acquire>>>()
      };
      const blockedStages = new Set<keyof typeof stageGates>();
      const blockStageOnce = async (stage: keyof typeof stageGates) => {
        blockedStages.add(stage);
        stageGates[stage].resolve(await limiter.acquire());
      };

      const loopPromise = runAgentLoop({
        input: createUserInput('timing check'),
        runtime: {
          ...runtime,
          emitEvent: (event: AgentLoopEvent) => {
            events.push(event);
            runtime.emitEvent?.(event);
          },
          runWithLeafConcurrency: async (params) => {
            if (l3Checked && !blockedStages.has('attempt1') && llmAttempt === 0) {
              await blockStageOnce('attempt1');
            } else if (l4CompressDone && !blockedStages.has('retry2') && llmAttempt === 1) {
              await blockStageOnce('retry2');
            } else if (llmAttempt === 2 && !blockedStages.has('tool') && params.childTracker) {
              await blockStageOnce('tool');
            } else if (toolExecDone && !blockedStages.has('l1') && !params.childTracker) {
              await blockStageOnce('l1');
            }
            return baseRun(params);
          }
        }
      });

      // 1) 尝试 1 排队 5s 期间不发 llm_request_start
      const attempt1Lease = await stageGates.attempt1.promise;
      await vi.advanceTimersByTimeAsync(5000);
      expect(events.filter((e) => e.type === 'llm_request_start')).toHaveLength(0);

      // 放行尝试 1（400ms 溢出）+ L4 压缩（100ms）
      attempt1Lease!.release();
      await vi.advanceTimersByTimeAsync(400);
      await vi.advanceTimersByTimeAsync(100);

      // 2) L4 重试再排队 5s；同轮仅发过 1 次 llm_request_start
      const retry2Lease = await stageGates.retry2.promise;
      await vi.advanceTimersByTimeAsync(5000);
      expect(
        events.filter((e) => e.type === 'llm_request_start' && e.requestIndex === 1)
      ).toHaveLength(1);

      // 放行尝试 2（100ms 首字 + 500ms 工具调用）
      retry2Lease!.release();
      await vi.advanceTimersByTimeAsync(100);
      await vi.advanceTimersByTimeAsync(500);

      // 3) 工具排队 4s 期间不发 tool_run_start，再放行执行 200ms
      const toolLease = await stageGates.tool.promise;
      await vi.advanceTimersByTimeAsync(4000);
      expect(events.filter((e) => e.type === 'tool_run_start')).toHaveLength(0);
      toolLease!.release();
      await vi.advanceTimersByTimeAsync(200);

      // 4) L1 压缩排队 3s，再放行完成（150ms）与最终 LLM 回复（50ms）
      const l1Lease = await stageGates.l1.promise;
      await vi.advanceTimersByTimeAsync(3000);
      l1Lease!.release();
      await vi.advanceTimersByTimeAsync(150);
      await vi.advanceTimersByTimeAsync(100);

      expect((await loopPromise).status).toBe('done');

      const round1Starts = events.filter(
        (e): e is Extract<AgentLoopEvent, { type: 'llm_request_start' }> =>
          e.type === 'llm_request_start' && e.requestIndex === 1
      );
      const round1Ends = events.filter(
        (e): e is Extract<AgentLoopEvent, { type: 'llm_request_end' }> =>
          e.type === 'llm_request_end' && e.requestIndex === 1
      );
      expect(round1Starts).toHaveLength(1);
      expect(round1Ends).toHaveLength(1);
      expect(round1Ends[0].responseId).toBe(round1Starts[0].responseId);
      expect(round1Ends[0].firstTokenTime).toBe(0.5);
      expect(round1Ends[0].seconds).toBe(1);

      const toolEnds = events.filter(
        (e): e is Extract<AgentLoopEvent, { type: 'tool_run_end' }> => e.type === 'tool_run_end'
      );
      expect(toolEnds).toHaveLength(1);
      expect(toolEnds[0].toolResponseCompress?.seconds).toBe(0.15);
      expect(toolEnds[0].seconds).toBe(0.35);

      expect(limiter.activeCount).toBe(0);
      expect(limiter.pendingCount).toBe(0);
    });
  });
});
