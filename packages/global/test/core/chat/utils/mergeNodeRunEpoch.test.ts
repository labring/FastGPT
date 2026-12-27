import { describe, expect, it } from 'vitest';
import {
  appendNodeResponseByParent,
  dedupePreviewNodeResponsesByRunEpoch,
  mergeNodeResponseDataByIdAndParent,
  type SparseNodeResponseMergeItem
} from '@fastgpt/global/core/chat/utils/mergeNode';
import type { ChatHistoryItemResType } from '@fastgpt/global/core/chat/type';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';

describe('mergeNodeResponseDataByIdAndParent & dedupePreviewNodeResponsesByRunEpoch runEpoch semantics', () => {
  it('replaces lower runEpoch wholesale within the same runId and ignores stale lower runEpoch arrivals', () => {
    const replaced = mergeNodeResponseDataByIdAndParent([
      {
        id: 'node-1',
        moduleType: FlowNodeTypeEnum.chatNode,
        runId: 'run-1',
        runEpoch: 1,
        runningTime: 1.5,
        totalPoints: 0.5,
        errorText: 'crashed mid-stream',
        textOutput: 'half'
      },
      {
        id: 'node-1',
        moduleType: FlowNodeTypeEnum.chatNode,
        runId: 'run-1',
        runEpoch: 2,
        runningTime: 2.0,
        totalPoints: 0.6,
        textOutput: 'complete'
      },
      // Stale epoch 1 arriving late must be ignored
      {
        id: 'node-1',
        moduleType: FlowNodeTypeEnum.chatNode,
        runId: 'run-1',
        runEpoch: 1,
        runningTime: 9.9,
        totalPoints: 9.9,
        errorText: 'late stale write'
      }
    ]);

    expect(replaced).toHaveLength(1);
    expect(replaced[0]).toMatchObject({
      id: 'node-1',
      runId: 'run-1',
      runEpoch: 2,
      runningTime: 2.0,
      totalPoints: 0.6,
      textOutput: 'complete'
    });
    expect(replaced[0].errorText).toBeUndefined();
  });

  it('prunes stale non-container children (agent) while preserving memoized epoch-1 children under container parents (loopRun)', () => {
    const agentTree = mergeNodeResponseDataByIdAndParent([
      {
        id: 'agent-1',
        moduleType: FlowNodeTypeEnum.agent,
        runId: 'run-1',
        runEpoch: 1,
        runningTime: 1
      },
      {
        id: 'tool-stale',
        parentId: 'agent-1',
        moduleType: FlowNodeTypeEnum.tool,
        runId: 'run-1',
        runEpoch: 1,
        errorText: 'crashed tool'
      },
      {
        id: 'grandchild-stale',
        parentId: 'tool-stale',
        moduleType: FlowNodeTypeEnum.httpRequest468,
        runId: 'run-1',
        runEpoch: 1
      },
      {
        id: 'tool-fresh',
        parentId: 'agent-1',
        moduleType: FlowNodeTypeEnum.tool,
        runId: 'run-1',
        runEpoch: 2
      },
      {
        id: 'agent-1',
        moduleType: FlowNodeTypeEnum.agent,
        runId: 'run-1',
        runEpoch: 2,
        runningTime: 2
      }
    ]);
    expect(agentTree).toHaveLength(1);
    expect(agentTree[0].id).toBe('agent-1');
    expect(agentTree[0].childrenResponses?.map((c) => c.id)).toEqual(['tool-fresh']);

    const loopTree = mergeNodeResponseDataByIdAndParent([
      {
        id: 'iter-1-memo-child',
        parentId: 'loop-1',
        moduleType: FlowNodeTypeEnum.datasetSearchNode,
        runId: 'run-1',
        runEpoch: 1
      },
      {
        id: 'iter-2-fresh-child',
        parentId: 'loop-1',
        moduleType: FlowNodeTypeEnum.datasetSearchNode,
        runId: 'run-1',
        runEpoch: 2
      },
      {
        id: 'loop-1',
        moduleType: FlowNodeTypeEnum.loopRun,
        runId: 'run-1',
        runEpoch: 2
      }
    ]);
    expect(loopTree).toHaveLength(1);
    expect(loopTree[0].childrenResponses?.map((c) => c.id)).toEqual([
      'iter-1-memo-child',
      'iter-2-fresh-child'
    ]);
  });

  it('accumulates distinct runIds across interactive resume turns while replacing crashed epochs within each turn', () => {
    const interactiveResumed = mergeNodeResponseDataByIdAndParent([
      {
        id: 'toolcall-1',
        moduleType: FlowNodeTypeEnum.toolCall,
        runId: 'turn-1',
        runEpoch: 2,
        runningTime: 1.2,
        totalPoints: 0.3
      },
      {
        id: 'turn1-tool',
        parentId: 'toolcall-1',
        moduleType: FlowNodeTypeEnum.tool,
        runId: 'turn-1',
        runEpoch: 2
      },
      {
        id: 'toolcall-1',
        moduleType: FlowNodeTypeEnum.toolCall,
        runId: 'turn-2',
        runEpoch: 1,
        runningTime: 9.9,
        totalPoints: 9.9,
        errorText: 'crashed resume attempt 1'
      },
      {
        id: 'turn2-stale-tool',
        parentId: 'toolcall-1',
        moduleType: FlowNodeTypeEnum.tool,
        runId: 'turn-2',
        runEpoch: 1
      },
      {
        id: 'toolcall-1',
        moduleType: FlowNodeTypeEnum.toolCall,
        runId: 'turn-2',
        runEpoch: 2,
        runningTime: 2.3,
        totalPoints: 0.4
      },
      {
        id: 'turn2-fresh-tool',
        parentId: 'toolcall-1',
        moduleType: FlowNodeTypeEnum.tool,
        runId: 'turn-2',
        runEpoch: 2
      }
    ]);
    expect(interactiveResumed).toHaveLength(1);
    expect(interactiveResumed[0].runningTime).toBe(3.5);
    expect(interactiveResumed[0].totalPoints).toBeCloseTo(0.7);
    expect(interactiveResumed[0].errorText).toBeUndefined();
    expect(interactiveResumed[0].childrenResponses?.map((c) => c.id)).toEqual([
      'turn1-tool',
      'turn2-fresh-tool'
    ]);
  });

  it('dedupes flat preview lists by runEpoch and drops abandoned non-container descendants', () => {
    const previewInput: SparseNodeResponseMergeItem[] = [
      {
        id: 'node-llm',
        moduleType: FlowNodeTypeEnum.chatNode,
        runId: 'run-1',
        runEpoch: 1,
        errorText: 'stale err'
      },
      {
        id: 'agent-1',
        moduleType: FlowNodeTypeEnum.agent,
        runId: 'run-1',
        runEpoch: 1
      },
      {
        id: 'tool-stale',
        parentId: 'agent-1',
        moduleType: FlowNodeTypeEnum.tool,
        runId: 'run-1',
        runEpoch: 1,
        errorText: 'stale tool err'
      },
      {
        id: 'node-llm',
        moduleType: FlowNodeTypeEnum.chatNode,
        runId: 'run-1',
        runEpoch: 2
      },
      {
        id: 'agent-1',
        moduleType: FlowNodeTypeEnum.agent,
        runId: 'run-1',
        runEpoch: 2
      },
      {
        id: 'tool-fresh',
        parentId: 'agent-1',
        moduleType: FlowNodeTypeEnum.tool,
        runId: 'run-1',
        runEpoch: 2
      }
    ];
    const previewFiltered = dedupePreviewNodeResponsesByRunEpoch(previewInput);
    expect(previewFiltered.map((r) => `${r.id}@${r.runEpoch}`)).toEqual([
      'node-llm@2',
      'agent-1@2',
      'tool-fresh@2'
    ]);
  });

  it('produces identical container trees in forward and reverse row order (childrenResponses & legacy loopRunDetail) and blocks stale non-container children in appendNodeResponseByParent', () => {
    const loopEpoch1: SparseNodeResponseMergeItem = {
      id: 'loop-1',
      moduleType: FlowNodeTypeEnum.loopRun,
      runId: 'run-order',
      runEpoch: 1,
      runningTime: 1,
      errorText: 'crashed iter 2',
      childrenResponses: [
        {
          id: 'iter-1',
          parentId: 'loop-1',
          moduleType: FlowNodeTypeEnum.chatNode,
          runId: 'run-order',
          runEpoch: 1
        }
      ],
      loopRunDetail: [
        {
          id: 'legacy-iter-1',
          parentId: 'loop-1',
          moduleType: FlowNodeTypeEnum.chatNode,
          runId: 'run-order',
          runEpoch: 1
        }
      ]
    };
    const loopEpoch2: SparseNodeResponseMergeItem = {
      id: 'loop-1',
      moduleType: FlowNodeTypeEnum.loopRun,
      runId: 'run-order',
      runEpoch: 2,
      runningTime: 2,
      childrenResponses: [
        {
          id: 'iter-2',
          parentId: 'loop-1',
          moduleType: FlowNodeTypeEnum.chatNode,
          runId: 'run-order',
          runEpoch: 2
        }
      ],
      loopRunDetail: [
        {
          id: 'legacy-iter-2',
          parentId: 'loop-1',
          moduleType: FlowNodeTypeEnum.chatNode,
          runId: 'run-order',
          runEpoch: 2
        }
      ]
    };

    const forward = mergeNodeResponseDataByIdAndParent([loopEpoch1, loopEpoch2]);
    const reverse = mergeNodeResponseDataByIdAndParent([loopEpoch2, loopEpoch1]);
    expect(forward).toHaveLength(1);
    expect(reverse).toHaveLength(1);
    expect(forward[0].errorText).toBeUndefined();
    expect(reverse[0].errorText).toBeUndefined();
    expect(forward[0].runningTime).toBe(2);
    expect(reverse[0].runningTime).toBe(2);
    expect(forward[0].childrenResponses?.map((c) => c.id)).toEqual(['iter-1', 'iter-2']);
    expect(reverse[0].childrenResponses?.map((c) => c.id)).toEqual(['iter-1', 'iter-2']);
    expect(forward[0].loopRunDetail?.map((c) => c.id)).toEqual(['legacy-iter-1', 'legacy-iter-2']);
    expect(reverse[0].loopRunDetail?.map((c) => c.id)).toEqual(['legacy-iter-1', 'legacy-iter-2']);

    // appendNodeResponseByParent：非容器父节点（agent）严禁挂载同 runId 低代次子行（无论先父后子或先子后父）
    const agentE2 = {
      id: 'agent-live',
      nodeId: 'n-agent',
      moduleName: 'Agent',
      moduleType: FlowNodeTypeEnum.agent,
      runId: 'run-append',
      runEpoch: 2
    } as ChatHistoryItemResType;
    const staleToolE1 = {
      id: 'tool-old',
      parentId: 'agent-live',
      nodeId: 'n-tool',
      moduleName: 'Tool',
      moduleType: FlowNodeTypeEnum.tool,
      runId: 'run-append',
      runEpoch: 1
    } as ChatHistoryItemResType;
    const freshToolE2 = {
      id: 'tool-new',
      parentId: 'agent-live',
      nodeId: 'n-tool',
      moduleName: 'Tool',
      moduleType: FlowNodeTypeEnum.tool,
      runId: 'run-append',
      runEpoch: 2
    } as ChatHistoryItemResType;

    let parentFirst = appendNodeResponseByParent([], agentE2);
    parentFirst = appendNodeResponseByParent(parentFirst, staleToolE1);
    parentFirst = appendNodeResponseByParent(parentFirst, freshToolE2);
    expect(parentFirst[0].childrenResponses?.map((c) => c.id)).toEqual(['tool-new']);

    let orphanFirst = appendNodeResponseByParent([], staleToolE1);
    orphanFirst = appendNodeResponseByParent(orphanFirst, agentE2);
    orphanFirst = appendNodeResponseByParent(orphanFirst, freshToolE2);
    expect(orphanFirst[0].childrenResponses?.map((c) => c.id)).toEqual(['tool-new']);
  });
});
