import { workflowScheduleMessages } from './messages';
import { createHash } from 'node:crypto';
import { UserError } from '@fastgpt/global/common/error/utils';
import { getIfElseBranchHandleKey } from '@fastgpt/global/common/workflow/condition';
import { getHandleId, nodeInputIsReference } from '@fastgpt/global/common/workflow/reference';
import { encodeEdgeStateKey } from '@fastgpt/global/core/workflow/checkpoint/utils';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeTypeEnum,
  isInteractiveNodeType
} from '@fastgpt/global/core/workflow/node/constant';
import type { RuntimeNodeItemType } from '@fastgpt/global/core/workflow/runtime/type';
import type { RuntimeEdgeItemType } from '@fastgpt/global/core/workflow/type/edge';

/** 一条画布边可分别作为本轮出口和下轮入口。两者在不同的槽位计数。 */
export type SignalEdge = {
  id: string;
  source: string;
  target: string;
  edge?: RuntimeEdgeItemType;
};
export type ScheduleCell = {
  id: string;
  members: string[];
  inputs: SignalEdge[];
  outputs: SignalEdge[];
  inner: SignalEdge[];
  feedback: SignalEdge[];
  trap: boolean;
  child?: ScheduleLayer;
};
export type ScheduleLayer = {
  cells: ScheduleCell[];
  targets: Map<string, ScheduleCell>;
  inputs: SignalEdge[];
  outputs: SignalEdge[];
};

/** 迭代式 Kosaraju，避免长链、纯跳过图在执行前耗尽 JS 调用栈。 */
function components(ids: string[], edges: SignalEdge[]) {
  const next = new Map(ids.map((id) => [id, [] as string[]]));
  const prior = new Map(ids.map((id) => [id, [] as string[]]));
  for (const e of edges) {
    next.get(e.source)!.push(e.target);
    prior.get(e.target)!.push(e.source);
  }
  const seen = new Set<string>(),
    order: string[] = [],
    groups: string[][] = [];
  for (const start of ids) {
    if (seen.has(start)) continue;
    seen.add(start);
    const stack = [{ id: start, index: 0 }];
    while (stack.length) {
      const top = stack.at(-1)!;
      const outs = next.get(top.id)!;
      if (top.index < outs.length) {
        const to = outs[top.index++];
        if (!seen.has(to)) {
          seen.add(to);
          stack.push({ id: to, index: 0 });
        }
      } else order.push(stack.pop()!.id);
    }
  }
  while (order.length) {
    const start = order.pop()!;
    if (!seen.delete(start)) continue;
    const group = [start];
    for (let i = 0; i < group.length; i++) {
      for (const to of prior.get(group[i])!) if (seen.delete(to)) group.push(to);
    }
    groups.push(group);
  }
  return groups;
}

const unconditional = new Set([
  FlowNodeTypeEnum.toolParams,
  FlowNodeTypeEnum.variableUpdate,
  FlowNodeTypeEnum.workflowStart,
  FlowNodeTypeEnum.answerNode,
  FlowNodeTypeEnum.textEditor
]);

/** 仅从节点声明推断可证明的普通出口。引用选项、未知节点与可捕获的异常不用于证明必经。 */
function describeRoutes(node: RuntimeNodeItemType) {
  const type = node.flowNodeType;
  const field = (key: NodeInputKeyEnum) => node.inputs.find((input) => input.key === key);
  const ports = new Set<string>();
  const add = (key: string) => ports.add(getHandleId({ nodeId: node.nodeId, type: 'source', key }));
  if (type === FlowNodeTypeEnum.ifElseNode) {
    const list = field(NodeInputKeyEnum.ifElseList)?.value;
    if (Array.isArray(list) && list.every((item) => item && typeof item === 'object')) {
      add('ELSE');
      list.forEach((item, index) => add(getIfElseBranchHandleKey(item, index)));
    }
  } else if (type === FlowNodeTypeEnum.userSelect || type === FlowNodeTypeEnum.classifyQuestion) {
    const input = field(
      type === FlowNodeTypeEnum.userSelect
        ? NodeInputKeyEnum.userSelectOptions
        : NodeInputKeyEnum.agents
    );
    const list = input?.value;
    if (
      input &&
      !nodeInputIsReference(input) &&
      Array.isArray(list) &&
      list.every((item) => item?.key && item.value) &&
      new Set(list.map((item) => item.value)).size === list.length
    ) {
      list.forEach((item) => add(item.key));
    }
  }
  return {
    ports,
    forwards: !node.catchError && unconditional.has(type),
    errorHandle: getHandleId({ nodeId: node.nodeId, type: 'source_catch', key: 'right' })
  };
}

