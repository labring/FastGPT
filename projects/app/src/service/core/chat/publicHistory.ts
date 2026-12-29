import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import type {
  ChatHistoryItemResType,
  HistoricalChatItemWithResponsesType,
  ErrorTextItemType
} from '@fastgpt/global/core/chat/type';
import {
  PUBLIC_OUTLINK_ERROR_TEXT,
  findFailedResponseNode,
  removeAIResponseCite
} from '@fastgpt/global/core/chat/utils';
import {
  filterNodeResponseTreeData,
  filterOutLinkPluginNodeResponseData,
  filterPublicNodeResponseData
} from '@fastgpt/service/core/chat/responseProjection';

const getPublicChatItemErrorText = (
  responseData: ChatHistoryItemResType[] = []
): ErrorTextItemType | undefined => {
  const failedNode = findFailedResponseNode(responseData);
  if (!failedNode) return undefined;

  const isPublicNode = filterNodeResponseTreeData({ nodeResponses: [failedNode] }).length > 0;
  if (!isPublicNode) return undefined;

  return {
    moduleName: failedNode.moduleName,
    errorText: PUBLIC_OUTLINK_ERROR_TEXT
  };
};

/**
 * 匿名分享历史记录的公开裁剪边界（纯函数，供 `getRecords_v2` / `getPaginationRecords` / `resume` 共用）：
 * 剔除内部字段（`customFeedbacks`/`isFeedbackRead`/`deleteTime`），按 `showRunningStatus` / `showSkillReferences`
 * 裁剪 `tools`/`skills`，按 `!showCite` 剥离正文 `[24hex](CITE)` 并脱敏 `errorMsg`/`errorText` 与节点详情。
 */
export const sanitizeOutLinkChatHistoryItem = <
  T extends HistoricalChatItemWithResponsesType & {
    customFeedbacks?: unknown;
    isFeedbackRead?: unknown;
    deleteTime?: unknown;
  }
>(
  item: T,
  options:
    | boolean
    | {
        showCite: boolean;
        showFullText?: boolean;
        canDownloadSource?: boolean;
        isPlugin?: boolean;
        showRunningStatus?: boolean;
        showSkillReferences?: boolean;
      }
): T => {
  const publicItem: T = { ...item };
  delete publicItem.customFeedbacks;
  delete publicItem.isFeedbackRead;
  delete publicItem.deleteTime;
  if (item.obj !== ChatRoleEnum.AI) {
    return publicItem;
  }

  const showCite = typeof options === 'boolean' ? options : options.showCite;
  const showFullText = typeof options === 'boolean' ? undefined : options.showFullText;
  const canDownloadSource = typeof options !== 'boolean' && options.canDownloadSource === true;
  const isPlugin = typeof options === 'boolean' ? false : options.isPlugin === true;
  const showRunningStatus = typeof options === 'boolean' ? undefined : options.showRunningStatus;
  const showSkillReferences =
    typeof options === 'boolean' ? undefined : options.showSkillReferences;
  const publicErrorText = isPlugin
    ? (() => {
        const failedNode = findFailedResponseNode(item.responseData);
        return failedNode
          ? { moduleName: failedNode.moduleName, errorText: PUBLIC_OUTLINK_ERROR_TEXT }
          : undefined;
      })()
    : getPublicChatItemErrorText(item.responseData);

  let sanitizedValue = Array.isArray(item.value)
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

  if (Array.isArray(sanitizedValue)) {
    if (!isPlugin) {
      if (showRunningStatus === false) {
        sanitizedValue = sanitizedValue.filter(
          (v) =>
            v.text?.content ||
            v.reasoning?.content ||
            v.interactive ||
            v.plan ||
            (!('tool' in v) && !v.tools && !v.skills)
        );
      } else if (showSkillReferences === false) {
        sanitizedValue = sanitizedValue.filter((v) => !v.skills);
      }
    }
    if (!showCite) {
      sanitizedValue = removeAIResponseCite(sanitizedValue, false);
    }
  }

  const sanitizedErrorText =
    publicErrorText ??
    (item.errorText
      ? {
          moduleName: item.errorText.moduleName,
          errorText: PUBLIC_OUTLINK_ERROR_TEXT
        }
      : undefined);

  return {
    ...publicItem,
    value: sanitizedValue,
    errorText: sanitizedErrorText,
    ...(item.errorMsg ? { errorMsg: PUBLIC_OUTLINK_ERROR_TEXT } : {}),
    responseData: isPlugin
      ? item.responseData
        ? filterOutLinkPluginNodeResponseData({
            nodeResponses: item.responseData,
            responseDetail: showCite,
            showFullText,
            canDownloadSource,
            aiResponseValue: sanitizedValue
          })
        : undefined
      : filterPublicNodeResponseData({
          nodeRespones: item.responseData,
          responseDetail: showCite,
          showFullText,
          canDownloadSource,
          aiResponseValue: sanitizedValue
        })
  };
};
