import type { ChatHistoryItemResType } from '../type';
import { FlowNodeTypeEnum } from '../../workflow/node/constant';
import type { CompressTextAgentResponseType } from '../../workflow/runtime/type';

/**
 * 跨代次续跑时允许在更高 `runEpoch` 容器父节点下保留已备忘旧代次子节点的容器类型集合：
 * - 循环、并行、子应用、工作流插件/工具均会在子作用域透传 `stepMemoContext`，其内部节点可命中 epoch=1 备忘而容器本身在 epoch=2 收尾；
 * - 非容器节点（如 `agent`、`toolCall`）整节点跨代重跑时，上一代残留的挂靠子响应必须随旧代次一同丢弃。
 */
const CROSS_EPOCH_MEMO_CONTAINER_MODULE_TYPES = new Set<string>([
  FlowNodeTypeEnum.loop,
  FlowNodeTypeEnum.loopRun,
  FlowNodeTypeEnum.parallelRun,
  FlowNodeTypeEnum.appModule,
  FlowNodeTypeEnum.pluginModule,
  FlowNodeTypeEnum.runApp,
  FlowNodeTypeEnum.tool
]);

const isCrossEpochMemoContainer = (moduleType: unknown): boolean =>
  typeof moduleType === 'string' && CROSS_EPOCH_MEMO_CONTAINER_MODULE_TYPES.has(moduleType);

const getNodeResponseRunKey = (item: { runId?: string }): string =>
  typeof item.runId === 'string' && item.runId.length > 0 ? item.runId : '';

const getNodeResponseRunEpoch = (item: { runEpoch?: number }): number =>
  typeof item.runEpoch === 'number' && Number.isInteger(item.runEpoch) && item.runEpoch > 0
    ? item.runEpoch
    : 0;

const deprecatedChildrenResponseFields = [
  'pluginDetail',
  'toolDetail',
  'loopDetail',
  'parallelDetail',
  'loopRunDetail'
] as const;

// 新数据统一使用 childrenResponses；历史 detail 字段只在读取旧数据、
// 旧会话追加合并、递归统计时保留兼容，不再作为新的嵌套写入结构。
export const childrenResponseFields = [
  'childrenResponses',
  ...deprecatedChildrenResponseFields
] as const;

export type ChildrenResponseField = (typeof childrenResponseFields)[number];

const NODE_RESPONSE_INCREMENT_NUMBER_FIELDS = [
  'runningTime',
  'totalPoints',
  'childResponseCount',
  'tokens',
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheCreationTokens',
  'toolCallInputTokens',
  'toolCallOutputTokens',
  'embeddingTokens',
  'reRankInputTokens',
  'extensionTokens'
] as const;

export type NodeResponseIncrementNumberField =
  (typeof NODE_RESPONSE_INCREMENT_NUMBER_FIELDS)[number];

type NodeResponseIncrementNumbers = {
  [K in NodeResponseIncrementNumberField]?: number;
};

type NodeResponseChildLists<TChild> = {
  [K in ChildrenResponseField]?: TChild[];
};

type NodeResponseComputedMergePatch<TChild> = NodeResponseChildLists<TChild> &
  NodeResponseIncrementNumbers & {
    llmRequestIds?: string[];
    compressTextAgent?: CompressTextAgentResponseType;
  };

/** 参与 `id + parentId` 增量合并的公共递归契约（覆盖身份、代次、累计数值、追踪 ID、压缩统计与全部子节点列表）。 */
type NodeResponseMergeFields<TChild> = {
  id?: string;
  parentId?: string;
  moduleType?: unknown;
  runId?: string;
  runEpoch?: number;
  llmRequestIds?: string[];
  compressTextAgent?: CompressTextAgentResponseType;
} & NodeResponseIncrementNumbers &
  NodeResponseChildLists<TChild>;

/**
 * 稀疏持久化节点响应的合并输入契约（允许缺省展示必填字段并携带历史 `childTotalPoints`、代次元数据及扩展字段）。
 * 子节点列表、累计数值、追踪 ID 与压缩统计须在读取边界完成校验后传入。
 */
export type SparseNodeResponseMergeItem = NodeResponseIncrementNumbers & {
  id?: string;
  parentId?: string;
  moduleType?: unknown;
  runId?: string;
  runEpoch?: number;
  llmRequestIds?: string[];
  compressTextAgent?: CompressTextAgentResponseType;
  childTotalPoints?: number;
  childrenResponses?: SparseNodeResponseMergeItem[];
  pluginDetail?: SparseNodeResponseMergeItem[];
  toolDetail?: SparseNodeResponseMergeItem[];
  loopDetail?: SparseNodeResponseMergeItem[];
  parallelDetail?: SparseNodeResponseMergeItem[];
  loopRunDetail?: SparseNodeResponseMergeItem[];
  [key: string]: unknown;
};

