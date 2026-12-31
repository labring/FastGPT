import {
  createRedisLogicalKey,
  redisCacheAdapter,
  RedisInvalidResponseError,
  type RedisCacheAdapter,
  type RedisLogicalKey
} from '../adapter';

const WORKFLOW_RUN_STATE_PREFIX = 'wf:run';

/** 运行状态键默认 TTL（秒），与 `wf:input:{runId}` 同为 10 分钟并在运行心跳期同步续期。 */
const WORKFLOW_RUN_STATE_TTL_SECONDS = 600;

/** 默认允许自动续跑的最大次数（停机交接与硬崩 stall 共计 3 次，对应 `epoch 1` 初跑 + `epoch 2..4` 续跑）。 */
export const MAX_WORKFLOW_RECOVERY_ATTEMPTS = 3;

/** 受控自动接管最高代次（`epoch 1` 初跑 + 最多 3 次自动续跑 = `epoch 4`）。 */
export const MAX_WORKFLOW_RECOVERY_EPOCHS = MAX_WORKFLOW_RECOVERY_ATTEMPTS + 1;

/**
 * 流通道允许出现的最大代次（含最高执行代次熔断封口时写入的终态收尾代次 `MAX_WORKFLOW_RECOVERY_EPOCHS + 1`）：
 * 执行与调度上限仍严格保持 `MAX_WORKFLOW_RECOVERY_EPOCHS`，但最高代次 stall 熔断时终态帧写在 `epoch + 1`，
 * 订阅者追平、轮询、重连探测与观察者回读须覆盖至该终态代次，避免漏收 Pub/Sub 时跳过终态。
 */
export const MAX_WORKFLOW_TERMINAL_STREAM_EPOCH = MAX_WORKFLOW_RECOVERY_EPOCHS + 1;

const getWorkflowRunStateKey = (runId: string): RedisLogicalKey =>
  createRedisLogicalKey({ namespace: WORKFLOW_RUN_STATE_PREFIX, segments: [runId] });

type WorkflowRunPhase = 'running' | 'scheduled' | 'terminal_sealed';

export type WorkflowRunRecoveryTrigger = 'shutdown' | 'stall';

export type WorkflowRunState = {
  phase: WorkflowRunPhase;
  epoch: number;
  scheduledEpoch: number;
  /** 当前代次是否存在尚未落备忘的在途可见流（流式节点首次吐字前置 true，成功落备忘后清回 false）。 */
  inFlightVisibleStream: boolean;
  /** 进入本续跑代次时，上一代中断瞬间是否残留未落备忘的在途可见流（区分场景 1 中途崩与场景 2 已备忘后崩）。 */
  recoveredWithDirtyVisibleStream: boolean;
  /** 触达热交互态（写入 `activeRun`）后置 true，关闭跨 Epoch 同 `runId` 自动重放并改走安全中断结算。 */
  nonReplayable?: boolean;
  reason?: string;
  leaseExpectedValue?: string;
  usageId?: string;
  chatId?: string;
  responseChatItemId?: string;
  humanDataId?: string;
};

type WorkflowRunRecoveryPlanDecision =
  | 'schedule'
  | 'already_scheduled'
  | 'rejected'
  | 'settle_interrupted'
  | 'stale_epoch'
  | 'missing';

export type WorkflowRunRecoveryReason =
  | 'ok'
  | 'max_epochs'
  | 'non_replayable'
  | 'terminal_sealed'
  | 'stale_epoch'
  | 'missing';

type WorkflowRunRecoveryPlanResult = {
  decision: WorkflowRunRecoveryPlanDecision;
  reason: WorkflowRunRecoveryReason;
  epoch: number;
  state?: WorkflowRunState;
};

type WorkflowRunActivationDecision = 'activated' | 'stale_epoch' | 'missing';

type WorkflowRunActivationResult = {
  decision: WorkflowRunActivationDecision;
  reason: WorkflowRunRecoveryReason;
  epoch: number;
  state?: WorkflowRunState;
};

/** 按代次更新或终态认领状态的三态返回：显式区分「已生效」「确定冲突（代次或阶段变更）」「键缺失（状态未决）」。 */
export type WorkflowRunStateMutationStatus = 'ok' | 'conflict' | 'missing';

const INIT_WORKFLOW_RUN_STATE_SCRIPT = `
-- wf:run:init
if redis.call("EXISTS", KEYS[1]) == 1 then
  return 0
end
redis.call(
  "HSET",
  KEYS[1],
  "phase", "running",
  "epoch", ARGV[1],
  "scheduledEpoch", "0",
  "inFlightVisibleStream", "0",
  "recoveredWithDirtyVisibleStream", "0",
  "nonReplayable", "0",
  "reason", "",
  "leaseExpectedValue", ARGV[3],
  "usageId", ARGV[4],
  "chatId", ARGV[5],
  "responseChatItemId", ARGV[6],
  "humanDataId", ARGV[7]
)
redis.call("EXPIRE", KEYS[1], tonumber(ARGV[2]))
return 1
`;

