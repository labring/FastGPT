import { UsageItemTypeEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { describe, it, expect, vi } from 'vitest';
import { getNestedEndOutputValue } from '@fastgpt/service/core/workflow/dispatch/loop/service';
import {
  collectResponseFeedbacks,
  injectNestedStartInputs,
  iterationCharge,
  pushSubWorkflowUsage
} from '@fastgpt/service/core/workflow/dispatch/utils';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { NodeInputKeyEnum, WorkflowIOValueTypeEnum } from '@fastgpt/global/core/workflow/constants';
import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import type { RuntimeNodeItemType } from '@fastgpt/global/core/workflow/runtime/type';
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

describe('loop/service', () => {
  // ────────────────────────────────────────────────────────────────────────────
  describe('injectNestedStartInputs', () => {
    const makeStartNode = () =>
      makeNode('start', FlowNodeTypeEnum.nestedStart, [
        { key: NodeInputKeyEnum.nestedStartInput, value: '' },
        { key: NodeInputKeyEnum.nestedStartIndex, value: 0 }
      ]);

    it('nestedStart 节点的 isEntry 被设为 true', () => {
      const nodes = [makeStartNode()];
      injectNestedStartInputs({ nodes, childrenNodeIdList: ['start'], item: 'item-a', index: 0 });
      expect(nodes[0].isEntry).toBe(true);
    });

    it('nestedStartInput 被设为传入的 item', () => {
      const nodes = [makeStartNode()];
      injectNestedStartInputs({ nodes, childrenNodeIdList: ['start'], item: 'hello', index: 0 });
      const val = nodes[0].inputs.find((i) => i.key === NodeInputKeyEnum.nestedStartInput)?.value;
      expect(val).toBe('hello');
    });

    it('nestedStartIndex 被设为 index + 1（1-based）', () => {
      const nodes = [makeStartNode()];
      injectNestedStartInputs({ nodes, childrenNodeIdList: ['start'], item: 'x', index: 2 });
      const val = nodes[0].inputs.find((i) => i.key === NodeInputKeyEnum.nestedStartIndex)?.value;
      expect(val).toBe(3);
    });

    it('index=0 时，nestedStartIndex 被设为 1', () => {
      const nodes = [makeStartNode()];
      injectNestedStartInputs({ nodes, childrenNodeIdList: ['start'], item: 'x', index: 0 });
      const val = nodes[0].inputs.find((i) => i.key === NodeInputKeyEnum.nestedStartIndex)?.value;
      expect(val).toBe(1);
    });

    it('不在 childrenNodeIdList 中的节点不被修改', () => {
      const outsideNode = makeNode('outside', FlowNodeTypeEnum.chatNode, [], false);
      const nodes = [outsideNode];
      injectNestedStartInputs({ nodes, childrenNodeIdList: ['start'], item: 'x', index: 0 });
      expect(nodes[0].isEntry).toBe(false);
    });

    it('只有 nestedStart 类型的子节点被设为 entry', () => {
      const startNode = makeStartNode();
      const endNode = makeNode('end', FlowNodeTypeEnum.nestedEnd);
      const nodes = [startNode, endNode];
      injectNestedStartInputs({ nodes, childrenNodeIdList: ['start', 'end'], item: 'x', index: 0 });
      expect(nodes[0].isEntry).toBe(true);
      expect(nodes[1].isEntry).toBe(false); // nestedEnd 不是 entry
    });

    it('直接 mutate 原数组（不克隆）', () => {
      const nodes = [makeStartNode()];
      const ref = nodes[0];
      injectNestedStartInputs({ nodes, childrenNodeIdList: ['start'], item: 'mutated', index: 0 });
      // 同一引用被修改
      expect(ref.isEntry).toBe(true);
      expect(ref.inputs.find((i) => i.key === NodeInputKeyEnum.nestedStartInput)?.value).toBe(
        'mutated'
      );
    });

    it('item 为对象时正确注入', () => {
      const nodes = [makeStartNode()];
      const item = { id: 1, name: 'test' };
      injectNestedStartInputs({ nodes, childrenNodeIdList: ['start'], item, index: 0 });
      const val = nodes[0].inputs.find((i) => i.key === NodeInputKeyEnum.nestedStartInput)?.value;
      expect(val).toBe(item);
    });
  });

  // ────────────────────────────────────────────────────────────────────────────
  describe('getNestedEndOutputValue', () => {
    it('存在 nestedEnd 节点 → 返回其 loopOutputValue', () => {
      const response = makeDispatchFlowResponse({
        nodeResponses: [
          { moduleType: FlowNodeTypeEnum.nestedEnd, loopOutputValue: 'result', id: 'end' } as any
        ]
      });
      expect(getNestedEndOutputValue(response)).toBe('result');
    });

    it('loopOutputValue 为 null → 返回 null', () => {
      const response = makeDispatchFlowResponse({
        nodeResponses: [
          { moduleType: FlowNodeTypeEnum.nestedEnd, loopOutputValue: null, id: 'end' } as any
        ]
      });
      expect(getNestedEndOutputValue(response)).toBeNull();
    });

    it('无 nestedEnd 节点 → 返回 undefined', () => {
      const response = makeDispatchFlowResponse({
        nodeResponses: [{ moduleType: FlowNodeTypeEnum.chatNode, id: 'llm' } as any]
      });
      expect(getNestedEndOutputValue(response)).toBeUndefined();
    });

    it('nodeResponses 为空 → 返回 undefined', () => {
      const response = makeDispatchFlowResponse({ nodeResponses: [] });
      expect(getNestedEndOutputValue(response)).toBeUndefined();
    });

    it('loopOutputValue 为数组时正确返回', () => {
      const arr = [1, 2, 3];
      const response = makeDispatchFlowResponse({
        nodeResponses: [
          { moduleType: FlowNodeTypeEnum.nestedEnd, loopOutputValue: arr, id: 'end' } as any
        ]
      });
      expect(getNestedEndOutputValue(response)).toBe(arr);
    });
  });

  // ────────────────────────────────────────────────────────────────────────────
  describe('pushSubWorkflowUsage', () => {
    it('返回积分小计，每轮只向父流程传递一行，保留零积分调用用量', () => {
      const usagePush = vi.fn();
      const flowUsages = [
        { totalPoints: 10, moduleName: 'a', modelId: 'model', inputTokens: 7 },
        { totalPoints: 5, moduleName: 'b', modelId: 'model', outputTokens: 3 },
        { totalPoints: 0, moduleName: 'free', modelId: 'free-model', totalTokens: 2 }
      ];
      const response = makeDispatchFlowResponse({ flowUsages });
      expect(
        pushSubWorkflowUsage({
          usagePush,
          response,
          charge: iterationCharge({ name: 'loop', iteration: 3 })
        })
      ).toBe(15);
      expect(usagePush).toHaveBeenCalledExactlyOnceWith([
        {
          itemType: UsageItemTypeEnum.workflowSummary,
          summaryId: expect.any(String),
          moduleName: 'loop-3',
          totalPoints: 15,
          modelId: '__multiple__',
          inputTokens: 7,
          outputTokens: 3,
          totalTokens: 2
        }
      ]);
    });

    it('没有明细时返回 0，不追加小计行', () => {
      const usagePush = vi.fn();
      const response = makeDispatchFlowResponse({ flowUsages: [] });
      expect(
        pushSubWorkflowUsage({
          usagePush,
          response,
          charge: iterationCharge({ name: 'loop', iteration: 3 })
        })
      ).toBe(0);
      expect(usagePush).not.toHaveBeenCalled();
    });
  });

  // ────────────────────────────────────────────────────────────────────────────
  describe('collectResponseFeedbacks', () => {
    it('有 customFeedbacks → 追加到 target', () => {
      const target: string[] = ['existing'];
      const response = makeDispatchFlowResponse({
        [DispatchNodeResponseKeyEnum.customFeedbacks]: ['fb1', 'fb2']
      });
      const result = collectResponseFeedbacks(response, target);
      expect(result).toEqual(['existing', 'fb1', 'fb2']);
      expect(result).toBe(target); // 返回同一引用
    });

    it('customFeedbacks 为空数组 → target 不变', () => {
      const target: string[] = ['existing'];
      const response = makeDispatchFlowResponse({
        [DispatchNodeResponseKeyEnum.customFeedbacks]: []
      });
      collectResponseFeedbacks(response, target);
      expect(target).toEqual(['existing']);
    });

    it('无 customFeedbacks 字段 → target 不变', () => {
      const target: string[] = ['existing'];
      const response = makeDispatchFlowResponse();
      collectResponseFeedbacks(response, target);
      expect(target).toEqual(['existing']);
    });

    it('target 为空时正确追加', () => {
      const target: string[] = [];
      const response = makeDispatchFlowResponse({
        [DispatchNodeResponseKeyEnum.customFeedbacks]: ['only-one']
      });
      collectResponseFeedbacks(response, target);
      expect(target).toEqual(['only-one']);
    });

    it('多次调用累积正确', () => {
      const target: string[] = [];
      const r1 = makeDispatchFlowResponse({
        [DispatchNodeResponseKeyEnum.customFeedbacks]: ['a']
      });
      const r2 = makeDispatchFlowResponse({
        [DispatchNodeResponseKeyEnum.customFeedbacks]: ['b', 'c']
      });
      collectResponseFeedbacks(r1, target);
      collectResponseFeedbacks(r2, target);
      expect(target).toEqual(['a', 'b', 'c']);
    });
  });
});
