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
  ownerId: z.string().min(1).optional(),
  recovery: ChatGeneratingConflictDataSchema.optional(),
  runId: z.string().min(1).optional(),
  epoch: z.number().int().positive().optional(),
  streamResumeEnabled: z.boolean().optional()
});

export const CHAT_GENERATION_LEASE_TTL_MS = 60 * 1000;
export const CHAT_GENERATION_LEASE_RENEW_INTERVAL_MS = 10 * 1000;

export type ParsedChatGenerationLeaseValue = {
  token?: string;
  ownerId?: string;
  recovery?: z.infer<typeof ChatGeneratingConflictDataSchema>;
  runId?: string;
  epoch?: number;
  streamResumeEnabled?: boolean;
};

/** 解析租约值中的结构化信息；兼容旧版纯字符串 token lease 及无 runId/epoch 的滚动升级载荷。 */
const parseLeaseValue = (rawValue: string | null | undefined): ParsedChatGenerationLeaseValue => {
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
 * 读取单个会话的当前生成状态、轮次 token 与可选 runId/epoch，供续流恢复与防假死护栏核对归属。
 * 读取异常默认回退为空闲；fallbackOnError=false 时透传异常。
 */
export const getChatGenerationLeaseState = async ({
  sourceType,
  sourceId,
  chatId,
  fallbackOnError = true
}: ChatGenerationLeaseParams & {
  fallbackOnError?: boolean;
}): Promise<{
  status: ChatGenerateStatusEnum;
  token?: string;
  runId?: string;
  epoch?: number;
  streamResumeEnabled?: boolean;
}> => {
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
  const { token, runId, epoch, streamResumeEnabled } = parseLeaseValue(tokens[0]);
  return {
    status: token ? ChatGenerateStatusEnum.generating : ChatGenerateStatusEnum.done,
    token,
    ...(runId !== undefined ? { runId } : {}),
    ...(epoch !== undefined ? { epoch } : {}),
    ...(streamResumeEnabled !== undefined ? { streamResumeEnabled } : {})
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
  /** 幂等 CAS 释放当前租约并返回是否确实释放了本端持有的初始租约（Worker 已接管或已失效时返回 false）。 */
  releaseIfOwned: () => Promise<boolean>;
  /** 原子 Lua CAS 更新租约 recovery（KEEPTTL）并同步闭包 currentToken，供持锁后 submit 续跑切为 reusePreviousAi。 */
  updateRecovery: (recovery: ChatGenerationLeaseRecovery) => Promise<boolean>;
  /** HTTP 入队成功后将租约续租与释放权移交 Worker：仅停止本端心跳定时器，不删除 Redis 键。 */
  handoff: () => void;
  /** 读取当前最新序列化的租约值（供 HTTP 写入 `wf:input:{runId}` 交由 Worker CAS 接管）。 */
  getLeaseValue: () => string;
  /** 读取当前最新 recovery 载荷（含 `updateRecovery` 切换后的最新值）。 */
  getRecovery: () => ChatGenerationLeaseRecovery | undefined;
  /** 仅当 Redis 续租 CAS 明确返回 false（失租/被新轮次取代）时中止；瞬时 Redis 异常或正常释租/移交绝不触发。 */
  readonly leaseLostSignal: AbortSignal;
};

export type WorkerChatGenerationLeaseHandle = {
  /** CAS 接管是否成功；为 false 时表示租约已被取消或被新轮次取代，Worker 严禁启动执行。 */
  acquired: boolean;
  /** 接管成功后最新的 Worker 租约序列化值。 */
  leaseValue?: string;
  /** 幂等 CAS 释放 Worker 持有的生成租约。 */
  release: () => Promise<void>;
  /** 优雅停机交接至 `epoch + 1` 时停止本机续租心跳但不释放 Redis 租约键。 */
  handoff: () => void;
};

export const tryStartChatGenerationLease = async (
  params: ChatGenerationLeaseParams & {
    responseChatItemId?: string;
    reusePreviousAi?: boolean;
    /** 可选传入本轮租约标识，供流恢复镜像绑定同一轮次。 */
    leaseToken?: string;
    /** 可选绑定实时工作流 runId（写入租约 JSON，向后兼容旧版只读 recovery 的节点）。 */
    runId?: string;
    /** 可选绑定实时工作流 epoch（与 runId 配套使用，默认 1）。 */
    epoch?: number;
    /** 是否支持流式续传（默认 true，向后兼容未传 `runId` 的 pro 辅助生成；非流式 `stream: false` 传 false）。 */
    streamResumeEnabled?: boolean;
    /** Redis 获取租约异常时是否降级放行（默认 true 保持普通生成可用性；严格互斥清理场景传 false 透传异常）。 */
    fallbackOnError?: boolean;
  }
): Promise<ChatGenerationLeaseHandle | undefined> => {
  // 始终写入权威 runId/epoch（供 /api/v2/chat/stop 全场景绑定同轮停止信号隔离）；
  // 断流续传开关仅由 `streamResumeEnabled: false` 控制（`/resume` 优先判 `streamResumeEnabled === false` 等待释租回读 DB）。
  const streamResumeEnabled = params.streamResumeEnabled ?? true;
  const resolvedRunId = params.runId || randomUUID();
  const resolvedEpoch = params.epoch ?? 1;

  const buildTokenValue = (recovery?: ChatGenerationLeaseRecovery) =>
    JSON.stringify({
      token: leaseToken,
      ...(recovery ? { recovery } : {}),
      runId: resolvedRunId,
      epoch: resolvedEpoch,
      ...(!streamResumeEnabled ? { streamResumeEnabled: false } : {})
    });

  // 普通新轮使用已有消息 ID；交互续跑的最终 ID 需在持锁后查询，恢复时应刷新并复用最新 AI。
  const initialRecovery = params.reusePreviousAi
    ? { reusePreviousAi: true as const }
    : params.responseChatItemId
      ? { responseChatItemId: params.responseChatItemId }
      : undefined;
  // 随机 token 用于区分租约所有者并绑定同轮恢复流，不写入业务持久化数据。
  const leaseToken = params.leaseToken || randomUUID();
  let currentRecovery: ChatGenerationLeaseRecovery | undefined = initialRecovery;
  let currentToken = buildTokenValue(initialRecovery);
  const fallbackOnError = params.fallbackOnError ?? true;
  const acquisition = await generationLeaseCache
    .tryAcquire({
      params,
      token: currentToken,
      ttlMs: CHAT_GENERATION_LEASE_TTL_MS
    })
    .catch((error) => {
      if (!fallbackOnError) {
        throw error;
      }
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
      releaseIfOwned: async () => false,
      updateRecovery: async () => false,
      handoff: () => {},
      getLeaseValue: () => '',
      getRecovery: () => currentRecovery,
      leaseLostSignal: new AbortController().signal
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
  let handedOff = false;
  let renewing = false;
  let pendingUpdate: Promise<boolean> | undefined;
  let releaseOutcomePromise: Promise<boolean> | undefined;
  const leaseLostController = new AbortController();
  const timer = setInterval(async () => {
    if (released || handedOff || renewing) return;
    renewing = true;
    const tokenSnapshot = currentToken;
    try {
      const renewed = await generationLeaseCache.renew({
        params,
        token: tokenSnapshot,
        ttlMs: CHAT_GENERATION_LEASE_TTL_MS
      });
      // 若期间刚经 updateRecovery 切换过 currentToken，不误判失租，下一轮心跳使用新 token 续租。
      if (!renewed && !released && !handedOff && tokenSnapshot === currentToken) {
        clearInterval(timer);
        if (!leaseLostController.signal.aborted) {
          leaseLostController.abort('lease_lost');
        }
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
    if (released || handedOff) return Promise.resolve(false);
    const parsedRecovery = ChatGeneratingConflictDataSchema.parse(nextRecovery);
    const nextToken = buildTokenValue(parsedRecovery);

    const runUpdate = async () => {
      if (released || handedOff) return false;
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
          currentRecovery = parsedRecovery;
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

  const handoff = () => {
    handedOff = true;
    clearInterval(timer);
  };

  const releaseIfOwned = () => {
    if (releaseOutcomePromise) return releaseOutcomePromise;
    released = true;
    clearInterval(timer);
    const pendingRelease = Promise.resolve(pendingUpdate?.catch(() => false))
      .then(() => generationLeaseCache.release({ params, token: currentToken }))
      .catch((error) => {
        // 释放失败时由 TTL 回收，不覆盖已经保存的生成结果。
        logger.warn('Chat generation lease release failed', { ...params, error });
        return false;
      });
    releaseOutcomePromise = pendingRelease;
    return pendingRelease;
  };

  const release = async () => {
    await releaseIfOwned();
  };

  return {
    release,
    releaseIfOwned,
    updateRecovery,
    handoff,
    getLeaseValue: () => currentToken,
    getRecovery: () => currentRecovery,
    leaseLostSignal: leaseLostController.signal
  };
};

/**
 * Worker 侧通过 `updateToken` CAS 接管 HTTP 入队前抢占的生成租约并维持 10s 续租心跳。
 *
 * 严格遵循滚动升级与失租判定边界：
 * - 保持本轮 `token` 不变、通过新增 `ownerId` 承载完整字符串 CAS 交接，防止滚动混跑期旧版 Pod 误把 Worker 接管判成换轮；
 * - 仅当 `renew` 明确返回 `false`（Redis CAS 校验值失配或已过期）时触发 `onLeaseLost` 中止本地执行；
 * - Redis 瞬时网络闪断/超时抛出异常时仅记录告警并等待下一次心跳重试，绝不误杀全站在途 Run。
 */
const startWorkerLeaseHeartbeat = ({
  params,
  workerLeaseValue,
  runId,
  epoch,
  onLeaseLost,
  onHeartbeat,
  ttlMs,
  renewIntervalMs
}: {
  params: ChatGenerationLeaseParams;
  workerLeaseValue: string;
  runId: string;
  epoch: number;
  onLeaseLost?: () => void;
  onHeartbeat?: () => Promise<void> | void;
  ttlMs: number;
  renewIntervalMs: number;
}): WorkerChatGenerationLeaseHandle => {
  let released = false;
  let handedOff = false;
  let renewing = false;
  let leaseLost = false;
  let releasePromise: Promise<void> | undefined;

  const timer = setInterval(async () => {
    if (released || handedOff || renewing || leaseLost) return;
    renewing = true;
    try {
      const renewed = await generationLeaseCache.renew({
        params,
        token: workerLeaseValue,
        ttlMs
      });
      if (!renewed && !released && !handedOff && !leaseLost) {
        leaseLost = true;
        clearInterval(timer);
        logger.warn('Worker lost chat generation lease via CAS mismatch; aborting local run', {
          ...params,
          runId,
          epoch
        });
        onLeaseLost?.();
      } else if (renewed && !released && !handedOff && !leaseLost && onHeartbeat) {
        await Promise.resolve(onHeartbeat()).catch((heartbeatError) => {
          logger.warn('Worker generation lease heartbeat callback failed', {
            ...params,
            runId,
            epoch,
            error: heartbeatError
          });
        });
      }
    } catch (error) {
      // Redis 瞬时网络错误不能视为明确失租，保留定时心跳并在下一周期重试。
      logger.warn(
        'Worker chat generation lease renewal encountered transient error; retrying next tick',
        {
          ...params,
          runId,
          epoch,
          error
        }
      );
    } finally {
      renewing = false;
    }
  }, renewIntervalMs);
  timer.unref?.();

  const handoff = () => {
    handedOff = true;
    clearInterval(timer);
  };

  const release = () => {
    if (handedOff) return Promise.resolve();
    if (releasePromise) return releasePromise;
    released = true;
    clearInterval(timer);
    const task = generationLeaseCache
      .release({ params, token: workerLeaseValue })
      .then(() => undefined)
      .catch((error) => {
        logger.warn('Worker chat generation lease release failed', {
          ...params,
          runId,
          epoch,
          error
        });
      });
    releasePromise = task;
    return task;
  };

  return {
    acquired: true,
    leaseValue: workerLeaseValue,
    release,
    handoff
  };
};

const NOOP_RELEASE = async () => {};
const NOOP_HANDOFF = () => {};
const UNACQUIRED_WORKER_LEASE: WorkerChatGenerationLeaseHandle = {
  acquired: false,
  release: NOOP_RELEASE,
  handoff: NOOP_HANDOFF
};

export const takeoverChatGenerationLease = async ({
  sourceType,
  sourceId,
  chatId,
  expectedValue,
  recovery,
  runId,
  epoch,
  onLeaseLost,
  onHeartbeat,
  ttlMs = CHAT_GENERATION_LEASE_TTL_MS,
  renewIntervalMs = CHAT_GENERATION_LEASE_RENEW_INTERVAL_MS
}: ChatGenerationLeaseParams & {
  expectedValue: string;
  recovery: ChatGenerationLeaseRecovery;
  runId: string;
  epoch: number;
  onLeaseLost?: () => void;
  onHeartbeat?: () => Promise<void> | void;
  ttlMs?: number;
  renewIntervalMs?: number;
}): Promise<WorkerChatGenerationLeaseHandle> => {
  const params: ChatGenerationLeaseParams = { sourceType, sourceId, chatId };
  const parsedExpected = parseLeaseValue(expectedValue);
  // 保持本轮 token 不变以兼容混跑旧 Pod（旧版 /resume 按 leaseState.token 校验同轮），用 ownerId 隔离 HTTP 与 Worker 所有权。
  const roundToken = parsedExpected.token || randomUUID();
  const workerLeaseValue = JSON.stringify({
    token: roundToken,
    ownerId: randomUUID(),
    recovery,
    runId,
    epoch,
    ...(parsedExpected.streamResumeEnabled === false ? { streamResumeEnabled: false } : {})
  });

  const updated = await generationLeaseCache.updateToken({
    params,
    oldToken: expectedValue,
    newToken: workerLeaseValue,
    ttlMs
  });
  if (!updated) {
    logger.warn('Worker failed to take over chat generation lease via CAS', {
      ...params,
      runId,
      epoch
    });
    return UNACQUIRED_WORKER_LEASE;
  }

  return startWorkerLeaseHeartbeat({
    params,
    workerLeaseValue,
    runId,
    epoch,
    onLeaseLost,
    onHeartbeat,
    ttlMs,
    renewIntervalMs
  });
};

/**
 * 阶段二 `epoch > 1` 接管（停机交接或 Worker 硬崩 stall）专用租约获取：
 * 1. 优先尝试用 `expectedValue` 执行 `updateToken` CAS（停机交接场景 1 RTT 命中）；
 * 2. 若原租约已因硬崩 TTL 过期，通过 `tryAcquire` 重新抢租（保持原 `token` 兼容旧版 `/resume`）；
 * 3. 若当前 Redis 租约仍存在且归属同一 `runId`（如硬崩后 <60s 内 stall 触发），对当前值执行 CAS 替换；
 * 4. 若租约已被**不同 `runId`** 的新一轮对话占用，严格返回 `acquired: false`，绝不劫持新对话。
 */
export const acquireOrTakeoverChatGenerationLeaseForRecovery = async ({
  sourceType,
  sourceId,
  chatId,
  expectedValue,
  recovery,
  runId,
  epoch,
  onLeaseLost,
  onHeartbeat,
  ttlMs = CHAT_GENERATION_LEASE_TTL_MS,
  renewIntervalMs = CHAT_GENERATION_LEASE_RENEW_INTERVAL_MS
}: ChatGenerationLeaseParams & {
  expectedValue: string;
  recovery: ChatGenerationLeaseRecovery;
  runId: string;
  epoch: number;
  onLeaseLost?: () => void;
  onHeartbeat?: () => Promise<void> | void;
  ttlMs?: number;
  renewIntervalMs?: number;
}): Promise<WorkerChatGenerationLeaseHandle> => {
  if (expectedValue) {
    const direct = await takeoverChatGenerationLease({
      sourceType,
      sourceId,
      chatId,
      expectedValue,
      recovery,
      runId,
      epoch,
      onLeaseLost,
      onHeartbeat,
      ttlMs,
      renewIntervalMs
    });
    if (direct.acquired) return direct;
  }

  const params: ChatGenerationLeaseParams = { sourceType, sourceId, chatId };
  const parsedExpected = parseLeaseValue(expectedValue);
  const tokens = await generationLeaseCache.getTokens({
    sourceType,
    sourceId,
    chatIds: [chatId]
  });
  const currentRaw = tokens[0];

  if (!currentRaw) {
    const roundToken = parsedExpected.token || randomUUID();
    const workerLeaseValue = JSON.stringify({
      token: roundToken,
      ownerId: randomUUID(),
      recovery,
      runId,
      epoch,
      ...(parsedExpected.streamResumeEnabled === false ? { streamResumeEnabled: false } : {})
    });
    const acquisition = await generationLeaseCache.tryAcquire({
      params,
      token: workerLeaseValue,
      ttlMs
    });
    if (!acquisition.acquired) return UNACQUIRED_WORKER_LEASE;
    return startWorkerLeaseHeartbeat({
      params,
      workerLeaseValue,
      runId,
      epoch,
      onLeaseLost,
      onHeartbeat,
      ttlMs,
      renewIntervalMs
    });
  }

  const currentParsed = parseLeaseValue(currentRaw);
  const sameRun = isSameRunLease(currentParsed, {
    expectedToken: parsedExpected.token,
    runId
  });
  if (!sameRun) {
    logger.warn('Recovery worker refused to hijack chat generation lease owned by another run', {
      ...params,
      runId,
      epoch,
      currentRunId: currentParsed.runId
    });
    return UNACQUIRED_WORKER_LEASE;
  }
  // 严格校验代次单调递增：绝不允许旧/同代次（或迟到旧 job）强夺正在运行的高代次活跃租约。
  if ((currentParsed.epoch ?? 0) >= epoch) {
    logger.warn('Recovery worker refused non-monotonic lease takeover against active epoch', {
      ...params,
      runId,
      epoch,
      currentEpoch: currentParsed.epoch
    });
    return UNACQUIRED_WORKER_LEASE;
  }

  return takeoverChatGenerationLease({
    sourceType,
    sourceId,
    chatId,
    expectedValue: currentRaw,
    recovery,
    runId,
    epoch,
    onLeaseLost,
    onHeartbeat,
    ttlMs,
    renewIntervalMs
  });
};

const isSameRunLease = (
  current: ParsedChatGenerationLeaseValue,
  opts: { expectedToken?: string; runId: string }
): boolean =>
  current.runId !== undefined
    ? current.runId === opts.runId
    : opts.expectedToken !== undefined && current.token === opts.expectedToken;

/** 恢复异常时核实租约归属（owned 附带精确 CAS 释放器 / superseded 拒碰他轮 / unknown 保留恢复状态）。 */
export const inspectChatGenerationLeaseForRecoveryFailure = async (
  params: ChatGenerationLeaseParams & { expectedValue?: string; runId: string; epoch: number }
): Promise<
  | { ownership: 'owned'; release: () => Promise<void> }
  | { ownership: 'superseded' }
  | { ownership: 'unknown' }
> => {
  const { sourceType, sourceId, chatId, expectedValue, runId, epoch } = params;
  const scope = { sourceType, sourceId, chatId };
  const logMeta = { ...scope, runId, epoch };
  let currentRaw: string | null | undefined;
  try {
    currentRaw = (
      await generationLeaseCache.getTokens({ sourceType, sourceId, chatIds: [chatId] })
    )[0];
  } catch (error) {
    logger.warn('Failed to inspect chat generation lease ownership after recovery error', {
      ...logMeta,
      error
    });
    return { ownership: 'unknown' };
  }
  if (!currentRaw) return { ownership: 'owned', release: NOOP_RELEASE };

  const current = parseLeaseValue(currentRaw);
  const expectedToken = parseLeaseValue(expectedValue).token;
  if (!isSameRunLease(current, { expectedToken, runId }) || (current.epoch ?? 0) > epoch) {
    return { ownership: 'superseded' };
  }

  return {
    ownership: 'owned',
    release: async () => {
      await generationLeaseCache.release({ params: scope, token: currentRaw }).catch((error) => {
        logger.warn('Failed to release recovered chat generation lease after error', {
          ...logMeta,
          error
        });
      });
    }
  };
};

/** 中断收尾专用接租：先尝试接管，Redis 抛错时回查归属（确认同轮或空闲返回 CAS 释放器，他轮返回 false，未知原样抛错）。 */
export const acquireChatGenerationLeaseForSettlement = async (
  params: Parameters<typeof acquireOrTakeoverChatGenerationLeaseForRecovery>[0]
): Promise<WorkerChatGenerationLeaseHandle> => {
  try {
    return await acquireOrTakeoverChatGenerationLeaseForRecovery(params);
  } catch (leaseError) {
    const inspected = await inspectChatGenerationLeaseForRecoveryFailure(params);
    if (inspected.ownership === 'unknown') throw leaseError;
    return inspected.ownership === 'superseded'
      ? UNACQUIRED_WORKER_LEASE
      : { acquired: true, release: inspected.release, handoff: NOOP_HANDOFF };
  }
};

/**
 * 按完整租约值执行原子 Lua CAS 续期（仅当前 Redis 存储值与 `expectedValue` 精确一致时刷新 TTL），
 * 供停机交接与硬崩 stall 调度下一代次前延长租约窗口，防止继任代次排队期间租约过期。
 */
export const renewChatGenerationLeaseByToken = async ({
  sourceType,
  sourceId,
  chatId,
  expectedValue,
  ttlMs = CHAT_GENERATION_LEASE_TTL_MS
}: ChatGenerationLeaseParams & {
  expectedValue: string;
  ttlMs?: number;
}): Promise<boolean> => {
  if (!expectedValue) return false;
  try {
    return await generationLeaseCache.renew({
      params: { sourceType, sourceId, chatId },
      token: expectedValue,
      ttlMs
    });
  } catch (error) {
    logger.warn('Chat generation lease handoff renew failed', {
      sourceType,
      sourceId,
      chatId,
      error
    });
    return false;
  }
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
