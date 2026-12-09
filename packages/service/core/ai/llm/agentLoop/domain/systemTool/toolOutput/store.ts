import { createHash, randomBytes } from 'node:crypto';
import z from 'zod';
import { fallbackEnum } from '@fastgpt/global/common/zod/enum';

export const TOOL_OUTPUT_SPILL_ID_PATTERN = /^[a-zA-Z0-9_-]{8,64}$/;
export const TOOL_OUTPUT_SPILL_MAX_BYTES = 10 * 1024 * 1024; // 10 MiB
export const TOOL_OUTPUT_SPILL_MAX_COUNT_PER_RUN = 20;
export const TOOL_OUTPUT_SPILL_MAX_TOTAL_BYTES_PER_RUN = 50 * 1024 * 1024; // 50 MiB
export const TOOL_OUTPUT_SPILL_DEFAULT_TTL_MINUTES = 24 * 60; // 24 hours

export const AgentToolOutputSpillFormatSchema = fallbackEnum(['json', 'text'], 'text');
export type AgentToolOutputSpillFormat = z.infer<typeof AgentToolOutputSpillFormatSchema>;

export const AgentToolOutputSpillMetadataSchema = z.object({
  spillId: z.string().regex(TOOL_OUTPUT_SPILL_ID_PATTERN),
  toolName: z.string().min(1),
  callId: z.string().min(1),
  format: AgentToolOutputSpillFormatSchema,
  byteLength: z.number().int().nonnegative(),
  charLength: z.number().int().nonnegative(),
  createdAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
  /** 来源工具属于内部隐藏目录读取时为 true，回查事件必须继承相同可见性约束。 */
  internalOnly: z.boolean().optional(),
  /** 来源工具在 UI 中隐藏时为 true，回查事件同步隐藏，不泄漏内部详情。 */
  hideInUI: z.boolean().optional()
});
export type AgentToolOutputSpillMetadata = z.infer<typeof AgentToolOutputSpillMetadataSchema>;

export type AgentToolOutputSpillSaveFailureReason =
  | 'exceeds_size_limit'
  | 'quota_exceeded'
  | 'save_failed';

export type AgentToolOutputSpillSaveResult =
  | {
      ok: true;
      ref: AgentToolOutputSpillMetadata;
    }
  | {
      ok: false;
      reason: AgentToolOutputSpillSaveFailureReason;
      message: string;
    };

export type AgentToolOutputSpillReadResult =
  | {
      ok: true;
      content: string;
      metadata: AgentToolOutputSpillMetadata;
    }
  | {
      ok: false;
      reason: 'not_found_or_expired' | 'read_failed';
      message: string;
    };

export type AgentToolOutputSpillSaveInput = {
  content: string;
  toolName: string;
  callId: string;
  format: AgentToolOutputSpillFormat;
  internalOnly?: boolean;
  hideInUI?: boolean;
};

/**
 * Agent Loop 工具原始输出快照存储抽象端口。
 *
 * 底层 agentLoop 只依赖此端口，不耦合 S3、Redis 或业务会话模型；
 * 上层按是否具备持久会话自动装配内存实现或 S3 gzip 信封实现。
 */
export type AgentToolOutputSpillStore = {
  save: (input: AgentToolOutputSpillSaveInput) => Promise<AgentToolOutputSpillSaveResult>;
  read: (spillId: string) => Promise<AgentToolOutputSpillReadResult>;
  listActiveRefs?: () => AgentToolOutputSpillMetadata[];
};

/**
 * 解析工具输出快照 TTL（毫秒），默认 24 小时，支持通过环境变量覆盖。
 */
export const getToolOutputSpillTtlMs = () => {
  const raw = Number(process.env.TOOL_OUTPUT_SPILL_TTL_MINUTES);
  const minutes = Number.isFinite(raw) && raw > 0 ? raw : TOOL_OUTPUT_SPILL_DEFAULT_TTL_MINUTES;
  return Math.floor(minutes * 60 * 1000);
};

/**
 * 基于运行代次、调用 ID 与原文内容生成内容寻址 spillId。
 *
 * - 同次运行内相同 `(callId, content)` 保持幂等，支持并发去重与 L2 补落盘复用；
 * - 跨运行（含微信等复用固定 `chatId` 的重建会话）通过独立 `runScope` 隔离对象 key，
 *   确保旧会话延迟精确删 key 绝不会误伤重建会话的新快照。
 */
