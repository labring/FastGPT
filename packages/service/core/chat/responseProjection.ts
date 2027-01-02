import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import type {
  ChatHistoryItemResSkeletonType,
  ChatHistoryItemResType,
  ToolCiteLinksType
} from '@fastgpt/global/core/chat/type';
import {
  extractAiResponseTextFromValue,
  extractCitationIdsFromText,
  extractValidToolCiteLinks,
  PUBLIC_OUTLINK_ERROR_TEXT,
  removeAIResponseCite
} from '@fastgpt/global/core/chat/utils';
import { childrenResponseFields } from '@fastgpt/global/core/chat/utils/mergeNode';
import type { SearchDataResponseQuoteListItemType } from '@fastgpt/global/core/dataset/type';
import { parseDatasetDataMediaMeta } from '@fastgpt/global/core/dataset/utils';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { DispatchNodeResponseType } from '@fastgpt/global/core/workflow/runtime/type';
import { stripExternalTargetFingerprint } from '../../common/response/externalQuote';

const publicNodeMap: Record<string, boolean> = {
  [FlowNodeTypeEnum.appModule]: true,
  [FlowNodeTypeEnum.pluginModule]: true,
  [FlowNodeTypeEnum.datasetSearchNode]: true,
  [FlowNodeTypeEnum.agent]: true,
  [FlowNodeTypeEnum.pluginOutput]: true,
  [FlowNodeTypeEnum.runApp]: true,
  [FlowNodeTypeEnum.toolCall]: true,
  [FlowNodeTypeEnum.tool]: true
};

const publicNodeResponseFields: Record<string, boolean> = {
  pluginOutput: true,
  runningTime: true,
  toolId: true
};

const treeNodeResponseFields: Record<string, boolean> = {
  ...publicNodeResponseFields,
  parentId: true,
  moduleNameArgs: true,
  totalPoints: true,
  childResponseCount: true,
  isToolCall: true,
  errorCaptured: true,
  errorText: true
};

const resolveCitedQuoteIdSet = ({
  showFullText,
  citedQuoteIds,
  aiResponseValue
}: {
  showFullText?: boolean;
  citedQuoteIds?: Iterable<string>;
  aiResponseValue?: readonly unknown[];
}): Set<string> | undefined => {
  if (citedQuoteIds !== undefined) {
    const ids = new Set<string>();
    for (const id of citedQuoteIds) {
      if (typeof id === 'string' && id) {
        ids.add(normalizeEntityId(id));
      }
    }
    return ids;
  }

  if (aiResponseValue !== undefined) {
    return new Set(extractCitationIdsFromText(extractAiResponseTextFromValue(aiResponseValue)));
  }

  // 未授权查看全文但调用方未提供正文/引用集合时，fail-closed 返回空集合避免未引用分块外泄。
  return showFullText === false ? new Set<string>() : undefined;
};

/**
 * 分享引用不携带外部正文、插件元数据或服务端指纹。关闭全文时只保留展示名与按引用 ID 读取分块的能力。
 */
const sanitizePublicQuoteItem = (
  quote: SearchDataResponseQuoteListItemType,
  { showFullText, canDownloadSource }: { showFullText?: boolean; canDownloadSource?: boolean }
): SearchDataResponseQuoteListItemType => {
  const { externalSource } = quote;
  if (showFullText === false) {
    const media = externalSource ? undefined : parseDatasetDataMediaMeta(quote.metadata);
    return {
      id: quote.id,
      chunkIndex: quote.chunkIndex,
      datasetId: quote.datasetId,
      collectionId: quote.collectionId,
      ...(quote.collectionType !== undefined ? { collectionType: quote.collectionType } : {}),
      ...(quote.sourceId !== undefined ? { sourceId: quote.sourceId } : {}),
      sourceName: quote.sourceName,
      score: quote.score,
      ...(media ? { metadata: media } : {}),
      ...(externalSource
        ? {
            externalSource: {
              ...(externalSource.pluginName !== undefined
                ? { pluginName: externalSource.pluginName }
                : {}),
              ...(externalSource.capabilities?.getChunks
                ? { capabilities: { getChunks: true } }
                : {})
            }
          }
        : {})
    };
  }

  const rest = stripExternalTargetFingerprint(quote);
  if (!externalSource) return rest;
  const { metadata: _metadata, q: _q, ...externalRest } = rest;
  if ('a' in externalRest) delete externalRest.a;
  if ((!canDownloadSource || showFullText !== true) && externalSource.sourceUrl) {
    const { sourceUrl: _sourceUrl, ...source } = externalSource;
    return { ...externalRest, externalSource: source };
  }
  return externalRest;
};