const SET_IN_FLIGHT_VISIBLE_STREAM_SCRIPT = `
-- wf:run:visible
if redis.call("EXISTS", KEYS[1]) == 0 then
  return 0
end
if redis.call("HGET", KEYS[1], "phase") ~= "running" then
  return 0
end
local curEpoch = tonumber(redis.call("HGET", KEYS[1], "epoch") or "0")
if curEpoch ~= tonumber(ARGV[1]) then
  return 0
end
redis.call("HSET", KEYS[1], "inFlightVisibleStream", ARGV[3])
redis.call("EXPIRE", KEYS[1], tonumber(ARGV[2]))
return 1
`;

const MARK_NON_REPLAYABLE_SCRIPT = `
-- wf:run:non_replayable
if redis.call("EXISTS", KEYS[1]) == 0 then
  return -1
end
if redis.call("HGET", KEYS[1], "phase") ~= "running" then
  return 0
end
if ARGV[1] ~= "" and tonumber(redis.call("HGET", KEYS[1], "epoch") or "0") ~= tonumber(ARGV[1]) then
  return 0
end
redis.call("HSET", KEYS[1], "nonReplayable", "1")
redis.call("EXPIRE", KEYS[1], tonumber(ARGV[2]))
return 1
`;

const PATCH_WORKFLOW_RUN_STATE_SCRIPT = `
-- wf:run:patch
if redis.call("EXISTS", KEYS[1]) == 0 then
  return -1
end
if redis.call("HGET", KEYS[1], "phase") ~= "running" then
  return 0
end
local curEpoch = tonumber(redis.call("HGET", KEYS[1], "epoch") or "0")
if curEpoch ~= tonumber(ARGV[1]) then
  return 0
end
for i = 3, #ARGV, 2 do
  redis.call("HSET", KEYS[1], ARGV[i], ARGV[i + 1])
end
redis.call("EXPIRE", KEYS[1], tonumber(ARGV[2]))
return 1
`;

