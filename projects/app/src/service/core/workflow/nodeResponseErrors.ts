import type { ChatHistoryItemResType } from '@fastgpt/global/core/chat/type';
import { childrenResponseFields } from '@fastgpt/global/core/chat/utils/mergeNode';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { translateApiMessage } from '@fastgpt/service/common/i18n/request';
import type { NodeHttpResponse } from '@fastgpt/service/types/http';

/** 仅翻译 HTTP 返回的节点错误，保留历史记录和 Worker 中的原始 key。 */
export const translateNodeErrors = (
  nodes: ChatHistoryItemResType[],
  res?: NodeHttpResponse
): ChatHistoryItemResType[] =>
  nodes.map((node) => {
    const result = { ...node };
    if (typeof node.errorText === 'string') {
      result.errorText = translateApiMessage(node.errorText, res);
    }
    for (const field of childrenResponseFields) {
      const children = node[field];
      if (Array.isArray(children)) result[field] = translateNodeErrors(children, res);
    }
    return result;
  });

/** Worker 发送单个扁平节点的 JSON，其他事件和非 JSON 数据保持原样。 */
export const translateNodeEvent = (
  { event, data }: { event?: string; data: string },
  res: NodeHttpResponse
) => {
  if (event !== SseResponseEventEnum.flowNodeResponse || !data.includes('"errorText"')) return data;
  try {
    const node: unknown = JSON.parse(data);
    if (
      node &&
      typeof node === 'object' &&
      'errorText' in node &&
      typeof node.errorText === 'string'
    ) {
      const errorText = translateApiMessage(node.errorText, res);
      if (errorText !== node.errorText) return JSON.stringify({ ...node, errorText });
    }
  } catch {
    // 解析失败时维持原有透传行为。
  }
  return data;
};
