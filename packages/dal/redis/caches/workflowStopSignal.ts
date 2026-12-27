import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { ChatIdSchema } from '@fastgpt/global/core/chat/schema';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import {
  asRedisLogicalKey,
  createRedisLogicalKey,
  redisCacheAdapter,
  type RedisCacheAdapter
} from '../adapter';
import { RedisInvalidArgumentError } from '../runtime/errors';
import type { RedisCacheLogger } from '../types';

const WORKFLOW_STOP_SIGNAL_PREFIX = 'agent_runtime_stopping';
const WORKFLOW_STOP_RECEIPT_NAMESPACE = 'agent_runtime_stop_receipt';
export const WORKFLOW_STOP_SIGNAL_TTL_SECONDS = 60;
/** 绑定 `runId` 的停止信号 TTL（秒），与 `wf:run` / `wf:input` 对齐 600s，防止跨代排队/停机交接窗口过期失效。 */
export const WORKFLOW_RUN_STOP_SIGNAL_TTL_SECONDS = 600;
const RUN_SCOPED_STOP_VALUE_PREFIX = 'run:';
const CLEAR_STOP_SIGNAL_IF_UNCHANGED_SCRIPT = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
end
return 0
`;
const CLEAR_STOP_SIGNAL_IF_PREFIX_MATCHES_SCRIPT = `
local val = redis.call("get", KEYS[1])
if not val then
  return 0
