import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  ChatGenerationLeaseCache,
  type ChatGenerationLeaseParams
} from '@fastgpt/dal/redis/lease/chat/chatGenerationLease';
import { getLogger, LogCategories } from '../../common/logger';
import { ChatGenerateStatusEnum } from '@fastgpt/global/core/chat/constants';
import { WorkflowStopSignalCache } from '@fastgpt/dal/redis/caches/workflowStopSignal';
import {
  ChatGeneratingConflictDataSchema,
  ChatGeneratingConflictError
} from '@fastgpt/global/core/chat/error';

const logger = getLogger(LogCategories.MODULE.CHAT.HISTORY);
const generationLeaseCache = new ChatGenerationLeaseCache();
const stopSignalCache = new WorkflowStopSignalCache({ logger });
const LeaseValueSchema = z.object({
  token: z.string().min(1),
  recovery: ChatGeneratingConflictDataSchema
});

export const CHAT_GENERATION_LEASE_TTL_MS = 60 * 1000;
export const CHAT_GENERATION_LEASE_RENEW_INTERVAL_MS = 10 * 1000;

/** 解析租约值中的结构化信息；兼容旧版纯字符串 token lease。 */
const parseLeaseValue = (
  rawValue: string | null | undefined
): { token?: string; recovery?: z.infer<typeof LeaseValueSchema>['recovery'] } => {
  if (!rawValue) return {};
  try {
    const parsed = LeaseValueSchema.safeParse(JSON.parse(rawValue));
    if (parsed.success) return parsed.data;
  } catch {
    // 兼容旧版纯字符串 token lease
  }
  return { token: rawValue };
};

/**
 * 读取单个会话的当前生成状态与轮次 token，供续流恢复接口核对镜像归属。
 * 读取异常默认回退为空闲；fallbackOnError=false 时透传异常。
 */
export const getChatGenerationLeaseState = async ({
  sourceType,
  sourceId,
  chatId,
  fallbackOnError = true
}: ChatGenerationLeaseParams & {
  fallbackOnError?: boolean;
}): Promise<{ status: ChatGenerateStatusEnum; token?: string }> => {
  const tokens = await generationLeaseCache
    .getTokens({ sourceType, sourceId, chatIds: [chatId] })
    .catch((error) => {
      if (!fallbackOnError) throw error;
      logger.warn('Chat generation lease state read failed; treating chat as idle', {
        sourceType,
        sourceId,
        chatId,
        error
      });
      return [];
    });
  const { token } = parseLeaseValue(tokens[0]);
  return {
    status: token ? ChatGenerateStatusEnum.generating : ChatGenerateStatusEnum.done,
    token
  };
};

/**
 * 按 chatId 批量读取同一资源下的运行状态，供列表、轮询与恢复共用。
 * 去重后一次 MGET，空列表不访问 Redis；仅读到非空 lease 时为运行中，缺失为空闲。
 * 读取异常默认回退为空闲；fallbackOnError=false 时透传异常，供轮询保留上次状态并重试。
 * 调用方须先完成资源和会话权限过滤；返回 Map 包含每个请求的 chatId。
 */
export const getChatGenerationStatuses = async ({
  sourceType,
  sourceId,
  chatIds,
  fallbackOnError = true
}: Omit<ChatGenerationLeaseParams, 'chatId'> & {
  chatIds: readonly string[];
  fallbackOnError?: boolean;
}) => {
  const ids = [...new Set(chatIds)];
  const tokens = await generationLeaseCache
    .getTokens({ sourceType, sourceId, chatIds: ids })
    .catch((error) => {
      if (!fallbackOnError) throw error;
      logger.warn('Chat generation lease status read failed; treating chats as idle', {
        sourceType,
        sourceId,
        chatCount: ids.length,
        error
      });
      return [];
    });
  return new Map<string, ChatGenerateStatusEnum>(
    ids.map((chatId, index) => [
      chatId,
      tokens[index] ? ChatGenerateStatusEnum.generating : ChatGenerateStatusEnum.done
    ])
  );
};

