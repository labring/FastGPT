import { describe, expect, it, vi } from 'vitest';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { runWorkflow } from '@fastgpt/service/core/workflow/dispatch';
import { callbackMap } from '@fastgpt/service/core/workflow/dispatch/constants';
import {
  getWorkflowContext,
  getWorkflowLeafConcurrencyLimiter,
  pushWorkflowCallFrame,
  runWithContext
} from '@fastgpt/service/core/workflow/dispatch/context';
import {
  createWorkflowLeafConcurrencyLimiter,
  createWorkflowLeafConcurrencyRunner
} from '@fastgpt/service/core/workflow/dispatch/context/concurrency';
import { createWorkflowRuntimeSummary } from '@fastgpt/service/core/workflow/dispatch/utils/summary';
import type { RunWorkflowProps } from '@fastgpt/service/core/workflow/dispatch/type';
import {
  createTestRuntimeControl,
  createTestWorkflowFileContext,
  runWithTestWorkflowContext
} from './context/fixtures';
import { createEdge, createNode } from '../utils';
import { createStopChildSchedulerTracker } from '@fastgpt/service/common/system/abort';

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

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('workflow request-level leaf concurrency limit', () => {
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
        { fileContext, runtimeControl, checkIsStopping: () => false, mcpClientMemory: {} },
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

  it('排队等待并发名额的叶子节点在 stopSignal 触发时立即退出且不执行回调', async () => {
    const fileContext = await createTestWorkflowFileContext();
    const runtimeControl = createTestRuntimeControl({
      mode: 'chat',
      maxRunTimes: 50,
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
        // 等其它 3 个兄弟节点进入并发队列后触发停止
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

  it('Agent/ToolCall 共享同一个叶子并发 runner 时，叶子工具受限且子工作流工具提前让卡不死锁', async () => {
    const limiter = createWorkflowLeafConcurrencyLimiter(2);
    const runner = createWorkflowLeafConcurrencyRunner({ limiter });
    let activeLeafOps = 0;
    let peakLeafOps = 0;

    const runLeafOp = () =>
      runner({
        task: async () => {
          activeLeafOps += 1;
          peakLeafOps = Math.max(peakLeafOps, activeLeafOps);
          try {
            await delay(15);
          } finally {
            activeLeafOps -= 1;
          }
        }
      });

    // 模拟 2 个 Agent 同时各调用 1 个子工作流工具（占满 2 个初始名额），子工作流内部各再并发跑 2 个叶子操作
    const runSubWorkflowTool = () => {
      const toolTracker = createStopChildSchedulerTracker();
      return runner({
        childTracker: toolTracker,
        task: async () => {
          const exit = toolTracker.enter();
          try {
            await Promise.all([runLeafOp(), runLeafOp()]);
          } finally {
            exit();
          }
        }
      });
    };

    const results = await Promise.all([runSubWorkflowTool(), runSubWorkflowTool(), runLeafOp()]);
    expect(results.every((r) => r.status === 'completed')).toBe(true);
    expect(peakLeafOps).toBe(2);
    expect(limiter.activeCount).toBe(0);
    expect(limiter.pendingCount).toBe(0);
  });
});
