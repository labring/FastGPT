import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  ChatCompletionRequestMessageRoleEnum,
  ModelScopeEnum,
  ModelTypeEnum
} from '@fastgpt/global/core/ai/constants';
import type {
  ChatCompletionMessageParam,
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

const createTestModel = (): LLMModelDataType => ({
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
});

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
    parameters: {
      type: 'object',
      properties: {}
    }
  }
});

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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
    const fileContext = await createTestWorkflowFileContext();
    const runtimeControl = createTestRuntimeControl({
      mode: 'chat',
      maxRunTimes: 100,
      maxLeafConcurrency
    });

    // 根图同时扇出 4 个容器节点（超过 maxLeafConcurrency=3），每个容器内部再并行运行 4 个叶子节点（共 16 个叶子）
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
        if (node.nodeId === 'start') {
          return {};
        }

        if (node.nodeId.startsWith('container-')) {
          const branchId = node.nodeId.slice('container-'.length);
          const context = getWorkflowContext();
          const childStart = createNode(`sub-start-${branchId}`, FlowNodeTypeEnum.textEditor);
          childStart.isEntry = true;
          const childLeaves = Array.from({ length: 4 }, (_, j) =>
            createNode(`leaf-${branchId}-${j}`, FlowNodeTypeEnum.textEditor)
          );
          const childProps = createProps([childStart, ...childLeaves]);
          childProps.runtimeEdges = childLeaves.map((leaf) =>
            createEdge({ source: childStart.nodeId, target: leaf.nodeId })
          );

          const childContext = context.getChildContext({
            runtimeControl: {
              callStack: pushWorkflowCallFrame(context.runtimeControl, { kind: 'container' })
            },
            nodeResponseSink: context.nodeResponseSink.getChildContext({
              workflowRuntimeSummary: createWorkflowRuntimeSummary()
            })
          });
          await runWithContext(childContext, () => runWorkflow(childProps));
          return {};
        }

        if (node.nodeId.startsWith('leaf-')) {
          activeLeaves += 1;
          peakLeaves = Math.max(peakLeaves, activeLeaves);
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
      await runWithTestWorkflowContext(
        {
          fileContext,
          runtimeControl,
          checkIsStopping: () => false,
          mcpClientMemory: {}
        },
        async () => {
          await runWorkflow(props);
        }
      );

      expect(completedLeaves).toBe(16);
      expect(peakLeaves).toBe(maxLeafConcurrency);
      const limiter = getWorkflowLeafConcurrencyLimiter(runtimeControl);
      expect(limiter.activeCount).toBe(0);
      expect(limiter.pendingCount).toBe(0);
    } finally {
      callback.mockRestore();
    }
  });

  it('排队等待并发名额的节点在收到 stopSignal 后立即退出，不执行节点回调且不泄漏名额', async () => {
    const fileContext = await createTestWorkflowFileContext();
    const runtimeControl = createTestRuntimeControl({
      mode: 'chat',
      maxRunTimes: 100,
      maxLeafConcurrency: 1
    });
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
      await runWithTestWorkflowContext(
        {
          fileContext,
          runtimeControl,
          stopSignal: stopController.signal,
          checkIsStopping: () => stopController.signal.aborted,
          mcpClientMemory: {}
        },
        async () => {
          await runWorkflow(props);
        }
      );

      expect(startedLeaves).toHaveLength(1);
      const limiter = getWorkflowLeafConcurrencyLimiter(runtimeControl);
      expect(limiter.activeCount).toBe(0);
      expect(limiter.pendingCount).toBe(0);
    } finally {
      callback.mockRestore();
    }
  });

  it('真实 Agent 与 ToolCall 适配器共享同一请求预算：约束模型与工具总峰值，子工作流工具提前让卡不死锁', async () => {
    const maxLeafConcurrency = 2;
    const fileContext = await createTestWorkflowFileContext();
    const runtimeControl = createTestRuntimeControl({
      mode: 'chat',
      maxRunTimes: 100,
      maxLeafConcurrency
    });
    const model = createTestModel();

    let activeLeafOps = 0;
    let peakLeafOps = 0;
    let completedSubLeaves = 0;
    let agentTurn = 0;
    let toolCallTurn = 0;

    const trackLeaf = async <T>(fn: () => Promise<T>): Promise<T> => {
      activeLeafOps += 1;
      peakLeafOps = Math.max(peakLeafOps, activeLeafOps);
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
          const promptText = JSON.stringify(body.messages);
          if (promptText.includes('AGENT_ROUTE')) {
            agentTurn += 1;
            if (agentTurn === 1) {
              const toolCalls = [
                {
                  id: 'agent-call-sub',
                  type: 'function' as const,
                  function: { name: 'sub_workflow_tool', arguments: '{}' }
                },
                {
                  id: 'agent-call-leaf-1',
                  type: 'function' as const,
                  function: { name: 'leaf_tool', arguments: '{}' }
                },
                {
                  id: 'agent-call-leaf-2',
                  type: 'function' as const,
                  function: { name: 'leaf_tool', arguments: '{}' }
                }
              ];
              return {
                completeMessages: body.messages,
                assistantMessage: {
                  role: ChatCompletionRequestMessageRoleEnum.Assistant,
                  content: null,
                  tool_calls: toolCalls
                },
                answerText: '',
                finish_reason: 'tool_calls',
                requestId: 'agent-llm-1',
                toolCalls,
                usage: { inputTokens: 10, outputTokens: 10, usedUserOpenAIKey: false }
              };
            }
            return {
              completeMessages: body.messages,
              assistantMessage: {
                role: ChatCompletionRequestMessageRoleEnum.Assistant,
                content: 'agent-done'
              },
              answerText: 'agent-done',
              finish_reason: 'stop',
              requestId: 'agent-llm-2',
              usage: { inputTokens: 10, outputTokens: 5, usedUserOpenAIKey: false }
            };
          }

          toolCallTurn += 1;
          if (toolCallTurn === 1) {
            const wfToolSchema = body.tools?.find((t) => t.function.name === 'wf_tool_node');
            expect(wfToolSchema).toBeDefined();
            const toolCalls = [
              {
                id: 'tc-call-wf',
                type: 'function' as const,
                function: {
                  name: wfToolSchema!.function.name,
                  arguments: JSON.stringify({ [NodeInputKeyEnum.textareaInput]: 'hi' })
                }
              }
            ];
            return {
              completeMessages: body.messages,
              assistantMessage: {
                role: ChatCompletionRequestMessageRoleEnum.Assistant,
                content: null,
                tool_calls: toolCalls
              },
              answerText: '',
              finish_reason: 'tool_calls',
              requestId: 'tc-llm-1',
              toolCalls,
              usage: { inputTokens: 10, outputTokens: 8, usedUserOpenAIKey: false }
            };
          }
          return {
            completeMessages: body.messages,
            assistantMessage: {
              role: ChatCompletionRequestMessageRoleEnum.Assistant,
              content: 'toolcall-done'
            },
            answerText: 'toolcall-done',
            finish_reason: 'stop',
            requestId: 'tc-llm-2',
            usage: { inputTokens: 10, outputTokens: 5, usedUserOpenAIKey: false }
          };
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
      await runWithTestWorkflowContext(
        {
          fileContext,
          runtimeControl,
          checkIsStopping: () => false,
          mcpClientMemory: {}
        },
        async () => {
          const baseProps = createProps([]);
          const agentNode = createNode('agent_node', FlowNodeTypeEnum.agent);

          // 1) 真实 Agent 适配器链路（含并行叶子工具 + 调用真实 runWorkflow 的子工作流工具）
          const { runtime: agentRuntime } = createWorkflowAgentLoopRuntime({
            context: {
              ...baseProps,
              runtimeNodesMap: new Map([[agentNode.nodeId, agentNode]]),
              node: {
                nodeId: agentNode.nodeId,
                flowNodeType: FlowNodeTypeEnum.agent
              },
              params: {
                modelId: model.modelId,
                userChatInput: 'AGENT_ROUTE',
                [NodeInputKeyEnum.aiSystemPrompt]: ''
              },
              modelData: model,
              completionTools: [
                createToolSchema('sub_workflow_tool'),
                createToolSchema('leaf_tool')
              ],
              getSubAppInfo: (name) => ({ name, avatar: '' }),
              getSubApp: () => undefined,
              currentFiles: []
            },
            usagePush: vi.fn(),
            executeToolFactory:
              () =>
              async ({ toolId }) => {
                if (toolId === 'sub_workflow_tool') {
                  const currentCtx = getWorkflowContext();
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
                  const childCtx = currentCtx.getChildContext({
                    runtimeControl: {
                      callStack: pushWorkflowCallFrame(currentCtx.runtimeControl, { kind: 'tool' })
                    },
                    nodeResponseSink: currentCtx.nodeResponseSink.getChildContext({
                      workflowRuntimeSummary: createWorkflowRuntimeSummary()
                    })
                  });
                  await runWithContext(childCtx, () => runWorkflow(childProps));
                  return {
                    response: 'sub-workflow-ok',
                    usages: [],
                    nodeResponse: undefined,
                    interactive: undefined,
                    stop: false,
                    nodeSummary: undefined
                  };
                }
                await trackLeaf(() => delay(20));
                return {
                  response: 'leaf-tool-ok',
                  usages: [],
                  nodeResponse: undefined,
                  interactive: undefined,
                  stop: false,
                  nodeSummary: undefined
                };
              }
          });

          // 2) 真实 ToolCall 适配器链路（触发真实 runWorkflow 子工作流工具节点）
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
            ...baseProps,
            runtimeNodes: [tcNode, wfToolNode],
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
            messages: [
              {
                role: ChatCompletionRequestMessageRoleEnum.User,
                content: 'TOOLCALL_ROUTE'
              }
            ],
            toolNodes: [wfToolNode],
            toolModel: model,
            currentInputFiles: [],
            params: {
              modelId: model.modelId,
              [NodeInputKeyEnum.userChatInput]: 'TOOLCALL_ROUTE',
              [NodeInputKeyEnum.aiSystemPrompt]: '',
              [NodeInputKeyEnum.aiChatTemperature]: 0,
              [NodeInputKeyEnum.aiChatMaxToken]: 4096
            }
          };

          const [agentResult, toolCallResult] = await Promise.all([
            runAgentLoop({
              input: {
                messages: [
                  {
                    role: ChatCompletionRequestMessageRoleEnum.User,
                    content: 'AGENT_ROUTE'
                  }
                ]
              },
              runtime: agentRuntime
            }),
            runToolCall(tcProps)
          ]);

          expect(agentResult.error).toBeUndefined();
          expect(agentResult.status).toBe('done');
          expect(toolCallResult.error).toBeUndefined();
          expect(toolCallResult.finish_reason).toBe('stop');
          expect(completedSubLeaves).toBe(3); // Agent 子图 2 叶子 + ToolCall 子图 1 叶子
          expect(peakLeafOps).toBe(maxLeafConcurrency);
          const limiter = getWorkflowLeafConcurrencyLimiter(runtimeControl);
          expect(limiter.activeCount).toBe(0);
          expect(limiter.pendingCount).toBe(0);
        }
      );
    } finally {
      callbackSpy.mockRestore();
    }
  });

  it('真实 FastAgent 循环：名额移交后同步触发停止时不进入模型调用且计数归零', async () => {
    const fileContext = await createTestWorkflowFileContext();
    const runtimeControl = createTestRuntimeControl({
      mode: 'chat',
      maxRunTimes: 100,
      maxLeafConcurrency: 1
    });
    const limiter = getWorkflowLeafConcurrencyLimiter(runtimeControl);
    const stopController = new AbortController();
    const model = createTestModel();

    let heldLeasePromise: ReturnType<typeof limiter.acquire> | undefined;
    const l3Started = Promise.withResolvers<void>();
    compressRequestMessagesMock.mockImplementationOnce(
      async ({ messages }: { messages: ChatCompletionMessageParam[] }) => {
        // L3 检查已持有唯一槽位，在其返回前排入外部占位申请，确保 L3 结束归还名额后立刻由外部占位接手，
        // 从而让紧随其后的模型请求真正进入并发信号量排队。
        heldLeasePromise = limiter.acquire();
        l3Started.resolve();
        return {
          messages,
          messageTokens: 20
        };
      }
    );

    await runWithTestWorkflowContext(
      {
        fileContext,
        runtimeControl,
        stopSignal: stopController.signal,
        checkIsStopping: () => stopController.signal.aborted,
        mcpClientMemory: {}
      },
      async () => {
        const baseProps = createProps([]);
        const agentNode = createNode('agent_stop_race', FlowNodeTypeEnum.agent);
        const { runtime } = createWorkflowAgentLoopRuntime({
          context: {
            ...baseProps,
            runtimeNodesMap: new Map([[agentNode.nodeId, agentNode]]),
            node: {
              nodeId: agentNode.nodeId,
              flowNodeType: FlowNodeTypeEnum.agent
            },
            params: {
              modelId: model.modelId,
              userChatInput: 'stop race',
              [NodeInputKeyEnum.aiSystemPrompt]: ''
            },
            modelData: model,
            completionTools: [],
            getSubAppInfo: (name) => ({ name, avatar: '' }),
            getSubApp: () => undefined,
            currentFiles: []
          },
          usagePush: vi.fn()
        });

        const loopPromise = runAgentLoop({
          input: {
            messages: [
              {
                role: ChatCompletionRequestMessageRoleEnum.User,
                content: 'stop race'
              }
            ]
          },
          runtime
        });

        await l3Started.promise;
        const heldLease = await heldLeasePromise;
        expect(heldLease).toBeDefined();

        // 等待 FastAgent 模型调用真正进入信号量排队
        for (let i = 0; i < 20 && limiter.pendingCount === 0; i++) {
          await Promise.resolve();
        }
        expect(limiter.pendingCount).toBe(1);

        // 同步先移交名额，再立即触发停止信号
        heldLease!.release();
        stopController.abort();

        const res = await loopPromise;
        expect(res.status).toBe('aborted');
        expect(compressRequestMessagesMock).toHaveBeenCalledTimes(1);
        expect(createLLMResponseMock).not.toHaveBeenCalled();
        expect(limiter.activeCount).toBe(0);
        expect(limiter.pendingCount).toBe(0);
      }
    );
  });

  it('真实 FastAgent 循环：模型/L4重试/工具/L1压缩耗时扣除并发排队时间，开始事件在获准时触发且 L4 仅发一次', async () => {
    vi.useFakeTimers();
    const fileContext = await createTestWorkflowFileContext();
    const runtimeControl = createTestRuntimeControl({
      mode: 'chat',
      maxRunTimes: 100,
      maxLeafConcurrency: 1
    });
    const limiter = getWorkflowLeafConcurrencyLimiter(runtimeControl);
    const model = createTestModel();
    const events: AgentLoopEvent[] = [];

    let llmAttempt = 0;
    let l3Checked = false;
    let l4CompressDone = false;
    let toolExecDone = false;
    let injectedAttempt1Block = false;
    let injectedRetry2Block = false;
    let injectedToolBlock = false;
    let injectedL1Block = false;
    const attempt1Queued = Promise.withResolvers<void>();
    const attempt2Queued = Promise.withResolvers<void>();
    const toolQueued = Promise.withResolvers<void>();
    const l1Queued = Promise.withResolvers<void>();

    createLLMResponseMock.mockImplementation(
      async ({ onStreaming }: { onStreaming?: (e: { text: string }) => void }) => {
        llmAttempt += 1;
        if (llmAttempt === 1) {
          // 尝试 1：实际运行 400ms 后触发上下文溢出，触发 L4 重试
          await delay(400);
          return {
            completeMessages: [],
            answerText: '',
            finish_reason: 'stop',
            requestId: 'llm-overflow-1',
            error: new Error(
              'This model maximum context length is 8192 tokens, however your messages resulted in 12000 tokens.'
            ),
            usage: { inputTokens: 10, outputTokens: 0, usedUserOpenAIKey: false }
          };
        }
        if (llmAttempt === 2) {
          // 尝试 2（L4 重试）：获准后 100ms 吐出首字，600ms 返回工具调用
          await delay(100);
          onStreaming?.({ text: 't' });
          await delay(500);
          const toolCalls = [
            {
              id: 'call-timed-1',
              type: 'function' as const,
              function: { name: 'timed_tool', arguments: '{}' }
            }
          ];
          return {
            completeMessages: [],
            assistantMessage: {
              role: ChatCompletionRequestMessageRoleEnum.Assistant,
              content: null,
              tool_calls: toolCalls
            },
            answerText: '',
            finish_reason: 'tool_calls',
            requestId: 'llm-retry-2',
            toolCalls,
            usage: { inputTokens: 10, outputTokens: 10, usedUserOpenAIKey: false }
          };
        }
        // 第 2 轮最终回复
        await delay(50);
        onStreaming?.({ text: 'ok' });
        return {
          completeMessages: [],
          assistantMessage: {
            role: ChatCompletionRequestMessageRoleEnum.Assistant,
            content: 'ok'
          },
          answerText: 'ok',
          finish_reason: 'stop',
          requestId: 'llm-final-3',
          usage: { inputTokens: 10, outputTokens: 5, usedUserOpenAIKey: false }
        };
      }
    );

    compressRequestMessagesMock.mockImplementation(
      async ({ messages, force }: { messages: ChatCompletionMessageParam[]; force?: boolean }) => {
        if (!force) {
          l3Checked = true;
          return {
            messages,
            hasCompressed: false,
            messageTokens: 20
          };
        }
        await delay(100);
        l4CompressDone = true;
        return {
          messages: [
            {
              role: ChatCompletionRequestMessageRoleEnum.User,
              content: 'compressed'
            }
          ],
          hasCompressed: true,
          usage: {
            inputTokens: 5,
            outputTokens: 5,
            totalPoints: 0
          },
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
          model: model.model,
          inputTokens: 5,
          outputTokens: 5,
          totalPoints: 0
        }
      };
    });

    await runWithTestWorkflowContext(
      {
        fileContext,
        runtimeControl,
        checkIsStopping: () => false,
        mcpClientMemory: {}
      },
      async () => {
        const baseProps = createProps([]);
        const agentNode = createNode('agent_timing', FlowNodeTypeEnum.agent);
        const { runtime } = createWorkflowAgentLoopRuntime({
          context: {
            ...baseProps,
            runtimeNodesMap: new Map([[agentNode.nodeId, agentNode]]),
            node: {
              nodeId: agentNode.nodeId,
              flowNodeType: FlowNodeTypeEnum.agent
            },
            params: {
              modelId: model.modelId,
              userChatInput: 'timing check',
              [NodeInputKeyEnum.aiSystemPrompt]: ''
            },
            modelData: model,
            completionTools: [createToolSchema('timed_tool')],
            getSubAppInfo: (name) => ({ name, avatar: '' }),
            getSubApp: () => undefined,
            currentFiles: []
          },
          usagePush: vi.fn(),
          executeToolFactory: () => async () => {
            await delay(200);
            toolExecDone = true;
            return {
              response: 'raw-tool-res',
              usages: [],
              nodeResponse: undefined,
              interactive: undefined,
              stop: false,
              nodeSummary: undefined
            };
          }
        });

        const baseRunWithLeafConcurrency = runtime.runWithLeafConcurrency!;
        let attempt1Lease: Awaited<ReturnType<typeof limiter.acquire>>;
        let retry2Lease: Awaited<ReturnType<typeof limiter.acquire>>;
        let toolLease: Awaited<ReturnType<typeof limiter.acquire>>;
        let l1Lease: Awaited<ReturnType<typeof limiter.acquire>>;

        const wrappedRuntime = {
          ...runtime,
          emitEvent: (event: AgentLoopEvent) => {
            events.push(event);
            runtime.emitEvent?.(event);
          },
          runWithLeafConcurrency: async <T>(params: {
            task: () => Promise<T>;
            childTracker?: Parameters<typeof baseRunWithLeafConcurrency>[0]['childTracker'];
          }) => {
            // 仅在真正进入目标阶段前抢占单槽，制造可复现的并发排队等待
            if (l3Checked && !injectedAttempt1Block && llmAttempt === 0) {
              injectedAttempt1Block = true;
              attempt1Lease = await limiter.acquire();
              attempt1Queued.resolve();
            } else if (l4CompressDone && !injectedRetry2Block && llmAttempt === 1) {
              injectedRetry2Block = true;
              retry2Lease = await limiter.acquire();
              attempt2Queued.resolve();
            } else if (llmAttempt === 2 && !injectedToolBlock && params.childTracker) {
              injectedToolBlock = true;
              toolLease = await limiter.acquire();
              toolQueued.resolve();
            } else if (toolExecDone && !injectedL1Block && !params.childTracker) {
              injectedL1Block = true;
              l1Lease = await limiter.acquire();
              l1Queued.resolve();
            }
            return baseRunWithLeafConcurrency(params);
          }
        };

        const loopPromise = runAgentLoop({
          input: {
            messages: [
              {
                role: ChatCompletionRequestMessageRoleEnum.User,
                content: 'timing check'
              }
            ]
          },
          runtime: wrappedRuntime
        });

        // 1) 尝试 1 排队 5 秒期间不应发出 llm_request_start
        await attempt1Queued.promise;
        await vi.advanceTimersByTimeAsync(5000);
        expect(events.filter((e) => e.type === 'llm_request_start')).toHaveLength(0);

        // 放行尝试 1（400ms 溢出）+ L4 压缩（100ms），随后尝试 2 在单槽前排队
        attempt1Lease!.release();
        await vi.advanceTimersByTimeAsync(400);
        await vi.advanceTimersByTimeAsync(100);
        await attempt2Queued.promise;

        // 2) L4 重试（尝试 2）再排队 5 秒；同一轮只发过 1 次 llm_request_start
        await vi.advanceTimersByTimeAsync(5000);
        const firstRoundStarts = events.filter(
          (e) => e.type === 'llm_request_start' && e.requestIndex === 1
        );
        expect(firstRoundStarts).toHaveLength(1);

        // 放行尝试 2（100ms 首字 + 500ms 完成并产生工具调用）
        retry2Lease!.release();
        await vi.advanceTimersByTimeAsync(100);
        await vi.advanceTimersByTimeAsync(500);
        await toolQueued.promise;

        // 3) 工具排队 4 秒期间不应发出 tool_run_start
        await vi.advanceTimersByTimeAsync(4000);
        expect(events.filter((e) => e.type === 'tool_run_start')).toHaveLength(0);

        // 放行工具（200ms 执行完成），随后 L1 压缩排队
        toolLease!.release();
        await vi.advanceTimersByTimeAsync(200);
        await l1Queued.promise;

        // 4) L1 压缩排队 3 秒，再放行完成（150ms）与最终 LLM 回复（50ms）
        await vi.advanceTimersByTimeAsync(3000);
        l1Lease!.release();
        await vi.advanceTimersByTimeAsync(150);
        await vi.advanceTimersByTimeAsync(100);

        const res = await loopPromise;
        expect(res.status).toBe('done');

        // 校验第 1 轮 LLM（含 L4 重试）：仅 1 次 llm_request_start，responseId 与 llm_request_end 一致，
        // 且 seconds = 0.4 + 0.6 = 1s、firstTokenTime = 0.4 + 0.1 = 0.5s（彻底扣除两段 5s 排队）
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

        // 校验工具与 L1 压缩：分别扣除 4s 工具排队与 3s L1 压缩排队
        const toolEnds = events.filter(
          (e): e is Extract<AgentLoopEvent, { type: 'tool_run_end' }> => e.type === 'tool_run_end'
        );
        expect(toolEnds).toHaveLength(1);
        expect(toolEnds[0].toolResponseCompress?.seconds).toBe(0.15);
        expect(toolEnds[0].seconds).toBe(0.35);

        expect(limiter.activeCount).toBe(0);
        expect(limiter.pendingCount).toBe(0);
      }
    );
  });
});
