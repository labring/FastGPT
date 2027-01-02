import crypto from 'crypto';
import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatItemResponseRepoToken } from '@fastgpt/dal/db/repos/chatItemResponse/repo';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import type {
  ChatHistoryItemResSkeletonType,
  ChatHistoryItemResType
} from '@fastgpt/global/core/chat/type';
import {
  childrenResponseFields,
  selectEffectiveNodeResponseRows
} from '@fastgpt/global/core/chat/utils/mergeNode';
import { collectBlockedRootPromoteKeys } from '@fastgpt/global/core/chat/utils/nodeResponseTree';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { ApiHttpError, ChatResponseStorageUnavailableError } from '../../common/http/apiError';
import {
  buildNodeResponseLocators,
  hasInlineChildren,
  identityOf,
  verifyNodeResponseLocator,
  visitNodeTree,
  type NodeResponseLocatorContext,
  type NodeResponseLocatorScope
} from './nodeResponseLocator';
import {
  composeNodeResponseDetail,
  getChatItemResponseRows,
  normalizeLegacyInlineResponseData
} from './nodeResponseStorage';
import { hydrateNodeResponseRows } from './offload';
import { pruneNonPublicNodeResponses } from './responseProjection';
import type { ChatSourceParams } from './source';

type ResNode = ChatHistoryItemResType;
type SkelNode = ChatHistoryItemResSkeletonType;
type LazyReadScope = NodeResponseLocatorScope & {
  fallbackResponseData?: readonly unknown[];
  locatorContext?: NodeResponseLocatorContext;
};
type EffectiveRow = Awaited<ReturnType<typeof getChatItemResponseRows>>[number];
type RowData = NonNullable<EffectiveRow['data']>;
type WalkCtx = {
  parentId?: string;
  underPruned?: boolean;
  onChain: boolean;
  promoted?: SkelNode[];
  ancKeys?: ReadonlySet<string>;
};
type Provenance = { srcRows: Set<number>; rootRows: Set<number>; cleanedIds?: string[] };
type KeptInfo = { node: ResNode; key: string; prov: Provenance; ancKeys: ReadonlySet<string> };
type FinalizeOptions = {
  tagPrefix?: string;
  unhydratedOffloaded?: ReadonlySet<number>;
  nodeLocators?: ReadonlyMap<string, string>;
  matchedRows?: ReadonlySet<number>;
  promoteKey?: string;
  prunedChildren?: boolean;
  onKept?: (info: KeptInfo) => void;
};

const emptyProv: Provenance = { srcRows: new Set(), rootRows: new Set() };
const emptyKeys: ReadonlySet<string> = new Set();
const isPureRoot = (p: Provenance) => p.rootRows.size > 0 && p.rootRows.size === p.srcRows.size;
const offloadedIndices = (rows: readonly EffectiveRow[]) =>
  new Set(rows.flatMap((row, idx) => (row.offloadKey !== undefined ? [idx] : [])));
const hasAny = (set: ReadonlySet<number>, target?: ReadonlySet<number>) =>
  Boolean(target?.size && [...set].some((item) => target.has(item)));

/** 借助 `mergeNode.ts` 原生 `llmRequestIds` 去重合并机制追踪输出节点的真实行来源（顶层 `r:i` / 内联后代 `d:i`）。 */
const composeTaggedTree = (rows: readonly EffectiveRow[]) => {
  const tagPrefix = `\u0000nr:${crypto.randomBytes(6).toString('hex')}:`;
  const tagNode = (node: RowData, tag: string): RowData => {
    const raw = Array.isArray(node.llmRequestIds) ? node.llmRequestIds : undefined;
    const llmRequestIds = raw ? (raw.length ? [...raw, tag] : [tag, `${tagPrefix}e`]) : [tag];
    const next: RowData = { ...node, llmRequestIds };
    const childTag = tag.replace(`${tagPrefix}r:`, `${tagPrefix}d:`);
    for (const field of childrenResponseFields)
      if (node[field]?.length) next[field] = node[field].map((child) => tagNode(child, childTag));
    return next;
  };
  return {
    tagPrefix,
    tree: composeNodeResponseDetail(
      rows.map((r, i) => (r.data?.id ? { ...r, data: tagNode(r.data, `${tagPrefix}r:${i}`) } : r))
    )
  };
};