/**
 * 沿用 DAL 默认 3 秒超时获取独立于 SSE 的会话生成租约，成功后每 10 秒续租。
 * Redis 明确占用时，抛出携带当前轮恢复目标的冲突错误；旧格式 lease 无恢复信息时返回 undefined。
 * 获取异常记录日志并返回空释放函数，允许降级执行。
 * 确认获取成功后才比较清理获取时的旧 stop；超时后的迟到获取不能删除放行后收到的新 stop。
 * 成功时返回幂等的释放函数，由请求 finally 在保存、流收尾后调用。
 * token 封装在闭包内，业务只传会话与恢复信息；续租异常记录日志，执行状态仍由请求负责收尾。
 * 已知边界：失租后只停止续租，旧任务继续执行；获取异常时也允许未确认持有租约的任务执行。
 * 此时若同一会话启动另一任务，旧任务仍可能向共享恢复流写回答/[DONE]，或以旧结果覆盖会话变量。
 * token 比较仅保护续租和释放，不提供上述跨轮写入隔离，不能据此保证 Redis 故障期间的同会话互斥。
 */
export type ChatGenerationLeaseRecovery = z.infer<typeof ChatGeneratingConflictDataSchema>;

export type ChatGenerationLeaseHandle = {
  /** 幂等释放当前会话生成租约，使用最新 currentToken，避免误删继任者租约。 */
  release: () => Promise<void>;
  /** 原子 Lua CAS 更新租约 recovery（KEEPTTL）并同步闭包 currentToken，供持锁后 submit 续跑切为 reusePreviousAi。 */
  updateRecovery: (recovery: ChatGenerationLeaseRecovery) => Promise<boolean>;
};

export const tryStartChatGenerationLease = async (
  params: ChatGenerationLeaseParams & {
    responseChatItemId?: string;
    reusePreviousAi?: boolean;
    /** 可选传入本轮租约标识，供流恢复镜像绑定同一轮次。 */
    leaseToken?: string;
  }
): Promise<ChatGenerationLeaseHandle | undefined> => {
  const buildTokenValue = (recovery?: ChatGenerationLeaseRecovery) =>
    recovery ? JSON.stringify({ token: leaseToken, recovery }) : leaseToken;

  // 普通新轮使用已有消息 ID；交互续跑的最终 ID 需在持锁后查询，恢复时应刷新并复用最新 AI。
  const initialRecovery = params.reusePreviousAi
    ? { reusePreviousAi: true as const }
    : params.responseChatItemId
      ? { responseChatItemId: params.responseChatItemId }
      : undefined;
  // 随机 token 用于区分租约所有者并绑定同轮恢复流，不写入业务持久化数据。
  const leaseToken = params.leaseToken || randomUUID();
  let currentToken = buildTokenValue(initialRecovery);
  const acquisition = await generationLeaseCache
    .tryAcquire({
      params,
      token: currentToken,
      ttlMs: CHAT_GENERATION_LEASE_TTL_MS
    })
    .catch((error) => {
      logger.warn('Chat generation lease acquisition failed; proceeding without lease', {
        ...params,
        error
      });
      return undefined;
    });
  if (!acquisition) {
    // Redis 故障不能阻断生成；未确认持有租约时不启动续租，也不在收尾时操作其他执行的租约。
    return {
      release: async () => {},
      updateRecovery: async () => false
    };
  }
  if (!acquisition.acquired) {
    // 明确占用不能被上面的 Redis 异常降级吞掉；占用快照与获取在同一个 Lua 中读取。
    const { recovery } = parseLeaseValue(acquisition.occupiedValue);
    if (recovery) {
      throw new ChatGeneratingConflictError(recovery);
    }
    return;
  }
  if (acquisition.stopSignal !== null) await stopSignalCache.clear(params, acquisition.stopSignal);

  let released = false;
  let renewing = false;
  let pendingUpdate: Promise<boolean> | undefined;
  let releasePromise: Promise<void> | undefined;
  const timer = setInterval(async () => {
    if (released || renewing) return;
    renewing = true;
    const tokenSnapshot = currentToken;
    try {
      const renewed = await generationLeaseCache.renew({
        params,
        token: tokenSnapshot,
        ttlMs: CHAT_GENERATION_LEASE_TTL_MS
      });
      // 若期间刚经 updateRecovery 切换过 currentToken，不误判失租，下一轮心跳使用新 token 续租。
      if (!renewed && !released && tokenSnapshot === currentToken) {
        clearInterval(timer);
        logger.warn('Chat generation lease expired before request completed', params);
      }
    } catch (error) {
      logger.warn('Chat generation lease renewal failed', { ...params, error });
    } finally {
      renewing = false;
    }
  }, CHAT_GENERATION_LEASE_RENEW_INTERVAL_MS);
  timer.unref?.();

  const updateRecovery = (nextRecovery: ChatGenerationLeaseRecovery): Promise<boolean> => {
    if (released) return Promise.resolve(false);
    const parsedRecovery = ChatGeneratingConflictDataSchema.parse(nextRecovery);
    const nextToken = buildTokenValue(parsedRecovery);

    const runUpdate = async () => {
      if (released) return false;
      const previousToken = currentToken;
      if (nextToken === previousToken) return true;
      try {
        const updated = await generationLeaseCache.updateToken({
          params,
          oldToken: previousToken,
          newToken: nextToken
        });
        if (updated) {
          currentToken = nextToken;
        }
        return updated;
      } catch (error) {
        logger.warn('Chat generation lease recovery update failed', { ...params, error });
        return false;
      }
    };

    const updateTask = pendingUpdate
      ? pendingUpdate.catch(() => false).then(runUpdate)
      : runUpdate();
    pendingUpdate = updateTask;
    return updateTask;
  };

  const release = () => {
    if (releasePromise) return releasePromise;
    released = true;
    clearInterval(timer);
    const pendingRelease = Promise.resolve(pendingUpdate?.catch(() => false))
      .then(() => generationLeaseCache.release({ params, token: currentToken }))
      .then(() => undefined)
      .catch((error) => {
        // 释放失败时由 TTL 回收，不覆盖已经保存的生成结果。
        logger.warn('Chat generation lease release failed', { ...params, error });
      });
    releasePromise = pendingRelease;
    return pendingRelease;
  };

  return {
    release,
    updateRecovery
  };
};