/**
 * 稀疏持久化节点响应合并后的实际输出形态：
 * - 累计数值字段按宽 `number` 输出，不再承诺保留输入字面量；
 * - 旧版缓存字段 `childTotalPoints` 已递归移除；
 * - 全部嵌套子节点字段递归收敛为同一合并输出形态。
 */
export type MergedSparseNodeResponseItem = NodeResponseIncrementNumbers & {
  id?: string;
  parentId?: string;
  moduleType?: unknown;
  runId?: string;
  runEpoch?: number;
  llmRequestIds?: string[];
  compressTextAgent?: CompressTextAgentResponseType;
  childTotalPoints?: never;
  childrenResponses?: MergedSparseNodeResponseItem[];
  pluginDetail?: MergedSparseNodeResponseItem[];
  toolDetail?: MergedSparseNodeResponseItem[];
  loopDetail?: MergedSparseNodeResponseItem[];
  parallelDetail?: MergedSparseNodeResponseItem[];
  loopRunDetail?: MergedSparseNodeResponseItem[];
  [key: string]: unknown;
};

type NodeResponseIdentity = {
  id?: string;
  parentId?: string;
};

type NodeResponseMergerOps<
  TItem extends NodeResponseMergeFields<TItem>,
  TStripped extends TItem & NodeResponseMergeFields<TStripped>
> = {
  applyPatch: (base: TItem, patch: NodeResponseComputedMergePatch<TItem>) => TItem;
  setChildrenResponses: (parent: TItem, children: TItem[]) => void;
  withParentId: (child: TItem, parentId: string) => TItem;
  stripOwnChildTotalPoints: (
    item: TItem,
    strippedChildren: NodeResponseChildLists<TStripped>
  ) => TStripped;
};

const applyDefinedFields = <T extends object>(current: T, incoming: T): T => {
  const next: T = { ...current };
  for (const key in incoming) {
    if (Object.hasOwn(incoming, key)) {
      const value = incoming[key];
      if (value !== undefined) {
        next[key] = value;
      }
    }
  }
  return next;
};

const mergeNumericFields = <TItem extends NodeResponseMergeFields<TItem>>(
  current: TItem,
  incoming: TItem
): NodeResponseIncrementNumbers => {
  const mergedNumbers: NodeResponseIncrementNumbers = {};
  for (const field of NODE_RESPONSE_INCREMENT_NUMBER_FIELDS) {
    const currentValue = current[field];
    const incomingValue = incoming[field];
    if (typeof currentValue === 'number' || typeof incomingValue === 'number') {
      const total =
        (typeof currentValue === 'number' ? currentValue : 0) +
        (typeof incomingValue === 'number' ? incomingValue : 0);
      mergedNumbers[field] = field === 'runningTime' ? +total.toFixed(2) : total;
    }
  }
  return mergedNumbers;
};

const mergeLlmRequestIds = (current?: string[], incoming?: string[]): string[] | undefined => {
  const currentIds = Array.isArray(current)
    ? current.filter((value): value is string => typeof value === 'string')
    : [];
  const incomingIds = Array.isArray(incoming)
    ? incoming.filter((value): value is string => typeof value === 'string')
    : [];
  const llmRequestIds = [...currentIds, ...incomingIds];
  return llmRequestIds.length > 0 ? Array.from(new Set(llmRequestIds)) : undefined;
};

const mergeCompressTextAgent = (
  current?: CompressTextAgentResponseType,
  incoming?: CompressTextAgentResponseType
): CompressTextAgentResponseType | undefined => {
  if (!current && !incoming) return undefined;

  const hasCacheReadTokens =
    typeof current?.cacheReadTokens === 'number' || typeof incoming?.cacheReadTokens === 'number';
  const hasCacheCreationTokens =
    typeof current?.cacheCreationTokens === 'number' ||
    typeof incoming?.cacheCreationTokens === 'number';

  return {
    inputTokens: (current?.inputTokens || 0) + (incoming?.inputTokens || 0),
    outputTokens: (current?.outputTokens || 0) + (incoming?.outputTokens || 0),
    ...(hasCacheReadTokens
      ? {
          cacheReadTokens: (current?.cacheReadTokens ?? 0) + (incoming?.cacheReadTokens ?? 0)
        }
      : {}),
    ...(hasCacheCreationTokens
      ? {
          cacheCreationTokens:
            (current?.cacheCreationTokens ?? 0) + (incoming?.cacheCreationTokens ?? 0)
        }
      : {}),
    totalPoints: (current?.totalPoints || 0) + (incoming?.totalPoints || 0)
  };
};

