import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import type {
  ChatHistoryItemResType,
  HistoricalChatItemWithResponsesType,
  ToolCiteLinksType,
  ErrorTextItemType
} from '@fastgpt/global/core/chat/type';
import type { SearchDataResponseQuoteListItemType } from '@fastgpt/global/core/dataset/type';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import {
  filterNodeResponseTreeData,
  filterPublicNodeResponseData,
  findFailedResponseNode,
  getFlatAppResponses
} from '@fastgpt/global/core/chat/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { sandboxToolMap } from '@fastgpt/global/core/ai/sandbox/tools';
import { getErrText } from '@fastgpt/global/common/error/utils';

export const isLLMNode = (item: ChatHistoryItemResType) =>
  item.moduleType === FlowNodeTypeEnum.chatNode || item.moduleType === FlowNodeTypeEnum.toolCall;

// Workflow CLI 通过 Workflow Builder 的共享 Sandbox 执行，也应沿用通用 Sandbox 入口展示规则。
const workflowBuilderSandboxToolIds = new Set([
  'workflow_cli_query',
  'workflow_cli_stage',
  'workflow_cli_commit'
]);

const isSandboxToolId = (toolId?: string) =>
  !!toolId &&
  (Object.prototype.hasOwnProperty.call(sandboxToolMap, toolId) ||
    workflowBuilderSandboxToolIds.has(toolId));

const isSandboxChatTool = (tool?: { functionName?: string } | null) =>
  isSandboxToolId(tool?.functionName);

const hasSandboxToolInChatValue = (historyItem: HistoricalChatItemWithResponsesType) => {
  if (historyItem.obj !== ChatRoleEnum.AI) return false;

  return historyItem.value.some((item) => {
    if (item.displayOnly) return false;
    if (isSandboxChatTool(item.tool)) return true;

    return item.tools?.some(isSandboxChatTool) === true;
  });
};

const withUseAgentSandbox = <T extends HistoricalChatItemWithResponsesType>(
  historyItem: T,
  useAgentSandbox: boolean
): T => {
  if (!useAgentSandbox || historyItem.useAgentSandbox === true) return historyItem;

  return {
    ...historyItem,
    useAgentSandbox
  };
};

/**
 * 按历史记录加载口径提取聊天气泡错误。
 *
 * 统一复用 findFailedResponseNode：
 * 忽略工具执行响应以及已被捕获的错误；优先提取根节点错误，孤儿异常错误兜底。
 */
export const getChatItemErrorText = (
  responseData: ChatHistoryItemResType[] = []
): ErrorTextItemType | undefined => {
  const failedNode = findFailedResponseNode(responseData);
  if (!failedNode) return undefined;

  const nodeErrorText = failedNode.errorText || getErrText(failedNode.error);
  if (!nodeErrorText) return undefined;

  return {
    moduleName: failedNode.moduleName,
    errorText: nodeErrorText
  };
};

const PUBLIC_CHAT_ITEM_ERROR_TEXT = i18nT('common:core.chat.error.Chat error');

/**
 * 分享/公开历史边界的错误摘要提取。
 *
 * 先基于完整父子关系判定整轮是否真实失败（避免先裁剪非公开父节点后将已捕获循环内的子节点误判为孤儿），
 * 再校验失败节点是否属于公开节点白名单并脱敏为通用错误文案；非公开内部节点返回 `undefined`。
 */
export const getPublicChatItemErrorText = (
  responseData: ChatHistoryItemResType[] = []
): ErrorTextItemType | undefined => {
  const failedNode = findFailedResponseNode(responseData);
  if (!failedNode) return undefined;

  const isPublicNode = filterNodeResponseTreeData({ nodeResponses: [failedNode] }).length > 0;
  if (!isPublicNode) return undefined;

  return {
    moduleName: failedNode.moduleName,
    errorText: PUBLIC_CHAT_ITEM_ERROR_TEXT
  };
};

/**
 * 匿名分享历史记录的公开裁剪边界（纯函数，供列表接口与完成态恢复共用）。
 *
 * 先按完整响应关系提取并脱敏公开错误摘要，再执行 `filterPublicNodeResponseData` 裁剪节点详情，
 * 返回新记录对象而不修改入参。
 */