const PLAN_WORKFLOW_RECOVERY_SCRIPT = `
-- wf:run:plan_recovery
local fromEpoch = tonumber(ARGV[1])
local maxEpochs = tonumber(ARGV[2])
local trigger = ARGV[3]
local nextLease = ARGV[4]
local ttlSeconds = tonumber(ARGV[5])
if redis.call("EXISTS", KEYS[1]) == 0 then
  return {"missing", "missing", tostring(fromEpoch + 1), "", "0", "0", "", "", "", "", "", "", "0"}
end
local phase = redis.call("HGET", KEYS[1], "phase") or ""
local curEpoch = tonumber(redis.call("HGET", KEYS[1], "epoch") or "0")
local scheduledEpoch = tonumber(redis.call("HGET", KEYS[1], "scheduledEpoch") or "0")
local inFlightVisible = redis.call("HGET", KEYS[1], "inFlightVisibleStream") or "0"
local recoveredDirty = redis.call("HGET", KEYS[1], "recoveredWithDirtyVisibleStream") or "0"
local nonReplayable = redis.call("HGET", KEYS[1], "nonReplayable") or "0"
local prevReason = redis.call("HGET", KEYS[1], "reason") or ""
local leaseVal = redis.call("HGET", KEYS[1], "leaseExpectedValue") or ""
local usageId = redis.call("HGET", KEYS[1], "usageId") or ""
local chatId = redis.call("HGET", KEYS[1], "chatId") or ""
local responseChatItemId = redis.call("HGET", KEYS[1], "responseChatItemId") or ""
local humanDataId = redis.call("HGET", KEYS[1], "humanDataId") or ""

if curEpoch ~= fromEpoch then
  return {"stale_epoch", "stale_epoch", tostring(curEpoch), phase, inFlightVisible, recoveredDirty, prevReason, leaseVal, usageId, chatId, responseChatItemId, humanDataId, nonReplayable}
end

if phase == "scheduled" then
  -- 同代次已登记 scheduled(fromEpoch + 1) 后在下一代入队前宕机：stall 触发时放行交由调度器核对目标 Job，缺失则补投，已接管/封口则让位。
  if trigger == "stall" and scheduledEpoch == fromEpoch + 1 then
    if fromEpoch >= maxEpochs then
      redis.call("HSET", KEYS[1], "epoch", tostring(scheduledEpoch), "scheduledEpoch", "0", "phase", "terminal_sealed", "reason", "max_epochs")
      redis.call("EXPIRE", KEYS[1], ttlSeconds)
      return {"settle_interrupted", "max_epochs", tostring(scheduledEpoch), "terminal_sealed", inFlightVisible, recoveredDirty, "max_epochs", leaseVal, usageId, chatId, responseChatItemId, humanDataId, nonReplayable}
    end
    redis.call("EXPIRE", KEYS[1], ttlSeconds)
    return {"already_scheduled", "ok", tostring(scheduledEpoch), "scheduled", inFlightVisible, recoveredDirty, prevReason, leaseVal, usageId, chatId, responseChatItemId, humanDataId, nonReplayable}
  end
  return {"stale_epoch", "stale_epoch", tostring(curEpoch), phase, inFlightVisible, recoveredDirty, prevReason, leaseVal, usageId, chatId, responseChatItemId, humanDataId, nonReplayable}
end

if phase == "terminal_sealed" then
  if trigger == "shutdown" or prevReason == "zombie_timeout" then
    return {"stale_epoch", "stale_epoch", tostring(curEpoch), phase, inFlightVisible, recoveredDirty, prevReason, leaseVal, usageId, chatId, responseChatItemId, humanDataId, nonReplayable}
  end
  -- 上代 Worker 在 claimTerminal 封口后、DB 提交前硬崩：推进代次并走中断收敛，由 DB 代次 CAS 决定是否补记中断。
  local nextEpoch = fromEpoch + 1
  redis.call("HSET", KEYS[1], "epoch", tostring(nextEpoch), "scheduledEpoch", "0", "phase", "terminal_sealed")
  redis.call("EXPIRE", KEYS[1], ttlSeconds)
  return {"settle_interrupted", "terminal_sealed", tostring(nextEpoch), "terminal_sealed", inFlightVisible, recoveredDirty, prevReason, leaseVal, usageId, chatId, responseChatItemId, humanDataId, nonReplayable}
end

if phase ~= "running" then
  return {"stale_epoch", "stale_epoch", tostring(curEpoch), phase, inFlightVisible, recoveredDirty, prevReason, leaseVal, usageId, chatId, responseChatItemId, humanDataId, nonReplayable}
end

if nonReplayable == "1" then
  if trigger == "shutdown" then
    return {"rejected", "non_replayable", tostring(curEpoch), phase, inFlightVisible, recoveredDirty, prevReason, leaseVal, usageId, chatId, responseChatItemId, humanDataId, nonReplayable}
  end
  local nextEpoch = fromEpoch + 1
  redis.call("HSET", KEYS[1], "epoch", tostring(nextEpoch), "scheduledEpoch", "0", "phase", "terminal_sealed", "reason", "non_replayable")
  redis.call("EXPIRE", KEYS[1], ttlSeconds)
  return {"settle_interrupted", "non_replayable", tostring(nextEpoch), "terminal_sealed", inFlightVisible, recoveredDirty, "non_replayable", leaseVal, usageId, chatId, responseChatItemId, humanDataId, nonReplayable}
end

if fromEpoch >= maxEpochs then
  if trigger == "shutdown" then
    -- 优雅停机达到续跑上限时保持 running 态，由当前存活 Worker 立即用内存结果执行 claimTerminal + 落盘 interrupted。
    return {"rejected", "max_epochs", tostring(curEpoch), phase, inFlightVisible, recoveredDirty, prevReason, leaseVal, usageId, chatId, responseChatItemId, humanDataId, nonReplayable}
  end
  local nextEpoch = fromEpoch + 1
  redis.call("HSET", KEYS[1], "epoch", tostring(nextEpoch), "scheduledEpoch", "0", "phase", "terminal_sealed", "reason", "max_epochs")
  redis.call("EXPIRE", KEYS[1], ttlSeconds)
  return {"settle_interrupted", "max_epochs", tostring(nextEpoch), "terminal_sealed", inFlightVisible, recoveredDirty, "max_epochs", leaseVal, usageId, chatId, responseChatItemId, humanDataId, nonReplayable}
end

local nextEpoch = fromEpoch + 1
redis.call("HSET", KEYS[1], "phase", "scheduled", "scheduledEpoch", tostring(nextEpoch), "reason", trigger)
if nextLease ~= "" then
  redis.call("HSET", KEYS[1], "leaseExpectedValue", nextLease)
  leaseVal = nextLease
end
redis.call("EXPIRE", KEYS[1], ttlSeconds)
return {"schedule", "ok", tostring(nextEpoch), "scheduled", inFlightVisible, recoveredDirty, trigger, leaseVal, usageId, chatId, responseChatItemId, humanDataId, nonReplayable}
`;