/** 获取所有历史兼容 child 字段里的节点响应，返回顺序作为详情展示和统计顺序使用。 */
export const getChildrenResponses = (item: ChatHistoryItemResType) =>
  childrenResponseFields.flatMap((key) => item[key] || []);

/** 递归汇总新 nodeResponse 结构中所有后代节点自身的积分，不包含当前节点。 */
export const getChildrenTotalPoints = (item: ChatHistoryItemResType): number =>
  (item.childrenResponses || []).reduce(
    (sum, child) => sum + (child.totalPoints ?? 0) + getChildrenTotalPoints(child),
    0
  );

export const getNodeResponseIdentityKey = (response: NodeResponseIdentity) =>
  `${response.id || ''}\u0000${response.parentId || ''}`;

const isSameNodeResponseIdentity = (
  current: NodeResponseIdentity,
  incoming: NodeResponseIdentity
) =>
  !!current.id &&
  !!incoming.id &&
  getNodeResponseIdentityKey(current) === getNodeResponseIdentityKey(incoming);

const hasRootParentDependency = (responses: readonly NodeResponseIdentity[]) => {
  const rootIds = new Set(responses.flatMap((response) => (response.id ? [response.id] : [])));

  return responses.some(
    (response) =>
      response.parentId && response.parentId !== response.id && rootIds.has(response.parentId)
  );
};

/**
 * 构建绑定到具体节点契约的合并器，使完整实时响应（`ChatHistoryItemResType`）与稀疏持久化响应
 * （`SparseNodeResponseMergeItem` -> `MergedSparseNodeResponseItem`）复用同一套归并算法且全程保持静态类型约束。
 */
const createNodeResponseMerger = <
  TItem extends NodeResponseMergeFields<TItem>,
  TStripped extends TItem & NodeResponseMergeFields<TStripped>
