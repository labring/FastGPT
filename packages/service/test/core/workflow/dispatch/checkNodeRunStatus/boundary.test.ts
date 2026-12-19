import { expect, it } from 'vitest';
import { compileSchedule } from '@fastgpt/service/core/workflow/dispatch/schedule/plan';
import { WorkflowSchedule } from '@fastgpt/service/core/workflow/dispatch/schedule/signals';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { createNode, createEdge } from '../../utils';
import { exercise } from './exercise';

it('场景21: 混合边状态 - 部分 active、部分 waiting、部分 skipped', () => {
  const nodes = [
    createNode('start', FlowNodeTypeEnum.workflowStart),
    createNode('A', FlowNodeTypeEnum.chatNode),
    createNode('B', FlowNodeTypeEnum.chatNode),
    createNode('C', FlowNodeTypeEnum.chatNode),
    createNode('D', FlowNodeTypeEnum.chatNode)
  ];

  const edges = [
    createEdge({ source: 'start', target: 'A' }),
    createEdge({ source: 'start', target: 'B' }),
    createEdge({ source: 'start', target: 'C' }),
    createEdge({ source: 'A', target: 'D' }),
    createEdge({ source: 'B', target: 'D' }),
    createEdge({ source: 'C', target: 'D' })
  ];

  exercise({ nodes, edges, routes: { B: ['-'] }, expected: ['A', 'B', 'C', 'D'] });
});

const signals = ['active', 'skipped', 'failed'];
const combinations = signals.flatMap((A) =>
  signals.flatMap((B) => signals.map((C) => ({ A, B, C })))
);

it.each(combinations)('三路汇合 A=$A B=$B C=$C，任意完成顺序均等待到齐且只结算一次', (inputs) => {
  const entries = ['A', 'B', 'C'] as const;
  const values = Object.values(inputs);
  const expected = values.includes('failed')
    ? 'failed'
    : values.every((v) => v === 'skipped')
      ? 'skip'
      : 'run';
  for (const order of ['ABC', 'ACB', 'BAC', 'BCA', 'CAB', 'CBA']) {
    const nodes = [...entries, 'join'].map((id) => createNode(id, FlowNodeTypeEnum.chatNode));
    const edges = entries.map((source) => createEdge({ source, target: 'join' }));
    const schedule = new WorkflowSchedule([...entries], { remainingSteps: 4 }, () => undefined);
    schedule.start(compileSchedule({ nodes, edges, entries: [...entries] }));
    const running = new Map(
      entries.map(() => {
        const task = schedule.next()!;
        schedule.claim(task);
        return [task.cell.id, task] as const;
      })
    );
    for (const id of order) {
      expect(schedule.next(), order).toBeUndefined();
      const task = running.get(id)!;
      const signal = inputs[id as keyof typeof inputs];
      const skip = signal === 'skipped' ? [task.cell.outputs[0].edge!.sourceHandle] : [];
      schedule.complete(task, new Set(skip), signal === 'failed');
    }
    const join = schedule.next()!;
    expect(join, order).toMatchObject({ cell: { id: 'join' }, status: expected });
    schedule.claim(join);
    schedule.complete(join, new Set(), join.status === 'failed');
    expect(schedule.next(), order).toBeUndefined();
    expect(schedule.blocked(), order).toEqual([]);
  }
});

it('场景22: 孤立节点和终止节点', () => {
  const nodes = [
    createNode('start', FlowNodeTypeEnum.workflowStart),
    createNode('A', FlowNodeTypeEnum.chatNode),
    createNode('B', FlowNodeTypeEnum.chatNode),
    createNode('C', FlowNodeTypeEnum.chatNode)
  ];

  const edges = [
    createEdge({ source: 'start', target: 'A' }),
    createEdge({ source: 'A', target: 'B' })
  ];

  exercise({ nodes, edges, routes: {}, expected: ['A', 'B'] });
});

it('场景23: userSelect 节点的多选项分支', () => {
  const nodes = [
    createNode('start', FlowNodeTypeEnum.workflowStart),
    createNode('Select', FlowNodeTypeEnum.userSelect),
    createNode('A', FlowNodeTypeEnum.chatNode),
    createNode('B', FlowNodeTypeEnum.chatNode),
    createNode('C', FlowNodeTypeEnum.chatNode),
    createNode('End', FlowNodeTypeEnum.chatNode)
  ];

  const edges = [
    createEdge({ source: 'start', target: 'Select' }),
    createEdge({
      source: 'Select',
      target: 'A',
      status: 'waiting',
      sourceHandle: 'Select-source-option1',
      targetHandle: 'A-target-left'
    }),
    createEdge({
      source: 'Select',
      target: 'B',
      status: 'waiting',
      sourceHandle: 'Select-source-option2',
      targetHandle: 'B-target-left'
    }),
    createEdge({
      source: 'Select',
      target: 'C',
      status: 'waiting',
      sourceHandle: 'Select-source-option3',
      targetHandle: 'C-target-left'
    }),
    createEdge({ source: 'A', target: 'End' }),
    createEdge({ source: 'B', target: 'End' }),
    createEdge({ source: 'C', target: 'End' })
  ];

  exercise({ nodes, edges, routes: { Select: ['option2'] }, expected: ['Select', 'B', 'End'] });
});

it('长链编译不依赖 JS 递归深度，每个节点独立调度', () => {
  const nodes = Array.from({ length: 10000 }, (_, i) =>
    createNode(String(i), FlowNodeTypeEnum.textEditor)
  );
  const edges = nodes
    .slice(1)
    .map(({ nodeId }, index) => createEdge({ source: nodes[index].nodeId, target: nodeId }));
  const { root } = compileSchedule({ nodes, edges, entries: ['0'] });
  expect(root.cells).toHaveLength(nodes.length);
  expect(root.cells.at(-1)?.id).toBe('9999');
});