const ROLLBACK_SCHEDULED_RECOVERY_SCRIPT = `
-- wf:run:rollback_schedule
if redis.call("EXISTS", KEYS[1]) == 0 then
  return 0
end
if redis.call("HGET", KEYS[1], "phase") ~= "scheduled" then
  return 0
end
local curEpoch = tonumber(redis.call("HGET", KEYS[1], "epoch") or "0")
local scheduledEpoch = tonumber(redis.call("HGET", KEYS[1], "scheduledEpoch") or "0")
local expectedFromEpoch = tonumber(ARGV[1])
if curEpoch ~= expectedFromEpoch or scheduledEpoch ~= expectedFromEpoch + 1 then
  return 0
end
redis.call("HSET", KEYS[1], "phase", "running", "scheduledEpoch", "0", "reason", "")
redis.call("EXPIRE", KEYS[1], tonumber(ARGV[2]))
return 1
`;

const ACTIVATE_SCHEDULED_EPOCH_SCRIPT = `
-- wf:run:activate
local targetEpoch = tonumber(ARGV[1])
local ttlSeconds = tonumber(ARGV[2])
if redis.call("EXISTS", KEYS[1]) == 0 then
  return {"missing", "missing", tostring(targetEpoch), "", "0", "0", "", "", "", "", "", "", "0"}
end
local phase = redis.call("HGET", KEYS[1], "phase") or ""
local curEpoch = tonumber(redis.call("HGET", KEYS[1], "epoch") or "0")
local scheduledEpoch = tonumber(redis.call("HGET", KEYS[1], "scheduledEpoch") or "0")
local prevInFlightVisible = redis.call("HGET", KEYS[1], "inFlightVisibleStream") or "0"
local prevRecoveredDirty = redis.call("HGET", KEYS[1], "recoveredWithDirtyVisibleStream") or "0"
local nonReplayable = redis.call("HGET", KEYS[1], "nonReplayable") or "0"
local prevReason = redis.call("HGET", KEYS[1], "reason") or ""
local leaseVal = redis.call("HGET", KEYS[1], "leaseExpectedValue") or ""
local usageId = redis.call("HGET", KEYS[1], "usageId") or ""
local chatId = redis.call("HGET", KEYS[1], "chatId") or ""
local responseChatItemId = redis.call("HGET", KEYS[1], "responseChatItemId") or ""
local humanDataId = redis.call("HGET", KEYS[1], "humanDataId") or ""

if phase ~= "scheduled" or scheduledEpoch ~= targetEpoch then
  return {"stale_epoch", "stale_epoch", tostring(curEpoch), phase, prevInFlightVisible, prevRecoveredDirty, prevReason, leaseVal, usageId, chatId, responseChatItemId, humanDataId, nonReplayable}
end

local nextRecoveredDirty = (prevInFlightVisible == "1" or prevRecoveredDirty == "1") and "1" or "0"
redis.call(
  "HSET",
  KEYS[1],
  "phase", "running",
  "epoch", tostring(targetEpoch),
  "scheduledEpoch", "0",
  "inFlightVisibleStream", "0",
  "recoveredWithDirtyVisibleStream", nextRecoveredDirty
)
redis.call("EXPIRE", KEYS[1], ttlSeconds)
return {"activated", "ok", tostring(targetEpoch), "running", "0", nextRecoveredDirty, prevReason, leaseVal, usageId, chatId, responseChatItemId, humanDataId, nonReplayable}
`;

const CLAIM_TERMINAL_IF_EPOCH_MATCHES_SCRIPT = `
-- wf:run:claim_terminal
if redis.call("EXISTS", KEYS[1]) == 0 then
  return -1
end
if redis.call("HGET", KEYS[1], "phase") ~= "running" then
  return 0
end
local curEpoch = tonumber(redis.call("HGET", KEYS[1], "epoch") or "0")
if curEpoch ~= tonumber(ARGV[1]) then
  return 0
end
redis.call("HSET", KEYS[1], "phase", "terminal_sealed", "scheduledEpoch", "0")
if ARGV[2] ~= "" then
  redis.call("HSET", KEYS[1], "reason", ARGV[2])
end
redis.call("EXPIRE", KEYS[1], tonumber(ARGV[3]))
return 1
`;

const DELETE_STATE_IF_EPOCH_MATCHES_SCRIPT = `
-- wf:run:delete_if_epoch
if redis.call("EXISTS", KEYS[1]) == 0 then
  return 0
end
if redis.call("HGET", KEYS[1], "phase") == "scheduled" then
  return 0
end
local curEpoch = tonumber(redis.call("HGET", KEYS[1], "epoch") or "0")
if curEpoch ~= tonumber(ARGV[1]) then
  return 0
end
return redis.call("DEL", KEYS[1])
`;

