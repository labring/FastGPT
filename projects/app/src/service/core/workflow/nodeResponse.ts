import type { ChatHistoryItemResType } from '@fastgpt/global/core/chat/type';
import {
  findFailedResponseNode,
  stripModerationRecordsFromNodeResponses
} from '@fastgpt/global/core/chat/utils';
import {
  filterNodeResponseTreeData,
  filterOutLinkPluginNodeResponseData,
  stripInternalQuoteFieldsFromNodeResponses
} from '@fastgpt/service/core/chat/responseProjection';
import { getChildrenResponses } from '@fastgpt/global/core/chat/utils/mergeNode';
import { composeNodeResponseDetail } from '@fastgpt/service/core/chat/nodeResponseStorage';
import type {
  WorkflowDebugResponse,
  WorkflowRuntimeSummaryType
} from '@fastgpt/service/core/workflow/dispatch/type';

/**
 * 拆分 workflow 内部引用保留策略和当前请求的公开返回策略。
 *
 * 聊天记录需要保留引用 ID，才能让日志和后续重新开启引用展示时恢复引用。SSE 文本不在
 * 这里裁剪；stream=false 的最终 JSON 正文继续同时受请求参数和访问配置约束。
 */
export const getWorkflowDatasetCiteRetention = ({
  requestedRetainDatasetCite,
  showCite,
  isShare
}: {
  requestedRetainDatasetCite: boolean;
  showCite: boolean;
  isShare: boolean;
}) => {
  const jsonRetainDatasetCite = requestedRetainDatasetCite && showCite;

  return {
    // Share 内部始终保留引用关联供日志恢复；普通 API 保持原参数语义。
    workflowRetainDatasetCite: isShare ? true : jsonRetainDatasetCite,
    jsonRetainDatasetCite
  };
};

/**
 * 判断当前 completions 请求是否必须在服务端保留完整 nodeResponse 数组。
 *
 * V1 需要在结束时一次性返回详情；V2 流式普通请求由客户端逐条拼接。Share 仍保留数组，
 * 供既有的 pushResult2Remote 完成回调使用。
 */
export const shouldRetainWorkflowNodeResponses = ({
  apiVersion,
  stream,
  detail,
  isShare
}: {
  apiVersion: 'v1' | 'v2';
  stream: boolean;
  detail: boolean;
  isShare: boolean;
}) => {
  if (apiVersion === 'v1') {
    return detail || isShare;
  }

  return (!stream && detail) || isShare;
};

/**
 * 从 dispatch 返回的 flat nodeResponses 组合 workflow 最终详情。
 *
 * writer 只在请求内保留规范化后的扁平节点数据，业务入口需要最终 responseData 时再在这里
 * 拼回 childrenResponses，避免 writer 同时承担持久化和展示格式化两种职责。
 */
export const getWorkflowFinalResponseData = ({
  flatNodeResponses,
  shouldCollect
}: {
  flatNodeResponses?: ChatHistoryItemResType[];
  shouldCollect: boolean;
}): ChatHistoryItemResType[] =>
  shouldCollect
    ? composeNodeResponseDetail(flatNodeResponses?.map((response) => ({ data: response })) || [])
    : [];

/**
 * 按 completions 参数过滤最终 responseData。
 *
 * `responseAllData` 直接返回完整详情；否则保留前端拼树需要的最小字段，按
 * `responseDetail` 控制引用内容等敏感/大字段是否透出。
 */
export const filterWorkflowFinalResponseData = ({
  responseData,
  responseAllData,
  responseDetail,
  canReadModerationRecords = false,
  isPublicShare = false,
  showFullText,
  canDownloadSource,
  aiResponseValue,
  isOutLink = false,
  isPlugin = false
}: {
  responseData: ChatHistoryItemResType[];
  responseAllData?: boolean;
  responseDetail?: boolean;
  canReadModerationRecords?: boolean;
  isPublicShare?: boolean;
  showFullText?: boolean;
  canDownloadSource?: boolean;
  aiResponseValue?: readonly unknown[];
  isOutLink?: boolean;
  isPlugin?: boolean;
}) => {
  const effectiveIsOutLink = Boolean(isOutLink || isPublicShare);
  if (effectiveIsOutLink && isPlugin) {
    return filterOutLinkPluginNodeResponseData({
      nodeResponses: responseData,
      responseDetail,
      showFullText,
      canDownloadSource,
      aiResponseValue
    });
  }
  if (responseAllData && !effectiveIsOutLink) {
    const moderationSanitized = canReadModerationRecords
      ? responseData
      : stripModerationRecordsFromNodeResponses(responseData);
    return stripInternalQuoteFieldsFromNodeResponses(moderationSanitized);
  }
  return filterNodeResponseTreeData({
    nodeResponses: responseData,
    responseDetail,
    showFullText: effectiveIsOutLink ? showFullText : (showFullText ?? true),
    canDownloadSource: canDownloadSource ?? !effectiveIsOutLink,
    aiResponseValue,
    isOutLink: effectiveIsOutLink
  });
};

/**
 * 将完整 responseData 树转换成 debug 面板按 nodeId 索引的结构。
 *
 * dispatch 层只负责运行调度和事件转发；debug 接口作为业务入口，自己决定如何把嵌套详情
 * 转换成前端需要的 map，同时保留 dispatch 原本记录的 run/skip/interactive 状态。
 */
export const composeDebugNodeResponseMap = ({
  detailTree,
  currentNodeResponses
}: {
  detailTree: ChatHistoryItemResType[];
  currentNodeResponses: WorkflowDebugResponse['nodeResponses'];
}) => {
  const nodeResponses = { ...currentNodeResponses };

  const visit = (response: ChatHistoryItemResType) => {
    if (response.nodeId) {
      const currentDebugResponse = nodeResponses[response.nodeId];
      nodeResponses[response.nodeId] = {
        ...currentDebugResponse,
        nodeId: response.nodeId,
        type: currentDebugResponse?.type || 'run',
        response
      };
    }

    getChildrenResponses(response).forEach(visit);
  };

  detailTree.forEach(visit);

  return nodeResponses;
};

/**
 * 获取 workflow 执行的最终错误。
 *
 * 优先读取已剔除工具执行错误的 workflowRuntimeSummary.errorText。若 summary 不存在或未记录
 * 根错误，在从 finalResponseData 兜底回退时，统一复用 findFailedResponseNode 提取失败节点，
 * 避免工具执行详情被提升为 API 错误，同时在容器崩溃导致孤儿错误时能够正常兜底暴露。
 */
export const getWorkflowFinalResponseError = ({
  workflowRuntimeSummary,
  finalResponseData = []
}: {
  workflowRuntimeSummary?: WorkflowRuntimeSummaryType;
  finalResponseData?: ChatHistoryItemResType[];
}) => {
  if (workflowRuntimeSummary?.errorText) {
    return workflowRuntimeSummary.errorText;
  }

  const failedNode = findFailedResponseNode(finalResponseData);
  return failedNode?.error || failedNode?.errorText;
};
