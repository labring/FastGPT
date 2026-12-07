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
  StreamResumeUnavailableReasonEnum,
  SseResponseEventEnum
} from '@fastgpt/global/core/workflow/runtime/constants';
import { stripModerationRecordsFromNodeResponses } from '@fastgpt/global/core/chat/utils';

const logger = getLogger(LogCategories.MODULE.CHAT.RESUME);

/** 流式恢复统一采用固定策略，后台配置与环境变量均不能覆盖。 */
const streamResumePolicy = {
  ttlSeconds: 300,
  postCompleteTtlSeconds: 30,
  redisMaxmemoryRatio: 0.5,
  redisMemoryCheckIntervalMs: 5_000
} as const;

/** 生成中镜像定期续期，固定保留 300 秒。 */
export const getStreamResumeTtlSeconds = () => streamResumePolicy.ttlSeconds;

/** 流结束后固定保留 30 秒，供客户端完成恢复。 */
export const getStreamResumePostCompleteTtlSeconds = () =>
  streamResumePolicy.postCompleteTtlSeconds;

/** Redis 已用内存达到 maxmemory 的 50% 时，停止为新请求创建镜像。 */
export const getStreamResumeRedisMaxmemoryRatio = () => streamResumePolicy.redisMaxmemoryRatio;

/** Redis 内存检测结果固定缓存 5 秒，避免每个流请求都调用 INFO MEMORY。 */
const getStreamResumeRedisMemoryCheckIntervalMs = () =>
  streamResumePolicy.redisMemoryCheckIntervalMs;
/**
 * One active resume request keeps one dedicated blocking Redis connection alive for at most this
 * long before the XREAD call returns and the loop re-checks the HTTP socket state.
 */
export const STREAM_RESUME_BLOCK_MS = 30000;
export const STREAM_RESUME_TTL_TOUCH_INTERVAL_MS = 1000;
/** 按固定 TTL 确定保活周期；生成期间每 30 秒续期一次。 */
export const STREAM_RESUME_MIRROR_KEEPALIVE_INTERVAL_MS = 30_000;

let streamResumeCache: StreamResumeCache | undefined;

/** 惰性创建使用系统固定 TTL 策略的流恢复缓存。 */
const getStreamResumeCache = () => {
  if (!streamResumeCache) {
    streamResumeCache = new StreamResumeCache({
      logger,
      streamTtlSeconds: getStreamResumeTtlSeconds(),
      postCompleteTtlSeconds: getStreamResumePostCompleteTtlSeconds(),
      ttlTouchIntervalMs: STREAM_RESUME_TTL_TOUCH_INTERVAL_MS
    });
  }

  return streamResumeCache;
};

type ResumeRequestHeaderValue = string | string[] | undefined;
type RedisMemoryPressureCache = {
  checkedAt: number;
  blocked: boolean;
  usedMemory?: number;
  maxMemory?: number;
};

let redisMemoryPressureCache: RedisMemoryPressureCache | undefined;
let redisMemoryPressurePromise: Promise<boolean> | undefined;
let lastLoggedMemoryPressureState: boolean | undefined;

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

const getNormalizedHeaderValue = (value: string | string[] | undefined) => {
  if (Array.isArray(value)) {
    return value[0]?.trim().toLowerCase();
  }
  return value?.trim().toLowerCase();
};

export const isStreamResumeMirrorRequested = (headerValue?: ResumeRequestHeaderValue) => {
  const normalizedHeaderValue = getNormalizedHeaderValue(headerValue);
  if (!normalizedHeaderValue) return false;

  return resumeRequestEnabledValues.has(normalizedHeaderValue);
};

const logRedisMemoryPressureState = (cache: RedisMemoryPressureCache) => {
  if (lastLoggedMemoryPressureState === cache.blocked) return;

  const usageRatio =
    cache.maxMemory && cache.maxMemory > 0 && cache.usedMemory !== undefined
      ? Number((cache.usedMemory / cache.maxMemory).toFixed(4))
      : undefined;

  if (cache.blocked) {
    lastLoggedMemoryPressureState = true;
    logger.warn('Disabling new stream resume mirrors due to Redis memory pressure', {
      usedMemory: cache.usedMemory,
      maxMemory: cache.maxMemory,
      usageRatio,
      threshold: getStreamResumeRedisMaxmemoryRatio()
    });
    return;
  }

  if (lastLoggedMemoryPressureState === undefined) {
    lastLoggedMemoryPressureState = false;
    return;
  }

  lastLoggedMemoryPressureState = false;
  logger.info('Redis memory pressure recovered; stream resume mirror creation resumed', {
    usedMemory: cache.usedMemory,
    maxMemory: cache.maxMemory,
    usageRatio,
    threshold: getStreamResumeRedisMaxmemoryRatio()
  });
};

