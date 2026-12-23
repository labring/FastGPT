import { describe, expect, it, vi } from 'vitest';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { NodeOutputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { getWorkflowContext } from '@fastgpt/service/core/workflow/dispatch/context';
import { createNodeSummary } from '@fastgpt/service/core/workflow/dispatch/utils/summary';
import {
  createTestVariableContext,
  createTestWorkflowFileContext,
  runWithTestWorkflowContext
} from '../context/fixtures';
import type { DispatchFlowResponse } from '@fastgpt/service/core/workflow/dispatch/type';
import { graphEdge, graphNode } from '../testUtils/workflowGraph';

const { runWorkflowMock } = vi.hoisted(() => ({ runWorkflowMock: vi.fn() }));
vi.mock('@fastgpt/service/core/workflow/dispatch', () => ({ runWorkflow: runWorkflowMock }));

import { dispatchLoop } from '@fastgpt/service/core/workflow/dispatch/abandoned/runLoop';

const makeProps = (): Parameters<typeof dispatchLoop>[0] => ({
  timezone: 'Asia/Shanghai',
  externalProvider: {},
  runningAppInfo: {
    sourceType: ChatSourceTypeEnum.app,
    sourceId: 'app-id',
    teamId: 'team-id',
    tmbId: 'tmb-id',
    name: 'Test App'
  },
  runningUserInfo: {
    username: 'tester',
    teamName: 'team',
    memberName: 'member',
    contact: '',
    teamId: 'team-id',
    tmbId: 'tmb-id'
  },
  uid: 'uid',
  chatId: 'chat-id',
  responseChatItemId: 'response-id',
  histories: [],
  query: [],
  stream: false,
  params: { loopInputArray: ['first', 'second'], childrenNodeIdList: [] },
  runtimeNodes: [],
  runtimeNodesMap: new Map(),
  runtimeEdges: [],
  node: {
    nodeId: 'legacy-loop',
    name: 'Legacy loop',
    flowNodeType: FlowNodeTypeEnum.loop,
    inputs: [],
    outputs: []
  },
  nodeResponseParentId: 'loop-parent',
  nodeSummary: createNodeSummary(),
  usagePush: vi.fn()
});

const childResponse = (): DispatchFlowResponse => {
  const context = getWorkflowContext();
  return {
    flowUsages: [],
    debugResponse: { memoryEdges: [], memoryNodes: [], entryNodeIds: [], nodeResponses: {} },
    [DispatchNodeResponseKeyEnum.runTimes]: 1,
    [DispatchNodeResponseKeyEnum.assistantResponses]: [],
    [DispatchNodeResponseKeyEnum.toolResponse]: null,
    [DispatchNodeResponseKeyEnum.newVariables]: context.variableContext.toStoreRecord(),
    [DispatchNodeResponseKeyEnum.memories]: context.memoryContext.getDelta(),
    workflowRuntimeSummary: context.nodeResponseSink.workflowRuntimeSummary,
    durationSeconds: 0
  };
};

describe('abandoned dispatchLoop response Context', () => {
  it('逐轮提交变量，隔离运行图和响应统计，执行完恢复父 Context', async () => {
    runWorkflowMock.mockReset();
    const props = makeProps();
    props.runtimeEdges = [graphEdge({ source: 'start', target: 'end' })];
    const variables = createTestVariableContext({ counter: 0 });
    const fileContext = await createTestWorkflowFileContext();
    const contexts: ReturnType<typeof getWorkflowContext>[] = [];
    runWorkflowMock.mockImplementation(async (data: Parameters<typeof dispatchLoop>[0]) => {
      const context = getWorkflowContext();
      contexts.push(context);
      expect(context.variableContext).not.toBe(variables);
      expect(context.fileContext).toBe(fileContext);
      expect(data.runtimeNodes).not.toBe(props.runtimeNodes);
      expect(data.runtimeEdges[0]).toMatchObject({ target: 'end', status: 'waiting' });
      data.runtimeEdges[0].status = 'active';
      props.runtimeEdges[0].target = 'other';
      const counter = Number(context.variableContext.get('counter')) + 1;
      await context.variableContext.set('counter', counter);
      expect(variables.get('counter')).toBe(counter - 1);
      context.nodeResponseSink.workflowRuntimeSummary.nestedEndOutput = counter;
      const [response] = await context.nodeResponseSink.publish([
        {
          response: {
            id: `child-${counter}`,
            nodeId: 'child',
            moduleName: 'Child',
            moduleType: FlowNodeTypeEnum.textEditor,
            inputTokens: counter
          }
        }
      ]);
      expect(response.parentId).toBe('loop-parent');
      return childResponse();
    });
    await runWithTestWorkflowContext(
      {
        checkIsStopping: () => false,
        mcpClientMemory: {},
        fileContext,
        variableContext: variables
      },
      async (parent) => {
        const result = await dispatchLoop(props);
        expect(result.data?.[NodeOutputKeyEnum.nestedArrayResult]).toEqual([1, 2]);
        expect(contexts).toHaveLength(2);
        expect(contexts[0]).not.toBe(contexts[1]);
        expect(
          contexts.map((context) => context.nodeResponseSink.workflowRuntimeSummary.llmInputTokens)
        ).toEqual([1, 2]);
        expect(parent.nodeResponseSink.workflowRuntimeSummary.llmInputTokens).toBe(0);
        expect(variables.get('counter')).toBe(2);
        expect(props.runtimeEdges[0]).toMatchObject({ target: 'other', status: 'waiting' });
        expect(getWorkflowContext()).toBe(parent);
      }
    );
  });

  it.each(['失败', '停止'])('%s轮不提交状态，只有失败后继续下一轮', async (reason) => {
    const props = makeProps();
    const external = graphNode({
      id: 'external',
      type: FlowNodeTypeEnum.toolParams,
      outputs: ['value']
    });
    props.runtimeNodes = [external];
    const fileContext = await createTestWorkflowFileContext();
    let stopping = false;
    runWorkflowMock.mockReset();
    runWorkflowMock.mockImplementation(
      async ({ runtimeNodes }: Parameters<typeof dispatchLoop>[0]) => {
        const { variableContext, memoryContext, nodeResponseSink } = getWorkflowContext();
        const output = runtimeNodes[0].outputs[0];
        expect(output.value).toBeUndefined();
        expect(variableContext.get('count')).toBeUndefined();
        expect(memoryContext.toRecord()).toEqual({});
        const count = runWorkflowMock.mock.calls.length;
        output.value = count;
        await variableContext.set('count', count);
        memoryContext.merge({ count });
        if (count === 1) {
          stopping = reason === '停止';
          if (!stopping) nodeResponseSink.workflowRuntimeSummary.errorCount = 1;
        }
        return childResponse();
      }
    );
    await runWithTestWorkflowContext(
      { checkIsStopping: () => stopping, mcpClientMemory: {}, fileContext },
      async (parent) => {
        const result = await dispatchLoop(props);
        const expected = reason === '停止' ? undefined : 2;
        expect(runWorkflowMock).toHaveBeenCalledTimes(reason === '停止' ? 1 : 2);
        expect(external.outputs[0].value).toBe(expected);
        expect(parent.variableContext.get('count')).toBe(expected);
        expect(parent.memoryContext.toRecord()).toEqual({});
        expect(result[DispatchNodeResponseKeyEnum.memories]).toEqual(
          expected ? { count: expected } : undefined
        );
      }
    );
  });

  it('子运行异常也恢复父 Context，不关闭父响应能力', async () => {
    runWorkflowMock.mockReset();
    runWorkflowMock.mockImplementationOnce(async () => {
      await getWorkflowContext().variableContext.set('pending', true);
      throw new Error('child failed');
    });
    const fileContext = await createTestWorkflowFileContext();
    await runWithTestWorkflowContext(
      { checkIsStopping: () => false, mcpClientMemory: {}, fileContext },
      async (parent) => {
        await expect(dispatchLoop(makeProps())).rejects.toThrow('child failed');
        expect(parent.variableContext.get('pending')).toBeUndefined();
        expect(getWorkflowContext()).toBe(parent);
        expect(parent.nodeResponseSink.workflowRuntimeSummary.llmInputTokens).toBe(0);
      }
    );
  });
});
