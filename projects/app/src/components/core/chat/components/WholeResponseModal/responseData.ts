import type {
  ChatHistoryItemResSkeletonType,
  ChatHistoryItemResType
} from '@fastgpt/global/core/chat/type';
import {
  childrenResponseFields,
  getChildrenResponses,
  getNodeResponseIdentityKey
} from '@fastgpt/global/core/chat/utils/mergeNode';
import { collectBlockedRootPromoteKeys } from '@fastgpt/global/core/chat/utils/nodeResponseTree';
import type { SideTabItemType } from './types';
import { getWorkflowBuilderToolPresentation } from '../AIResponseBox/WorkflowBuilder/utils';

type TreeNode = ChatHistoryItemResSkeletonType;

/** 判断请求错误是否属于 AbortController / axios 主动取消。 */
export const isRequestCanceled = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  (('code' in error && error.code === 'ERR_CANCELED') ||
    ('name' in error && (error.name === 'CanceledError' || error.name === 'AbortError')));

/** 逻辑节点选中与缓存唯一键：按 `(id || nodeId, parentId)` 隔离，防止空串 `id` 或同 `id` 不同 `parentId` 碰撞。 */
export const getResponseNodeSelectionKey = (item: {
  id?: string;
  nodeId?: string;
  parentId?: string;
}) => getNodeResponseIdentityKey({ id: item.id || item.nodeId, parentId: item.parentId });

const childIdentityKey = (child: { id?: string; parentId?: string }, ownerId?: string) =>
  getNodeResponseIdentityKey({ id: child.id, parentId: child.parentId || ownerId });

/** 将 Workflow Builder 工具的运行元数据转换为聊天区统一使用的中文名称和 Figma 图标。 */
export const getPresentedResponse = <T extends TreeNode>(item: T): T => {
  const presentation = getWorkflowBuilderToolPresentation(item.toolId);
  return presentation
    ? { ...item, moduleName: presentation.nameKey, moduleLogo: presentation.avatar }
    : item;
};

export const flattenResponse = (response: TreeNode[]): TreeNode[] => {
  const result: TreeNode[] = [];
  const helper = (list: TreeNode[], inheritedParentId?: string) => {
    list.forEach((item) => {
      if (!item || typeof item !== 'object') return;
      const id = item.id || item.nodeId;
      const parentId = item.parentId || inheritedParentId;
      result.push(getPresentedResponse({ ...item, id, ...(parentId ? { parentId } : {}) }));
      helper(getChildrenResponses(item), id || parentId);
    });
  };
  helper(response);
  return result;
};

export const getSideTabItems = (
  response: TreeNode[],
  inheritedParentId?: string
): SideTabItemType[] =>
  response.map((item) => {
    const presented = getPresentedResponse(item);
    const id = presented.id || presented.nodeId;
    const parentId = item.parentId || inheritedParentId;
    return {
      moduleLogo: presented.moduleLogo,
      moduleName: presented.moduleName,
      moduleNameArgs: presented.moduleNameArgs,
      runningTime: presented.runningTime,
      moduleType: presented.moduleType,
      id,
      key: getResponseNodeSelectionKey({ id, parentId }),
      hasError: Boolean(item.error || item.errorText),
      children: getSideTabItems(getChildrenResponses(item), id || parentId)
    };
  });

export const getSideTabMaxDepth = (items: SideTabItemType[], depth = 1): number =>
  items.reduce(
    (max, item) =>
      Math.max(max, item.children.length ? getSideTabMaxDepth(item.children, depth + 1) : depth),
    items.length ? depth : 0
  );

/** 递归将单节点水合返回的节点按祖先路径与逻辑身份键索引为缓存表，跳过未完成水合节点。 */
export const indexHydratedNodeSubtree = (
  nodes: readonly TreeNode[]
): Map<string, ChatHistoryItemResType> => {
  const out = new Map<string, ChatHistoryItemResType>();
  const walk = (list: readonly TreeNode[], ctx?: { parentId?: string; path: string }) => {
    const entries = list.flatMap((node) => {
      const key = node.id ? childIdentityKey(node, node.parentId || ctx?.parentId) : '';
      if (!key) return [];
      const path = `${ctx ? ctx.path : '\u0000root'}\u0000${key}`;
      if (!node.offloaded) {
        if (!out.has(path)) out.set(path, node);
        if (!out.has(key)) out.set(key, node);
      }
      return [{ node, path }];
    });
    for (const { node, path } of entries)
      for (const field of childrenResponseFields)
        if (node[field]?.length)
          walk(node[field], {
            parentId: node.id || node.parentId || ctx?.parentId,
            path: `${path}\u0000${field}`
          });
  };
  walk(nodes);
  return out;
};