const SEAL_WORKFLOW_RUN_STATE_SCRIPT = `
-- wf:run:seal
if redis.call("EXISTS", KEYS[1]) == 0 then
  redis.call(
    "HSET",
    KEYS[1],
    "phase", "terminal_sealed",
    "epoch", "1",
    "scheduledEpoch", "0",
    "inFlightVisibleStream", "0",
    "recoveredWithDirtyVisibleStream", "0",
    "nonReplayable", "0",
    "reason", ARGV[1]
  )
else
  redis.call("HSET", KEYS[1], "phase", "terminal_sealed", "scheduledEpoch", "0")
  if ARGV[1] ~= "" then
    redis.call("HSET", KEYS[1], "reason", ARGV[1])
  end
end
redis.call("EXPIRE", KEYS[1], tonumber(ARGV[2]))
return 1
`;

export type WorkflowRunStateRedisClient = Pick<
  RedisCacheAdapter,
  'evalScript' | 'getHashAll' | 'expire'
>;

type WorkflowRunStateStoreOptions = {
  redis?: WorkflowRunStateRedisClient;
  ttlSeconds?: number;
};

const parseOptionalNonEmpty = (raw: string | undefined): string | undefined =>
  raw && raw.length > 0 ? raw : undefined;

const parsePhase = (raw: string | undefined, operation: string): WorkflowRunPhase => {
  if (raw === 'running' || raw === 'scheduled' || raw === 'terminal_sealed') {
    return raw;
  }
  throw new RedisInvalidResponseError({
    operation,
    message: `Unexpected workflow run phase: ${String(raw)}`
  });
};

const parseStateMutationStatus = (
  result: unknown,
  operation: string
): WorkflowRunStateMutationStatus => {
  if (result === 1) return 'ok';
  if (result === 0) return 'conflict';
  if (result === -1) return 'missing';
  throw new RedisInvalidResponseError({
    operation,
    message: `Unexpected Lua mutation status for ${operation}: ${String(result)}`
  });
};

const parseHashToRunState = (fields: Record<string, string>): WorkflowRunState | undefined => {
  if (Object.keys(fields).length === 0) return undefined;
  const epoch = Number(fields.epoch);
  const scheduledEpoch = Number(fields.scheduledEpoch ?? '0');
  if (
    !Number.isSafeInteger(epoch) ||
    epoch <= 0 ||
    !Number.isSafeInteger(scheduledEpoch) ||
    scheduledEpoch < 0
  ) {
    throw new RedisInvalidResponseError({
      operation: 'workflowRunState.getState',
      message: 'Workflow run state hash contains invalid numeric fields'
    });
  }
  const phase = parsePhase(fields.phase, 'workflowRunState.getState');
  return {
    phase,
    epoch,
    scheduledEpoch,
    inFlightVisibleStream: fields.inFlightVisibleStream === '1',
    recoveredWithDirtyVisibleStream: fields.recoveredWithDirtyVisibleStream === '1',
    nonReplayable: fields.nonReplayable === '1',
    ...(parseOptionalNonEmpty(fields.reason) ? { reason: fields.reason } : {}),
    ...(parseOptionalNonEmpty(fields.leaseExpectedValue)
      ? { leaseExpectedValue: fields.leaseExpectedValue }
      : {}),
    ...(parseOptionalNonEmpty(fields.usageId) ? { usageId: fields.usageId } : {}),
    ...(parseOptionalNonEmpty(fields.chatId) ? { chatId: fields.chatId } : {}),
    ...(parseOptionalNonEmpty(fields.responseChatItemId)
      ? { responseChatItemId: fields.responseChatItemId }
      : {}),
    ...(parseOptionalNonEmpty(fields.humanDataId) ? { humanDataId: fields.humanDataId } : {})
  };
};

/** 只读遍历仍可跨代续跑的单号，包括停机交接给下一代的定时任务。 */
export async function* iterateRecoverableUsageIds(batchSize: number) {
  const prefix = createRedisLogicalKey({ namespace: WORKFLOW_RUN_STATE_PREFIX });
  for await (const keys of redisCacheAdapter.iterateByPrefix({ prefix, batchSize })) {
    for (const key of keys) {
      const state = parseHashToRunState(await redisCacheAdapter.getHashAll(key));
      if (state?.usageId && state.phase !== 'terminal_sealed') yield state.usageId;
    }
  }
}

