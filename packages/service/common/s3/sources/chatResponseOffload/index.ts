import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';
import { S3TtlPrefixKeySchema } from '@fastgpt/dal/db/repos/s3Ttl/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';
import { ApiHttpError, CHAT_RESPONSE_OFFLOAD_UNAVAILABLE_MESSAGE } from '../../../http/apiError';
import { getLogger, LogCategories } from '../../../logger';
import { raceWithAbortSignal } from '../../../system/abort';
import { S3PrivateBucket } from '../../buckets/private';
import { encodeS3ObjectKeySegment } from '../../keySanitizer';
import { readStreamToBuffer, removeS3TTL, scheduleS3Deletion } from '../../utils';

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);
const logger = getLogger(LogCategories.INFRA.S3);

const CHAT_RESPONSE_OFFLOAD_S3_PREFIX = 'chat-response-offload';
const CHAT_RESPONSE_OFFLOAD_TEMP_TTL_MS = 2 * 60 * 60 * 1000;
const CHAT_RESPONSE_OFFLOAD_MAX_DECOMPRESSED_BYTES = 64 * 1024 * 1024;
export const CHAT_RESPONSE_OFFLOAD_IO_TIMEOUT_MS = 10_000;

type ChatResponseOffloadKind = 'response' | 'subagent';
export type ChatResponseOffloadSourceScope = { sourceType: string; sourceId: string };
type OffloadKeyParams = ChatResponseOffloadSourceScope & {
  kind: ChatResponseOffloadKind;
  rowId: string;
  slot: string;
};

const createAbortError = (signal?: AbortSignal): Error => {
  if (signal?.reason instanceof Error) return signal.reason;
  const err = new Error('Chat response offload operation aborted');
  err.name = 'AbortError';
  return err;
};

const filterValidKeys = (keys: readonly string[]) => [
  ...new Set(keys.filter((k) => k.startsWith(`${CHAT_RESPONSE_OFFLOAD_S3_PREFIX}/`)))
];

const raceOrThrow = async <T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> => {
  const raced = await raceWithAbortSignal(promise, signal);
  if (raced.aborted) throw createAbortError(signal);
  return raced.value;
};

/** 不可复用来源前缀（严禁含可变 chatId，隔离于 chat/ 下载前缀之外）。 */
const buildChatResponseOffloadSourcePrefix = (s: ChatResponseOffloadSourceScope) =>
  `${CHAT_RESPONSE_OFFLOAD_S3_PREFIX}/${encodeS3ObjectKeySegment(s.sourceType)}/${encodeS3ObjectKeySegment(s.sourceId)}/`;

/** 构造单槽位外置对象键：`chat-response-offload/{sourceType}/{sourceId}/{kind}/{rowId}_{slot}.json.gz`。 */
export const buildChatResponseOffloadKey = (p: OffloadKeyParams) =>
  `${buildChatResponseOffloadSourcePrefix(p)}${p.kind}/${encodeS3ObjectKeySegment(p.rowId)}_${encodeS3ObjectKeySegment(p.slot)}.json.gz`;

/** 校验对象键归属当前来源、类型、行 ID 与槽位，防业务数据碰撞伪造指针解引用。 */
export const isValidChatResponseOffloadKey = (
  p: Omit<OffloadKeyParams, 'rowId'> & { key: string; rowId?: string }
) => {
  if (p.rowId) return p.key === buildChatResponseOffloadKey({ ...p, rowId: p.rowId });
  const prefix = `${buildChatResponseOffloadSourcePrefix(p)}${p.kind}/`;
  const suffix = `_${encodeS3ObjectKeySegment(p.slot)}.json.gz`;
  return (
    p.key.startsWith(prefix) &&
    p.key.endsWith(suffix) &&
    p.key.length > prefix.length + suffix.length
  );
};

// 模块级在途读去重：共享 Promise 仅绑定内部超时，不绑定请求私域 signal，避免 A 取消连坐 B。
const inFlightReads = new Map<string, Promise<unknown>>();

