import { getIfElseBranchHandleKey } from './condition';
import { getHandleId, nodeInputIsReference } from './reference';
import { NodeInputKeyEnum } from '../../core/workflow/constants';
import { FlowNodeTypeEnum, isInteractiveNodeType } from '../../core/workflow/node/constant';
import type { RuntimeNodeItemType } from '../../core/workflow/runtime/type';

/** 迭代式 Kosaraju，避免长链、纯跳过图在执行前耗尽 JS 调用栈。 */
export function components(ids: string[], edges: { source: string; target: string }[]) {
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
export function describeRoutes(
  node: Pick<RuntimeNodeItemType, 'nodeId' | 'flowNodeType' | 'inputs' | 'catchError'>
) {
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
    canSuspend: !!node.catchError || isInteractiveNodeType(type),
    forwards: !node.catchError && unconditional.has(type),
    errorHandle: getHandleId({ nodeId: node.nodeId, type: 'source_catch', key: 'right' })
  };
}

/** 每个可能的普通出口都至少有一条边继续回连，才证明节点不能退出。交互可暂停执行。 */
export function alwaysContinues(
  route: ReturnType<typeof describeRoutes>,
  handles: ReadonlySet<string>
) {
  if (route.canSuspend) return false;
  return route.forwards
    ? handles.size > Number(handles.has(route.errorHandle))
    : route.ports.size > 0 && [...route.ports].every((handle) => handles.has(handle));
}