const isRedisMemoryPressureBlockingStreamResume = async () => {
  const now = Date.now();
  if (
    redisMemoryPressureCache &&
    now - redisMemoryPressureCache.checkedAt < getStreamResumeRedisMemoryCheckIntervalMs()
  ) {
    return redisMemoryPressureCache.blocked;
  }

  if (redisMemoryPressurePromise) {
    return redisMemoryPressurePromise;
  }

  redisMemoryPressurePromise = (async () => {
    try {
      const { usedMemory, maxMemory } = await getStreamResumeCache().getMemoryInfo();
      const blocked =
        typeof usedMemory === 'number' &&
        typeof maxMemory === 'number' &&
        maxMemory > 0 &&
        usedMemory / maxMemory >= getStreamResumeRedisMaxmemoryRatio();

      redisMemoryPressureCache = {
        checkedAt: now,
        blocked,
        usedMemory,
        maxMemory
      };
      logRedisMemoryPressureState(redisMemoryPressureCache);

      return blocked;
    } catch (error) {
      logger.warn('Failed to inspect Redis memory pressure for stream resume mirror', { error });

      if (redisMemoryPressureCache) {
        return redisMemoryPressureCache.blocked;
      }

      return false;
    } finally {
      redisMemoryPressurePromise = undefined;
    }
  })();

  return redisMemoryPressurePromise;
};

export const resetStreamResumeMirrorGuardForTest = () => {
  redisMemoryPressureCache = undefined;
  redisMemoryPressurePromise = undefined;
  lastLoggedMemoryPressureState = undefined;
};

const isResponseClosed = (res: NodeHttpResponse) =>
  !!(res.closed || res.writableEnded || res.destroyed);

export const getStreamResumeUnavailableState = async (params: StreamResumeRedisKeysParams) => {
  return getStreamResumeCache().getUnavailable(params);
};

export const getStreamResumeActiveState = async (params: StreamResumeRedisKeysParams) => {
  return getStreamResumeCache().getActive(params);
};

const chunkToString = (chunk: string | Buffer | Uint8Array, encoding?: BufferEncoding) => {
  if (typeof chunk === 'string') return chunk;
  if (Buffer.isBuffer(chunk)) return chunk.toString(encoding || 'utf8');
  return Buffer.from(chunk).toString(encoding || 'utf8');
};

export const mirrorChatStream = ({
  ownerToken,
  ...params
}: StreamResumeRedisKeysParams & { ownerToken?: string }) => {
  const mirror = getStreamResumeCache().createMirror(params, { ownerToken });

  return {
    ...getStreamResumeRedisKeys(params),
    ready: mirror.ready,
    enqueueRaw: (chunk: string | Buffer | Uint8Array, encoding?: BufferEncoding) =>
      mirror.enqueueRaw(chunkToString(chunk, encoding)),
    touch: mirror.touch,
    flush: mirror.flush,
    shrinkTTLAfterComplete: mirror.shrinkTTLAfterComplete
  };
};

/**
 * Resume mirror 的 TTL 由执行体保活，不能依赖客户端 SSE 连接。
 * 客户端断开后仍持续续期，直到 workflow/auxiliary generation 收尾。
 */
export const startStreamResumeMirrorKeepAlive = (
  mirror: { touch?: () => Promise<void> } | undefined
) => {
  const touch = mirror?.touch;
  if (!touch) return () => undefined;

  // 固定每 30 秒续期，覆盖客户端断开后仍在生成的场景。
  const timer = setInterval(() => {
    void touch().catch((error) => {
      logger.warn('Stream resume mirror keepalive failed', { error });
    });
  }, STREAM_RESUME_MIRROR_KEEPALIVE_INTERVAL_MS);
  timer.unref?.();

  return () => clearInterval(timer);
};

export const getStreamResumeMirror = async ({
  resumeRequestHeaderValue,
  generationToken,
  ...params
}: StreamResumeRedisKeysParams & {
  resumeRequestHeaderValue?: ResumeRequestHeaderValue;
  generationToken?: string;
}) => {
  if (!isStreamResumeMirrorRequested(resumeRequestHeaderValue)) return;

  if (await isRedisMemoryPressureBlockingStreamResume()) {
    await getStreamResumeCache()
      .setUnavailable(params, {
        reason: StreamResumeUnavailableReasonEnum.memoryPressure,
        ...(generationToken ? { token: generationToken } : {})
      })
      .catch((error) => {
        logger.warn('Failed to persist stream resume unavailable state', { params, error });
      });
    return;
  }

  const mirror = mirrorChatStream({
    ...params,
    ownerToken: generationToken
  });
  // 等待本轮镜像初始化与 owner token 落盘后再进入执行；初始化失败时不再绑定镜像，读侧按租约 token 隔离旧缓存。
  if (!(await mirror.ready)) return;
  return mirror;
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

  // 按 SSE 帧精确解析 event 名和完整 data 值，既能识别原始 `event: error` / `data: [DONE]` 帧，
  // 又避免把回答正文里引用的字面量 `data: [DONE]` 误判成终止帧。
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
    const payload = canReadModerationRecords ? fields.raw : filterRawNodeResponse(fields.raw);
    res.write(payload);
    return;
  }

  let chunk = '';
  if (fields.event) {
    chunk += `event: ${fields.event}\n`;
  }
  const data =
    !canReadModerationRecords &&
    fields.event === SseResponseEventEnum.flowNodeResponse &&
    fields.data
      ? filterFieldNodeResponse(fields.data)
      : (fields.data ?? '');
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
 * Replay the mirrored stream from the beginning for this HTTP connection only.
 * Does not read or write the shared Redis cursor key so multiple tabs / refresh-during-resume
 * each receive the full buffered stream, then pass `cursor` to `_resume` for live tail.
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
          // Redis Stream 无终止事件时也要检查生成租约，避免进程退出或换轮后恢复连接永久等待。
          // 读取异常也按空闲结束本次恢复；Redis 恢复且原 lease 有效时，后续发送冲突可触发客户端重新恢复。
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
