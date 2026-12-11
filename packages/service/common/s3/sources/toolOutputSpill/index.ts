import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';
import z from 'zod';
import { injectRepo } from '@fastgpt/dal/db/container';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import {
  S3_TTL_BATCH_KEYS_CHUNK_SIZE,
  S3TtlPrefixKeySchema
} from '@fastgpt/dal/db/repos/s3Ttl/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';
import { isSkipSaveChatId } from '@fastgpt/global/core/chat/constants';
import { S3PrivateBucket } from '../../buckets/private';
import { encodeS3ObjectKeySegment } from '../../keySanitizer';
import { readStreamToBuffer, scheduleS3Deletion } from '../../utils';
import { isFileNotFoundError } from '../../utils/assert';
import { getLogger, LogCategories } from '../../../logger';
import {
  AgentToolOutputSpillFormatSchema,
  TOOL_OUTPUT_SPILL_ID_PATTERN,
  TOOL_OUTPUT_SPILL_MAX_BYTES,
  TOOL_OUTPUT_SPILL_MAX_COUNT_PER_RUN,
  TOOL_OUTPUT_SPILL_MAX_TOTAL_BYTES_PER_RUN,
  createDeterministicToolOutputSpillId,
  createInMemoryToolOutputSpillStore,
  createToolOutputSpillRunScope,
  getToolOutputSpillTtlMs,
  type AgentToolOutputSpillFormat,
  type AgentToolOutputSpillMetadata,
  type AgentToolOutputSpillReadResult,
  type AgentToolOutputSpillSaveResult,
  type AgentToolOutputSpillStore
} from '../../../../core/ai/llm/agentLoop/domain/systemTool/toolOutput/store';

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);
const logger = getLogger(LogCategories.INFRA.S3);

/**
 * 独立顶层前缀，严禁归入 `chat/`，避免命中用户侧聊天文件下载鉴权链路导致内部工具报文越权暴露。
 */
export const TOOL_OUTPUT_SPILL_S3_PREFIX = 'tool-spill';

// 预留 JSON 信封元数据空间；序列化后读写共用同一硬上限，避免高转义结构化 JSON 写入后冷读触发 ERR_BUFFER_TOO_LARGE。
const ENVELOPE_OVERHEAD_BYTES = 256 * 1024;

export const getToolOutputSpillMaxEnvelopeBytes = (maxBytes = TOOL_OUTPUT_SPILL_MAX_BYTES) =>
  maxBytes * 2 + ENVELOPE_OVERHEAD_BYTES;

class ToolOutputSpillSizeLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolOutputSpillSizeLimitError';
  }
}

const createAbortError = (signal?: AbortSignal) => {
  if (signal?.reason instanceof Error) return signal.reason;
  const error = new Error('Tool output spill operation aborted.');
  error.name = 'AbortError';
  return error;
};

const isAbortError = (error: unknown, signal?: AbortSignal) =>
  Boolean(signal?.aborted) || (error instanceof Error && error.name === 'AbortError');

const ToolOutputSpillEnvelopeSchema = z.object({
  v: z.literal(1),
  meta: z.object({
    teamId: z.string().min(1),
    sourceType: z.string().min(1),
    sourceId: z.string().min(1),
    chatId: z.string().min(1),
    spillId: z.string().regex(TOOL_OUTPUT_SPILL_ID_PATTERN),
    toolName: z.string().min(1),
    callId: z.string().min(1),
    format: AgentToolOutputSpillFormatSchema,
    byteLength: z.number().int().nonnegative(),
    charLength: z.number().int().nonnegative(),
    createdAt: z.number().int().nonnegative(),
    expiresAt: z.number().int().nonnegative(),
    internalOnly: z.boolean().optional(),
    hideInUI: z.boolean().optional()
  }),
  content: z.string()
});

export type ToolOutputSpillScope = {
  teamId: string;
  sourceType: string;
  sourceId: string;
  chatId: string;
};

/** 仅允许对不可复用的整源标识（如 ObjectId 型的 appId / skillId）使用前缀删除，禁止对可复用 chatId 使用前缀删除。 */
export type ToolOutputSpillSourcePrefixScope = {
  sourceType: string;
  sourceId: string;
};

export const buildToolOutputSpillPrefix = ({
  sourceType,
  sourceId,
  chatId
}: ToolOutputSpillSourcePrefixScope & { chatId?: string }): string => {
  const segments = [TOOL_OUTPUT_SPILL_S3_PREFIX, sourceType, sourceId, chatId]
    .filter((segment): segment is string => typeof segment === 'string' && segment.length > 0)
    .map(encodeS3ObjectKeySegment);
  return `${segments.join('/')}/`;
};

