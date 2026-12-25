import { ChatGenerateStatusEnum } from '@fastgpt/global/core/chat/constants';
import { getChatGenerationLeaseState } from './generationLease';
import { getLogger, LogCategories } from '../../common/logger';
import {
  StreamResumeCache,
  type StreamResumeParams,
  type StreamResumeUnavailableState as DalStreamResumeUnavailableState
} from '@fastgpt/dal/redis/lease/chat/streamResume';
import type { NodeHttpResponse } from '../../types/http';
import type { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  type StreamResumeUnavailableReasonEnum,
  SseResponseEventEnum
} from '@fastgpt/global/core/workflow/runtime/constants';
import { stripModerationRecordsFromNodeResponses } from '@fastgpt/global/core/chat/utils';
import { translateWorkflowSseData, translateWorkflowSseRaw } from '../workflow/responseI18n';

const logger = getLogger(LogCategories.MODULE.CHAT.RESUME);

/**
 * 滚动升级过渡期只读兼容策略（旧版无 `runId` 租约仍可走旧 Stream 追平与恢复；
 * 新版全部通过 Worker `WorkflowStreamWriter` + `WorkflowStreamMux` 传输，已清除旧镜像双写）。
 */
const streamResumePolicy = {
  ttlSeconds: 300,
  postCompleteTtlSeconds: 30
} as const;

/** 旧版镜像默认 TTL（秒），同时作为 `/api/core/chat/resume` 轮询上限参考。 */
export const getStreamResumeTtlSeconds = () => streamResumePolicy.ttlSeconds;

/**
 * One active legacy resume request keeps one dedicated blocking Redis connection alive for at most
 * this long before the XREAD call returns and the loop re-checks the HTTP socket state.
 */
export const STREAM_RESUME_BLOCK_MS = 30000;
export const STREAM_RESUME_TTL_TOUCH_INTERVAL_MS = 1000;

let streamResumeCache: StreamResumeCache | undefined;

const getStreamResumeCache = () => {
  if (!streamResumeCache) {
    streamResumeCache = new StreamResumeCache({
      logger,
      streamTtlSeconds: streamResumePolicy.ttlSeconds,
      postCompleteTtlSeconds: streamResumePolicy.postCompleteTtlSeconds,
      ttlTouchIntervalMs: STREAM_RESUME_TTL_TOUCH_INTERVAL_MS
    });
  }

  return streamResumeCache;
};

export type StreamResumeRedisKeysParams = StreamResumeParams & {
  sourceType: ChatSourceTypeEnum;
};

export const getStreamResumeRedisKeys = ({
  teamId,
  sourceType,
  sourceId,
  chatId
}: StreamResumeRedisKeysParams) =>
  getStreamResumeCache().getKeys({ teamId, sourceType, sourceId, chatId });

export type StreamResumeUnavailableState = DalStreamResumeUnavailableState & {
  reason: `${StreamResumeUnavailableReasonEnum}`;
};

const resumeRequestEnabledValues = new Set(['1', 'true', 'yes', 'on']);

/** 判断客户端请求头是否显式请求开启流式断线续传（对齐 `x-fastgpt-stream-resume` 历史真值集合）。 */
export const isStreamResumeMirrorRequested = (headerValue?: string | string[]): boolean => {
  const normalized = (Array.isArray(headerValue) ? headerValue[0] : headerValue)
    ?.trim()
    .toLowerCase();
  return Boolean(normalized && resumeRequestEnabledValues.has(normalized));
};

const isResponseClosed = (res: NodeHttpResponse) =>
  !!(res.closed || res.writableEnded || res.destroyed);

export const getStreamResumeUnavailableState = async (params: StreamResumeRedisKeysParams) => {
  return getStreamResumeCache().getUnavailable(params);
};

export const setStreamResumeUnavailableState = async (
  params: StreamResumeRedisKeysParams,
  state: StreamResumeUnavailableState
) => {
  return getStreamResumeCache().setUnavailable(params, state);
};

export const clearStreamResumeUnavailableState = async (params: StreamResumeRedisKeysParams) => {
  return getStreamResumeCache().clearUnavailable(params);
};

export const getStreamResumeActiveState = async (params: StreamResumeRedisKeysParams) => {
  return getStreamResumeCache().getActive(params);
};

type RedisStreamFields = Record<string, string>;