export const sanitizeOutLinkChatHistoryItem = <T extends HistoricalChatItemWithResponsesType>(
  item: T,
  showCite: boolean
): T => {
  if (item.obj !== ChatRoleEnum.AI) return item;

  const publicErrorText = getPublicChatItemErrorText(item.responseData);
  const sanitizedValue = Array.isArray(item.value)
    ? item.value.map((valueItem) => {
        if (
          !valueItem ||
          (valueItem.contextCheckpointTail === undefined &&
            valueItem.contextPrunedToolCalls === undefined)
        ) {
          return valueItem;
        }
        const {
          contextCheckpointTail: _contextCheckpointTail,
          contextPrunedToolCalls: _contextPrunedToolCalls,
          ...publicValueItem
        } = valueItem;
        return publicValueItem;
      })
    : item.value;
  return {
    ...item,
    value: sanitizedValue,
    errorText:
      publicErrorText ??
      (item.errorText
        ? {
            moduleName: item.errorText.moduleName,
            errorText: PUBLIC_CHAT_ITEM_ERROR_TEXT
          }
        : undefined),
    responseData: filterPublicNodeResponseData({
      nodeRespones: item.responseData,
      responseDetail: showCite
    })
  };
};

export function transformPreviewHistories<T extends HistoricalChatItemWithResponsesType>(
  histories: T[],
  responseDetail: boolean
): T[] {
  return histories.map((item) => {
    return {
      ...addStatisticalDataToHistoryItem(item),
      responseData: undefined,
      ...(responseDetail ? {} : { totalQuoteList: undefined })
    };
  });
}