const parseTupleState = ({
  result,
  fallbackEpoch,
  operation
}: {
  result: unknown[];
  fallbackEpoch: number;
  operation: string;
}): { epoch: number; state?: WorkflowRunState } => {
  const decision = String(result[0]);
  const rawEpoch = Number(result[2]);
  const epoch = Number.isSafeInteger(rawEpoch) && rawEpoch > 0 ? rawEpoch : fallbackEpoch;
  if (decision === 'missing') {
    return { epoch };
  }
  const phase = parsePhase(String(result[3] ?? ''), operation);
  // Lua 在 schedule / already_scheduled 下将 result[2] 返回为目标代次（scheduledEpoch），
  // 而在 stale_epoch 等冲突分支下返回当前代次（curEpoch）；按 decision 精确还原真实的 (epoch, scheduledEpoch)。
  const isScheduledTargetEpoch =
    phase === 'scheduled' && (decision === 'schedule' || decision === 'already_scheduled');
  const effectiveStateEpoch = isScheduledTargetEpoch ? Math.max(1, epoch - 1) : epoch;
  const scheduledEpoch = phase !== 'scheduled' ? 0 : isScheduledTargetEpoch ? epoch : epoch + 1;
  const reason = parseOptionalNonEmpty(String(result[6] ?? ''));
  const leaseExpectedValue = parseOptionalNonEmpty(String(result[7] ?? ''));
  const usageId = parseOptionalNonEmpty(String(result[8] ?? ''));
  const chatId = parseOptionalNonEmpty(String(result[9] ?? ''));
  const responseChatItemId = parseOptionalNonEmpty(String(result[10] ?? ''));
  const humanDataId = parseOptionalNonEmpty(String(result[11] ?? ''));
  return {
    epoch,
    state: {
      phase,
      epoch: effectiveStateEpoch,
      scheduledEpoch,
      inFlightVisibleStream: String(result[4]) === '1',
      recoveredWithDirtyVisibleStream: String(result[5]) === '1',
      nonReplayable: String(result[12] ?? '0') === '1',
      ...(reason ? { reason } : {}),
      ...(leaseExpectedValue ? { leaseExpectedValue } : {}),
      ...(usageId ? { usageId } : {}),
      ...(chatId ? { chatId } : {}),
      ...(responseChatItemId ? { responseChatItemId } : {}),
      ...(humanDataId ? { humanDataId } : {})
    }
  };
};

/**
 * 阶段二工作流多代次运行状态机存储（`wf:run:{runId}`，走主 `REDIS_URL` 与 `wf:input:{runId}` 同生命周期）。
 *
 * 严格维护极简 3 态模型（`running` → `scheduled` → `running(E+1)` / `terminal_sealed`）：
 * 1. 每代次独立对应一个 BullMQ Job `job(runId, E)`；停机交接与硬崩 stall 统一通过 `planRecovery` 进入 `scheduled` 态，
 *    进入 `scheduled` 态瞬间即刻阻断旧代次 `E` 的元数据写回与终态认领；
 * 2. 后端对 V1/V2 统一允许自动续跑至上限（默认最多 3 次，不再因 `visibleStream` 阻断后台续跑与落库）；
 * 3. 通过 `inFlightVisibleStream`（流式节点开始吐字置 1，该节点落备忘后清 0）与激活期锁存的
 *    `recoveredWithDirtyVisibleStream` 精准区分场景 1（流式节点中途崩溃）与场景 2（流式节点已备忘、下游崩溃），
 *    供纯追加 SSE 客户端在不拼接脏文本的前提下按场景决定无缝续流或报错断连。
 */
export class WorkflowRunStateStore {
  private readonly redis: WorkflowRunStateRedisClient;
  private readonly ttlSeconds: number;

  constructor({
    redis = redisCacheAdapter,
    ttlSeconds = WORKFLOW_RUN_STATE_TTL_SECONDS
  }: WorkflowRunStateStoreOptions = {}) {
    this.redis = redis;
    this.ttlSeconds = ttlSeconds;
  }

  /** 原子初始化运行状态（仅在键不存在时写入，返回 false 表示已有并发投递初始化过）。 */
  async initRun({
    runId,
    epoch = 1,
    leaseExpectedValue = '',
    usageId = '',
    chatId = '',
    responseChatItemId = '',
    humanDataId = ''
  }: {
    runId: string;
    epoch?: number;
    leaseExpectedValue?: string;
    usageId?: string;
    chatId?: string;
    responseChatItemId?: string;
    humanDataId?: string;
  }): Promise<boolean> {
    const result = await this.redis.evalScript({
      script: INIT_WORKFLOW_RUN_STATE_SCRIPT,
      keys: [getWorkflowRunStateKey(runId)],
      args: [
        epoch,
        this.ttlSeconds,
        leaseExpectedValue,
        usageId,
        chatId,
        responseChatItemId,
        humanDataId
      ]
    });
    return result === 1;
  }

