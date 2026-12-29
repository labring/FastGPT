import { type DispatchNodeResponseType } from '../workflow/runtime/type';
import { FlowNodeTypeEnum } from '../workflow/node/constant';
import { ChatRoleEnum, ChatSourceEnum } from './constants';
import {
  ToolCiteLinksSchema,
  type ChatHistoryItemResType,
  type HistoricalAIChatItemValueItemType,
  type HistoricalChatItemType,
  type ToolCiteLinksType,
  type UserChatItemValueItemType
} from './type';
import { normalizeEntityId } from '../../common/string/entityId';
import { isPlainRecord } from '../../common/system/utils';
import { type SearchDataResponseQuoteListItemType } from '../dataset/type';
import { extractMediaCiteIdsFromText } from '../dataset/mediaCitation';
import { parseDatasetDataMediaMeta } from '../dataset/utils';
import { stripExternalTargetFingerprint } from '../dataset/search/utils';
import { i18nT } from '../../common/i18n/utils';
import { PublishChannelEnum } from '../../support/outLink/constant';
import { removeDatasetCiteText } from '../ai/llm/utils';
import { childrenResponseFields, getChildrenResponses } from './utils/mergeNode';
import { getUserChatSelect } from './input/utils';

/**
 * 合并两段历史，并把 system 消息排到最前。
 *
 * 比较函数必须同时看 a、b：只看 a 时两条 system 消息互相都「更小」，排序结果依赖引擎实现，
 * 多条 system 会被倒序。按「是否 system」比较后依赖 sort 的稳定性，各组内部保持原顺序。
 */
export const concatHistories = <
  T1 extends HistoricalChatItemType,
  T2 extends HistoricalChatItemType = T1
>(
  histories1: readonly T1[],
  histories2: readonly T2[]
): (T1 | T2)[] => {
  const newHistories: (T1 | T2)[] = [...histories1, ...histories2];
  const rolePriority = (item: HistoricalChatItemType) => (item.obj === ChatRoleEnum.System ? 0 : 1);
  return newHistories.sort((a, b) => rolePriority(a) - rolePriority(b));
};

export const hasContextCheckpoint = (history: HistoricalChatItemType) =>
  history.obj === ChatRoleEnum.AI &&
  history.value.some((value) => !value.displayOnly && Boolean(value.contextCheckpoint));

/**
 * 判定当前节点响应是否属于供模型消费的工具执行详情。
 *
 * 模型发起的工具调用结果（无论成功或业务报错）会作为工具输出提交给上层大模型继续推理，
 * 且已在消息内部的工具折叠卡片中展示，不应被提升为整轮对话或工作流的顶层失败错误。
 *
 * 新响应优先使用执行器记录的 isToolCall，区分画布直接执行和模型工具调用。
 * 历史响应缺少该字段时沿用以下判定依据：
 * 1. 显式工具节点类型（FlowNodeTypeEnum.tool / toolSet）；
 * 2. 具备 Function Calling 调用与消费特征：
 *    - 绑定了 Agent 调度的 toolId；
 *    - 或产生并挂载了供大模型继续推理消费的 toolRes（子应用工具、自定义工具、系统工具在被调用时均会生成 toolRes）。
 */
export const isToolExecutionResponse = (item: ChatHistoryItemResType): boolean => {
  if (item.isToolCall !== undefined) return item.isToolCall;

  if (item.moduleType === FlowNodeTypeEnum.tool || item.moduleType === FlowNodeTypeEnum.toolSet) {
    return true;
  }

  if (item.toolRes !== undefined || Boolean(item.toolId)) {
    return true;
  }

  return false;
};

/**
 * 从节点响应列表中定位导致会话、Agent 或工作流失败的目标错误节点。
 *
 * 前后端在处理顶层失败错误时统一遵循该逻辑：
 * 1. 忽略被错误捕获分支（catchError）正常捕获的节点（errorCaptured === true）；
 * 2. 忽略工具执行节点（isToolExecutionResponse === true），因为工具报错会由大模型继续推理消化；
 * 3. 优先取顶层根节点错误（!item.parentId），保持容器封装与层级边界；
 * 4. 若无根节点错误，但存在未正常挂载到父级的错误节点（例如容器执行异常中断导致孤儿节点），
 *    允许从后往前提取作为兜底，避免流程崩溃时静默吞错。
 */
export const findFailedResponseNode = (
  responseData: ChatHistoryItemResType[] = []
): ChatHistoryItemResType | undefined => {
  const isCandidate = (item: ChatHistoryItemResType) =>
    !item.errorCaptured && !isToolExecutionResponse(item) && Boolean(item.error || item.errorText);

  // 1. 优先匹配根节点（!item.parentId）
  const rootErrorNode = responseData.findLast((item) => !item.parentId && isCandidate(item));
  if (rootErrorNode) return rootErrorNode;

  // 2. 孤儿节点兜底：仅当节点的父级未被记录（如父容器崩溃未生成自身 nodeResponse）时，才作为未挂载异常兜底暴露
  const nodeIds = new Set(responseData.map((item) => item.id).filter(Boolean));
  return responseData.findLast(
    (item) => isCandidate(item) && Boolean(item.parentId && !nodeIds.has(item.parentId))
  );
};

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