const parseSseFrame = (frame: string): { event?: string; data?: string } => {
  let event: string | undefined;
  const dataLines: string[] = [];

  for (const rawLine of frame.split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith(':')) continue;

    const colonIndex = rawLine.indexOf(':');
    const fieldName = colonIndex === -1 ? rawLine : rawLine.slice(0, colonIndex);
    const rawValue = colonIndex === -1 ? '' : rawLine.slice(colonIndex + 1);
    const value = rawValue.startsWith(' ') ? rawValue.slice(1) : rawValue;

    if (fieldName === 'event') {
      event = value;
    } else if (fieldName === 'data') {
      dataLines.push(value);
    }
  }

  return {
    event,
    data: dataLines.length > 0 ? dataLines.join('\n') : undefined
  };
};

const isTerminalSseEvent = ({ event, data }: { event?: string; data?: string }) =>
  event === 'done' || event === SseResponseEventEnum.error || data === '[DONE]';

const isTerminalRedisStreamFields = (fields: RedisStreamFields) => {
  if (isTerminalSseEvent({ event: fields.event, data: fields.data })) {
    return true;
  }
  if (!fields.raw) {
    return false;
  }

  return fields.raw
    .split(/\r?\n\r?\n/)
    .some((frame) => frame.trim() && isTerminalSseEvent(parseSseFrame(frame)));
};

const filterRawNodeResponse = (raw: string): string => {
  if (!raw.includes('flowNodeResponse')) return raw;
  try {
    const eventMatch = raw.match(/^event:\s*flowNodeResponse\r?\n/m);
    if (!eventMatch) return raw;
    const dataMatch = raw.match(/\ndata:\s*(.+?)(?:\r?\n\r?\n|$)/s);
    if (dataMatch && dataMatch[1]) {
      const data = JSON.parse(dataMatch[1]);
      const stripped = stripModerationRecordsFromNodeResponses([data])[0];
      return `event: flowNodeResponse\ndata: ${JSON.stringify(stripped)}\n\n`;
    }
  } catch {
    // If parse fails, return raw
  }
  return raw;
};

const filterFieldNodeResponse = (dataStr: string): string => {
  try {
    const data = JSON.parse(dataStr);
    const stripped = stripModerationRecordsFromNodeResponses([data])[0];
    return JSON.stringify(stripped);
  } catch {
    return dataStr;
  }
};

const writeRedisStreamFields = ({
  res,
  fields,
  canReadModerationRecords = true
}: {
  res: NodeHttpResponse;
  fields: RedisStreamFields;
  canReadModerationRecords?: boolean;
}) => {
  if (isResponseClosed(res)) return;

  if (fields.raw !== undefined) {
    const translatedRaw = translateWorkflowSseRaw({ raw: fields.raw, res });
    const payload = canReadModerationRecords ? translatedRaw : filterRawNodeResponse(translatedRaw);
    res.write(payload);
    return;
  }

  let chunk = '';
  if (fields.event) {
    chunk += `event: ${fields.event}\n`;
  }
  const rawData =
    !canReadModerationRecords &&
    fields.event === SseResponseEventEnum.flowNodeResponse &&
    fields.data
      ? filterFieldNodeResponse(fields.data)
      : (fields.data ?? '');
  const data = translateWorkflowSseData({
    event: fields.event,
    data: rawData,
    res
  });
  chunk += `data: ${data}\n\n`;
  res.write(chunk);
};

type ResumeBaseParams = StreamResumeRedisKeysParams & {
  res: NodeHttpResponse;
  canReadModerationRecords?: boolean;
};

export type StreamResumeReadResult = {
  cursor: string;
  roundChanged: boolean;
  reachedTerminalEvent: boolean;
};

const replayStreamItems = ({
  res,
  items,
  cursor,
  expectedLeaseToken,
  canReadModerationRecords
}: {
  res: NodeHttpResponse;
  items: { id: string; fields: Record<string, string> }[];
  cursor: string;
  expectedLeaseToken?: string;
  canReadModerationRecords?: boolean;
}): StreamResumeReadResult & { done: boolean } => {
  let lastStreamId = cursor;
  for (const { id: streamId, fields } of items) {
    if (expectedLeaseToken && fields.token !== expectedLeaseToken) {
      return { cursor: lastStreamId, roundChanged: true, reachedTerminalEvent: false, done: true };
    }

    lastStreamId = streamId;
    writeRedisStreamFields({ res, fields, canReadModerationRecords });

    if (isTerminalRedisStreamFields(fields)) {
      return { cursor: lastStreamId, roundChanged: false, reachedTerminalEvent: true, done: true };
    }

    if (isResponseClosed(res)) {
      return { cursor: lastStreamId, roundChanged: false, reachedTerminalEvent: false, done: true };
    }
  }
  return { cursor: lastStreamId, roundChanged: false, reachedTerminalEvent: false, done: false };
};