  /** 读取当前运行状态快照；缺失或已过期时返回 undefined。 */
  async getState(runId: string): Promise<WorkflowRunState | undefined> {
    const raw = await this.redis.getHashAll(getWorkflowRunStateKey(runId));
    return parseHashToRunState(raw);
  }

  /** 原子更新当前代次的在途未备忘可见流状态（流式节点首次吐字前置 `true`，节点落备忘成功后清回 `false`）。 */
  async setInFlightVisibleStream({
    runId,
    epoch,
    inFlight
  }: {
    runId: string;
    epoch: number;
    inFlight: boolean;
  }): Promise<boolean> {
    const result = await this.redis.evalScript({
      script: SET_IN_FLIGHT_VISIBLE_STREAM_SCRIPT,
      keys: [getWorkflowRunStateKey(runId)],
      args: [epoch, this.ttlSeconds, inFlight ? '1' : '0']
    });
    return result === 1;
  }

  /** 原子标记当前运行已触达热交互态不可跨 Epoch 重放（单调置 `'1'`，显式区分 `ok` / `conflict` / `missing`）。 */
  async markNonReplayable(runId: string, epoch?: number): Promise<WorkflowRunStateMutationStatus> {
    if (!runId) return 'missing';
    const result = await this.redis.evalScript({
      script: MARK_NON_REPLAYABLE_SCRIPT,
      keys: [getWorkflowRunStateKey(runId)],
      args: [epoch !== undefined ? String(epoch) : '', this.ttlSeconds]
    });
    return parseStateMutationStatus(result, 'workflowRunState.markNonReplayable');
  }

  /** 按代次增量更新跨代续跑元数据（显式区分 `ok` / `conflict` / `missing`）。 */
  async patchMetadata({
    runId,
    epoch,
    leaseExpectedValue,
    usageId,
    chatId,
    responseChatItemId,
    humanDataId
  }: {
    runId: string;
    epoch: number;
    leaseExpectedValue?: string;
    usageId?: string;
    chatId?: string;
    responseChatItemId?: string;
    humanDataId?: string;
  }): Promise<WorkflowRunStateMutationStatus> {
    const pairs: string[] = [];
    if (leaseExpectedValue !== undefined) pairs.push('leaseExpectedValue', leaseExpectedValue);
    if (usageId !== undefined) pairs.push('usageId', usageId);
    if (chatId !== undefined) pairs.push('chatId', chatId);
    if (responseChatItemId !== undefined) pairs.push('responseChatItemId', responseChatItemId);
    if (humanDataId !== undefined) pairs.push('humanDataId', humanDataId);
    if (pairs.length === 0) return 'ok';

    const result = await this.redis.evalScript({
      script: PATCH_WORKFLOW_RUN_STATE_SCRIPT,
      keys: [getWorkflowRunStateKey(runId)],
      args: [epoch, this.ttlSeconds, ...pairs]
    });
    return parseStateMutationStatus(result, 'workflowRunState.patchMetadata');
  }

  /**
   * 停机交接（`trigger: 'shutdown'`）与 Worker 硬崩停滞（`trigger: 'stall'`）共用的统一原子恢复裁决：
   * - 未达上限时一律原子切换至 `phase = 'scheduled', scheduledEpoch = fromEpoch + 1`（即刻阻断旧代次终态提交）；
   * - 达上限拒绝时：停机路径返回 `'rejected'` 留给存活 Worker 本地收尾，硬崩路径推进代次封口并返回 `'settle_interrupted'`。
   */
  async planRecovery({
    runId,
    fromEpoch,
    trigger,
    maxEpochs = MAX_WORKFLOW_RECOVERY_EPOCHS,
    leaseExpectedValue = ''
  }: {
    runId: string;
    fromEpoch: number;
    trigger: WorkflowRunRecoveryTrigger;
    maxEpochs?: number;
    leaseExpectedValue?: string;
  }): Promise<WorkflowRunRecoveryPlanResult> {
    const result = await this.redis.evalScript({
      script: PLAN_WORKFLOW_RECOVERY_SCRIPT,
      keys: [getWorkflowRunStateKey(runId)],
      args: [fromEpoch, maxEpochs, trigger, leaseExpectedValue, this.ttlSeconds]
    });
    if (!Array.isArray(result) || result.length < 12) {
      throw new RedisInvalidResponseError({
        operation: 'workflowRunState.planRecovery',
        message: 'Unexpected Lua response for workflow recovery planning'
      });
    }
    const decision = String(result[0]) as WorkflowRunRecoveryPlanDecision;
    const reason = String(result[1]) as WorkflowRunRecoveryReason;
    const { epoch, state } = parseTupleState({
      result,
      fallbackEpoch: fromEpoch + 1,
      operation: 'workflowRunState.planRecovery'
    });
    return {
      decision,
      reason,
      epoch,
      ...(state ? { state } : {})
    };
  }