>(
  ops: NodeResponseMergerOps<TItem, TStripped>
) => {
  /**
   * 合并同一个 child 字段下的 sibling nodes。
   *
   * 旧实现会把 current + incoming 从空数组重新走一遍 appendNodeResponseByParent；
   * 当同一个节点多次增量且每次都带大量 childrenResponses 时，会反复扫描并复制整棵 child 树。
   * 这里优先在同层用 `id + parentId` 建索引合并，只有发现 sibling 之间还存在 parent 依赖时
   * 才回退到完整挂树逻辑，保留 child 先到、parent 后到的兼容语义。
   */
  const mergeChildResponseList = (current: TItem[] = [], incoming: TItem[] = []): TItem[] => {
    const currentList = Array.isArray(current) ? current : [];
    const incomingList = Array.isArray(incoming) ? incoming : [];
    const responses = [...currentList, ...incomingList];
    if (responses.length === 0) return [];

    if (hasRootParentDependency(responses)) return mergeNodeResponseListByParent(responses);

    return mergeNodeResponsesByIdentity(responses);
  };

  /**
   * 合并同一个 nodeResponse 的增量数据（同轮同代次或跨交互轮次累加合并）。
   */
  const mergeSameEpochOrTurnNodeResponse = (current: TItem, incoming: TItem): TItem => {
    const childrenResponses = mergeChildResponseList(
      current.childrenResponses,
      incoming.childrenResponses
    );

    const patch: NodeResponseComputedMergePatch<TItem> = {
      ...mergeNumericFields(current, incoming)
    };

    for (const field of deprecatedChildrenResponseFields) {
      const merged = mergeChildResponseList(current[field], incoming[field]);
      if (merged.length > 0) {
        patch[field] = merged;
      }
    }

    if (childrenResponses.length > 0) {
      patch.childrenResponses = childrenResponses;
    }

    const llmRequestIds = mergeLlmRequestIds(current.llmRequestIds, incoming.llmRequestIds);
    if (llmRequestIds) {
      patch.llmRequestIds = llmRequestIds;
    }

    const compressTextAgent = mergeCompressTextAgent(
      current.compressTextAgent,
      incoming.compressTextAgent
    );
    if (compressTextAgent) {
      patch.compressTextAgent = compressTextAgent;
    }

    return ops.applyPatch(applyDefinedFields(current, incoming), patch);
  };

  /**
   * 代次感知合并同一个 nodeResponse（与到达顺序无关）：
   * - 同轮（`runId` 相同或均缺省）下代次不同时：始终以高 `runEpoch` 为胜出父节点，丢弃低代次统计与错误；
   *   若属于编排容器（`loopRun`/`parallelRun`/`appModule` 等），按代次合并两侧子树（含旧版 `*Detail` 字段）以保留已备忘子节点；
   *   非容器节点（如 `agent`/`toolCall`）整条替换并丢弃低代次子树；
   * - 同轮同代次或跨轮交互续跑（`runId` 不同）：按既有规则累加合并。
   */
  const mergeNodeResponse = (current: TItem, incoming: TItem): TItem => {
    if (getNodeResponseRunKey(current) === getNodeResponseRunKey(incoming)) {
      const currentEpoch = getNodeResponseRunEpoch(current);
      const incomingEpoch = getNodeResponseRunEpoch(incoming);
      if (incomingEpoch !== currentEpoch) {
        const winner = incomingEpoch > currentEpoch ? incoming : current;
        const loser = incomingEpoch > currentEpoch ? current : incoming;
        if (!isCrossEpochMemoContainer(winner.moduleType ?? loser.moduleType)) {
          return winner;
        }
        const patch: NodeResponseComputedMergePatch<TItem> = {};
        const childrenResponses = mergeChildResponseList(
          loser.childrenResponses,
          winner.childrenResponses
        );
        if (childrenResponses.length > 0) {
          patch.childrenResponses = childrenResponses;
        }
        for (const field of deprecatedChildrenResponseFields) {
          const merged = mergeChildResponseList(loser[field], winner[field]);
          if (merged.length > 0) {
            patch[field] = merged;
          }
        }
        return Object.keys(patch).length > 0 ? ops.applyPatch(winner, patch) : winner;
      }
    }

    return mergeSameEpochOrTurnNodeResponse(current, incoming);
  };

  const mergeNodeResponsesByIdentity = (responses: TItem[]): TItem[] => {
    type IdentityEntry = {
      orderIndex: number;
      byRunKey: Map<string, TItem>;
    };
    const entriesByIdentity = new Map<string, IdentityEntry>();
    const orderedSlots: Array<{ kind: 'raw'; item: TItem } | { kind: 'identity'; key: string }> =
      [];

    for (const child of responses) {
      if (!child.id) {
        orderedSlots.push({ kind: 'raw', item: child });
        continue;
      }

      const identity = getNodeResponseIdentityKey(child);
      let entry = entriesByIdentity.get(identity);
      if (!entry) {
        entry = { orderIndex: orderedSlots.length, byRunKey: new Map() };
        entriesByIdentity.set(identity, entry);
        orderedSlots.push({ kind: 'identity', key: identity });
      }

      const runKey = getNodeResponseRunKey(child);
      const existingInRun = entry.byRunKey.get(runKey);
      entry.byRunKey.set(runKey, existingInRun ? mergeNodeResponse(existingInRun, child) : child);
    }

    return orderedSlots.map((slot) => {
      if (slot.kind === 'raw') {
        return slot.item;
      }
      const entry = entriesByIdentity.get(slot.key)!;
      const perRunItems = Array.from(entry.byRunKey.values());
      return perRunItems.reduce((acc, item) => mergeSameEpochOrTurnNodeResponse(acc, item));
    });
  };

  const buildParentMaxEpochMap = (
    responses: readonly TItem[]
  ): Map<string, Map<string, number>> => {
    const map = new Map<string, Map<string, number>>();
    for (const response of responses) {
      if (!response.id) continue;
      const epoch = getNodeResponseRunEpoch(response);
      if (epoch <= 0) continue;
      const runKey = getNodeResponseRunKey(response);
      let byRun = map.get(response.id);
      if (!byRun) {
        byRun = new Map();
        map.set(response.id, byRun);
      }
      const prev = byRun.get(runKey) ?? 0;
      if (epoch > prev) {
        byRun.set(runKey, epoch);
      }
    }
    return map;
  };

  const shouldDropStaleChildForParent = ({
    parent,
    child,
    maxEpochByParentAndRun
  }: {
    parent: TItem;
    child: TItem;
    maxEpochByParentAndRun: ReadonlyMap<string, ReadonlyMap<string, number>>;
  }): boolean => {
    if (!parent.id || isCrossEpochMemoContainer(parent.moduleType)) {
      return false;
    }
    const parentRunMaxEpoch = maxEpochByParentAndRun
      .get(parent.id)
      ?.get(getNodeResponseRunKey(child));
    return (
      parentRunMaxEpoch !== undefined &&
      parentRunMaxEpoch > 0 &&
      getNodeResponseRunEpoch(child) < parentRunMaxEpoch
    );
  };

  const attachNodeResponsesByParent = (
    responses: TItem[],
    maxEpochByParentAndRun: ReadonlyMap<string, ReadonlyMap<string, number>>
  ): TItem[] => {
    const parentById = new Map<string, TItem>();

    responses.forEach((response) => {
      if (response.id && !parentById.has(response.id)) {
        parentById.set(response.id, response);
      }
    });

    return responses.reduce<TItem[]>((roots, response) => {
      const parent =
        response.parentId && response.parentId !== response.id
          ? parentById.get(response.parentId)
          : undefined;
      if (!parent) return [...roots, response];

      if (shouldDropStaleChildForParent({ parent, child: response, maxEpochByParentAndRun })) {
        return roots;
      }

      // 中间父节点挂到祖先后仍可能继续收到恢复执行产生的 child，必须保留同一对象引用。
      ops.setChildrenResponses(
        parent,
        mergeChildResponseList(parent.childrenResponses || [], [response])
      );
      return roots;
    }, []);
  };

  const stripNodeResponseChildTotalPoints = (item: TItem): TStripped => {
    const strippedChildren: NodeResponseChildLists<TStripped> = {};
    for (const field of childrenResponseFields) {
      const children = item[field];
      if (!Array.isArray(children)) continue;

      strippedChildren[field] = children.map(stripNodeResponseChildTotalPoints);
    }

    return ops.stripOwnChildTotalPoints(item, strippedChildren);
  };

  const normalizeNodeResponseChildren = (response: TItem): TItem => {
    const normalizedChildren: NodeResponseChildLists<TItem> = {};
    const responseId = response.id;

    for (const field of childrenResponseFields) {
      const children = response[field];
      if (!Array.isArray(children) || children.length === 0) continue;

      const childrenWithParent = responseId
        ? children.map((child) => (child.parentId ? child : ops.withParentId(child, responseId)))
        : children;
      const mergedChildren = mergeNodeResponseListByParent(childrenWithParent).map(
        stripNodeResponseChildTotalPoints
      );
      if (mergedChildren.length > 0) {
        normalizedChildren[field] = mergedChildren;
      }
    }

    return ops.applyPatch(response, normalizedChildren);
  };

  /**
   * 批量读取时使用的一次性挂树算法。
   *
   * 与流式 append 不同，详情读取已经拿到了完整 rows，可以先按 `id + parentId` 合并同层
   * 增量，再按 parentId 一次性挂到 `childrenResponses`。这样避免每条 row 都递归扫描已构建
   * 的整棵树，在 loop/parallel 产生大量 rows 时把复杂度从接近 O(n^2) 降到线性扫描为主。
   */
  const mergeNodeResponseListByParent = (responseDataList: TItem[] = []): TItem[] => {
    const normalizedResponses = responseDataList.map(normalizeNodeResponseChildren);
    const maxEpochByParentAndRun = buildParentMaxEpochMap(normalizedResponses);
    return attachNodeResponsesByParent(
      mergeNodeResponsesByIdentity(normalizedResponses),
      maxEpochByParentAndRun
    );
  };

  const mergeList = (responseDataList: TItem[] = []): TStripped[] =>
    mergeNodeResponseListByParent(responseDataList).map(stripNodeResponseChildTotalPoints);

  return {
    mergeNodeResponse,
    normalizeNodeResponseChildren,
    stripNodeResponseChildTotalPoints,
    mergeList
  };
};