export const buildToolOutputSpillS3Key = ({
  sourceType,
  sourceId,
  chatId,
  spillId
}: {
  sourceType: string;
  sourceId: string;
  chatId: string;
  spillId: string;
}): string => `${buildToolOutputSpillPrefix({ sourceType, sourceId, chatId })}${spillId}.json.gz`;

/**
 * 工具原始输出快照的私有对象存储源。
 *
 * 采用 gzip JSON 信封（元数据与正文合为一包），一次 GET 拿齐且不依赖多厂商自定义 HTTP Header 编码；
 * 先以幂等 `extendExpirationUpsert` 写入 `s3_ttls` 再上传对象，并在删会话/删应用时按独立前缀联动清理。
 */
export class S3ToolOutputSpillSource extends S3PrivateBucket {
  constructor() {
    super();
  }

  async saveSpill({
    teamId,
    sourceType,
    sourceId,
    chatId,
    spillId,
    toolName,
    callId,
    format,
    content,
    internalOnly,
    hideInUI,
    ttlMs = getToolOutputSpillTtlMs(),
    maxBytes = TOOL_OUTPUT_SPILL_MAX_BYTES,
    signal,
    now = Date.now
  }: ToolOutputSpillScope & {
    spillId: string;
    toolName: string;
    callId: string;
    format: AgentToolOutputSpillFormat;
    content: string;
    internalOnly?: boolean;
    hideInUI?: boolean;
    ttlMs?: number;
    maxBytes?: number;
    signal?: AbortSignal;
    now?: () => number;
  }): Promise<AgentToolOutputSpillMetadata> {
    if (signal?.aborted) {
      throw createAbortError(signal);
    }

    if (!TOOL_OUTPUT_SPILL_ID_PATTERN.test(spillId)) {
      throw new Error(`Invalid spillId: ${spillId}`);
    }

    const byteLength = Buffer.byteLength(content, 'utf-8');
    if (byteLength > maxBytes) {
      throw new ToolOutputSpillSizeLimitError(
        `Tool output size (${byteLength} bytes) exceeds snapshot limit (${maxBytes} bytes).`
      );
    }

    const currentTime = now();
    const expiresAt = currentTime + ttlMs;
    const key = buildToolOutputSpillS3Key({ sourceType, sourceId, chatId, spillId });

    const envelope = {
      v: 1 as const,
      meta: {
        teamId,
        sourceType,
        sourceId,
        chatId,
        spillId,
        toolName,
        callId,
        format,
        byteLength,
        charLength: content.length,
        createdAt: currentTime,
        expiresAt,
        ...(internalOnly ? { internalOnly: true } : {}),
        ...(hideInUI ? { hideInUI: true } : {})
      },
      content
    };
    const envelopeBuffer = Buffer.from(JSON.stringify(envelope), 'utf-8');
    const maxEnvelopeBytes = getToolOutputSpillMaxEnvelopeBytes(maxBytes);
    if (envelopeBuffer.byteLength > maxEnvelopeBytes) {
      throw new ToolOutputSpillSizeLimitError(
        `Serialized tool output envelope (${envelopeBuffer.byteLength} bytes) exceeds snapshot limit (${maxEnvelopeBytes} bytes).`
      );
    }

    if (signal?.aborted) {
      throw createAbortError(signal);
    }
    const compressed = await gzipAsync(envelopeBuffer);
    if (signal?.aborted) {
      throw createAbortError(signal);
    }

    // 先以 $max 幂等续期写入 Outbox TTL 再上传对象，避免重复 create 插入多条旧 TTL 提前误删，
    // 且上传被取消或进程中断时不留孤儿对象。
    await injectRepo(S3TtlRepoToken).extendExpirationUpsert({
      minioKey: key,
      bucketName: this.bucketName,
      expiredTime: new Date(expiresAt)
    });

    if (signal?.aborted) {
      throw createAbortError(signal);
    }

    await this.client.uploadObject({
      key,
      body: compressed,
      contentType: 'application/gzip',
      ...(signal ? { abortSignal: signal } : {})
    });

    return {
      spillId,
      toolName,
      callId,
      format,
      byteLength,
      charLength: content.length,
      createdAt: currentTime,
      expiresAt,
      ...(internalOnly ? { internalOnly: true } : {}),
      ...(hideInUI ? { hideInUI: true } : {})
    };
  }