end
if string.sub(val, 1, #ARGV[1]) == ARGV[1] or string.sub(val, 1, #ARGV[2]) ~= ARGV[2] then
  return redis.call("del", KEYS[1])
end
return 0
`;

export const WorkflowStopSignalParamsSchema = z.object({
  sourceType: z.string().min(1),
  sourceId: z.string().min(1),
  chatId: ChatIdSchema.min(1),
  /** 可选：绑定本次工作流运行的 runId，用于跨代次/跨轮次停止信号隔离，防旧代次清理误删新轮停止信号。 */
  runId: z.string().min(1).optional()
});

export type WorkflowStopSignalParams = z.infer<typeof WorkflowStopSignalParamsSchema>;

export const WorkflowRunStopReceiptParamsSchema = WorkflowStopSignalParamsSchema.extend({
  runId: z.string().min(1)
});

export type WorkflowRunStopReceiptParams = z.infer<typeof WorkflowRunStopReceiptParamsSchema>;

const buildRunScopedStopPrefix = (runId: string): string =>
  `${RUN_SCOPED_STOP_VALUE_PREFIX}${encodeURIComponent(runId)}:`;

/** 解析结构化停止信号载荷中的 runId；历史纯 UUID 载荷或非法值返回 undefined（向后兼容滚动升级）。 */
export const parseWorkflowStopSignalRunId = (rawValue: string): string | undefined => {
  if (!rawValue.startsWith(RUN_SCOPED_STOP_VALUE_PREFIX)) {
    return undefined;
  }
  const rest = rawValue.slice(RUN_SCOPED_STOP_VALUE_PREFIX.length);
  const separatorIndex = rest.indexOf(':');
  if (separatorIndex <= 0) {
    return undefined;
  }
  try {
    const decoded = decodeURIComponent(rest.slice(0, separatorIndex));
    return decoded.length > 0 ? decoded : undefined;
  } catch {
    return undefined;
  }
};

export type WorkflowStopSignalCacheOptions = {
  redis?: RedisCacheAdapter;
  logger: RedisCacheLogger<'warn'>;
};

/** 构造运行态停止标记 logical key；物理前缀由 Redis adapter 统一添加。 */
export const getWorkflowStopSignalKey = ({
  sourceType,
  sourceId,
  chatId,
  runId
}: WorkflowStopSignalParams) => {
  const parsed = WorkflowStopSignalParamsSchema.safeParse({ sourceType, sourceId, chatId, runId });
  if (!parsed.success) {
    throw new RedisInvalidArgumentError({
      operation: 'workflowStopSignal.key',
      message: 'sourceType, sourceId and chatId must be non-empty strings'
    });
  }

  // 与会话租约使用相同的 EntityId 规范化，保证停止 API 和生成入口能命中同一信号。
  const normalizedSourceId = normalizeEntityId(parsed.data.sourceId);
  return asRedisLogicalKey(
    `${WORKFLOW_STOP_SIGNAL_PREFIX}:${parsed.data.sourceType}:${normalizedSourceId}:${parsed.data.chatId}`
  );
};

/** 构造独立命名空间、按 runId 隔离的短 TTL 停止回执 logical key（RFC3986 逐段转义防碰撞，不被 clear 删除）。 */
export const getWorkflowRunStopReceiptKey = ({
  sourceType,
  sourceId,
  chatId,
  runId
}: WorkflowRunStopReceiptParams) => {
  const parsed = WorkflowRunStopReceiptParamsSchema.safeParse({
    sourceType,
    sourceId,
    chatId,
    runId
  });
  if (!parsed.success) {
    throw new RedisInvalidArgumentError({
      operation: 'workflowStopSignal.receiptKey',
      message: 'sourceType, sourceId, chatId and runId must be non-empty strings'
    });
  }
  return createRedisLogicalKey({
    namespace: WORKFLOW_STOP_RECEIPT_NAMESPACE,
    segments: [
      parsed.data.sourceType,
      normalizeEntityId(parsed.data.sourceId),
      parsed.data.chatId,
      parsed.data.runId
    ]
  });
};

/**
 * workflow 与 auxiliary generation 共用的停止信号 Cache。
 *
 * 写入故障由调用方处理为 fail-closed；读取故障按 false 降级；清理为 best-effort，避免
 * Redis 故障覆盖工作流或辅助生成的最终结果。
 */
export class WorkflowStopSignalCache {
  private readonly redis: RedisCacheAdapter;
  private readonly logger: RedisCacheLogger<'warn'>;

  constructor({ redis = redisCacheAdapter, logger }: WorkflowStopSignalCacheOptions) {
    this.redis = redis;
    this.logger = logger;
  }

  /** 设置停止标记（携带 `runId` 时经单次 MULTI/EXEC 原子写入 600s 主停止键与 60s 停止回执，无 `runId` 保持 60s 单键）；写入错误上抛。 */
  async set(params: WorkflowStopSignalParams) {
    const key = getWorkflowStopSignalKey(params);
    const { runId } = params;
    if (runId !== undefined) {
      await this.redis.setPair({
        first: {
          key,
          value: `${buildRunScopedStopPrefix(runId)}${randomUUID()}`,
          ttlMs: WORKFLOW_RUN_STOP_SIGNAL_TTL_SECONDS * 1000
        },
        second: {
          key: getWorkflowRunStopReceiptKey({ ...params, runId }),
          value: '1',
          ttlMs: WORKFLOW_STOP_SIGNAL_TTL_SECONDS * 1000
        }
      });
      return;
    }
    await this.redis.set({
      key,
      value: randomUUID(),
      ttlMs: WORKFLOW_STOP_SIGNAL_TTL_SECONDS * 1000
    });
  }

  /**
   * 检查停止标记；Redis 读取故障按 false 降级。
   * 当写入侧与读取侧均携带 runId 时仅精确命中同 runId；任一侧未携带 runId 时按兼容模式放行（滚动升级平滑过渡）。
   * 传 `includeRunReceipt: true` 时单次 MGET 同时读取主停止键与同 runId 短 TTL 停止回执。
   */
  async isStopping(params: WorkflowStopSignalParams, options?: { includeRunReceipt?: boolean }) {
    const key = getWorkflowStopSignalKey(params);
    const { runId } = params;
    try {
      const [result, receipt] =
        options?.includeRunReceipt && runId !== undefined
          ? await this.redis.getMany([key, getWorkflowRunStopReceiptKey({ ...params, runId })])
          : [await this.redis.get(key), null];
      if (result !== null) {
        const signalRunId = runId !== undefined ? parseWorkflowStopSignalRunId(result) : undefined;
        if (signalRunId === undefined || signalRunId === runId) return true;
      }
      return receipt !== null;
    } catch (error) {
      this.logger.warn('Workflow stop signal read failed open', { key, error });
      return false;
    }
  }

  /**
   * 删除停止标记；失败仅记录日志。
   * - 提供 expectedValue 时只清理完全相同的版本；
   * - 未提供 expectedValue 但携带 runId 时仅经 Lua CAS 清理归属同一 runId 的信号，严禁误删新一轮停止信号；
   * - 两者均缺省时兼容旧行为直接删除键。
   */
  async clear(params: WorkflowStopSignalParams, expectedValue?: string) {
    const key = getWorkflowStopSignalKey(params);
    try {
      if (expectedValue !== undefined) {
        await this.redis.evalScript({
          script: CLEAR_STOP_SIGNAL_IF_UNCHANGED_SCRIPT,
          keys: [key],
          args: [expectedValue]
        });
      } else if (params.runId !== undefined) {
        await this.redis.evalScript({
          script: CLEAR_STOP_SIGNAL_IF_PREFIX_MATCHES_SCRIPT,
          keys: [key],
          args: [buildRunScopedStopPrefix(params.runId), RUN_SCOPED_STOP_VALUE_PREFIX]
        });
      } else {
        await this.redis.delete(key);
      }
    } catch (error) {
      this.logger.warn('Workflow stop signal clear failed', { key, error });
    }
  }
}