const extractProvenance = (node: ResNode, tagPrefix: string) => {
  const [srcRows, rootRows] = [new Set<number>(), new Set<number>()];
  if (!Array.isArray(node.llmRequestIds)) return { srcRows, rootRows };
  const kept: string[] = [];
  let hadEmpty = false;
  for (const id of node.llmRequestIds) {
    if (typeof id !== 'string' || !id.startsWith(tagPrefix)) kept.push(id);
    else if (id === `${tagPrefix}e`) hadEmpty = true;
    else {
      const idx = Number(id.slice(tagPrefix.length + 2));
      srcRows.add(idx);
      if (id[tagPrefix.length] === 'r') rootRows.add(idx);
    }
  }
  return { srcRows, rootRows, ...(kept.length || hadEmpty ? { cleanedIds: kept } : {}) };
};

const selectEffectiveOrThrow = (rows: EffectiveRow[]) => {
  const selected = selectEffectiveNodeResponseRows(rows);
  if (selected.some((row) => !row.data?.id && row.offloadKey !== undefined))
    throw new ChatResponseStorageUnavailableError();
  return selected;
};

const hydrateRowsInPlace = async (
  params: ChatSourceParams & { rows: EffectiveRow[]; indices?: readonly number[] }
): Promise<EffectiveRow[]> => {
  const indices = params.indices ?? params.rows.map((_, idx) => idx);
  const toHydrate = indices.map((idx) => params.rows[idx]);
  if (!toHydrate.some((row) => row.offloadKey !== undefined)) return params.rows;
  const hydrated = await hydrateNodeResponseRows({ ...params, rows: toHydrate });
  const working = [...params.rows];
  indices.forEach((rowIdx, pos) => {
    const { offloadKey: _offloadKey, ...rest } = hydrated[pos];
    working[rowIdx] = rest;
  });
  return working;
};

const finalizeNodeTree = (nodes: readonly ResNode[], options: FinalizeOptions = {}): SkelNode[] => {
  const { tagPrefix, unhydratedOffloaded, nodeLocators, matchedRows } = options;
  const { promoteKey, prunedChildren, onKept } = options;
  const blockedKeys = matchedRows ? collectBlockedRootPromoteKeys(nodes) : undefined;
  const walk = (list: readonly ResNode[], ctx?: WalkCtx): SkelNode[] =>
    list.flatMap((node) => {
      const parentId = node.parentId || ctx?.parentId;
      const key = node.id ? identityOf(node, parentId) : '';
      const prov = tagPrefix ? extractProvenance(node, tagPrefix) : emptyProv;
      const promoted = ctx?.promoted ?? [];
      const hasMatched = matchedRows ? hasAny(prov.srcRows, matchedRows) : true;
      const hasUnhydrated = hasAny(prov.srcRows, unhydratedOffloaded);
      const attached = Boolean(ctx?.onChain && (!node.parentId || node.parentId === ctx.parentId));
      const canPromote = Boolean(ctx?.underPruned && attached && key && !blockedKeys?.has(key));
      const childOnChainBase = !ctx || attached || Boolean(ctx.onChain && node.id === ctx.parentId);
      const nextAncKeys = onKept && key ? new Set([...(ctx?.ancKeys ?? []), key]) : ctx?.ancKeys;
      const beforeLen = promoted.length;
      const next: SkelNode = {
        ...node,
        ...(canPromote && parentId && !node.parentId ? { parentId } : {})
      };
      delete next.offloaded;
      delete next.nodeLocator;
      if (tagPrefix) {
        if (prov.cleanedIds !== undefined) next.llmRequestIds = prov.cleanedIds;
        else delete next.llmRequestIds;
      }
      let hasKeptChild = false;
      for (const field of childrenResponseFields) {
        const rawChildren = node[field];
        if (!Array.isArray(rawChildren)) continue;
        const children = walk(rawChildren, {
          parentId: node.id || parentId,
          underPruned: (!onKept || (ctx?.underPruned ?? true)) && !hasMatched,
          onChain: childOnChainBase && field === 'childrenResponses',
          promoted,
          ancKeys: nextAncKeys
        });
        if (children.length) hasKeptChild = true;
        const dropEmpty = field === 'childrenResponses' && prunedChildren && key === promoteKey;
        if (children.length || !promoteKey || (!rawChildren.length && !dropEmpty))
          next[field] = children;
        else delete next[field];
      }
      if ((!hasMatched || (matchedRows && hasUnhydrated)) && !hasKeptChild)
        return ctx?.promoted ? [] : promoted;
      onKept?.({ node, key, prov, ancKeys: ctx?.ancKeys ?? emptyKeys });
      if (key && (hasUnhydrated || !hasMatched)) {
        next.offloaded = true;
        const locator = isPureRoot(prov) ? nodeLocators?.get(key) : undefined;
        if (locator) next.nodeLocator = locator;
      }
      if (canPromote) {
        promoted.splice(beforeLen, 0, next);
        return [];
      }
      return ctx?.promoted ? [next] : [next, ...promoted];
    });
  return walk(nodes);
};