/**
 * 过渡期只读回放旧版镜像流历史帧（仅当滚动升级窗口内遇到不含 `runId` 的旧租约时由 `/api/core/chat/resume` 调用）。
 */
export const catchUpAllHistoryItems = async ({
  res,
  maxReplayLength = 50,
  expectedLeaseToken,
  ...params
}: ResumeBaseParams & {
  maxReplayLength?: number;
  expectedLeaseToken?: string;
}): Promise<StreamResumeReadResult> => {
  let lastStreamId = '';

  while (!isResponseClosed(res)) {
    const rangeStart = lastStreamId ? `(${lastStreamId}` : '-';

    const historyItems = await getStreamResumeCache().range({
      params,
      start: rangeStart,
      end: '+',
      count: maxReplayLength
    });

    if (historyItems.length === 0) {
      return { cursor: lastStreamId, roundChanged: false, reachedTerminalEvent: false };
    }

    const batch = replayStreamItems({
      res,
      items: historyItems,
      cursor: lastStreamId,
      expectedLeaseToken,
      canReadModerationRecords: params.canReadModerationRecords
    });
    lastStreamId = batch.cursor;

    if (batch.done || historyItems.length < maxReplayLength) {
      return {
        cursor: lastStreamId,
        roundChanged: batch.roundChanged,
        reachedTerminalEvent: batch.reachedTerminalEvent
      };
    }

    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return { cursor: lastStreamId, roundChanged: false, reachedTerminalEvent: false };
};

/** 过渡期只读追读旧版镜像流增量帧（供滚动升级旧格式 lease 兼容使用）。 */
export const _resume = async ({
  res,
  cursor: initialCursor,
  expectedLeaseToken,
  ...params
}: ResumeBaseParams & {
  cursor?: string;
  expectedLeaseToken?: string;
}): Promise<StreamResumeReadResult> => {
  let cursor = initialCursor ?? '';

  if (cursor) {
    const currentItems = await getStreamResumeCache().range({
      params,
      start: cursor,
      end: cursor,
      count: 1
    });

    if (currentItems.length > 0) {
      const currentFields = currentItems[0].fields;
      if (expectedLeaseToken && currentFields.token !== expectedLeaseToken) {
        return { cursor, roundChanged: true, reachedTerminalEvent: false };
      }
      if (isTerminalRedisStreamFields(currentFields)) {
        return { cursor, roundChanged: false, reachedTerminalEvent: true };
      }
    }
  }

  return getStreamResumeCache().withBlockingReader({
    params,
    blockMs: STREAM_RESUME_BLOCK_MS,
    count: 1,
    callback: async (blockingReader) => {
      while (!isResponseClosed(res)) {
        const streamId = cursor || '$';
        const streamItems = await blockingReader.read(streamId);

        if (streamItems.length === 0) {
          const leaseState = await getChatGenerationLeaseState({
            sourceType: params.sourceType,
            sourceId: params.sourceId,
            chatId: params.chatId
          });
          if (leaseState.status !== ChatGenerateStatusEnum.generating) {
            return { cursor, roundChanged: false, reachedTerminalEvent: false };
          }
          if (expectedLeaseToken && leaseState.token !== expectedLeaseToken) {
            return { cursor, roundChanged: true, reachedTerminalEvent: false };
          }
          continue;
        }

        const batch = replayStreamItems({
          res,
          items: streamItems,
          cursor,
          expectedLeaseToken,
          canReadModerationRecords: params.canReadModerationRecords
        });
        cursor = batch.cursor;
        if (batch.done) {
          return {
            cursor,
            roundChanged: batch.roundChanged,
            reachedTerminalEvent: batch.reachedTerminalEvent
          };
        }
      }

      return { cursor, roundChanged: false, reachedTerminalEvent: false };
    }
  });
};