export class S3ChatResponseOffloadSource extends S3PrivateBucket {
  async uploadPayload(params: {
    key: string;
    payload: unknown;
    signal?: AbortSignal;
    ttlMs?: number;
  }) {
    const { key, payload, signal, ttlMs = CHAT_RESPONSE_OFFLOAD_TEMP_TTL_MS } = params;
    if (signal?.aborted) throw createAbortError(signal);
    const rawBuffer = Buffer.from(JSON.stringify(payload), 'utf-8');
    if (rawBuffer.byteLength > CHAT_RESPONSE_OFFLOAD_MAX_DECOMPRESSED_BYTES) {
      throw new Error(
        `Chat response offload payload exceeds max size (${rawBuffer.byteLength} > ${CHAT_RESPONSE_OFFLOAD_MAX_DECOMPRESSED_BYTES})`
      );
    }
    const compressed = await raceOrThrow(gzipAsync(rawBuffer), signal);
    if (compressed.byteLength > CHAT_RESPONSE_OFFLOAD_MAX_DECOMPRESSED_BYTES) {
      throw new Error(
        `Compressed chat response offload payload exceeds max size (${compressed.byteLength} > ${CHAT_RESPONSE_OFFLOAD_MAX_DECOMPRESSED_BYTES})`
      );
    }
    // 事务外先写 2h Write-Ahead TTL 再上传，确保回滚或进程中断后自动清理孤儿对象。
    await raceOrThrow(scheduleS3Deletion({ bucketName: 'private', key, delayMs: ttlMs }), signal);
    await raceOrThrow(
      this.client.uploadObject({
        key,
        body: compressed,
        contentType: 'application/gzip',
        ...(signal ? { abortSignal: signal } : {})
      }),
      signal
    );
    return { key, rawBytes: rawBuffer.byteLength, compressedBytes: compressed.byteLength };
  }

  /** 同事务移除临时 TTL 转正对象，强校验 deletedCount === validKeys.length。 */
  async confirmPersisted({ keys, tx }: { keys: readonly string[]; tx?: DbSession }) {
    const validKeys = filterValidKeys(keys);
    if (validKeys.length === 0) return 0;
    const deletedCount =
      (await removeS3TTL({ key: validKeys, bucketName: 'private', tx }))?.deletedCount ?? 0;
    if (deletedCount !== validKeys.length) {
      throw new Error(
        `Failed to confirm persisted offload TTL records (expected ${validKeys.length}, removed ${deletedCount})`
      );
    }
    return deletedCount;
  }

  async readPayload(params: {
    key: string;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<unknown> {
    const { key, signal, timeoutMs = CHAT_RESPONSE_OFFLOAD_IO_TIMEOUT_MS } = params;
    if (!key.startsWith(`${CHAT_RESPONSE_OFFLOAD_S3_PREFIX}/`)) {
      throw new ApiHttpError(503, CHAT_RESPONSE_OFFLOAD_UNAVAILABLE_MESSAGE);
    }
    if (signal?.aborted) throw createAbortError(signal);

    const dedupeKey = `${this.bucketName}:${key}`;
    let shared = inFlightReads.get(dedupeKey);
    if (!shared) {
      shared = (async (): Promise<unknown> => {
        const ioSignal = AbortSignal.timeout(timeoutMs);
        try {
          const stream = await raceOrThrow(
            this.getFileStream(key, { abortSignal: ioSignal }),
            ioSignal
          );
          if (!stream) throw new Error('S3 offload missing');
          const compressed = await readStreamToBuffer({
            stream,
            maxBytes: CHAT_RESPONSE_OFFLOAD_MAX_DECOMPRESSED_BYTES,
            signal: ioSignal
          });
          const decompressed = await raceOrThrow(
            gunzipAsync(compressed, {
              maxOutputLength: CHAT_RESPONSE_OFFLOAD_MAX_DECOMPRESSED_BYTES
            }),
            ioSignal
          );
          const parsed: unknown = JSON.parse(decompressed.toString('utf-8'));
          return parsed;
        } catch (error) {
          logger.warn('Failed to read offloaded chat payload from S3', { key, error });
          throw new ApiHttpError(503, CHAT_RESPONSE_OFFLOAD_UNAVAILABLE_MESSAGE);
        }
      })().finally(() => {
        if (inFlightReads.get(dedupeKey) === shared) inFlightReads.delete(dedupeKey);
      });
      inFlightReads.set(dedupeKey, shared);
    }
    return raceOrThrow(shared, signal);
  }

  async scheduleDeletionByKeys({ keys, tx }: { keys: readonly string[]; tx?: DbSession }) {
    const validKeys = filterValidKeys(keys);
    if (validKeys.length > 0) {
      await scheduleS3Deletion({ bucketName: 'private', keys: validKeys, delayMs: 0, tx });
    }
  }

  async scheduleDeletionByPrefix({
    sourceType,
    sourceId,
    tx
  }: ChatResponseOffloadSourceScope & { tx?: DbSession }) {
    const prefix = buildChatResponseOffloadSourcePrefix({ sourceType, sourceId });
    if (S3TtlPrefixKeySchema.safeParse(prefix).success) {
      await scheduleS3Deletion({ bucketName: 'private', prefix, delayMs: 0, tx });
    }
  }
}

let chatResponseOffloadSource: S3ChatResponseOffloadSource | undefined;
export const getS3ChatResponseOffloadSource = () =>
  (chatResponseOffloadSource ??= new S3ChatResponseOffloadSource());
export const resetS3ChatResponseOffloadSource = () => {
  chatResponseOffloadSource = undefined;
};
