import {
  alwaysContinues,
  components,
  describeRoutes
} from '@fastgpt/global/common/workflow/routes';
import type { WorkflowDocument } from '@fastgpt/global/core/workflow/type/document';
import { getExecutionSourceHandle } from '../edge/compiler';

/**
 * 发布检查覆盖所有分支。反向删除存在退出选择的节点，直到剩下的每个节点都必然继续。
 * 同一出口可能同时回连和外发，只有最后一条回连消失才算能退出。
 * 最后只定位闭环本身，不标记通向闭环的上游。
 */
export function findAutomaticLoops(
  nodes: WorkflowDocument['nodes'],
  edges: WorkflowDocument['executionEdges']
) {
  const states = new Map(
    nodes.map((node) => [
      node.nodeId,
      {
        route: describeRoutes(node),
        counts: new Map<string, number>(),
        incoming: [] as { source: string; handle: string }[]
      }
    ])
  );
  const control = [];
  for (const { source, target } of edges) {
    if (source.kind === 'selectedTools') continue;
    const handle = getExecutionSourceHandle(source);
    const { counts, route } = states.get(source.nodeId)!;
    if (handle === route.errorHandle || (!route.forwards && !route.ports.has(handle))) continue;
    counts.set(handle, (counts.get(handle) ?? 0) + 1);
    states.get(target.nodeId)!.incoming.push({ source: source.nodeId, handle });
    control.push({ source: source.nodeId, target: target.nodeId });
  }
  const exiting = new Set<string>();
  for (const [id, { route, counts }] of states) {
    if (!alwaysContinues(route, new Set(counts.keys()))) exiting.add(id);
  }
  // Set 的迭代也会访问新增的节点，每个节点至多入队一次。
  for (const id of exiting) {
    for (const { source, handle } of states.get(id)!.incoming) {
      if (exiting.has(source)) continue;
      const { counts, route } = states.get(source)!;
      const left = counts.get(handle)! - 1;
      if (left) counts.set(handle, left);
      else {
        counts.delete(handle);
        if (!route.forwards || !counts.size) exiting.add(source);
      }
    }
  }
  if (exiting.size === states.size) return [];
  const remaining = control.filter((e) => !exiting.has(e.source) && !exiting.has(e.target));
  const self = new Set(remaining.filter((e) => e.source === e.target).map((e) => e.source));
  return components(
    [...states.keys()].filter((id) => !exiting.has(id)),
    remaining
  )
    .filter((group) => group.length > 1 || self.has(group[0]))
    .flat();
}
