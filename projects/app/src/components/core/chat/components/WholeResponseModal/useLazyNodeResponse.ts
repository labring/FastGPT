import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useContextSelector } from 'use-context-selector';
import type {
  ChatHistoryItemResSkeletonType,
  ChatHistoryItemResType
} from '@fastgpt/global/core/chat/type';
import { getNodeResponseIdentityKey } from '@fastgpt/global/core/chat/utils/mergeNode';
import { getChatResDataNode } from '@/web/core/chat/record/api';
import { toChatAuthApiTarget } from '@/web/core/chat/utils';
import { WorkflowRuntimeContext } from '../../ChatContainer/context/workflowRuntimeContext';
import {
  flattenResponse,
  getPresentedResponse,
  getResponseNodeSelectionKey,
  indexHydratedNodeSubtree,
  isRequestCanceled,
  mergeHydratedNodeResponses,
  mergeHydratedSingleNode
} from './responseData';

type NodeMap = Map<string, ChatHistoryItemResType>;
type LazyNodeRef = Pick<ChatHistoryItemResSkeletonType, 'id' | 'parentId' | 'nodeLocator'>;
type AuthTarget = ReturnType<typeof toChatAuthApiTarget>;

const useScopedNodeCache = (scopeKey: string) => {
  const [cache, setCache] = useState<{ scopeKey: string; nodes: NodeMap }>();
  const merge = useCallback(
    (indexed: ReadonlyMap<string, ChatHistoryItemResType>) => {
      if (!indexed.size) return;
      setCache((prev) => {
        const nodes = prev?.scopeKey === scopeKey ? new Map(prev.nodes) : new Map();
        indexed.forEach((node, key) => {
          const existing = nodes.get(key);
          nodes.set(key, existing ? mergeHydratedSingleNode({ existing, hydrated: node }) : node);
        });
        return { scopeKey, nodes };
      });
    },
    [scopeKey]
  );
  return { nodes: cache?.scopeKey === scopeKey ? cache.nodes : undefined, merge };
};

export const useLazyRuntimeScope = (dataId?: string) => {
  const sourceTarget = useContextSelector(WorkflowRuntimeContext, (v) => v.sourceTarget);
  const chatId = useContextSelector(WorkflowRuntimeContext, (v) => v.chatId);
  const { shareId, outLinkUid } =
    useContextSelector(WorkflowRuntimeContext, (v) => v.outLinkAuthData) ?? {};
  const authScopeKey = `${sourceTarget.sourceType}:${sourceTarget.sourceId}:${shareId ?? ''}:${outLinkUid ?? ''}`;
  const authTarget = useMemo(
    () =>
      toChatAuthApiTarget({
        sourceTarget: { sourceType: sourceTarget.sourceType, sourceId: sourceTarget.sourceId },
        outLinkAuthData: shareId && outLinkUid ? { shareId, outLinkUid } : undefined
      }),
    [outLinkUid, shareId, sourceTarget.sourceId, sourceTarget.sourceType]
  );
  return {
    chatId,
    authScopeKey,
    scopeKey: `${authScopeKey}|${chatId}|${dataId ?? ''}`,
    authTarget,
    hasAuth: Boolean(sourceTarget.sourceId || (shareId && outLinkUid))
  };
};

/** 共享可取消、防竞态、支持原地重试且切走自动清理错误态的按需拉取状态机。 */
export const useScopedAsyncRequest = <T>(params: {
  requestKey: string | null;
  fetcher: (controller: AbortController) => Promise<T>;
  onSuccess: (result: T) => boolean | void;
}) => {
  const [retryTick, setRetryTick] = useState(0);
  const [state, setState] = useState<{ key: string; status: 'done' | 'error' } | null>(null);
  const handlersRef = useRef(params);
  useEffect(() => {
    handlersRef.current = params;
  });
  const activeKey = params.requestKey ? `${params.requestKey}|${retryTick}` : null;
  const retry = useCallback(() => setRetryTick((prev) => prev + 1), []);
  useEffect(() => {
    if (!activeKey) return;
    let cancelled = false;
    const controller = new AbortController();
    const isActive = () => !cancelled && !controller.signal.aborted;
    void handlersRef.current
      .fetcher(controller)
      .then((res) => {
        if (!isActive()) return;
        const status = handlersRef.current.onSuccess(res) !== false ? 'done' : 'error';
        setState({ key: activeKey, status });
      })
      .catch((error) => {
        if (isActive() && !isRequestCanceled(error)) setState({ key: activeKey, status: 'error' });
      });
    return () => {
      cancelled = true;
      controller.abort();
      setState((prev) => (prev?.key === activeKey ? null : prev));
    };
  }, [activeKey]);
  const status = activeKey && state?.key === activeKey ? state.status : null;
  return { isLoading: Boolean(activeKey && status === null), hasError: status === 'error', retry };
};