const fullNodeResponseMerger = createNodeResponseMerger<
  ChatHistoryItemResType,
  ChatHistoryItemResType
>({
  applyPatch: (base, patch) => ({ ...base, ...patch }),
  setChildrenResponses: (parent, children) => {
    parent.childrenResponses = children;
  },
  withParentId: (child, parentId) => ({ ...child, parentId }),
  stripOwnChildTotalPoints: (item, strippedChildren) => {
    const strippedItem: ChatHistoryItemResType & { childTotalPoints?: number } = {
      ...item,
      ...strippedChildren
    };
    delete strippedItem.childTotalPoints;
    return strippedItem;
  }
});

const sparseNodeResponseMerger = createNodeResponseMerger<
  SparseNodeResponseMergeItem,
  MergedSparseNodeResponseItem
>({
  applyPatch: (base, patch) => ({ ...base, ...patch }),
  setChildrenResponses: (parent, children) => {
    parent.childrenResponses = children;
  },
  withParentId: (child, parentId) => ({ ...child, parentId }),
  stripOwnChildTotalPoints: (item, strippedChildren) => {
    const {
      childTotalPoints: _childTotalPoints,
      childrenResponses: _childrenResponses,
      pluginDetail: _pluginDetail,
      toolDetail: _toolDetail,
      loopDetail: _loopDetail,
      parallelDetail: _parallelDetail,
      loopRunDetail: _loopRunDetail,
      ...rest
    } = item;
    return {
      ...rest,
      ...strippedChildren
    };
  }
});