type QuoteAccess = {
  showFullText?: boolean;
  canDownloadSource?: boolean;
  citedQuoteIdSet?: Set<string>;
};

/** 历史、插件与实时响应共用同一引用筛选规则。未开放全文时仅展示回答真实引用的条目。 */
const projectQuoteList = (quotes: SearchDataResponseQuoteListItemType[], access: QuoteAccess) => {
  const visible =
    access.showFullText === false
      ? quotes.filter(
          (quote) => Boolean(quote?.id) && access.citedQuoteIdSet?.has(normalizeEntityId(quote.id))
        )
      : quotes;
  return visible.map((quote) => sanitizePublicQuoteItem(quote, access));
};

const getNodeResponseFieldMap = ({
  responseDetail,
  keepTreeFields,
  showFullText
}: {
  responseDetail: boolean;
  keepTreeFields: boolean;
  showFullText?: boolean;
}) => {
  const fields = keepTreeFields ? treeNodeResponseFields : publicNodeResponseFields;

  if (!responseDetail) {
    return fields;
  }

  return showFullText === false
    ? {
        quoteList: true,
        ...fields
      }
    : {
        quoteList: true,
        retrievalResults: true,
        ...fields
      };
};

const filterNodeResponseData = ({
  nodeResponses = [],
  responseDetail = false,
  keepTreeFields = false,
  showFullText,
  canDownloadSource,
  citedQuoteIdSet,
  isOutLink = false
}: {
  nodeResponses?: ChatHistoryItemResType[];
  responseDetail?: boolean;
  keepTreeFields?: boolean;
  showFullText?: boolean;
  canDownloadSource?: boolean;
  citedQuoteIdSet?: Set<string>;
  isOutLink?: boolean;
}) => {
  const fieldMap = getNodeResponseFieldMap({ responseDetail, keepTreeFields, showFullText });

  return nodeResponses
    .filter((item) => publicNodeMap[item.moduleType])
    .map((item) => {
      const obj: DispatchNodeResponseType = {};
      for (const key in item) {
        const childField = key as (typeof childrenResponseFields)[number];
        if (childrenResponseFields.includes(childField)) {
          const childResponses = item[childField] as ChatHistoryItemResType[] | undefined;
          obj[childField] = filterNodeResponseData({
            nodeResponses: childResponses,
            responseDetail,
            keepTreeFields,
            showFullText,
            canDownloadSource,
            citedQuoteIdSet,
            isOutLink
          });
        } else if (fieldMap[key]) {
          if (key === 'quoteList' && Array.isArray(item.quoteList)) {
            obj.quoteList = projectQuoteList(item.quoteList, {
              showFullText,
              canDownloadSource,
              citedQuoteIdSet
            });
          } else if (key === 'retrievalResults' && Array.isArray(item.retrievalResults)) {
            obj.retrievalResults = item.retrievalResults.map((quote) =>
              sanitizePublicQuoteItem(quote, { showFullText, canDownloadSource })
            );
          } else {
            (obj as Record<string, unknown>)[key] = item[key as keyof ChatHistoryItemResType];
          }
        }
      }

      if (isOutLink && (item.errorText || item.error)) {
        obj.errorText = PUBLIC_OUTLINK_ERROR_TEXT;
      }

      if (keepTreeFields) {
        return {
          id: item.id,
          nodeId: item.nodeId,
          moduleName: item.moduleName,
          moduleType: item.moduleType,
          ...obj
        } as ChatHistoryItemResType;
      }

      return {
        moduleType: item.moduleType,
        ...obj
      } as ChatHistoryItemResType;
    });
};