/**
 * 创建单飞、幂等且不抛错的生成租约释放器。
 * 同一轮在正常收尾、错误处理与 finally 中复用同一 Promise，避免并发重复释放或释放异常掩盖流清理。
 */
export const createGenerationLeaseReleaser = (
  getReleaseLease: () => (() => Promise<void>) | undefined
) => {
  let releasePromise: Promise<void> | undefined;

  return () => {
    const release = getReleaseLease();
    if (!release) return Promise.resolve();

    releasePromise ??= Promise.resolve()
      .then(() => release())
      .catch((error) => {
        logger.warn('Chat generation lease release failed', { error });
      });

    return releasePromise;
  };
};

/**
 * 统一收尾聊天响应生命周期：先等待续流镜像刷盘并执行本地清理，再释放生成租约，最后关闭 HTTP 响应。
 * 任一阶段异常都不会跳过后续租约释放与连接关闭，避免客户端追问撞上未释放的上一轮租约（409）。
 */
export const finalizeChatStreamResponse = async ({
  stream = true,
  flushResume,
  cleanup,
  releaseGenerationLease,
  res,
  onFlushError
}: {
  stream?: boolean;
  flushResume?: () => Promise<void> | void;
  cleanup?: () => void;
  releaseGenerationLease?: () => Promise<void> | void;
  res?: { destroyed?: boolean; writableEnded?: boolean; end: () => unknown };
  onFlushError?: (error: unknown) => void;
}) => {
  try {
    try {
      if (stream) {
        try {
          await flushResume?.();
        } catch (error) {
          if (onFlushError) {
            onFlushError(error);
          } else {
            throw error;
          }
        } finally {
          cleanup?.();
        }
      }
    } finally {
      await Promise.resolve()
        .then(() => releaseGenerationLease?.())
        .catch((error) => {
          logger.warn('Chat generation lease release failed', { error });
        });
    }
  } finally {
    if (stream && res && !res.destroyed && !res.writableEnded) {
      res.end();
    }
  }
};