/** 段 1：0-S3 读取轻量骨架树并签发定位令牌；可选同程仅水合 `pluginOutput`；无行时归一化历史内联数据。 */
export const getChatItemResponseSkeleton = async (
  params: LazyReadScope & { hydratePluginOutput?: boolean }
): Promise<SkelNode[]> => {
  const rawRows = await getChatItemResponseRows(params);
  if (!rawRows.length)
    return finalizeNodeTree(normalizeLegacyInlineResponseData(params.fallbackResponseData));
  const selectedRows = selectEffectiveOrThrow(rawRows);
  let workingRows = selectedRows;
  if (params.hydratePluginOutput) {
    const pluginKeys = new Set(
      composeNodeResponseDetail(selectedRows).flatMap((n) =>
        n.moduleType === FlowNodeTypeEnum.pluginOutput && n.id ? [identityOf(n)] : []
      )
    );
    const indices = selectedRows.flatMap((r, i) =>
      r.data?.id && pluginKeys.has(identityOf(r.data)) ? [i] : []
    );
    workingRows = await hydrateRowsInPlace({ ...params, rows: selectedRows, indices });
  }
  const { tagPrefix, tree: composedTree } = composeTaggedTree(workingRows);
  const unhydratedOffloaded = offloadedIndices(workingRows);
  const [offloadedKeys, childfulParents] = [new Set<string>(), new Set<string>()];
  visitNodeTree(composedTree, (node, ctx) => {
    if (!node.id) return;
    const key = identityOf(node, ctx.parentId);
    if (node.childrenResponses?.length) childfulParents.add(key);
    const prov = extractProvenance(node, tagPrefix);
    if (isPureRoot(prov) && hasAny(prov.srcRows, unhydratedOffloaded)) offloadedKeys.add(key);
  });
  const nodeLocators = buildNodeResponseLocators({
    rawRowCount: rawRows.length,
    selectedRows: workingRows,
    offloadedKeys,
    childfulParents,
    scope: params,
    locatorContext: params.locatorContext
  });
  return finalizeNodeTree(composedTree, { tagPrefix, unhydratedOffloaded, nodeLocators });
};