const extractAiResponseTextFromValue = (value?: readonly unknown[]): string => {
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

const extractCitationIdsFromText = (text: string): string[] => {
  if (!text) return [];

  const ids = new Set<string>();

  // 1. Match [24-bit hexadecimal ID](CITE|QUOTE) format. Markdown rendering supports both.
  const citeRegex = /\[([0-9a-fA-F]{24})\]\((?:CITE|QUOTE)\)/gi;
  for (const match of text.matchAll(citeRegex)) {
    const id = match[1];
    if (id) {
      ids.add(normalizeEntityId(id));
    }
  }

  // 2. Match ```media-cite ... ``` inline media blocks so embedded audio/video quotes remain in totalQuoteList and quote auth scope.
  const mediaCiteBlockRegex = /```media-cite[ \t]*\r?\n([\s\S]*?)```/gi;
  for (const blockMatch of text.matchAll(mediaCiteBlockRegex)) {
    const idMatches = blockMatch[1]?.match(/[0-9a-fA-F]{24}/gi);
    if (idMatches) {
      idMatches.forEach((id) => ids.add(normalizeEntityId(id)));
    }
  }

  return Array.from(ids);
};

/** 判断 AI 消息正文中是否包含合法的 `[24位hex](CITE|QUOTE)` 或 `media-cite` 引文标记。 */
export const hasCitationMarkersInValue = (value?: readonly unknown[]): boolean =>
  extractCitationIdsFromText(extractAiResponseTextFromValue(value)).length > 0;

const filterCitedQuotesFromFlatResponses = ({
  value,
  flatResData,
  existingQuoteList = []
}: {
  value?: readonly unknown[];
  flatResData: ChatHistoryItemResType[];
  existingQuoteList?: SearchDataResponseQuoteListItemType[];
}): SearchDataResponseQuoteListItemType[] => {
  const quoteDedupe = new Set<string>();
  const filteredQuoteList: SearchDataResponseQuoteListItemType[] = [];

  existingQuoteList.forEach((quote) => {
    if (!quote) return;
    if (quote.id) {
      const normalizedId = normalizeEntityId(quote.id);
      if (quoteDedupe.has(normalizedId)) return;
      quoteDedupe.add(normalizedId);
    }
    filteredQuoteList.push(quote);
  });

  if (flatResData.length === 0) {
    return filteredQuoteList;
  }

  const responseText = extractAiResponseTextFromValue(value);
  const citedIds = new Set(extractCitationIdsFromText(responseText));
  if (citedIds.size === 0) {
    return filteredQuoteList;
  }

  for (const item of flatResData) {
    if (item.moduleType !== FlowNodeTypeEnum.datasetSearchNode || !Array.isArray(item.quoteList)) {
      continue;
    }

    for (const quote of item.quoteList) {
      if (!quote || !quote.id) continue;
      const normalizedId = normalizeEntityId(quote.id);
      if (!citedIds.has(normalizedId) || quoteDedupe.has(normalizedId)) continue;

      quoteDedupe.add(normalizedId);
      filteredQuoteList.push(quote);
    }
  }

  return filteredQuoteList;
};

/**
 * 依据服务端保存的 AI 回答正文（CITE/QUOTE 及 media-cite 标记）与节点响应树共同推导对用户可见的引用分片列表。
 *
 * 展示侧（`addStatisticalDataToHistoryItem`）与权限侧（`getCitedQuoteKeysInChatItem`）共用同一规则：
 * 仅从 `getFlatAppResponses` 展开后的 `datasetSearchNode.quoteList` 中筛出正文实际引用的分片，
 * 刻意忽略 `retrievalResults` 与未被引用的搜索结果，并保留原分片的 `collectionId` 绑定关系。
 */
export const getCitedQuotesFromResponses = ({
  value,
  responseData
}: {
  value?: readonly unknown[];
  responseData?: ChatHistoryItemResType[];
}): SearchDataResponseQuoteListItemType[] => {
  if (!responseData?.length) return [];

  return filterCitedQuotesFromFlatResponses({
    value,
    flatResData: getFlatAppResponses(responseData)
  });
};

export function addStatisticalDataToHistoryItem<T extends HistoricalChatItemWithResponsesType>(
  historyItem: T
): T {
  if (historyItem.obj !== ChatRoleEnum.AI) return historyItem;
  const useAgentSandbox =
    historyItem.useAgentSandbox === true || hasSandboxToolInChatValue(historyItem);
  const hasResolvedTags =
    historyItem.totalQuoteList !== undefined || historyItem.toolCiteLinks !== undefined;
  // 预览记录（已清除 responseData）可直接复用预计算标签；
  // 交互续跑或恢复写入新 responseData 后需保留已有引用/外链，仅增量合并新响应并提取最新 errorText。
  if ((hasResolvedTags && !historyItem.responseData?.length) || !historyItem.responseData)
    return withUseAgentSandbox(historyItem, useAgentSandbox);

  const existingQuoteList = historyItem.totalQuoteList ?? [];
  const existingToolCiteLinks = historyItem.toolCiteLinks ?? [];
  const initialLinkDedupe = new Set(
    existingToolCiteLinks.map(({ name = '', url = '' }) => `${name}::${url}`)
  );

  // Flat children
  const flatResData = getFlatAppResponses(historyItem.responseData);

  // get llm module account and history preview length and external link list and error text
  const { llmModuleAccount, historyPreviewLength, toolCiteLinks } = flatResData.reduce(
    (acc, item) => {
      // LLM
      if (isLLMNode(item)) {
        acc.llmModuleAccount = acc.llmModuleAccount + 1;
        if (acc.historyPreviewLength === undefined) {
          acc.historyPreviewLength = item.historyPreview?.length;
        }
      }

      // Tool call
      if (item.moduleType === FlowNodeTypeEnum.tool) {
        const citeLinks = item?.toolRes?.citeLinks;
        if (citeLinks && Array.isArray(citeLinks)) {
          citeLinks.forEach(({ name = '', url = '' }: ToolCiteLinksType) => {
            if (url) {
              const key = `${name}::${url}`;
              if (!acc.linkDedupe.has(key)) {
                acc.linkDedupe.add(key);
                acc.toolCiteLinks.push({ name, url });
              }
            }
          });
        }
      }

      return acc;
    },
    {
      toolCiteLinks: [...existingToolCiteLinks] as ToolCiteLinksType[],
      linkDedupe: initialLinkDedupe,
      llmModuleAccount: 0,
      historyPreviewLength: undefined as number | undefined
    }
  );
  const errorText = getChatItemErrorText(historyItem.responseData) ?? historyItem.errorText;

  // Filter new quote list to only include citations actually referenced in the response text,
  // while preserving previously resolved quotes (e.g. from pre-pause history previews).
  const filteredQuoteList = filterCitedQuotesFromFlatResponses({
    value: historyItem.value,
    flatResData,
    existingQuoteList
  });

  return {
    ...historyItem,
    useAgentSandbox,
    totalQuoteList: filteredQuoteList,
    ...(toolCiteLinks.length ? { toolCiteLinks } : {}),
    ...(errorText ? { errorText } : {}),

    /** @deprecated */
    llmModuleAccount,
    /** @deprecated */
    historyPreviewLength
  };
}