/** 从 AI 回复 `value` 数组中拼接所有文本片段，供引用 ID 提取与公开响应裁剪复用。 */
export const extractAiResponseTextFromValue = (value?: readonly unknown[]): string => {
  if (!Array.isArray(value)) return '';

  return value
    .map((item) => {
      if (!isPlainRecord(item)) return '';
      const text = item.text;
      if (!isPlainRecord(text)) return '';
      return typeof text.content === 'string' ? text.content : '';
    })
    .join('');
};

/** 从 AI 回复正文中提取规范化后的 `[id](CITE|QUOTE)` 引文 ID 列表（兼容 Mongo ObjectId 与外部知识库分块 ID）。 */
export const extractCitationIdsFromText = (text: string): string[] => {
  if (!text) return [];

  const citeRegex = /\[([^\[\]()\s]+)\]\((?:CITE|QUOTE)\)/gi;
  const ids = new Set<string>();
  for (const match of text.matchAll(citeRegex)) {
    const id = match[1];
    if (id) {
      ids.add(normalizeEntityId(id));
    }
  }

  for (const id of extractMediaCiteIdsFromText(text)) {
    ids.add(id);
  }

  return Array.from(ids);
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
            const filteredQuotes =
              showFullText === false
                ? item.quoteList.filter(
                    (quote) =>
                      Boolean(quote?.id) &&
                      Boolean(citedQuoteIdSet?.has(normalizeEntityId(quote.id)))
                  )
                : item.quoteList;
            obj.quoteList = filteredQuotes.map((quote) =>
              sanitizePublicQuoteItem(quote, { showFullText, canDownloadSource })
            );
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

export const PUBLIC_OUTLINK_ERROR_TEXT = i18nT('common:core.chat.error.Chat error');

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

/** 复用 `ToolCiteLinksSchema` 逐项校验并提取合法 `{ name, url }` 引用链接列表。 */
export const extractValidToolCiteLinks = (value: unknown): ToolCiteLinksType[] | undefined => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const rawLinks = 'citeLinks' in value ? value.citeLinks : undefined;
  if (!Array.isArray(rawLinks) || rawLinks.length === 0) return undefined;
  const citeLinks = rawLinks.flatMap((entry) => {
    const parsed = ToolCiteLinksSchema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
  return citeLinks.length > 0 ? citeLinks : undefined;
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
  aiResponseValue
}: {
  nodeResponses?: ChatHistoryItemResType[];
  responseDetail?: boolean;
  showFullText?: boolean;
  canDownloadSource?: boolean;
  citedQuoteIds?: Iterable<string>;
  aiResponseValue?: readonly unknown[];
}): ChatHistoryItemResType[] => {
  const citedQuoteIdSet = resolveCitedQuoteIdSet({ showFullText, citedQuoteIds, aiResponseValue });

  const walk = (items: ChatHistoryItemResType[]): ChatHistoryItemResType[] =>
    items.map((item) => {
      const filtered: ChatHistoryItemResType = {
        id: item.id,
        nodeId: item.nodeId,
        moduleName: item.moduleName,
        moduleType: item.moduleType
      };
      for (const key of outLinkPluginSafeKeys)
        copyResponseField({ target: filtered, source: item, key });

      if (responseDetail) {
        if (Array.isArray(item.quoteList)) {
          const filteredQuotes =
            showFullText === false
              ? item.quoteList.filter(
                  (quote) =>
                    Boolean(quote?.id) && Boolean(citedQuoteIdSet?.has(normalizeEntityId(quote.id)))
                )
              : item.quoteList;
          filtered.quoteList = filteredQuotes.map((quote) =>
            sanitizePublicQuoteItem(quote, { showFullText, canDownloadSource })
          );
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
export const stripInternalQuoteFieldsFromNodeResponses = (
  nodeResponses: ChatHistoryItemResType[] = []
): ChatHistoryItemResType[] =>
  nodeResponses.map((item) => {
    const nextItem: ChatHistoryItemResType = { ...item };
    if (Array.isArray(nextItem.quoteList)) {
      nextItem.quoteList = nextItem.quoteList.map((quote) => stripExternalTargetFingerprint(quote));
    }
    if (Array.isArray(nextItem.retrievalResults)) {
      nextItem.retrievalResults = nextItem.retrievalResults.map((quote) =>
        stripExternalTargetFingerprint(quote)
      );
    }
    for (const childField of childrenResponseFields) {
      const childList = nextItem[childField] as ChatHistoryItemResType[] | undefined;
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
          const filteredQuotes = !effectiveShowFullText
            ? quoteList.filter(
                (quote) =>
                  Boolean(quote?.id) && Boolean(citedQuoteIdSet?.has(normalizeEntityId(quote.id)))
              )
            : quoteList;
          nextItem.quoteList = filteredQuotes.map((quote) =>
            sanitizePublicQuoteItem(quote, {
              showFullText: effectiveShowFullText,
              canDownloadSource
            })
          );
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

/**
 * 递归剔除节点响应中的内容审核详情记录（moderationRecords）。
 *
 * 用于无应用写权限（仅读权限或公开分享）的场景，避免向非写权限成员暴露审核命中标签、分数、敏感词及被审原文。
 */
export const stripModerationRecordsFromNodeResponses = (
  nodeResponses: ChatHistoryItemResType[] = []
): ChatHistoryItemResType[] => {
  return nodeResponses.map((item) => {
    const { moderationRecords: _removed, ...rest } = item;
    const nextItem: ChatHistoryItemResType = { ...rest };

    for (const childField of childrenResponseFields) {
      const childList = nextItem[childField] as ChatHistoryItemResType[] | undefined;
      if (Array.isArray(childList)) {
        nextItem[childField] = stripModerationRecordsFromNodeResponses(childList);
      }
    }

    return nextItem;
  });
};

// Remove dataset cite in ai response
export const removeAIResponseCite = <T extends HistoricalAIChatItemValueItemType[] | string>(
  value: T,
  retainCite: boolean
): T => {
  if (retainCite) return value;

  if (typeof value === 'string') {
    return removeDatasetCiteText(value, false) as T;
  }

  return value.map<HistoricalAIChatItemValueItemType>((item) => ({
    ...item,
    ...(item.text?.content
      ? {
          text: {
            ...item.text,
            content: removeDatasetCiteText(item.text.content, false)
          }
        }
      : {}),
    ...(item.reasoning?.content
      ? {
          reasoning: {
            ...item.reasoning,
            content: removeDatasetCiteText(item.reasoning.content, false)
          }
        }
      : {})
  })) as T;
};

export const removeEmptyUserInput = (input?: UserChatItemValueItemType[]) => {
  return (
    input?.filter((item) => {
      // 全部跳过也是一次有效的结构化提交。
      if (getUserChatSelect([item])) return true;
      // 有文本内容，保留
      if (item.text?.content?.trim()) {
        return true;
      }
      // 有文件且文件有 key 或 url，保留
      if (item.file && (item.file.key || item.file.url)) {
        return true;
      }
      // 其他情况过滤掉
      return false;
    }) || []
  );
};

export const getPluginOutputsFromChatResponses = (responses: ChatHistoryItemResType[]) => {
  const outputs =
    responses.find((item) => item.moduleType === FlowNodeTypeEnum.pluginOutput)?.pluginOutput ?? {};
  return outputs;
};

/** 将发布渠道映射为聊天来源，企微 Webhook 与长连接共用现有企微统计来源。 */
export const getChatSourceByPublishChannel = (publishChannel: PublishChannelEnum) => {
  switch (publishChannel) {
    case PublishChannelEnum.share:
      return ChatSourceEnum.share;
    case PublishChannelEnum.iframe:
      return ChatSourceEnum.share;
    case PublishChannelEnum.apikey:
      return ChatSourceEnum.api;
    case PublishChannelEnum.mcp:
      return ChatSourceEnum.mcpPublish;
    case PublishChannelEnum.dingtalk:
      return ChatSourceEnum.dingtalk;
    case PublishChannelEnum.feishu:
      return ChatSourceEnum.feishu;
    case PublishChannelEnum.wecom:
    case PublishChannelEnum.wecomWebsocket:
      return ChatSourceEnum.wecom;
    case PublishChannelEnum.wechat:
      return ChatSourceEnum.wechat;
    case PublishChannelEnum.officialAccount:
      return ChatSourceEnum.official_account;
    default:
      return ChatSourceEnum.online;
  }
};

/**
 * 扁平化节点响应树。
 *
 * 新数据使用 childrenResponses，历史数据可能仍在 pluginDetail/toolDetail 等字段中；
 * 统一通过 getChildrenResponses 递归展开，供统计、标签计算和详情搜索复用。
 */
export const getFlatAppResponses = (res: ChatHistoryItemResType[]): ChatHistoryItemResType[] => {
  return res
    .map((item) => {
      return [item, ...getFlatAppResponses(getChildrenResponses(item))];
    })
    .flat();
};

/**
 * 提取一组用户消息值里的纯文本（file/select 等非文本项忽略），多段以换行拼接。
 *
 * 场景：同义词映射装饰需要「用户原始问题」——Agent 生成的检索词往往已被 LLM
 * 改写成标准词（例：问题「枕瓜排骨汤」→ 检索词「冬瓜排骨汤的做法」），别名只
 * 存在于用户原始输入里；工作流 dispatch、agent 工具 provider、agentic 路由
 * 三处共用本函数，避免各写一份提取逻辑在结构变化时互相漂移。
 */
export const getChatItemTextContent = (values?: UserChatItemValueItemType[]): string => {
  return (values ?? [])
    .map((item) => ('text' in item && item.text?.content ? item.text.content : ''))
    .filter(Boolean)
    .join('\n');
};