/** 段 2：按 `(nodeResponseId, parentId?)` 定向水合单节点；持有效 `locator` 时按 `_id` 点查，过期或未传回退全消息有效行。 */
export const getChatItemResponseNode = async (
  params: LazyReadScope & {
    nodeResponseId: string;
    parentId?: string;
    locator?: string;
  }
): Promise<SkelNode[]> => {
  const { nodeResponseId, fallbackResponseData, locator, locatorContext } = params;
  const parentId = params.parentId || undefined;
  const isOutLinkPublic = locatorContext?.accessScope === 'outLinkPublic';
  const targetKey = identityOf({ id: nodeResponseId, parentId });
  const matchKey =
    (k: string) => (curr: { id?: string; parentId?: string }, ctx: { parentId?: string }) =>
      Boolean(curr.id && identityOf(curr, ctx.parentId) === k);
  const isTarget = matchKey(targetKey);
  const hydrate = (rows: EffectiveRow[], indices?: readonly number[]) =>
    hydrateRowsInPlace({ ...params, rows, indices });
  if (locator !== undefined) {
    if (!locatorContext) throw new ApiHttpError(400, CommonErrEnum.invalidParams);
    const loc = verifyNodeResponseLocator(locator, { ...params, ...locatorContext, parentId });
    const repo = injectRepo(ChatItemResponseRepoToken);
    const targeted = isOutLinkPublic
      ? undefined
      : await repo.listTargetedByChatItemDataId?.({
          ...params,
          teamId: locatorContext.teamId,
          rowIds: loc.rowIds,
          expectedLatestRowId: loc.latestRowId,
          expectedRowCount: loc.rowCount
        });
    if (targeted?.status === 'ok') {
      const hydrated = await hydrate(selectEffectiveOrThrow(targeted.rows));
      if (!(targeted.rows.length < loc.rowCount && hydrated.some((r) => hasInlineChildren(r.data))))
        return finalizeNodeTree(composeNodeResponseDetail(hydrated), {
          promoteKey: targetKey,
          prunedChildren: loc.hasChildren === 1
        });
    }
  }
  const rawRows = await getChatItemResponseRows(params);
  if (!rawRows.length) {
    const rawLegacy = finalizeNodeTree(normalizeLegacyInlineResponseData(fallbackResponseData));
    const legacy = isOutLinkPublic ? pruneNonPublicNodeResponses(rawLegacy) : rawLegacy;
    let found: ResNode | undefined;
    visitNodeTree(legacy, (node, ctx) => (isTarget(node, ctx) ? Boolean((found = node)) : false));
    return found ? [found] : [];
  }
  let workingRows = selectEffectiveOrThrow(rawRows);
  let matchedIndices: number[];
  if (isOutLinkPublic) {
    const tagged = composeTaggedTree(workingRows);
    const visible = pruneNonPublicNodeResponses(tagged.tree);
    const matchedSet = new Set<number>();
    visitNodeTree(visible, (node, ctx) => {
      if (isTarget(node, ctx))
        extractProvenance(node, tagged.tagPrefix).srcRows.forEach((i) => matchedSet.add(i));
    });
    if (!matchedSet.size) return [];
    const rowRootKey = (i: number) =>
      workingRows[i]?.data?.id ? identityOf(workingRows[i].data ?? {}) : '';
    const onKept = ({ node, key, prov, ancKeys }: KeptInfo) => {
      for (const i of prov.srcRows) matchedSet.add(i);
      const isNode = matchKey(key);
      for (const f of childrenResponseFields)
        if (node[f]?.length)
          visitNodeTree(node[f], (d) => {
            const dp = extractProvenance(d, tagged.tagPrefix);
            for (const i of dp.srcRows) {
              const [rk, rd] = [rowRootKey(i), workingRows[i]?.data];
              const sameAnc = ancKeys.has(rk) && rd && visitNodeTree([rd], isNode);
              if (rk && !dp.rootRows.has(i) && (rk === key || sameAnc)) matchedSet.add(i);
            }
          });
    };
    for (let prev = 0; matchedSet.size > prev; ) {
      prev = matchedSet.size;
      finalizeNodeTree(visible, {
        tagPrefix: tagged.tagPrefix,
        matchedRows: new Set(matchedSet),
        promoteKey: targetKey,
        onKept
      });
    }
    matchedIndices = [...matchedSet].sort((a, b) => a - b);
  } else {
    const skeletonTree = composeNodeResponseDetail(workingRows);
    if (!visitNodeTree(skeletonTree, isTarget)) return [];
    const matchedRootKeys = new Set(
      workingRows.flatMap((r) =>
        r.data?.id && visitNodeTree([r.data], isTarget) ? [identityOf(r.data)] : []
      )
    );
    matchedIndices = workingRows.flatMap((r, i) =>
      r.data?.id && matchedRootKeys.has(identityOf(r.data)) ? [i] : []
    );
  }
  if (!matchedIndices.length) return [];
  workingRows = await hydrate(workingRows, matchedIndices);
  const { tagPrefix, tree } = composeTaggedTree(workingRows);
  const visibleTree = isOutLinkPublic ? pruneNonPublicNodeResponses(tree) : tree;
  return finalizeNodeTree(visibleTree, {
    tagPrefix,
    unhydratedOffloaded: offloadedIndices(workingRows),
    matchedRows: new Set(matchedIndices),
    promoteKey: targetKey
  });
};