const outLinkPluginSafeKeys: ReadonlyArray<keyof ChatHistoryItemResType> = [
  'pluginOutput',
  'runningTime',
  'toolId',
  'parentId',
  'moduleLogo',
  'moduleNameArgs',
  'totalPoints',
  'childResponseCount',
  'isToolCall',
  'errorCaptured',
  'textOutput',
  'reasoningText',
  'model',
  'tokens',
  'inputTokens',
  'outputTokens',
  'cqResult',
  'ifElseResult',
  'extractResult',
  'userSelectResult',
  'formInputResult',
  'agentPlanStatus',
  'agentPlanResult',
  'loopResult',
  'parallelResult',
  'mergeSignId'
];

const copyResponseField = <K extends keyof ChatHistoryItemResType>({
  target,
  source,
  key
}: {
  target: ChatHistoryItemResType;
  source: ChatHistoryItemResType;
  key: K;
}) => {
  if (source[key] !== undefined) target[key] = source[key];
};

const extractSafeToolCiteRes = (value: unknown): { citeLinks: ToolCiteLinksType[] } | undefined => {
  const citeLinks = extractValidToolCiteLinks(value);
  return citeLinks ? { citeLinks } : undefined;
};

/**
 * 过滤外链插件（workflowTool）的节点响应详情：保留节点身份、树结构与 `pluginOutput`，
 * 按 `responseDetail` / `showFullText` 门控引用与安全 `citeLinks`（剥离内部目标指纹与外部全文），
 * 剔除 `httpResult`/`codeLog`/`headers`/`params`/`body`/`systemPrompt`/原始 `toolRes` 等排障字段。
 */
export const filterOutLinkPluginNodeResponseData = ({
  nodeResponses = [],
  responseDetail = false,
  showFullText,
  canDownloadSource,
  citedQuoteIds,
  aiResponseValue,
  keepOffloaded = false
}: {
  nodeResponses?: ChatHistoryItemResSkeletonType[];
  responseDetail?: boolean;
  showFullText?: boolean;
  canDownloadSource?: boolean;
  citedQuoteIds?: Iterable<string>;
  aiResponseValue?: readonly unknown[];
  keepOffloaded?: boolean;
}): ChatHistoryItemResSkeletonType[] => {
  const citedQuoteIdSet = resolveCitedQuoteIdSet({ showFullText, citedQuoteIds, aiResponseValue });

  const walk = (items: ChatHistoryItemResSkeletonType[]): ChatHistoryItemResSkeletonType[] =>
    items.map((item) => {
      const filtered: ChatHistoryItemResSkeletonType = {
        id: item.id,
        nodeId: item.nodeId,
        moduleName: item.moduleName,
        moduleType: item.moduleType
      };
      for (const key of outLinkPluginSafeKeys)
        copyResponseField({ target: filtered, source: item, key });
      if (keepOffloaded && item.offloaded === true) {
        filtered.offloaded = true;
        if (item.nodeLocator) filtered.nodeLocator = item.nodeLocator;
      }

      if (responseDetail) {
        if (Array.isArray(item.quoteList)) {
          filtered.quoteList = projectQuoteList(item.quoteList, {
            showFullText,
            canDownloadSource,
            citedQuoteIdSet
          });
        }
        if (showFullText !== false && Array.isArray(item.retrievalResults)) {
          filtered.retrievalResults = item.retrievalResults.map((quote) =>
            sanitizePublicQuoteItem(quote, { showFullText, canDownloadSource })
          );
        }
        if (showFullText === false && item.moduleType === FlowNodeTypeEnum.datasetSearchNode) {
          delete filtered.textOutput;
        }
        const safeToolRes = extractSafeToolCiteRes(item.toolRes);
        if (safeToolRes) filtered.toolRes = safeToolRes;
      } else {
        if (item.moduleType === FlowNodeTypeEnum.datasetSearchNode) {
          delete filtered.textOutput;
        }
        if (typeof filtered.textOutput === 'string') {
          filtered.textOutput = removeAIResponseCite(filtered.textOutput, false);
        }
        if (typeof filtered.reasoningText === 'string') {
          filtered.reasoningText = removeAIResponseCite(filtered.reasoningText, false);
        }
      }

      for (const childField of childrenResponseFields) {
        const children = item[childField];
        if (Array.isArray(children)) {
          filtered[childField] = walk(children);
        }
      }

      if (item.errorText || item.error) filtered.errorText = PUBLIC_OUTLINK_ERROR_TEXT;
      return filtered;
    });

  return walk(nodeResponses);
};