/**
 * 从响应树中递归移除匹配节点，并返回被移除节点。
 *
 * 这个 helper 主要服务于两类场景：
 * 1. 收到相同 `id` 的增量时，先摘出旧节点再和新节点合并；
 * 2. parent 后到达时，回收之前临时挂在 root 层的 orphan child。
 */
const removeNodeResponses = (
  responses: ChatHistoryItemResType[],
  predicate: (response: ChatHistoryItemResType) => boolean
): {
  responses: ChatHistoryItemResType[];
  removed: ChatHistoryItemResType[];
} => {
  const removed: ChatHistoryItemResType[] = [];

  const nextResponses = responses.flatMap((response) => {
    if (predicate(response)) {
      removed.push(response);
      return [];
    }

    const childResults = childrenResponseFields.reduce<Partial<ChatHistoryItemResType>>(
      (acc, field: ChildrenResponseField) => {
        const childResponses = response[field] as ChatHistoryItemResType[] | undefined;
        if (!childResponses?.length) return acc;

        const childResult = removeNodeResponses(childResponses, predicate);
        removed.push(...childResult.removed);
        return {
          ...acc,
          [field]: childResult.responses
        };
      },
      {}
    );

    return [{ ...response, ...childResults }];
  });

  return {
    responses: nextResponses,
    removed
  };
};

/**
 * 在同一层级中按 `id` 合并 nodeResponse。
 *
 * 有 `id` 且已存在时合并，未命中则追加到末尾；这样既能去重，又能保持流式
 * 到达顺序，供前端详情展示和后端读取拼树复用。
 */
const mergeNodeResponseList = (
  responses: ChatHistoryItemResType[],
  incoming: ChatHistoryItemResType
): ChatHistoryItemResType[] => {
  let merged = false;

  const nextResponses = responses.map((response) => {
    if (isSameNodeResponseIdentity(response, incoming)) {
      merged = true;
      return fullNodeResponseMerger.mergeNodeResponse(response, incoming);
    }
    return response;
  });

  return merged ? nextResponses : [...responses, incoming];
};

/**
 * 将增量 nodeResponse 按 `parentId` 插入到 `childrenResponses`，用于 SSE 和恢复生成合并。
 *
 * 流式响应可能先收到 child、后收到 parent；此时 child 会先作为临时 root 保留，
 * parent 到达后再按 `id` 回收并挂到 `childrenResponses`，避免客户端丢失乱序增量。
 */
