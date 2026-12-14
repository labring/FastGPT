import { describe, it, expect } from 'vitest';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import {
  clampParallelConcurrency,
  clampParallelRetryTimes,
  buildTaskRuntimeContext,
  parseTaskResponse,
  parseTaskError,
  aggregateParallelResults,
  type ParallelTaskResult
} from '@fastgpt/service/core/workflow/dispatch/parallelRun/service';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import {
  NodeInputKeyEnum,
  ParallelRunStatusEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import type { RuntimeNodeItemType } from '@fastgpt/global/core/workflow/runtime/type';
import type { RuntimeEdgeItemType } from '@fastgpt/global/core/workflow/type/edge';
import type { ChatHistoryItemResType } from '@fastgpt/global/core/chat/type';
import type { DispatchFlowResponse } from '@fastgpt/service/core/workflow/dispatch/type';
import { summarizeRuntimeNodeResponses } from '@fastgpt/service/core/workflow/dispatch/utils/summary';

// ─── helpers ──────────────────────────────────────────────────────────────────

const makeNode = (
  nodeId: string,
  flowNodeType: FlowNodeTypeEnum,
  inputs: { key: string; value?: any }[] = [],
  isEntry = false
): RuntimeNodeItemType => ({
  nodeId,
  name: nodeId,
  avatar: '',
  flowNodeType,
  showStatus: false,
  isEntry,
  inputs: inputs.map((i) => ({
    key: i.key,
    renderTypeList: [],
    valueType: WorkflowIOValueTypeEnum.any,
    label: '',
    value: i.value
  })),
  outputs: []
});

const makeEdge = (source: string, target: string): RuntimeEdgeItemType => ({
  source,
  sourceHandle: `${source}-right`,
  target,
  targetHandle: `${target}-left`,
  status: 'waiting'
});

const makeDispatchFlowResponse = (
  overrides: Partial<DispatchFlowResponse> & { nodeResponses?: ChatHistoryItemResType[] } = {}
): DispatchFlowResponse => {
  const { nodeResponses = [], ...rest } = overrides;
  return {
    flowUsages: [],
    debugResponse: { storeNodes: [], storeEdges: [] } as any,
    workflowInteractiveResponse: undefined,
    [DispatchNodeResponseKeyEnum.toolResponse]: [] as any,
    [DispatchNodeResponseKeyEnum.assistantResponses]: [],
    [DispatchNodeResponseKeyEnum.runTimes]: 1,
    [DispatchNodeResponseKeyEnum.newVariables]: {},
    workflowRuntimeSummary: summarizeRuntimeNodeResponses(undefined, nodeResponses),
    durationSeconds: 0,
    ...rest
  };
};

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('parallelRun/service', () => {
  // ────────────────────────────────────────────────────────────────────────────
  describe('clampParallelConcurrency', () => {
    it('用户未指定（undefined）→ 默认 5', () => {
      expect(clampParallelConcurrency(undefined, 10)).toBe(5);
    });

    it('用户 3，env 10 → 返回 3', () => {
      expect(clampParallelConcurrency(3, 10)).toBe(3);
    });

    it('用户 100，env 10 → clamp 到 10', () => {
      expect(clampParallelConcurrency(100, 10)).toBe(10);
    });

    it('用户 0 → 返回 1（最小值）', () => {
      expect(clampParallelConcurrency(0, 10)).toBe(1);
    });

    it('用户 -5 → 返回 1（最小值）', () => {
      expect(clampParallelConcurrency(-5, 10)).toBe(1);
    });

    it('env 未指定（undefined）→ 默认 env 上限为 10', () => {
      expect(clampParallelConcurrency(3, undefined)).toBe(3);
    });

    it('两者都未指定 → 默认 5', () => {
      expect(clampParallelConcurrency(undefined, undefined)).toBe(5);
    });

    it('用户 5，env 5 → 返回 5（等于上限）', () => {
      expect(clampParallelConcurrency(5, 5)).toBe(5);
    });

    it('用户 1.5 → 向下取整为 1', () => {
      expect(clampParallelConcurrency(1.5, 10)).toBe(1);
    });

    it('用户 10.9 → 向下取整为 10', () => {
      expect(clampParallelConcurrency(10.9, 20)).toBe(10);
    });

    it('env 上限 3（<5）→ 用户输入 5 被 clamp 到 3（尊重管理员配置）', () => {
      expect(clampParallelConcurrency(5, 3)).toBe(3);
    });

    it('env 上限 150 → 用户 120 被 clamp 到 120（完全依赖 env）', () => {
      expect(clampParallelConcurrency(120, 150)).toBe(120);
    });

    it('用户 NaN → 使用默认值 5', () => {
      expect(clampParallelConcurrency(NaN, 10)).toBe(5);
    });

    it('用户 Infinity → 使用默认值 5', () => {
      expect(clampParallelConcurrency(Infinity, 10)).toBe(5);
    });
  });

  // ────────────────────────────────────────────────────────────────────────────
  describe('clampParallelRetryTimes', () => {
    it('未指定（undefined）→ 默认 3', () => {
      expect(clampParallelRetryTimes(undefined)).toBe(3);
    });

    it('正常范围内 → 原样返回（floor）', () => {
      expect(clampParallelRetryTimes(2)).toBe(2);
      expect(clampParallelRetryTimes(0)).toBe(0);
      expect(clampParallelRetryTimes(5)).toBe(5);
    });

    it('超过上限 5 → clamp 到 5', () => {
      expect(clampParallelRetryTimes(10)).toBe(5);
      expect(clampParallelRetryTimes(100)).toBe(5);
    });

    it('负数 → clamp 到 0（允许"不重试"）', () => {
      expect(clampParallelRetryTimes(-1)).toBe(0);
      expect(clampParallelRetryTimes(-99)).toBe(0);
    });

    it('小数 → 向下取整', () => {
      expect(clampParallelRetryTimes(2.9)).toBe(2);
      expect(clampParallelRetryTimes(0.1)).toBe(0);
    });

    it('NaN → 默认 3（防止 Math.floor 传播 NaN 导致 for 循环永不执行）', () => {
      expect(clampParallelRetryTimes(NaN)).toBe(3);
    });

    it('Infinity → 默认 3', () => {
      expect(clampParallelRetryTimes(Infinity)).toBe(3);
      expect(clampParallelRetryTimes(-Infinity)).toBe(3);
    });

    it('null（运行时非法入参）→ 默认 3', () => {
      expect(clampParallelRetryTimes(null as any)).toBe(3);
    });
  });

  // ────────────────────────────────────────────────────────────────────────────
  describe('buildTaskRuntimeContext', () => {
    const childrenNodeIdList = ['start', 'end'];

    const startNode = makeNode('start', FlowNodeTypeEnum.nestedStart, [
      { key: NodeInputKeyEnum.nestedStartInput, value: '' },
      { key: NodeInputKeyEnum.nestedStartIndex, value: 0 }
    ]);
    const endNode = makeNode('end', FlowNodeTypeEnum.nestedEnd);
    const outsideNode = makeNode('outside', FlowNodeTypeEnum.chatNode);

    const runtimeNodes = [startNode, endNode, outsideNode];
    const runtimeEdges: RuntimeEdgeItemType[] = [makeEdge('start', 'end')];

    it('克隆后修改 taskRuntimeNodes 不影响原始 runtimeNodes（深拷贝验证）', () => {
      const { taskRuntimeNodes } = buildTaskRuntimeContext({
        runtimeNodes,
        runtimeEdges,
        childrenNodeIdList,
        item: 'test',
        index: 0
      });

      // 修改克隆节点
      taskRuntimeNodes[0].name = 'MUTATED';

      // 原始节点不受影响
      expect(runtimeNodes[0].name).toBe('start');
    });

    it('nestedStart 子节点 isEntry 被设为 true', () => {
      const { taskRuntimeNodes } = buildTaskRuntimeContext({
        runtimeNodes,
        runtimeEdges,
        childrenNodeIdList,
        item: 'hello',
        index: 0
      });

      const clonedStart = taskRuntimeNodes.find((n) => n.nodeId === 'start');
      expect(clonedStart?.isEntry).toBe(true);
    });

    it('nestedStart 的 nestedStartInput 被设为当前 item', () => {
      const { taskRuntimeNodes } = buildTaskRuntimeContext({
        runtimeNodes,
        runtimeEdges,
        childrenNodeIdList,
        item: 'my-item',
        index: 0
      });

      const clonedStart = taskRuntimeNodes.find((n) => n.nodeId === 'start');
      const inputVal = clonedStart?.inputs.find(
        (i) => i.key === NodeInputKeyEnum.nestedStartInput
      )?.value;
      expect(inputVal).toBe('my-item');
    });

    it('nestedStart 的 nestedStartIndex 被设为 index + 1（1-based）', () => {
      const { taskRuntimeNodes } = buildTaskRuntimeContext({
        runtimeNodes,
        runtimeEdges,
        childrenNodeIdList,
        item: 'x',
        index: 2
      });

      const clonedStart = taskRuntimeNodes.find((n) => n.nodeId === 'start');
      const indexVal = clonedStart?.inputs.find(
        (i) => i.key === NodeInputKeyEnum.nestedStartIndex
      )?.value;
      expect(indexVal).toBe(3); // index 2 → 2+1=3
    });

    it('容器外的节点也被包含在 taskRuntimeNodes 中（用于外部变量引用解析）', () => {
      const { taskRuntimeNodes } = buildTaskRuntimeContext({
        runtimeNodes,
        runtimeEdges,
        childrenNodeIdList,
        item: 'x',
        index: 0
      });

      // 'outside' 不在 childrenNodeIdList，但必须出现在克隆结果中，供 getReferenceVariableValue 解析外部引用
      const outsideClone = taskRuntimeNodes.find((n) => n.nodeId === 'outside');
      expect(outsideClone).toBeDefined();
      // 外部节点 isEntry 必须为 false，不能被当作入口节点执行
      expect(outsideClone?.isEntry).toBe(false);
      // 所有节点都应被克隆
      expect(taskRuntimeNodes.map((n) => n.nodeId).sort()).toEqual(['end', 'outside', 'start']);
    });

    it('runtimeEdges 独立克隆（修改克隆边不影响原始）', () => {
      const { taskRuntimeEdges } = buildTaskRuntimeContext({
        runtimeNodes,
        runtimeEdges,
        childrenNodeIdList,
        item: 'x',
        index: 0
      });

      // 克隆后应保留 status 字段
      expect(taskRuntimeEdges[0]).toHaveProperty('status', 'waiting');

      // 修改克隆边不影响原始 runtimeEdges
      (taskRuntimeEdges[0] as any).source = 'MUTATED';
      expect(runtimeEdges[0].source).toBe('start');
    });
  });

  // ────────────────────────────────────────────────────────────────────────────
  describe('parseTaskResponse', () => {
    it('无 interactive，有 nestedEnd → success=true，data 为 loopOutputValue', () => {
      const response = makeDispatchFlowResponse({
        nodeResponses: [
          {
            moduleType: FlowNodeTypeEnum.chatNode,
            totalPoints: 2,
            childTotalPoints: 3,
            childResponseCount: 1,
            id: 'llm'
          } as any,
          {
            moduleType: FlowNodeTypeEnum.nestedEnd,
            loopOutputValue: 'result-data',
            totalPoints: 1,
            id: 'end'
          } as any
        ]
      });

      const result = parseTaskResponse({ index: 0, response });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data).toBe('result-data');
        expect(result.index).toBe(0);
        expect(result.totalPoints).toBe(3);
      }
    });

    it.each([
      {
        name: 'paymentPause → aiPointsNotEnough',
        prompt: { type: 'paymentPause' as const, params: { description: 'Insufficient balance' } },
        priority: 0 as const,
        expectedError: TeamErrEnum.aiPointsNotEnough
      },
      {
        name: 'userSelect → parallel_task_interactive_not_supported',
        prompt: {
          type: 'userSelect' as const,
          params: { description: 'Choose', userSelectOptions: [] }
        },
        priority: 1 as const,
        expectedError: 'workflow:parallel_task_interactive_not_supported'
      }
    ])(
      '有 workflowSuspendResult ($name) → success=false',
      ({ prompt, priority, expectedError }) => {
        const response = makeDispatchFlowResponse({
          workflowSuspendResult: {
            scopes: {},
            pendingInterrupts: [
              {
                interruptId: 'int_1',
                scopePath: 'root',
                rootEntryNodeId: 'n1',
                priority,
                continuationMode: 'submit',
                prompt
              }
            ]
          } as any
        });

        const result = parseTaskResponse({ index: 1, response });
        expect(result.success).toBe(false);
        expect(result.index).toBe(1);
        if (!result.success) {
          expect(result.error).toBe(expectedError);
        }
      }
    );

    it('无 nestedEnd 响应 → success=false（子工作流未到达终点）', () => {
      const response = makeDispatchFlowResponse({
        nodeResponses: [{ moduleType: FlowNodeTypeEnum.chatNode, id: 'llm' } as any]
      });

      const result = parseTaskResponse({ index: 2, response });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toContain('parallel_task_not_reach_end');
      }
    });
  });

  // ────────────────────────────────────────────────────────────────────────────
  describe('parseTaskError', () => {
    it('包装 Error 对象 → success=false, error=message', () => {
      const err = new Error('something went wrong');
      const result = parseTaskError(0, err);

      expect(result.success).toBe(false);
      expect(result.index).toBe(0);
      if (!result.success) {
        expect(result.error).toBe('something went wrong');
      }
    });

    it('包装字符串 → success=false, error=string', () => {
      const result = parseTaskError(1, 'string error');

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toBe('string error');
      }
    });

    it('包装 undefined → success=false, error 为字符串', () => {
      const result = parseTaskError(2, undefined);

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(typeof result.error).toBe('string');
      }
    });
  });

  // ────────────────────────────────────────────────────────────────────────────
  describe('aggregateParallelResults', () => {
    // 默认 opts：taskInputs 按 index 原样返回，便于断言 wrapper.loopInputValue
    const agg = (
      results: ParallelTaskResult[],
      opts?: { taskInputs?: any[]; parentNodeId?: string }
    ) =>
      aggregateParallelResults(results, {
        taskInputs: opts?.taskInputs ?? results.map((r) => `input-${r.index}`),
        parentNodeId: opts?.parentNodeId ?? 'parent'
      });

    const successResult0: ParallelTaskResult = {
      success: true,
      index: 0,
      data: 'data-0',
      totalPoints: 10,
      response: makeDispatchFlowResponse({
        flowUsages: [{ totalPoints: 10, moduleName: 'llm' } as any],
        [DispatchNodeResponseKeyEnum.assistantResponses]: [
          { type: 'text', text: { content: 'hi' } } as any
        ],
        [DispatchNodeResponseKeyEnum.customFeedbacks]: ['fb1'],
        nodeResponses: [{ id: 'n0' } as any]
      })
    };

    const failResult1: ParallelTaskResult = {
      success: false,
      index: 1,
      error: 'task failed',
      totalPoints: 0
    };

    const successResult2: ParallelTaskResult = {
      success: true,
      index: 2,
      data: 'data-2',
      totalPoints: 5,
      response: makeDispatchFlowResponse({
        flowUsages: [{ totalPoints: 5, moduleName: 'llm' } as any],
        [DispatchNodeResponseKeyEnum.assistantResponses]: [],
        nodeResponses: [{ id: 'n2' } as any]
      })
    };

    it('全部成功 → filteredArray 全部 + fullDetail 全 success', () => {
      const { filteredArray, fullDetail } = agg([successResult0, successResult2]);

      expect(filteredArray).toHaveLength(2);
      expect(filteredArray).toEqual(['data-0', 'data-2']);
      expect(fullDetail.every((d) => d.success)).toBe(true);
    });

    it('混合成功/失败 → filteredArray 只含成功项（顺序保留），fullDetail 保留全部', () => {
      const { filteredArray, fullDetail } = agg([successResult0, failResult1, successResult2]);

      expect(filteredArray).toEqual(['data-0', 'data-2']);
      expect(fullDetail).toHaveLength(3);
      expect(fullDetail[1].success).toBe(false);
      expect(fullDetail[1].error).toBe('task failed');
    });

    it('全部失败 → filteredArray=[]，fullDetail 全 failed', () => {
      const { filteredArray, fullDetail } = agg([failResult1]);

      expect(filteredArray).toHaveLength(0);
      expect(fullDetail).toHaveLength(1);
      expect(fullDetail[0].success).toBe(false);
    });

    it('totalPoints 累加正确', () => {
      const { totalPoints } = agg([successResult0, failResult1, successResult2]);

      expect(totalPoints).toBe(15); // 10 + 0 + 5
    });

    it('customFeedbacks 合并（只含成功任务）', () => {
      const { customFeedbacks } = agg([successResult0, failResult1, successResult2]);

      expect(customFeedbacks).toEqual(['fb1']);
    });

    it('responseDetails 每次任务包装成一个虚拟节点并保留轻量 child 统计；assistantResponses 按顺序累加', () => {
      const { responseDetails, assistantResponses } = agg([successResult0, successResult2]);

      // 每次任务一个 wrapper（不再平铺子节点）
      expect(responseDetails).toHaveLength(2);
      expect(responseDetails[0]).toMatchObject({
        id: 'parent_task_0',
        nodeId: 'parent_task_0',
        moduleName: 'workflow:parallel_task',
        moduleNameArgs: { index: 1 },
        loopInputValue: 'input-0',
        loopOutputValue: 'data-0'
      });
      expect(responseDetails[0].errorText).toBeUndefined();
      expect(responseDetails[0].error).toBeUndefined();
      expect(responseDetails[0].childrenResponses).toBeUndefined();
      expect(responseDetails[0].childResponseCount).toBe(1);
      expect(responseDetails[1]).toMatchObject({
        id: 'parent_task_2',
        moduleNameArgs: { index: 3 },
        loopOutputValue: 'data-2'
      });
      expect(responseDetails[1].childrenResponses).toBeUndefined();
      expect(responseDetails[1].childResponseCount).toBe(1);

      expect(assistantResponses).toHaveLength(1); // only index 0 has assistant response
    });

    it('失败任务 → wrapper 带 errorText、无 loopOutputValue', () => {
      const { responseDetails } = agg([failResult1]);

      expect(responseDetails).toHaveLength(1);
      expect(responseDetails[0]).toMatchObject({
        id: 'parent_task_1',
        moduleNameArgs: { index: 2 },
        errorText: 'task failed',
        loopOutputValue: undefined
      });
      expect(responseDetails[0].childrenResponses).toBeUndefined();
    });

    it('仅标记最终成功任务的失败重试，不隐藏其他任务的最终失败', () => {
      const recovered = { ...successResult0, taskResponseId: 'task-0-attempt-2' };
      const failed = { ...failResult1, taskResponseId: 'task-1-attempt-0' };
      const { attemptResponseDetails, responseDetails } = aggregateParallelResults(
        [recovered, failed],
        {
          taskInputs: ['a', 'b'],
          parentNodeId: 'parent',
          attemptResults: [
            { ...failResult1, index: 0, taskResponseId: 'task-0-attempt-0' },
            { ...failResult1, index: 0, taskResponseId: 'task-0-attempt-1' },
            recovered,
            failed
          ]
        }
      );

      expect(attemptResponseDetails).toMatchObject([
        { id: 'task-0-attempt-0', errorText: 'task failed', errorCaptured: true },
        { id: 'task-0-attempt-1', errorText: 'task failed', errorCaptured: true },
        { id: 'task-0-attempt-2', loopOutputValue: 'data-0' },
        { id: 'task-1-attempt-0', errorText: 'task failed' }
      ]);
      expect(attemptResponseDetails[3].errorCaptured).toBeUndefined();
      expect(responseDetails[1].errorCaptured).toBeUndefined();
    });

    it('wrapper.runningTime 使用任务自身耗时，不累加子节点耗时', () => {
      const withTimings: ParallelTaskResult = {
        success: true,
        index: 0,
        data: 'ok',
        totalPoints: 0,
        runningTime: 1.23,
        response: makeDispatchFlowResponse({
          nodeResponses: [
            { id: 'a', runningTime: 0.33 } as any,
            { id: 'b', runningTime: 0.67 } as any,
            { id: 'c' } as any // missing runningTime → treated as 0
          ]
        })
      };
      const { responseDetails } = agg([withTimings]);
      expect(responseDetails[0].runningTime).toBe(1.23);
    });

    it('全部成功 → fullResultsArray 每项 {success:true, message:"", data}', () => {
      const { fullResultsArray } = agg([successResult0, successResult2]);

      expect(fullResultsArray).toEqual([
        { success: true, message: '', data: 'data-0' },
        { success: true, message: '', data: 'data-2' }
      ]);
    });

    it('混合成功/失败 → fullResultsArray 按输入顺序，失败项 data=null、message=错误信息', () => {
      const { fullResultsArray } = agg([successResult0, failResult1, successResult2]);

      expect(fullResultsArray).toHaveLength(3);
      expect(fullResultsArray[0]).toEqual({ success: true, message: '', data: 'data-0' });
      expect(fullResultsArray[1]).toEqual({ success: false, message: 'task failed', data: null });
      expect(fullResultsArray[2]).toEqual({ success: true, message: '', data: 'data-2' });
    });

    it('全部失败 → fullResultsArray 全为 {success:false, data:null}', () => {
      const { fullResultsArray } = agg([failResult1]);

      expect(fullResultsArray).toEqual([{ success: false, message: 'task failed', data: null }]);
    });

    it('失败项 error=undefined → message 为空字符串', () => {
      const failNoError: ParallelTaskResult = { success: false, index: 0, totalPoints: 0 };
      const { fullResultsArray } = agg([failNoError]);

      expect(fullResultsArray[0]).toEqual({ success: false, message: '', data: null });
    });

    it('全部成功 → status = success', () => {
      const { status } = agg([successResult0, successResult2]);

      expect(status).toBe(ParallelRunStatusEnum.success);
    });

    it('混合成功/失败 → status = partial_success', () => {
      const { status } = agg([successResult0, failResult1, successResult2]);

      expect(status).toBe(ParallelRunStatusEnum.partial_success);
    });

    it('全部失败 → status = failed', () => {
      const { status } = agg([failResult1]);

      expect(status).toBe(ParallelRunStatusEnum.failed);
    });

    it('重试场景：totalPoints 反映所有 attempt 的累计值，而非仅最后一次', () => {
      // 模拟一个任务重试了 2 次：每次消耗 8 pts，totalPoints 已在调用方累计为 24
      const retriedResult: ParallelTaskResult = {
        success: true,
        index: 0,
        data: 'retry-data',
        totalPoints: 24, // 3 attempts × 8 pts
        response: makeDispatchFlowResponse({
          // response 里的 flowUsages 只反映最后一次 attempt（8 pts）
          flowUsages: [{ totalPoints: 8, moduleName: 'llm' } as any],
          nodeResponses: [{ id: 'n0' } as any]
        })
      };

      const { totalPoints } = agg([retriedResult]);
      // 应等于 totalPoints 字段（24），而非从 flowUsages 重算的 8
      expect(totalPoints).toBe(24);
    });

    it('乱序输入 → 输出按输入 index 排序', () => {
      // 故意以 index 2 → 0 的顺序传入
      const { filteredArray, fullResultsArray } = agg([successResult2, successResult0]);

      expect(filteredArray).toEqual(['data-0', 'data-2']);
      expect(fullResultsArray.map((r) => r.data)).toEqual(['data-0', 'data-2']);
    });
  });
});