  async readSpill({
    teamId,
    sourceType,
    sourceId,
    chatId,
    spillId,
    maxBytes = TOOL_OUTPUT_SPILL_MAX_BYTES,
    signal
  }: ToolOutputSpillScope & {
    spillId: string;
    maxBytes?: number;
    signal?: AbortSignal;
  }): Promise<AgentToolOutputSpillReadResult> {
    if (!TOOL_OUTPUT_SPILL_ID_PATTERN.test(spillId)) {
      return {
        ok: false,
        reason: 'not_found_or_expired',
        message: `Snapshot "${spillId}" is invalid, expired, or not accessible in this session.`
      };
    }

    const key = buildToolOutputSpillS3Key({ sourceType, sourceId, chatId, spillId });
    try {
      const stream = await this.getFileStream(key, { abortSignal: signal });
      if (!stream) {
        return {
          ok: false,
          reason: 'not_found_or_expired',
          message: `Snapshot "${spillId}" has expired or is not accessible in this session.`
        };
      }

      const maxEnvelopeBytes = getToolOutputSpillMaxEnvelopeBytes(maxBytes);
      const compressedBuffer = await readStreamToBuffer({
        stream,
        maxBytes: maxEnvelopeBytes,
        signal,
        exceededMessage: `Snapshot "${spillId}" exceeds maximum readable size.`
      });
      const rawBuffer = await gunzipAsync(compressedBuffer, {
        maxOutputLength: maxEnvelopeBytes
      });
      const parsedJson = JSON.parse(rawBuffer.toString('utf-8'));
      const parsed = ToolOutputSpillEnvelopeSchema.safeParse(parsedJson);
      if (!parsed.success) {
        logger.warn('Corrupted tool output spill envelope', {
          key,
          issues: parsed.error.issues
        });
        return {
          ok: false,
          reason: 'read_failed',
          message: `Snapshot "${spillId}" is corrupted and cannot be read.`
        };
      }

      const { meta, content } = parsed.data;
      // 服务端强校验归属，防止跨租户或跨会话伪造；TTL 仅驱动 s3_ttls 后台清理，
      // 只要底层 S3 对象尚未被回收就直接返回原文，避免在异步清理窗口内人为拦截导致模型重调上游工具。
      if (
        meta.teamId !== teamId ||
        meta.sourceType !== sourceType ||
        meta.sourceId !== sourceId ||
        meta.chatId !== chatId ||
        meta.spillId !== spillId
      ) {
        return {
          ok: false,
          reason: 'not_found_or_expired',
          message: `Snapshot "${spillId}" has expired or is not accessible in this session.`
        };
      }

      return {
        ok: true,
        content,
        metadata: {
          spillId: meta.spillId,
          toolName: meta.toolName,
          callId: meta.callId,
          format: meta.format,
          byteLength: meta.byteLength,
          charLength: meta.charLength,
          createdAt: meta.createdAt,
          expiresAt: meta.expiresAt,
          ...(meta.internalOnly ? { internalOnly: true } : {}),
          ...(meta.hideInUI ? { hideInUI: true } : {})
        }
      };
    } catch (error) {
      // 多厂商 S3 适配器在对象缺失（过期回收、会话已删或跨会话构造）时抛 NoSuchKey/404，按未命中归类而非存储故障。
      if (isFileNotFoundError(error)) {
        return {
          ok: false,
          reason: 'not_found_or_expired',
          message: `Snapshot "${spillId}" has expired or is not accessible in this session.`
        };
      }
      logger.warn('Failed to read tool output spill from S3', {
        key,
        error
      });
      return {
        ok: false,
        reason: 'read_failed',
        message: `Failed to read snapshot "${spillId}" from storage.`
      };
    }
  }

  /**
   * 在当前事务内登记整源（不可复用 ObjectId `sourceId`）工具快照前缀的立即删除 Outbox。
   */
  async scheduleDeletionByPrefix({
    sourceType,
    sourceId,
    tx
  }: ToolOutputSpillSourcePrefixScope & { tx?: DbSession }): Promise<void> {
    const prefix = buildToolOutputSpillPrefix({ sourceType, sourceId });
    if (!S3TtlPrefixKeySchema.safeParse(prefix).success) return;

    await scheduleS3Deletion({
      bucketName: 'private',
      prefix,
      delayMs: 0,
      tx
    });
  }