/**
 * 过滤工作流节点对外可见的响应字段。
 *
 * 公共 API 和分享场景不应直接暴露完整 nodeResponse，只保留旧契约中的展示字段。
 * 当 `responseDetail=true` 且 `showFullText=false` 时，结合 AI 回复实际引用的 ID 裁剪 `quoteList`、
 * 排除 `retrievalResults` 候选集并对每条引用执行预览白名单裁剪。
 * childrenResponses 与历史 detail 字段会递归过滤，保证新旧数据结构返回口径一致。
 */
export const filterPublicNodeResponseData = ({
  nodeRespones = [],
  responseDetail = false,
  showFullText,
  canDownloadSource,
  citedQuoteIds,
  aiResponseValue,
  isOutLink = false
}: {
  nodeRespones?: ChatHistoryItemResType[];
  responseDetail?: boolean;
  showFullText?: boolean;
  canDownloadSource?: boolean;
  citedQuoteIds?: Iterable<string>;
  aiResponseValue?: readonly unknown[];
  isOutLink?: boolean;
}) =>
  filterNodeResponseData({
    nodeResponses: nodeRespones,
    responseDetail,
    showFullText,
    canDownloadSource,
    citedQuoteIdSet: resolveCitedQuoteIdSet({ showFullText, citedQuoteIds, aiResponseValue }),
    isOutLink
  });

/** 仅按 `publicNodeMap` 递归裁剪非公开节点子树，保留公开节点的全部字段（含溯源标签）供按需水合前置与后置过滤。 */
export const pruneNonPublicNodeResponses = (
  nodeResponses: readonly ChatHistoryItemResType[] = []
): ChatHistoryItemResType[] =>
  nodeResponses.flatMap((item) => {
    if (!publicNodeMap[item.moduleType]) return [];
    const nextItem: ChatHistoryItemResType = { ...item };
    for (const childField of childrenResponseFields) {
      const childList = nextItem[childField];
      if (Array.isArray(childList)) {
        nextItem[childField] = pruneNonPublicNodeResponses(childList);
      }
    }
    return [nextItem];
  });

/**
 * 过滤前端树形详情需要的 nodeResponse 字段。
 *
 * 与 public/share 过滤不同，SSE 和 completion response 需要保留 `id/parentId` 等树形归属
 * 字段，否则乱序 child 无法在前端挂回 parent；但仍过滤 toolInput/toolRes 等大字段或敏感字段。
 */
export const filterNodeResponseTreeData = ({
  nodeResponses = [],
  responseDetail = false,
  showFullText,
  canDownloadSource,
  citedQuoteIds,
  aiResponseValue,
  isOutLink = false
}: {
  nodeResponses?: ChatHistoryItemResType[];
  responseDetail?: boolean;
  showFullText?: boolean;
  canDownloadSource?: boolean;
  citedQuoteIds?: Iterable<string>;
  aiResponseValue?: readonly unknown[];
  isOutLink?: boolean;
}) =>
  filterNodeResponseData({
    nodeResponses,
    responseDetail,
    keepTreeFields: true,
    showFullText,
    canDownloadSource,
    citedQuoteIdSet: resolveCitedQuoteIdSet({ showFullText, citedQuoteIds, aiResponseValue }),
    isOutLink
  });