/** 单节点水合回填：以权威 S3 水合节点为基底清除 `offloaded` 与 `nodeLocator`，并原位合并保序保留已挂载子响应。 */
export const mergeHydratedSingleNode = ({
  existing,
  hydrated
}: {
  existing: TreeNode;
  hydrated: TreeNode;
}): TreeNode => {
  const merged: TreeNode = {
    ...(existing.parentId && !hydrated.parentId ? { parentId: existing.parentId } : {}),
    ...hydrated
  };
  delete merged.offloaded;
  delete merged.nodeLocator;
  const ownerId = merged.id || existing.id;
  const keyOf = (item: TreeNode) => (item.id ? childIdentityKey(item, ownerId) : '');
  for (const field of childrenResponseFields) {
    const [existingList, hydratedList] = [existing[field], hydrated[field]];
    if (!existingList?.length || !hydratedList?.length) {
      const kept = existingList?.length ? existingList : (hydratedList ?? existingList);
      if (Array.isArray(kept)) merged[field] = kept;
      continue;
    }
    const hydratedQueues = new Map<string, TreeNode[]>();
    const hydratedUnkeyed: TreeNode[] = [];
    for (const child of hydratedList) {
      if (child.offloaded) continue;
      const key = keyOf(child);
      if (!key) hydratedUnkeyed.push(child);
      else hydratedQueues.set(key, [...(hydratedQueues.get(key) ?? []), child]);
    }
    const mergedExisting = existingList.map((child) => {
      const hit = hydratedQueues.get(keyOf(child))?.shift();
      return hit ? mergeHydratedSingleNode({ existing: child, hydrated: hit }) : child;
    });
    const remainingHydrated = [...hydratedQueues.values()].flat();
    merged[field] = [...mergedExisting, ...remainingHydrated, ...hydratedUnkeyed];
  }
  return merged;
};

type MergeCtx = { parentId?: string; prefixes: readonly string[]; onChildrenChain: boolean };

/** 将单节点接口返回的水合节点（或祖先宿主子树/按祖先路径索引的累计缓存表）无损合并回骨架树。 */
export const mergeHydratedNodeResponses = ({
  tree,
  hydratedNodes
}: {
  tree: readonly TreeNode[];
  hydratedNodes: readonly ChatHistoryItemResType[] | ReadonlyMap<string, ChatHistoryItemResType>;
}): TreeNode[] => {
  const hydratedByKey =
    'get' in hydratedNodes ? hydratedNodes : indexHydratedNodeSubtree(hydratedNodes);
  if (!hydratedByKey.size) return [...tree];
  const hasScoped = Array.from(hydratedByKey.keys()).some((k) => k.startsWith('\u0000'));
  const blockedKeys = collectBlockedRootPromoteKeys(tree);
  const activeNodes = new Set<TreeNode>();
  const mergeList = (list: readonly TreeNode[], ctx?: MergeCtx): TreeNode[] =>
    list.map((item) => {
      const parentId = item.parentId || ctx?.parentId;
      const key = item.id ? childIdentityKey(item, parentId) : '';
      const attached = Boolean(
        ctx?.onChildrenChain && (!item.parentId || item.parentId === ctx.parentId)
      );
      const paths = !key
        ? []
        : [
            ...(ctx ? ctx.prefixes.map((p) => `${p}\u0000${key}`) : [`\u0000root\u0000${key}`]),
            ...(attached && !blockedKeys.has(key) ? [`\u0000root\u0000${key}`] : [])
          ];
      const candidate =
        item.offloaded && key
          ? hasScoped
            ? paths.map((path) => hydratedByKey.get(path)).find(Boolean)
            : hydratedByKey.get(key)
          : undefined;
      const matched = candidate && !activeNodes.has(candidate) ? candidate : undefined;
      let nextItem = matched
        ? mergeHydratedSingleNode({ existing: item, hydrated: matched })
        : item;
      if (matched) activeNodes.add(matched);
      for (const field of childrenResponseFields) {
        const children = nextItem[field];
        if (!children?.length) continue;
        const nextChildren = mergeList(children, {
          parentId: nextItem.id || parentId,
          prefixes: paths.map((path) => `${path}\u0000${field}`),
          onChildrenChain:
            (!ctx || attached || (ctx.onChildrenChain && item.id === ctx.parentId)) &&
            field === 'childrenResponses'
        });
        if (nextChildren.some((child, idx) => child !== children[idx]))
          nextItem = { ...nextItem, [field]: nextChildren };
      }
      if (matched) activeNodes.delete(matched);
      return nextItem;
    });
  return mergeList(tree);
};