  /**
   * 在当前事务内按确切对象 key 登记单会话工具快照的立即删除 Outbox。
   * 单会话清理绝不使用可复用 `chatId` 前缀，防止延迟执行的旧删除任务误删微信等固定 `chatId` 重建后的新快照。
   */
  async scheduleDeletionByKeys({
    keys,
    tx
  }: {
    keys: readonly string[];
    tx?: DbSession;
  }): Promise<void> {
    const validKeys = [
      ...new Set(
        keys.filter(
          (key) => typeof key === 'string' && key.startsWith(`${TOOL_OUTPUT_SPILL_S3_PREFIX}/`)
        )
      )
    ];
    if (validKeys.length === 0) return;

    await scheduleS3Deletion({
      bucketName: 'private',
      keys: validKeys,
      delayMs: 0,
      tx
    });
  }

  /**
   * 在当前事务内通过 `s3_ttls` 覆盖索引 `{ bucketName: 1, minioKey: 1 }` 游标分页查出目标会话当前已登记的确切快照 key，
   * 按有界批次登记立即删除 Outbox：
   * - 不加载 `MongoChatItem.value`，消除删会话路径上的大文档扫描与内存膨胀；
   * - 仅登记删前已存在的确切 key（绝不使用可复用 `chatId` 前缀），保留微信等固定 `chatId` 重建会话隔离；
   * - 同时清理中途取消或未落库 `MongoChatItem` 的孤儿快照。
   */
  async scheduleDeletionForChats({
    sourceType,
    sourceId,
    chatIds,
    tx
  }: ToolOutputSpillSourcePrefixScope & {
    chatIds: readonly string[];
    tx?: DbSession;
  }): Promise<void> {
    const uniqueChatIds = Array.from(
      new Set(chatIds.filter((chatId) => typeof chatId === 'string' && chatId.length > 0))
    );
    if (uniqueChatIds.length === 0) return;

    const repo = injectRepo(S3TtlRepoToken);
    const pendingKeys: string[] = [];
    const flushPending = async () => {
      while (pendingKeys.length >= S3_TTL_BATCH_KEYS_CHUNK_SIZE) {
        const chunk = pendingKeys.splice(0, S3_TTL_BATCH_KEYS_CHUNK_SIZE);
        await this.scheduleDeletionByKeys({ keys: chunk, tx });
      }
    };

    for (const chatId of uniqueChatIds) {
      const prefix = buildToolOutputSpillPrefix({ sourceType, sourceId, chatId });
      if (!S3TtlPrefixKeySchema.safeParse(prefix).success) continue;

      let afterKey: string | undefined;
      while (true) {
        const page = await repo.findKeysByPrefix({
          bucketName: this.bucketName,
          prefix,
          ...(afterKey !== undefined ? { afterKey } : {}),
          limit: S3_TTL_BATCH_KEYS_CHUNK_SIZE,
          tx
        });
        if (page.keys.length > 0) {
          pendingKeys.push(...page.keys);
          await flushPending();
        }
        if (!page.nextAfterKey) break;
        afterKey = page.nextAfterKey;
      }
    }

    if (pendingKeys.length > 0) {
      await this.scheduleDeletionByKeys({ keys: pendingKeys, tx });
    }
  }
}

let toolOutputSpillSource: S3ToolOutputSpillSource | undefined;

export const getS3ToolOutputSpillSource = () => {
  toolOutputSpillSource ??= new S3ToolOutputSpillSource();
  return toolOutputSpillSource;
};

export type CreateScopedToolOutputSpillStoreParams = {
  teamId: string;
  sourceType?: string;
  sourceId?: string;
  chatId?: string;
  ttlMs?: number;
  maxBytes?: number;
  maxCount?: number;
  maxTotalBytes?: number;
  runScope?: string;
  signal?: AbortSignal;
  s3Source?: Pick<S3ToolOutputSpillSource, 'saveSpill' | 'readSpill'>;
};

/**
 * 双轨工具快照存储工厂：
 * - 无持久会话（缺 chatId / sourceType / sourceId）直接走有界内存存储，零 S3/DB 写；
 * - 有持久会话走 S3PrivateBucket gzip 信封，跨多轮、ask_user 暂停与多副本 Pod 均可恢复。
 */