/** 对控制边编译一次。挂载工具边由调用方剔除，子图保留父节点以供参数引用，但仅从本层入口播种。 */
export function compileSchedule({
  nodes,
  edges: runtimeEdges,
  entries
}: {
  nodes: RuntimeNodeItemType[];
  edges: RuntimeEdgeItemType[];
  entries: string[];
}) {
  const routes = new Map(nodes.map((node) => [node.nodeId, describeRoutes(node)]));
  const nodeMap = new Map(nodes.map((node) => [node.nodeId, node]));
  if (nodeMap.size !== nodes.length || new Set(entries).size !== entries.length)
    throw new UserError(workflowScheduleMessages.duplicateEntry);
  if (entries.some((id) => !nodeMap.has(id)))
    throw new UserError(workflowScheduleMessages.missingEntry);
  const occurrences = new Map<string, number>();
  const edges: SignalEdge[] = runtimeEdges.map((edge) => {
    const key = encodeEdgeStateKey(edge);
    const n = occurrences.get(key) ?? 0;
    occurrences.set(key, n + 1);
    return { id: key + '#' + n, source: edge.source, target: edge.target, edge };
  });
  const roots = entries.map((target) => ({ source: '', target, id: '@' + target }));
  const isError = (e: SignalEdge) => e.edge?.sourceHandle === routes.get(e.source)?.errorHandle;

  // 在缩点 DAG 上仅传播确定能到达的信号。可选入口留待实际激活时检查。
  const checkMandatory = (targets: ScheduleLayer['targets']) => {
    const queue: { edge: SignalEdge; active: boolean }[] = roots.map((edge) => ({
      edge,
      active: true
    }));
    const arrivals = new Map<ScheduleCell, { left: number; active: boolean }>();
    for (let i = 0; i < queue.length; i++) {
      const { edge, active } = queue[i];
      const cell = targets.get(edge.id)!;
      const state = arrivals.get(cell) ?? { left: cell.inputs.length, active: false };
      arrivals.set(cell, state);
      state.active ||= active;
      if (--state.left) continue;
      if (state.active && cell.trap) throw new UserError(workflowScheduleMessages.deadLoop);
      if (state.active && (cell.inner.length || !routes.get(cell.id)?.forwards)) continue;
      for (const out of cell.outputs)
        queue.push({ edge: out, active: state.active && !isError(out) });
    }
  };

  const layer = (
    ids: string[],
    inside: SignalEdge[],
    inputs: SignalEdge[],
    outputs: SignalEdge[],
    depth: number
  ): ScheduleLayer => {
    // 逐层切断反馈，限制病态稠密嵌套图的计划大小和递归深度。
    if (depth > 128) throw new UserError(workflowScheduleMessages.loopDepthLimit);
    const byNode = new Map<string, ScheduleCell>();
    const cells = components(ids, inside).map((members): ScheduleCell => {
      members.sort();
      const id = members[0];
      const cell: ScheduleCell = {
        id,
        members,
        inputs: [],
        outputs: [],
        inner: [],
        feedback: [],
        trap: false
      };
      for (const member of members) byNode.set(member, cell);
      return cell;
    });
    const targets = new Map<string, ScheduleCell>();
    for (const e of inside) {
      const from = byNode.get(e.source)!,
        to = byNode.get(e.target)!;
      if (from === to) from.inner.push(e);
      else {
        from.outputs.push(e);
        to.inputs.push(e);
      }
    }
    for (const e of inputs) byNode.get(e.target)!.inputs.push(e);
    for (const e of outputs) byNode.get(e.source)!.outputs.push(e);

    const owner = new Map<string, ScheduleCell>();
    const local = new Map<ScheduleCell, ScheduleCell[]>();
    const moved = new Set<ScheduleCell>();
    // SCC 已按拓扑排序。仅当所有入边都属于同一轮，通知等普通支路才随该轮重复。
    for (const cell of cells) {
      for (const e of cell.inputs) targets.set(e.id, cell);
      if (!cell.inner.length) {
        const parent = owner.get(cell.inputs[0]?.id);
        if (parent && cell.inputs.every((e) => owner.get(e.id) === parent)) {
          const branch = local.get(parent) ?? [];
          branch.push(cell);
          local.set(parent, branch);
          moved.add(cell);
          for (const e of cell.outputs) owner.set(e.id, parent);
        }
        continue;
      }
      const continued = new Map<string, Set<string>>();
      for (const e of cell.inner) {
        const handles = continued.get(e.source) ?? new Set<string>();
        handles.add(e.edge!.sourceHandle);
        continued.set(e.source, handles);
      }
      cell.trap = cell.members.every((id) => {
        // 交互可能挂起本次执行。即使所有选项都回到菜单，也不能证明会连续自动回连。
        const node = nodeMap.get(id)!;
        if (node.catchError || isInteractiveNodeType(node.flowNodeType)) return false;
        const { ports, forwards, errorHandle } = routes.get(id)!;
        const handles = continued.get(id)!;
        return forwards
          ? [...handles].some((h) => h !== errorHandle)
          : ports.size > 0 && [...ports].every((h) => handles.has(h));
      });
      if (cell.trap) continue;
      for (const e of cell.outputs) {
        const ports = routes.get(e.source)!.ports;
        const handle = e.edge!.sourceHandle;
        const back = continued.get(e.source)!;
        if (back.has(handle) || !ports.has(handle) || [...back].some((h) => !ports.has(h)))
          owner.set(e.id, cell);
      }
    }
    if (!depth) checkMandatory(targets);
    for (const cell of cells) {
      if (!cell.inner.length || cell.trap) continue;
      const decisions = new Set(cell.outputs.filter((e) => !owner.has(e.id)).map((e) => e.source));
      // 恢复或调试的虚拟入口只负责唤醒首轮。有真实入边时，不能据此把普通前向边切成回边。
      const incoming = cell.inputs.filter((e) => e.edge);
      const heads = new Set((incoming.length ? incoming : cell.inputs).map((e) => e.target));
      if (!heads.size) heads.add(cell.id);
      const decision = decisions.values().next().value;
      // 单一互斥出口在判定点切分，多入口交叉循环在入口切分。回连按完整一轮合并。
      const cutAtDecision =
        decisions.size === 1 &&
        decision !== undefined &&
        !(heads.size === 1 && heads.has(decision));
      const rest: SignalEdge[] = [];
      for (const e of cell.inner) {
        if (cutAtDecision ? e.source === decision : heads.has(e.target)) cell.feedback.push(e);
        else rest.push(e);
      }
      const internal = new Set<string>();
      for (const side of local.get(cell) ?? []) {
        cell.members.push(side.id);
        for (const e of side.inputs) {
          rest.push(e);
          internal.add(e.id);
          targets.delete(e.id);
        }
        cell.outputs.push(...side.outputs);
      }
      cell.outputs = cell.outputs.filter((e) => !internal.has(e.id));
      cell.child = layer(
        cell.members,
        rest,
        [...cell.inputs, ...cell.feedback.map((e) => ({ ...e, id: 'next:' + e.id }))],
        [...cell.outputs, ...cell.feedback],
        depth + 1
      );
    }
    return { cells: cells.filter((c) => !moved.has(c)), targets, inputs, outputs };
  };
  const root = layer([...nodeMap.keys()], edges, roots, [], 0);
  // 节点按 ID 定位。仅在比对旧游标时重建含名称和捕获配置的历史签名。
  const signature = (format: 'control' | 'legacy' = 'control') => {
    const controls = new Set([...entries, ...edges.flatMap((e) => [e.source, e.target])]);
    const shape = [...controls].sort().map((id) => {
      const node = nodeMap.get(id)!;
      const ports = [...routes.get(id)!.ports].sort();
      return format === 'legacy'
        ? [id, node.name, node.flowNodeType, !!node.catchError, ports]
        : [id, node.flowNodeType, ports];
    });
    return createHash('sha256')
      .update(JSON.stringify([shape, edges.map((e) => e.id).sort(), entries.toSorted()]))
      .digest('hex');
  };
  return { root, signature };
}
