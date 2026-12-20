import { expect } from 'vitest';
import type { RuntimeNodeItemType } from '@fastgpt/global/core/workflow/runtime/type';
import type { RuntimeEdgeItemType } from '@fastgpt/global/core/workflow/type/edge';
import { filterWorkflowEdges } from '@fastgpt/global/core/workflow/runtime/utils';
import { compileSchedule } from '@fastgpt/service/core/workflow/dispatch/schedule/plan';
import { WorkflowSchedule } from '@fastgpt/service/core/workflow/dispatch/schedule/signals';

/** 给原有拓扑逐次提交出口选择。每轮以真实计划和信号驱动，正反序分别核验派发次数。 */
export function exercise({
  nodes,
  edges,
  routes,
  expected,
  blocked = []
}: {
  nodes: RuntimeNodeItemType[];
  edges: RuntimeEdgeItemType[];
  routes: Record<string, string[]>;
  expected: string[];
  blocked?: string[];
}) {
  for (const reverse of [false, true]) {
    const graph = structuredClone({ nodes, edges: filterWorkflowEdges(edges) });
    if (reverse) {
      graph.nodes.reverse();
      graph.edges.reverse();
    }
    const entries = ['start'];
    const plan = compileSchedule({ ...graph, entries });
    const schedule = new WorkflowSchedule(
      entries,
      { remainingSteps: 100, remainingOperations: 1000 },
      () => undefined
    );
    schedule.start(plan);
    const calls: string[] = [];
    for (let task = schedule.next(); task; task = schedule.next()) {
      const { id, outputs } = task.cell;
      const selected = routes[id]?.[calls.filter((n) => n === id).length];
      const skip = new Set(
        outputs.flatMap((e) =>
          selected &&
          e.edge!.sourceHandle !== selected &&
          !e.edge!.sourceHandle.endsWith('-' + selected)
            ? [e.edge!.sourceHandle]
            : []
        )
      );
      schedule.countOperation();
      schedule.claim(task);
      if (task.status === 'run') calls.push(id);
      schedule.complete(task, skip, false);
      // 重复完成不可二次唤醒普通后继或下一轮。
      schedule.complete(task, skip, false);
    }
    expect(calls.toSorted()).toEqual(['start', ...expected].sort());
    expect(schedule.blocked().flatMap((item) => item.target)).toEqual(blocked);
  }
}