export const createScopedToolOutputSpillStore = ({
  teamId,
  sourceType,
  sourceId,
  chatId,
  ttlMs = getToolOutputSpillTtlMs(),
  maxBytes = TOOL_OUTPUT_SPILL_MAX_BYTES,
  maxCount = TOOL_OUTPUT_SPILL_MAX_COUNT_PER_RUN,
  maxTotalBytes = TOOL_OUTPUT_SPILL_MAX_TOTAL_BYTES_PER_RUN,
  runScope = createToolOutputSpillRunScope(),
  signal,
  s3Source
}: CreateScopedToolOutputSpillStoreParams): AgentToolOutputSpillStore => {
  if (!chatId || isSkipSaveChatId(chatId) || !sourceType || !sourceId) {
    return createInMemoryToolOutputSpillStore({
      ttlMs,
      maxBytes,
      maxCount,
      maxTotalBytes,
      runScope
    });
  }

  const getSource = () => s3Source ?? getS3ToolOutputSpillSource();
  const savedRefs = new Map<string, AgentToolOutputSpillMetadata>();
  const inFlightSaves = new Map<string, Promise<AgentToolOutputSpillSaveResult>>();
  let totalSavedBytes = 0;
  let reservedCount = 0;
  let reservedBytes = 0;

  return {
    save: async ({ content, toolName, callId, format, internalOnly, hideInUI }) => {
      if (signal?.aborted) {
        return {
          ok: false,
          reason: 'save_failed',
          message: 'Tool output snapshot persistence was aborted.'
        };
      }

      const byteLength = Buffer.byteLength(content, 'utf-8');
      if (byteLength > maxBytes) {
        return {
          ok: false,
          reason: 'exceeds_size_limit',
          message: `Tool output size (${byteLength} bytes) exceeds snapshot limit (${maxBytes} bytes).`
        };
      }

      const spillId = createDeterministicToolOutputSpillId({ callId, content, runScope });
      const existing = savedRefs.get(spillId);
      const needsVisibilityUpgrade =
        Boolean(existing) &&
        ((Boolean(internalOnly) && !existing?.internalOnly) ||
          (Boolean(hideInUI) && !existing?.hideInUI));
      if (existing && Date.now() <= existing.expiresAt && !needsVisibilityUpgrade) {
        return { ok: true, ref: existing };
      }

      // 同 spillId 并发写入只计一次配额并复用同一条在途上传。
      const pending = inFlightSaves.get(spillId);
      if (pending && !needsVisibilityUpgrade) {
        return pending;
      }

      // 在发起任何 I/O 前同步预占数量与字节配额，防止并行工具调用击穿单轮限额。
      const isNewSlot = !existing;
      if (
        isNewSlot &&
        (savedRefs.size + reservedCount >= maxCount ||
          totalSavedBytes + reservedBytes + byteLength > maxTotalBytes)
      ) {
        return {
          ok: false,
          reason: 'quota_exceeded',
          message: 'Per-run tool output snapshot quota exceeded.'
        };
      }

      if (isNewSlot) {
        reservedCount += 1;
        reservedBytes += byteLength;
      }

      const savePromise = (async (): Promise<AgentToolOutputSpillSaveResult> => {
        try {
          const ref = await getSource().saveSpill({
            teamId,
            sourceType,
            sourceId,
            chatId,
            spillId,
            toolName,
            callId,
            format,
            content,
            internalOnly: Boolean(existing?.internalOnly || internalOnly),
            hideInUI: Boolean(existing?.hideInUI || hideInUI),
            ttlMs,
            maxBytes,
            signal
          });
          if (isNewSlot && !savedRefs.has(spillId)) {
            totalSavedBytes += byteLength;
          }
          savedRefs.set(spillId, ref);
          return { ok: true, ref };
        } catch (error) {
          if (error instanceof ToolOutputSpillSizeLimitError) {
            return {
              ok: false,
              reason: 'exceeds_size_limit',
              message: error.message
            };
          }
          if (!isAbortError(error, signal)) {
            logger.warn('Failed to persist tool output spill to S3', {
              teamId,
              sourceType,
              sourceId,
              chatId,
              spillId,
              toolName,
              error
            });
          }
          return {
            ok: false,
            reason: 'save_failed',
            message: isAbortError(error, signal)
              ? 'Tool output snapshot persistence was aborted.'
              : 'Failed to archive raw tool output snapshot.'
          };
        } finally {
          if (isNewSlot) {
            reservedCount = Math.max(0, reservedCount - 1);
            reservedBytes = Math.max(0, reservedBytes - byteLength);
          }
        }
      })();

      inFlightSaves.set(spillId, savePromise);
      return savePromise.finally(() => {
        if (inFlightSaves.get(spillId) === savePromise) {
          inFlightSaves.delete(spillId);
        }
      });
    },

    read: (spillId) =>
      getSource().readSpill({
        teamId,
        sourceType,
        sourceId,
        chatId,
        spillId,
        maxBytes,
        signal
      }),

    listActiveRefs: () => {
      const now = Date.now();
      return Array.from(savedRefs.values()).filter((ref) => now <= ref.expiresAt);
    }
  };
};