export const appendNodeResponseByParent = (
  responses: ChatHistoryItemResType[] = [],
  nodeResponse: ChatHistoryItemResType
): ChatHistoryItemResType[] => {
  const nodeResponseId = nodeResponse.id;

  // 同一个节点可能被多次推送，先从整棵树中摘出旧版本，再与新版本合并。
  const duplicateResult = nodeResponseId
    ? removeNodeResponses(responses, (response) =>
        isSameNodeResponseIdentity(response, nodeResponse)
      )
    : { responses, removed: [] };
  const mergedIncoming = duplicateResult.removed.reduce(
    (current, removed) => fullNodeResponseMerger.mergeNodeResponse(removed, current),
    nodeResponse
  );

  // child 可能比 parent 更早到达并临时出现在 root 层；parent 到达后回收这些 orphan。
  // 对非容器父节点（如 agent/toolCall），同一 runId 内低于父节点 runEpoch 的废弃子行不挂载。
  const isStaleChildForParent = (
    parent: ChatHistoryItemResType & { runId?: string; runEpoch?: number },
    child: ChatHistoryItemResType & { runId?: string; runEpoch?: number }
  ): boolean => {
    if (isCrossEpochMemoContainer(parent.moduleType)) return false;
    const parentEpoch = getNodeResponseRunEpoch(parent);
    if (parentEpoch <= 0) return false;
    return (
      getNodeResponseRunKey(parent) === getNodeResponseRunKey(child) &&
      getNodeResponseRunEpoch(child) < parentEpoch
    );
  };

  const orphanResult = nodeResponseId
    ? removeNodeResponses(
        duplicateResult.responses,
        (response) => response.parentId === nodeResponseId
      )
    : { responses: duplicateResult.responses, removed: [] };
  const incomingWithChildren = orphanResult.removed.reduce(
    (current, child) =>
      isStaleChildForParent(current, child)
        ? current
        : {
            ...current,
            childrenResponses: mergeNodeResponseList(current.childrenResponses || [], child)
          },
    mergedIncoming
  );

  const parentId = nodeResponse.parentId;
  if (!parentId) {
    return mergeNodeResponseList(orphanResult.responses, incomingWithChildren);
  }

  let inserted = false;

  // parent 可能位于任意层级或旧 detail 字段中，因此需要递归查找所有兼容 child 字段。
  const insert = (items: ChatHistoryItemResType[]): ChatHistoryItemResType[] =>
    items.map((item) => {
      if (item.id === parentId) {
        inserted = true;
        if (isStaleChildForParent(item, incomingWithChildren)) {
          return item;
        }
        return {
          ...item,
          childrenResponses: mergeNodeResponseList(item.childrenResponses || [], {
            ...incomingWithChildren,
            parentId
          })
        };
      }

      const nextItem = childrenResponseFields.reduce<ChatHistoryItemResType>(
        (currentItem, field: ChildrenResponseField) => {
          const childResponses = currentItem[field] as ChatHistoryItemResType[] | undefined;
          if (!childResponses?.length) return currentItem;

          return {
            ...currentItem,
            [field]: insert(childResponses)
          };
        },
        item
      );

      return nextItem;
    });

  const nextResponses = insert(orphanResult.responses);
  // 找不到 parent 时保留为临时 root，等待后续 parent 增量到达后再回收挂载。
  return inserted ? nextResponses : [...orphanResult.responses, incomingWithChildren];
};

/**
 * 为内嵌 child 补齐当前 response 的 parentId，并递归合并其内部增量。
 *
 * 同一 child 可能先作为独立 flat row 发布，随后又随 parent 的 childrenResponses 到达；
 * 统一 parentId 后，实时流和详情读取都能使用相同的 `id + parentId` 身份去重。
 */
export const normalizeNodeResponseChildren = (
  response: ChatHistoryItemResType
): ChatHistoryItemResType => fullNodeResponseMerger.normalizeNodeResponseChildren(response);

/**
 * 递归移除仅用于旧版缓存的 childTotalPoints。
 * 新数据的子节点积分由客户端根据 childrenResponses 动态计算，不能进入持久化或合并结果。
 */
export const stripNodeResponseChildTotalPoints = (
  item: ChatHistoryItemResType
): ChatHistoryItemResType => fullNodeResponseMerger.stripNodeResponseChildTotalPoints(item);

/** 按 `id + parentId` 合并 nodeResponse 增量，旧 `mergeSignId` 语义不再参与合并。 */
export function mergeNodeResponseDataByIdAndParent(
  responseDataList?: ChatHistoryItemResType[]
): ChatHistoryItemResType[];
export function mergeNodeResponseDataByIdAndParent(
  responseDataList?: SparseNodeResponseMergeItem[]
): MergedSparseNodeResponseItem[];
export function mergeNodeResponseDataByIdAndParent(
  responseDataList: SparseNodeResponseMergeItem[] = []
): ChatHistoryItemResType[] | MergedSparseNodeResponseItem[] {
  return sparseNodeResponseMerger.mergeList(responseDataList);
}

type NodeResponseEpochRowData = {
  id?: string;
  parentId?: string;
  moduleType?: unknown;
  runId?: string;
  runEpoch?: number;
} & Partial<Record<ChildrenResponseField, unknown>>;

const CONTAINER_SKELETON_KEYS = new Set<string>([
  'id',
  'parentId',
  'nodeId',
  'moduleName',
  'moduleType',
  'runId',
  'runEpoch',
  ...childrenResponseFields
]);