/** 共享单节点水合请求与目标身份命中校验（供详情弹窗与插件 Output 共用）。 */
export const fetchHydratedNodeMap = async (
  req: { authTarget: AuthTarget; chatId?: string; dataId?: string; node?: LazyNodeRef },
  controller: AbortController
) => {
  const { authTarget, chatId, dataId, node } = req;
  if (!node?.id || !chatId || !dataId) return null;
  const hydratedNodes = await getChatResDataNode(
    {
      ...authTarget,
      chatId,
      dataId,
      nodeResponseId: node.id,
      ...(node.parentId ? { parentId: node.parentId } : {}),
      ...(node.nodeLocator ? { locator: node.nodeLocator } : {})
    },
    { cancelToken: controller }
  );
  const indexed = indexHydratedNodeSubtree(hydratedNodes);
  return indexed.has(getNodeResponseIdentityKey({ id: node.id, parentId: node.parentId }))
    ? { hydratedNodes, indexed }
    : null;
};

/** 供 `ResponseBox` 与 `WorkflowToolResponseBox` 复用的按作用域隔离水合树与节点选中状态。 */
export const useHydratedResponseTree = (params: {
  response: ChatHistoryItemResSkeletonType[];
  dataId?: string;
}) => {
  const { response, dataId } = params;
  const { nodes, merge } = useScopedNodeCache(useLazyRuntimeScope(dataId).scopeKey);
  const handleHydrated = useCallback(
    (hydratedNodes: ChatHistoryItemResType[]) => merge(indexHydratedNodeSubtree(hydratedNodes)),
    [merge]
  );
  const mergedResponse = useMemo(
    () =>
      nodes?.size ? mergeHydratedNodeResponses({ tree: response, hydratedNodes: nodes }) : response,
    [nodes, response]
  );
  // 流式运行期间 response 可能原地追加内容，逐次扁平化避免引用复用导致节点列表陈旧。
  const flattedResponse = flattenResponse(mergedResponse);
  const firstNodeKey = flattedResponse[0] ? getResponseNodeSelectionKey(flattedResponse[0]) : '';
  const [selectedKey, setCurrentNodeKey] = useState(firstNodeKey);
  const activeModule =
    flattedResponse.find((item) => getResponseNodeSelectionKey(item) === selectedKey) ||
    flattedResponse[0];
  return {
    mergedResponse,
    flattedResponse,
    currentNodeKey: activeModule ? getResponseNodeSelectionKey(activeModule) : firstNodeKey,
    setCurrentNodeKey,
    activeModule,
    handleHydrated
  };
};

/** 共享单节点响应懒加载 Hook：仅对带 `offloaded: true` 且未命中缓存的持久化节点按需水合。 */
export const useLazyNodeResponse = (params: {
  dataId?: string;
  activeModule?: ChatHistoryItemResSkeletonType;
  onHydrated?: (nodes: ChatHistoryItemResType[]) => void;
}) => {
  const { dataId, activeModule, onHydrated } = params;
  const { chatId, scopeKey, authTarget, hasAuth } = useLazyRuntimeScope(dataId);
  const nodeKey = activeModule?.id
    ? getNodeResponseIdentityKey({ id: activeModule.id, parentId: activeModule.parentId })
    : '';
  const { nodes, merge } = useScopedNodeCache(scopeKey);
  const cachedNode = !onHydrated && nodeKey ? nodes?.get(nodeKey) : undefined;
  const requestKey =
    activeModule?.offloaded && nodeKey && dataId && chatId && hasAuth && !cachedNode
      ? `${scopeKey}|${nodeKey}`
      : null;
  const request = useScopedAsyncRequest({
    requestKey,
    fetcher: (ctrl) =>
      fetchHydratedNodeMap({ authTarget, chatId, dataId, node: activeModule }, ctrl),
    onSuccess: (res) => {
      if (!res) return false;
      if (onHydrated) onHydrated(res.hydratedNodes);
      else merge(res.indexed);
      return true;
    }
  });
  return {
    resolvedModule:
      activeModule && cachedNode
        ? getPresentedResponse(
            mergeHydratedSingleNode({ existing: activeModule, hydrated: cachedNode })
          )
        : activeModule,
    ...request
  };
};