export const createDeterministicToolOutputSpillId = ({
  callId,
  content,
  runScope
}: {
  callId: string;
  content: string;
  runScope?: string;
}) => {
  const hash = createHash('sha256');
  if (runScope) {
    hash.update(runScope).update('\0');
  }
  const digest = hash.update(callId).update('\0').update(content).digest('hex').slice(0, 24);
  return `sp_${digest}`;
};

export const createToolOutputSpillRunScope = () => randomBytes(8).toString('hex');

export type CreateInMemoryToolOutputSpillStoreOptions = {
  ttlMs?: number;
  maxBytes?: number;
  maxCount?: number;
  maxTotalBytes?: number;
  runScope?: string;
  now?: () => number;
};

/**
 * 有界进程内快照存储：用于无 chatId 的纯无状态调用、轻量辅助生成与单元测试，零 S3/DB 开销。
 */
export const createInMemoryToolOutputSpillStore = (
  options?: CreateInMemoryToolOutputSpillStoreOptions
): AgentToolOutputSpillStore => {
  const ttlMs = options?.ttlMs ?? getToolOutputSpillTtlMs();
  const maxBytes = options?.maxBytes ?? TOOL_OUTPUT_SPILL_MAX_BYTES;
  const maxCount = options?.maxCount ?? TOOL_OUTPUT_SPILL_MAX_COUNT_PER_RUN;
  const maxTotalBytes = options?.maxTotalBytes ?? TOOL_OUTPUT_SPILL_MAX_TOTAL_BYTES_PER_RUN;
  const runScope = options?.runScope ?? createToolOutputSpillRunScope();
  const now = options?.now ?? (() => Date.now());

  const records = new Map<string, { content: string; metadata: AgentToolOutputSpillMetadata }>();
  let totalBytes = 0;

  return {
    save: async ({ content, toolName, callId, format, internalOnly, hideInUI }) => {
      const byteLength = Buffer.byteLength(content, 'utf-8');
      if (byteLength > maxBytes) {
        return {
          ok: false,
          reason: 'exceeds_size_limit',
          message: `Tool output size (${byteLength} bytes) exceeds snapshot limit (${maxBytes} bytes).`
        };
      }

      const spillId = createDeterministicToolOutputSpillId({ callId, content, runScope });
      const currentTime = now();
      const expiresAt = currentTime + ttlMs;
      const existing = records.get(spillId);

      if (existing) {
        const refreshed: AgentToolOutputSpillMetadata = {
          ...existing.metadata,
          expiresAt: Math.max(existing.metadata.expiresAt, expiresAt),
          ...(existing.metadata.internalOnly || internalOnly ? { internalOnly: true } : {}),
          ...(existing.metadata.hideInUI || hideInUI ? { hideInUI: true } : {})
        };
        existing.metadata = refreshed;
        return { ok: true, ref: refreshed };
      }

      if (records.size >= maxCount || totalBytes + byteLength > maxTotalBytes) {
        return {
          ok: false,
          reason: 'quota_exceeded',
          message: 'Per-run tool output snapshot quota exceeded.'
        };
      }

      const metadata: AgentToolOutputSpillMetadata = {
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
      records.set(spillId, { content, metadata });
      totalBytes += byteLength;

      return { ok: true, ref: metadata };
    },

    read: async (spillId) => {
      if (!TOOL_OUTPUT_SPILL_ID_PATTERN.test(spillId)) {
        return {
          ok: false,
          reason: 'not_found_or_expired',
          message: `Snapshot "${spillId}" is invalid, expired, or not accessible in this session.`
        };
      }

      const entry = records.get(spillId);
      if (!entry || now() > entry.metadata.expiresAt) {
        if (entry) {
          records.delete(spillId);
          totalBytes = Math.max(0, totalBytes - entry.metadata.byteLength);
        }
        return {
          ok: false,
          reason: 'not_found_or_expired',
          message: `Snapshot "${spillId}" has expired or is not accessible in this session.`
        };
      }

      return {
        ok: true,
        content: entry.content,
        metadata: entry.metadata
      };
    },

    listActiveRefs: () => {
      const currentTime = now();
      const active: AgentToolOutputSpillMetadata[] = [];
      for (const entry of records.values()) {
        if (currentTime <= entry.metadata.expiresAt) {
          active.push(entry.metadata);
        }
      }
      return active;
    }
  };
};