  /** 确认下一代次 Job 未入队时，将 `scheduled(fromEpoch + 1)` 原子回滚为 `running(fromEpoch)`。 */
  async rollbackScheduledRecovery({
    runId,
    fromEpoch
  }: {
    runId: string;
    fromEpoch: number;
  }): Promise<boolean> {
    const result = await this.redis.evalScript({
      script: ROLLBACK_SCHEDULED_RECOVERY_SCRIPT,
      keys: [getWorkflowRunStateKey(runId)],
      args: [fromEpoch, this.ttlSeconds]
    });
    return result === 1;
  }

  /** 继任代次 `job(runId, targetEpoch)` 启动时原子激活 `scheduled(targetEpoch) → running(targetEpoch)` 并锁存上代在途可见流状态。 */
  async activateScheduledEpoch({
    runId,
    targetEpoch
  }: {
    runId: string;
    targetEpoch: number;
  }): Promise<WorkflowRunActivationResult> {
    const result = await this.redis.evalScript({
      script: ACTIVATE_SCHEDULED_EPOCH_SCRIPT,
      keys: [getWorkflowRunStateKey(runId)],
      args: [targetEpoch, this.ttlSeconds]
    });
    if (!Array.isArray(result) || result.length < 12) {
      throw new RedisInvalidResponseError({
        operation: 'workflowRunState.activateScheduledEpoch',
        message: 'Unexpected Lua response for workflow scheduled epoch activation'
      });
    }
    const decision = String(result[0]) as WorkflowRunActivationDecision;
    const reason = String(result[1]) as WorkflowRunRecoveryReason;
    const { epoch, state } = parseTupleState({
      result,
      fallbackEpoch: targetEpoch,
      operation: 'workflowRunState.activateScheduledEpoch'
    });
    return {
      decision,
      reason,
      epoch,
      ...(state ? { state } : {})
    };
  }

  /** 运行心跳期同步续期状态键 TTL，避免长任务超 10 分钟后状态提前过期。 */
  async touchState(runId: string): Promise<boolean> {
    return this.redis.expire({
      key: getWorkflowRunStateKey(runId),
      ttlSeconds: this.ttlSeconds
    });
  }

  /** 原子封口运行状态（供观察者防假死超时阻断迟到 Stall Worker 续跑）。 */
  async sealTerminal({
    runId,
    reason = 'terminal',
    ttlSeconds = 180
  }: {
    runId: string;
    reason?: string;
    ttlSeconds?: number;
  }): Promise<boolean> {
    const result = await this.redis.evalScript({
      script: SEAL_WORKFLOW_RUN_STATE_SCRIPT,
      keys: [getWorkflowRunStateKey(runId)],
      args: [reason, ttlSeconds]
    });
    return result === 1;
  }

  /**
   * 按预期代次原子认领终态发布与清理权（显式区分 `ok` / `conflict` / `missing`）：
   * 仅当键存在、`phase === 'running'` 且 `epoch === expectedEpoch` 时置 `phase = 'terminal_sealed'` 并返回 `ok`。
   */
  async claimTerminalIfEpochMatches({
    runId,
    expectedEpoch,
    reason = 'terminal',
    ttlSeconds = 180
  }: {
    runId: string;
    expectedEpoch: number;
    reason?: string;
    ttlSeconds?: number;
  }): Promise<WorkflowRunStateMutationStatus> {
    const result = await this.redis.evalScript({
      script: CLAIM_TERMINAL_IF_EPOCH_MATCHES_SCRIPT,
      keys: [getWorkflowRunStateKey(runId)],
      args: [expectedEpoch, reason, ttlSeconds]
    });
    return parseStateMutationStatus(result, 'workflowRunState.claimTerminalIfEpochMatches');
  }

  /** 按预期代次条件删除状态键：仅当 `epoch === expectedEpoch` 且未处于 `scheduled` 时删除。 */
  async deleteStateIfEpochMatches({
    runId,
    expectedEpoch
  }: {
    runId: string;
    expectedEpoch: number;
  }): Promise<boolean> {
    const result = await this.redis.evalScript({
      script: DELETE_STATE_IF_EPOCH_MATCHES_SCRIPT,
      keys: [getWorkflowRunStateKey(runId)],
      args: [expectedEpoch]
    });
    return result === 1;
  }
}

export const workflowRunStateStore = new WorkflowRunStateStore();

export const markWorkflowRunNonReplayable = (
  runId: string,
  epoch?: number
): Promise<WorkflowRunStateMutationStatus> => workflowRunStateStore.markNonReplayable(runId, epoch);
