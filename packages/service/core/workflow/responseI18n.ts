import { childrenResponseFields } from '@fastgpt/global/core/chat/utils/mergeNode';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { translateApiMessage } from '../../common/i18n/request';
import type { NodeHttpResponse } from '../../types/http';

/**
 * 只翻译错误字段里的完整 i18n key，普通文案原样返回；DB 中仍保留语言无关的原始 key。
 * error 字段可能是字符串或包含 `system_error_text` 的对象，统一递归翻译字符串值。
 */
const translateErrorValue = (value: unknown, res?: NodeHttpResponse): unknown => {
  if (typeof value === 'string') return translateApiMessage(value, res);
  if (Array.isArray(value)) return value.map((item) => translateErrorValue(item, res));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, translateErrorValue(item, res)])
    );
  }
  return value;
};

/** 递归翻译节点响应树中的 errorText / error，HTTP 输出前调用，避免泄露裸 i18n key。 */
export const translateWorkflowNodeResponse = <T>(response: T, res?: NodeHttpResponse): T => {
  if (!response || typeof response !== 'object' || Array.isArray(response)) return response;

  const source = response as Record<string, unknown>;
  const next: Record<string, unknown> = { ...source };
  if (typeof source.errorText === 'string') {
    next.errorText = translateApiMessage(source.errorText, res);
  } else if (source.errorText && typeof source.errorText === 'object') {
    const errorText = source.errorText as Record<string, unknown>;
    if (typeof errorText.errorText === 'string') {
      next.errorText = {
        ...errorText,
        errorText: translateApiMessage(errorText.errorText, res)
      };
    }
  }
  if (source.error !== undefined) {
    next.error = translateErrorValue(source.error, res);
  }
  for (const field of childrenResponseFields) {
    const children = source[field];
    if (Array.isArray(children)) {
      next[field] = children.map((child) => translateWorkflowNodeResponse(child, res));
    }
  }
  return next as T;
};

export const translateWorkflowNodeResponses = <T>(
  responses: readonly T[],
  res?: NodeHttpResponse
): T[] => responses.map((response) => translateWorkflowNodeResponse(response, res));

/** 翻译 SSE 节点详情帧中的错误字段；非节点帧、非法 JSON 和未知 key 保持原样。 */
export const translateWorkflowSseData = ({
  event,
  data,
  res
}: {
  event?: string;
  data: string;
  res?: NodeHttpResponse;
}): string => {
  if (
    !data ||
    (event !== SseResponseEventEnum.flowNodeResponse &&
      event !== SseResponseEventEnum.flowResponses)
  ) {
    return data;
  }

  try {
    const parsed: unknown = JSON.parse(data);
    if (event === SseResponseEventEnum.flowNodeResponse) {
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return data;
      return JSON.stringify(translateWorkflowNodeResponse(parsed, res));
    }
    if (!Array.isArray(parsed)) return data;
    return JSON.stringify(translateWorkflowNodeResponses(parsed, res));
  } catch {
    return data;
  }
};

/** 兼容旧镜像流中整段原始 SSE 文本的节点详情翻译。 */
export const translateWorkflowSseRaw = ({
  raw,
  res
}: {
  raw: string;
  res?: NodeHttpResponse;
}): string => {
  if (
    !raw.includes(SseResponseEventEnum.flowNodeResponse) &&
    !raw.includes(SseResponseEventEnum.flowResponses)
  ) {
    return raw;
  }
  return raw.replace(
    /(event:\s*([^\r\n]+)\r?\ndata:\s*)([^\r\n]*)/g,
    (match, prefix: string, event: string, data: string) => {
      const nextData = translateWorkflowSseData({ event: event.trim(), data, res });
      return nextData === data ? match : `${prefix}${nextData}`;
    }
  );
};