/**
 * 递归剥离节点响应中的服务端内部引用字段（如 `externalTargetFingerprint`），
 * 适用于已鉴权的完整详情/流式/工具响应出站，确保内部目标绑定指纹不泄露给客户端。
 */
export const stripInternalQuoteFieldsFromNodeResponses = <
  T extends ChatHistoryItemResType = ChatHistoryItemResType
>(
  nodeResponses: T[] = []
): T[] =>
  nodeResponses.map((item) => {
    const nextItem: T = { ...item };
    if (Array.isArray(nextItem.quoteList)) {
      nextItem.quoteList = nextItem.quoteList.map((quote) => stripExternalTargetFingerprint(quote));
    }
    if (Array.isArray(nextItem.retrievalResults)) {
      nextItem.retrievalResults = nextItem.retrievalResults.map((quote) =>
        stripExternalTargetFingerprint(quote)
      );
    }
    for (const childField of childrenResponseFields) {
      const childList = nextItem[childField];
      if (Array.isArray(childList)) {
        nextItem[childField] = stripInternalQuoteFieldsFromNodeResponses(childList);
      }
    }
    return nextItem;
  });

/**
 * 独立于节点形态（含 `workflowTool` 工具分享与完整节点链路）执行知识库引用权限投影：
 * - 非公开分享：仅剥离内部指纹字段 `externalTargetFingerprint`；
 * - 公开分享：按 `showCite`、`showFullText` 与 AI 实际引用 ID 裁剪 `quoteList` / `retrievalResults`，
 *   工具本身非引用输出字段完整保留，不允许因 `responseAllData` 或 `workflowTool` 绕过引用权限。
 */
export const sanitizeNodeResponseQuotes = ({
  nodeResponses = [],
  isPublicShare = false,
  showCite = false,
  showFullText,
  canDownloadSource,
  citedQuoteIds,
  aiResponseValue
}: {
  nodeResponses?: ChatHistoryItemResType[];
  isPublicShare?: boolean;
  showCite?: boolean;
  showFullText?: boolean;
  canDownloadSource?: boolean;
  citedQuoteIds?: Iterable<string>;
  aiResponseValue?: readonly unknown[];
}): ChatHistoryItemResType[] => {
  if (!isPublicShare) {
    return stripInternalQuoteFieldsFromNodeResponses(nodeResponses);
  }

  const effectiveShowFullText = showFullText === true;
  const citedQuoteIdSet = resolveCitedQuoteIdSet({
    showFullText: effectiveShowFullText,
    citedQuoteIds,
    aiResponseValue
  });

  const walk = (items: ChatHistoryItemResType[]): ChatHistoryItemResType[] =>
    items.map((item) => {
      const { quoteList, retrievalResults, ...rest } = item;
      const nextItem: ChatHistoryItemResType = { ...rest };

      if (showCite) {
        if (Array.isArray(quoteList)) {
          nextItem.quoteList = projectQuoteList(quoteList, {
            showFullText: effectiveShowFullText,
            canDownloadSource,
            citedQuoteIdSet
          });
        }
        if (effectiveShowFullText && Array.isArray(retrievalResults)) {
          nextItem.retrievalResults = retrievalResults.map((quote) =>
            sanitizePublicQuoteItem(quote, { showFullText: true, canDownloadSource })
          );
        }
      }

      for (const childField of childrenResponseFields) {
        const childList = nextItem[childField] as ChatHistoryItemResType[] | undefined;
        if (Array.isArray(childList)) {
          nextItem[childField] = walk(childList);
        }
      }
      return nextItem;
    });

  return walk(nodeResponses);
};