const analyzeNodeResponseEpochs = (items: readonly (NodeResponseEpochRowData | undefined)[]) => {
  const maxEpochByIdRun = new Map<string, number>();
  const nodeMetaById = new Map<
    string,
    { parentId?: string; moduleType?: unknown; maxEpochByRun: Map<string, number> }
  >();

  for (const item of items) {
    if (!item?.id) continue;
    const epoch = getNodeResponseRunEpoch(item);
    const runKey = getNodeResponseRunKey(item);
    const idRunKey = `${getNodeResponseIdentityKey(item)}\u0000${runKey}`;
    if (epoch > (maxEpochByIdRun.get(idRunKey) ?? -1)) maxEpochByIdRun.set(idRunKey, epoch);

    let meta = nodeMetaById.get(item.id);
    if (!meta) {
      meta = { parentId: item.parentId, moduleType: item.moduleType, maxEpochByRun: new Map() };
      nodeMetaById.set(item.id, meta);
    } else {
      if (item.parentId !== undefined) meta.parentId = item.parentId;
      if (item.moduleType !== undefined) meta.moduleType = item.moduleType;
    }
    if (epoch > (meta.maxEpochByRun.get(runKey) ?? 0)) meta.maxEpochByRun.set(runKey, epoch);
  }

  const isSupersededSelf = (item: NodeResponseEpochRowData): boolean =>
    Boolean(item.id) &&
    getNodeResponseRunEpoch(item) <
      (maxEpochByIdRun.get(
        `${getNodeResponseIdentityKey(item)}\u0000${getNodeResponseRunKey(item)}`
      ) ?? 0);

  const hasStaleNonContainerAncestor = (item: NodeResponseEpochRowData): boolean => {
    const childEpoch = getNodeResponseRunEpoch(item);
    const runKey = getNodeResponseRunKey(item);
    const visited = new Set<string>();
    for (let parentId = item.parentId; parentId && !visited.has(parentId); ) {
      visited.add(parentId);
      const meta = nodeMetaById.get(parentId);
      if (!meta) break;
      const parentEpoch = meta.maxEpochByRun.get(runKey);
      if (parentEpoch && childEpoch < parentEpoch && !isCrossEpochMemoContainer(meta.moduleType)) {
        return true;
      }
      parentId = meta.parentId;
    }
    return false;
  };

  return { isSupersededSelf, hasStaleNonContainerAncestor };
};

/** 聊天列表 `mode: 'preview'` 平铺窄行按 `(runId, runEpoch)` 去重并剔除非容器旧代残留子行。 */
export const dedupePreviewNodeResponsesByRunEpoch = <T extends NodeResponseEpochRowData>(
  items: readonly T[]
): T[] => {
  const { isSupersededSelf, hasStaleNonContainerAncestor } = analyzeNodeResponseEpochs(items);
  return items.filter((item) => !isSupersededSelf(item) && !hasStaleNonContainerAncestor(item));
};

/**
 * 外置回读前按与 `composeNodeResponseDetail` 同源的 `(runId, runEpoch, nodeIdentity)` 规则筛选胜出有效行：
 * 丢弃被覆盖的旧代次普通行与无内联子节点的容器行（避免失效旧代次 `offloadKey` 回源触发 503），
 * 对仍含内联子节点的被覆盖容器行仅保留最小容器骨架供后续子树合并。
 */
export const selectEffectiveNodeResponseRows = <
  T extends { data?: NodeResponseEpochRowData; offloadKey?: string }
>(
  rows: readonly T[]
): T[] => {
  const { isSupersededSelf, hasStaleNonContainerAncestor } = analyzeNodeResponseEpochs(
    rows.map((row) => row.data)
  );
  const slots: T[][] = [];
  const slotByIdentity = new Map<string, T[]>();
  for (const row of rows) {
    const data = row.data;
    if (!data) {
      if (row.offloadKey !== undefined) slots.push([row]);
      continue;
    }
    if (hasStaleNonContainerAncestor(data)) continue;
    const identity = data.id ? getNodeResponseIdentityKey(data) : undefined;
    let bucket = identity ? slotByIdentity.get(identity) : undefined;
    if (!bucket) {
      slots.push((bucket = []));
      if (identity) slotByIdentity.set(identity, bucket);
    }
    if (!isSupersededSelf(data)) {
      bucket.push(row);
    } else if (
      isCrossEpochMemoContainer(data.moduleType) &&
      childrenResponseFields.some((f) => Array.isArray(data[f]) && data[f].length > 0)
    ) {
      const nextData = { ...data };
      for (const k of Object.keys(nextData)) {
        if (!CONTAINER_SKELETON_KEYS.has(k)) Reflect.deleteProperty(nextData, k);
      }
      bucket.push({ ...row, data: nextData });
    }
  }
  return slots.flat();
};
