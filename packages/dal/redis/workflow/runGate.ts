import {
  createRedisLogicalKey,
  redisCacheAdapter,
  RedisInvalidResponseError,
  type RedisCacheAdapter,
  type RedisLogicalKey
} from '../adapter';

const WORKFLOW_RUN_GATE_PREFIX = 'wf:gate';

/** 运行双闸门键默认 TTL（秒），与 `wf:input:{runId}` 同为 10 分钟并在运行心跳期同步续期。 */
export const WORKFLOW_RUN_GATE_TTL_SECONDS = 600;

/** 受控自动接管最高代次（epoch 1 首次执行 + 最多 1 次停机交接/硬崩 stall 自动接管 = epoch 2）。 */
export const MAX_WORKFLOW_RECOVERY_EPOCHS = 2;

/** 节点备忘默认有效窗口（24 小时），与 `chat_step_memos.expiresAt` 对齐；超过窗口严禁自动接管。 */
export const WORKFLOW_RUN_MEMO_TTL_MS = 24 * 60 * 60 * 1000;

export const getWorkflowRunGateKey = (runId: string): RedisLogicalKey =>
  createRedisLogicalKey({ namespace: WORKFLOW_RUN_GATE_PREFIX, segments: [runId] });

export type WorkflowRunGateState = {
  epoch: number;
  hasEmittedVisibleStream: boolean;
  inFlightWriteCount: number;
  handoffRequested: boolean;
  terminalSealed?: boolean;
  memoExpiresAtMs?: number;
  handoffReason?: string;
  leaseExpectedValue?: string;
  usageId?: string;
  chatId?: string;
  responseChatItemId?: string;
  humanDataId?: string;
};

export type WorkflowRunHandoffRejectionReason =
  | 'missing'
  | 'stale_epoch'
  | 'visible_stream'
  | 'in_flight_write'
  | 'max_epochs'
  | 'memo_expired';

export type WorkflowRunHandoffDecision =
  | { allowed: true; reason: 'ok' }
  | { allowed: false; reason: WorkflowRunHandoffRejectionReason };

export type WorkflowRunTakeoverDecisionKind =
  | 'resume'
  | 'redline_interrupted'
  | 'stale_epoch'
  | 'missing';

export type WorkflowRunTakeoverReason =
  | 'ok'
  | 'visible_stream'
  | 'in_flight_write'
  | 'max_epochs'
  | 'memo_expired'
  | 'terminal_sealed'
  | 'stale_epoch'
  | 'missing';

export type WorkflowRunTakeoverClaimResult = {
  decision: WorkflowRunTakeoverDecisionKind;
  reason: WorkflowRunTakeoverReason;
  epoch: number;
  gate?: WorkflowRunGateState;
};

/** 按代次更新或终态认领闸门的三态返回：显式区分「已生效」「确定冲突（代次变更或已封口）」「键缺失（状态未决）」。 */
export type WorkflowRunGateMutationStatus = 'ok' | 'conflict' | 'missing';

const INIT_WORKFLOW_RUN_GATE_SCRIPT = `
-- wf:gate:init
if redis.call("EXISTS", KEYS[1]) == 1 then
  return 0
end
redis.call(
  "HSET",
  KEYS[1],
  "epoch", ARGV[1],
  "hasEmittedVisibleStream", "0",
  "inFlightWriteCount", "0",
  "handoffRequested", "0",
  "terminalSealed", "0",
  "handoffReason", "",
  "leaseExpectedValue", ARGV[3],
  "usageId", ARGV[4],
  "chatId", ARGV[5],
  "responseChatItemId", ARGV[6],
  "humanDataId", ARGV[7],
  "memoExpiresAtMs", ARGV[8]
)
redis.call("EXPIRE", KEYS[1], tonumber(ARGV[2]))
return 1
`;

const MARK_VISIBLE_STREAM_EMITTED_SCRIPT = `
-- wf:gate:visible
if redis.call("EXISTS", KEYS[1]) == 0 then
  return 0
end
if redis.call("HGET", KEYS[1], "terminalSealed") == "1" then
  return 0
end
local curEpoch = tonumber(redis.call("HGET", KEYS[1], "epoch") or "0")
if curEpoch ~= tonumber(ARGV[1]) then
  return 0
end
redis.call("HSET", KEYS[1], "hasEmittedVisibleStream", "1")
redis.call("EXPIRE", KEYS[1], tonumber(ARGV[2]))
return 1
`;

const ENTER_NON_IDEMPOTENT_WRITE_SCRIPT = `
-- wf:gate:enter_write
if redis.call("EXISTS", KEYS[1]) == 0 then
  return -1
end
if redis.call("HGET", KEYS[1], "terminalSealed") == "1" then
  return -1
end
local curEpoch = tonumber(redis.call("HGET", KEYS[1], "epoch") or "0")
if curEpoch ~= tonumber(ARGV[1]) then
  return -1
end
local nextCount = redis.call("HINCRBY", KEYS[1], "inFlightWriteCount", 1)
redis.call("EXPIRE", KEYS[1], tonumber(ARGV[2]))
return nextCount
`;

const LEAVE_NON_IDEMPOTENT_WRITE_SCRIPT = `
-- wf:gate:leave_write
if redis.call("EXISTS", KEYS[1]) == 0 then
  return -1
end
if redis.call("HGET", KEYS[1], "terminalSealed") == "1" then
  return -1
end
local curEpoch = tonumber(redis.call("HGET", KEYS[1], "epoch") or "0")
if curEpoch ~= tonumber(ARGV[1]) then
  return -1
end
local curCount = tonumber(redis.call("HGET", KEYS[1], "inFlightWriteCount") or "0")
local nextCount = curCount - 1
if nextCount < 0 then
  nextCount = 0
end
redis.call("HSET", KEYS[1], "inFlightWriteCount", tostring(nextCount))
redis.call("EXPIRE", KEYS[1], tonumber(ARGV[2]))
return nextCount
`;

const PATCH_WORKFLOW_RUN_GATE_SCRIPT = `
-- wf:gate:patch
if redis.call("EXISTS", KEYS[1]) == 0 then
  return -1
end
if redis.call("HGET", KEYS[1], "terminalSealed") == "1" then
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

const REQUEST_HANDOFF_IF_SAFE_SCRIPT = `
-- wf:gate:handoff
if redis.call("EXISTS", KEYS[1]) == 0 then
  return {"rejected", "missing"}
end
if redis.call("HGET", KEYS[1], "terminalSealed") == "1" then
  return {"rejected", "stale_epoch"}
end
local curEpoch = tonumber(redis.call("HGET", KEYS[1], "epoch") or "0")
if curEpoch ~= tonumber(ARGV[1]) then
  return {"rejected", "stale_epoch"}
end
local memoExpiresAtMs = tonumber(redis.call("HGET", KEYS[1], "memoExpiresAtMs") or "0")
local nowMs = tonumber(ARGV[6] or "0")
if memoExpiresAtMs > 0 and nowMs >= memoExpiresAtMs then
  return {"rejected", "memo_expired"}
end
if redis.call("HGET", KEYS[1], "hasEmittedVisibleStream") == "1" then
  return {"rejected", "visible_stream"}
end
if tonumber(redis.call("HGET", KEYS[1], "inFlightWriteCount") or "0") > 0 then
  return {"rejected", "in_flight_write"}
end
if curEpoch >= tonumber(ARGV[2]) then
  return {"rejected", "max_epochs"}
end
redis.call("HSET", KEYS[1], "handoffRequested", "1", "handoffReason", ARGV[3])
if ARGV[4] ~= "" then
  redis.call("HSET", KEYS[1], "leaseExpectedValue", ARGV[4])
end
redis.call("EXPIRE", KEYS[1], tonumber(ARGV[5]))
return {"allowed", "ok"}
`;

const CLAIM_TAKEOVER_EPOCH_SCRIPT = `
-- wf:gate:claim_takeover
if redis.call("EXISTS", KEYS[1]) == 0 then
  return {"missing", "missing", ARGV[2], "0", "0", "0", "", "", "", "", "", ""}
end
local curEpoch = tonumber(redis.call("HGET", KEYS[1], "epoch") or "0")
local sealed = redis.call("HGET", KEYS[1], "terminalSealed") or "0"
local visible = redis.call("HGET", KEYS[1], "hasEmittedVisibleStream") or "0"
local inFlight = tonumber(redis.call("HGET", KEYS[1], "inFlightWriteCount") or "0")
local handoffReq = redis.call("HGET", KEYS[1], "handoffRequested") or "0"
local handoffReason = redis.call("HGET", KEYS[1], "handoffReason") or ""
local leaseVal = redis.call("HGET", KEYS[1], "leaseExpectedValue") or ""
local usageId = redis.call("HGET", KEYS[1], "usageId") or ""
local chatId = redis.call("HGET", KEYS[1], "chatId") or ""
local responseChatItemId = redis.call("HGET", KEYS[1], "responseChatItemId") or ""
local humanDataId = redis.call("HGET", KEYS[1], "humanDataId") or ""
local memoExpiresAtMs = tonumber(redis.call("HGET", KEYS[1], "memoExpiresAtMs") or "0")
local expectedFromEpoch = tonumber(ARGV[1])
local targetEpoch = tonumber(ARGV[2])
local maxEpochs = tonumber(ARGV[3])
local nowMs = tonumber(ARGV[5] or "0")
if curEpoch ~= expectedFromEpoch or targetEpoch <= curEpoch then
  return {"stale_epoch", "stale_epoch", tostring(curEpoch), visible, tostring(inFlight), handoffReq, handoffReason, leaseVal, usageId, chatId, responseChatItemId, humanDataId}
end
if sealed == "1" and handoffReason == "zombie_timeout" then
  return {"stale_epoch", "stale_epoch", tostring(curEpoch), visible, tostring(inFlight), handoffReq, handoffReason, leaseVal, usageId, chatId, responseChatItemId, humanDataId}
end
local decision = "resume"
local reason = "ok"
if sealed == "1" then
  -- 上代 Worker 在终态封口后、DB 提交前硬崩：推进代次并走红线收敛，由 DB 代次 CAS 决定是否补记中断（已提交则自动跳过，绝不重放）。
  decision = "redline_interrupted"
  reason = "terminal_sealed"
elseif visible == "1" then
  decision = "redline_interrupted"
  reason = "visible_stream"
elseif inFlight > 0 then
  decision = "redline_interrupted"
  reason = "in_flight_write"
elseif memoExpiresAtMs > 0 and nowMs >= memoExpiresAtMs then
  decision = "redline_interrupted"
  reason = "memo_expired"
elseif targetEpoch > maxEpochs then
  decision = "redline_interrupted"
  reason = "max_epochs"
end
if decision == "redline_interrupted" then
  redis.call("HSET", KEYS[1], "epoch", tostring(targetEpoch), "handoffRequested", "0", "terminalSealed", "1")
else
  redis.call("HSET", KEYS[1], "epoch", tostring(targetEpoch), "handoffRequested", "0")
end
redis.call("EXPIRE", KEYS[1], tonumber(ARGV[4]))
return {decision, reason, tostring(targetEpoch), visible, tostring(inFlight), handoffReq, handoffReason, leaseVal, usageId, chatId, responseChatItemId, humanDataId}
`;

const CLAIM_TERMINAL_IF_EPOCH_MATCHES_SCRIPT = `
-- wf:gate:claim_terminal
if redis.call("EXISTS", KEYS[1]) == 0 then
  return -1
end
if redis.call("HGET", KEYS[1], "terminalSealed") == "1" then
  return 0
end
local curEpoch = tonumber(redis.call("HGET", KEYS[1], "epoch") or "0")
if curEpoch ~= tonumber(ARGV[1]) then
  return 0
end
redis.call("HSET", KEYS[1], "terminalSealed", "1", "handoffRequested", "0")
if ARGV[2] ~= "" then
  redis.call("HSET", KEYS[1], "handoffReason", ARGV[2])
end
redis.call("EXPIRE", KEYS[1], tonumber(ARGV[3]))
return 1
`;

const DELETE_GATE_IF_EPOCH_MATCHES_SCRIPT = `
-- wf:gate:delete_if_epoch
if redis.call("EXISTS", KEYS[1]) == 0 then
  return 0
end
local curEpoch = tonumber(redis.call("HGET", KEYS[1], "epoch") or "0")
if curEpoch ~= tonumber(ARGV[1]) then
  return 0
end
return redis.call("DEL", KEYS[1])
`;

const SEAL_WORKFLOW_RUN_GATE_SCRIPT = `
-- wf:gate:seal
if redis.call("EXISTS", KEYS[1]) == 0 then
  redis.call(
    "HSET",
    KEYS[1],
    "epoch", "1",
    "hasEmittedVisibleStream", "0",
    "inFlightWriteCount", "0",
    "handoffRequested", "0",
    "terminalSealed", "1",
    "handoffReason", ARGV[1]
  )
else
  redis.call("HSET", KEYS[1], "terminalSealed", "1", "handoffRequested", "0")
  if ARGV[1] ~= "" then
    redis.call("HSET", KEYS[1], "handoffReason", ARGV[1])
  end
end
redis.call("EXPIRE", KEYS[1], tonumber(ARGV[2]))
return 1
`;

export type WorkflowRunGateRedisClient = Pick<
  RedisCacheAdapter,
  'evalScript' | 'getHashAll' | 'expire'
>;

export type WorkflowRunGateStoreOptions = {
  redis?: WorkflowRunGateRedisClient;
  ttlSeconds?: number;
};

const parseOptionalNonEmpty = (raw: string | undefined): string | undefined =>
  raw && raw.length > 0 ? raw : undefined;

const parseGateMutationStatus = (
  result: unknown,
  operation: string
): WorkflowRunGateMutationStatus => {
  if (result === 1) return 'ok';
  if (result === 0) return 'conflict';
  if (result === -1) return 'missing';
  throw new RedisInvalidResponseError({
    operation,
    message: `Unexpected Lua mutation status for ${operation}: ${String(result)}`
  });
};

const parseHashToGateState = (fields: Record<string, string>): WorkflowRunGateState | undefined => {
  if (Object.keys(fields).length === 0) return undefined;
  const epoch = Number(fields.epoch);
  const inFlightWriteCount = Number(fields.inFlightWriteCount ?? '0');
  if (
    !Number.isSafeInteger(epoch) ||
    epoch <= 0 ||
    !Number.isSafeInteger(inFlightWriteCount) ||
    inFlightWriteCount < 0
  ) {
    throw new RedisInvalidResponseError({
      operation: 'workflowRunGate.getGate',
      message: 'Workflow run gate hash contains invalid numeric fields'
    });
  }
  const memoExpiresAtMs = Number(fields.memoExpiresAtMs ?? '0');
  return {
    epoch,
    hasEmittedVisibleStream: fields.hasEmittedVisibleStream === '1',
    inFlightWriteCount,
    handoffRequested: fields.handoffRequested === '1',
    ...(fields.terminalSealed === '1' ? { terminalSealed: true } : {}),
    ...(Number.isSafeInteger(memoExpiresAtMs) && memoExpiresAtMs > 0 ? { memoExpiresAtMs } : {}),
    ...(parseOptionalNonEmpty(fields.handoffReason) ? { handoffReason: fields.handoffReason } : {}),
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

/**
 * 阶段二工作流运行双闸门热键存储（`wf:gate:{runId}`，走主 `REDIS_URL` 与 `wf:input:{runId}` 同生命周期）。
 *
 * 所有状态跃迁（可见流置位、非幂等外部写引用计数、停机交接前检与接管代次抢占）全部经单键原子 Lua 执行，
 * 严守两条不变量：
 * 1. 旧僵尸代次绝不能篡改新代次闸门状态（全写操作校验 `epoch`）；
 * 2. 停机交接与硬崩 stall 接管走同一原子红线裁决，杜绝已吐字拼字与在途外部写重放。
 */
export class WorkflowRunGateStore {
  private readonly redis: WorkflowRunGateRedisClient;
  private readonly ttlSeconds: number;

  constructor({
    redis = redisCacheAdapter,
    ttlSeconds = WORKFLOW_RUN_GATE_TTL_SECONDS
  }: WorkflowRunGateStoreOptions = {}) {
    this.redis = redis;
    this.ttlSeconds = ttlSeconds;
  }

  /** 原子初始化运行闸门（仅在键不存在时写入，返回 false 表示已有代次运行过）。 */
  async initGate({
    runId,
    epoch = 1,
    leaseExpectedValue = '',
    usageId = '',
    chatId = '',
    responseChatItemId = '',
    humanDataId = '',
    memoExpiresAtMs = Date.now() + WORKFLOW_RUN_MEMO_TTL_MS
  }: {
    runId: string;
    epoch?: number;
    leaseExpectedValue?: string;
    usageId?: string;
    chatId?: string;
    responseChatItemId?: string;
    humanDataId?: string;
    memoExpiresAtMs?: number;
  }): Promise<boolean> {
    const result = await this.redis.evalScript({
      script: INIT_WORKFLOW_RUN_GATE_SCRIPT,
      keys: [getWorkflowRunGateKey(runId)],
      args: [
        epoch,
        this.ttlSeconds,
        leaseExpectedValue,
        usageId,
        chatId,
        responseChatItemId,
        humanDataId,
        memoExpiresAtMs
      ]
    });
    return result === 1;
  }

  /** 读取当前运行闸门快照；缺失或已过期时返回 undefined。 */
  async getGate(runId: string): Promise<WorkflowRunGateState | undefined> {
    const raw = await this.redis.getHashAll(getWorkflowRunGateKey(runId));
    return parseHashToGateState(raw);
  }

  /** 在首次写出可见流帧前原子置位 `hasEmittedVisibleStream = true`。 */
  async markVisibleStreamEmitted({
    runId,
    epoch
  }: {
    runId: string;
    epoch: number;
  }): Promise<boolean> {
    const result = await this.redis.evalScript({
      script: MARK_VISIBLE_STREAM_EMITTED_SCRIPT,
      keys: [getWorkflowRunGateKey(runId)],
      args: [epoch, this.ttlSeconds]
    });
    return result === 1;
  }

  /** 进入外部写节点（httpRequest468/tool/MCP）或有状态沙箱循环（agent/toolCall）前递增在途计数。 */
  async enterNonIdempotentWrite({
    runId,
    epoch
  }: {
    runId: string;
    epoch: number;
  }): Promise<number> {
    const result = await this.redis.evalScript({
      script: ENTER_NON_IDEMPOTENT_WRITE_SCRIPT,
      keys: [getWorkflowRunGateKey(runId)],
      args: [epoch, this.ttlSeconds]
    });
    return typeof result === 'number' ? result : Number(result);
  }

  /** 外部写节点/有状态循环成功完成并落完备忘后递减在途计数（下限钳制为 0）。 */
  async leaveNonIdempotentWrite({
    runId,
    epoch
  }: {
    runId: string;
    epoch: number;
  }): Promise<number> {
    const result = await this.redis.evalScript({
      script: LEAVE_NON_IDEMPOTENT_WRITE_SCRIPT,
      keys: [getWorkflowRunGateKey(runId)],
      args: [epoch, this.ttlSeconds]
    });
    return typeof result === 'number' ? result : Number(result);
  }

  /** 在不覆盖双闸门的前提下按代次增量更新续跑元数据（显式区分 `ok` / `conflict` / `missing`）。 */
  async patchMetadata({
    runId,
    epoch,
    leaseExpectedValue,
    usageId,
    chatId,
    responseChatItemId,
    humanDataId,
    handoffRequested,
    handoffReason
  }: {
    runId: string;
    epoch: number;
    leaseExpectedValue?: string;
    usageId?: string;
    chatId?: string;
    responseChatItemId?: string;
    humanDataId?: string;
    handoffRequested?: boolean;
    handoffReason?: string;
  }): Promise<WorkflowRunGateMutationStatus> {
    const pairs: string[] = [];
    if (leaseExpectedValue !== undefined) pairs.push('leaseExpectedValue', leaseExpectedValue);
    if (usageId !== undefined) pairs.push('usageId', usageId);
    if (chatId !== undefined) pairs.push('chatId', chatId);
    if (responseChatItemId !== undefined) pairs.push('responseChatItemId', responseChatItemId);
    if (humanDataId !== undefined) pairs.push('humanDataId', humanDataId);
    if (handoffRequested !== undefined)
      pairs.push('handoffRequested', handoffRequested ? '1' : '0');
    if (handoffReason !== undefined) pairs.push('handoffReason', handoffReason);
    if (pairs.length === 0) return 'ok';

    const result = await this.redis.evalScript({
      script: PATCH_WORKFLOW_RUN_GATE_SCRIPT,
      keys: [getWorkflowRunGateKey(runId)],
      args: [epoch, this.ttlSeconds, ...pairs]
    });
    return parseGateMutationStatus(result, 'workflowRunGate.patchMetadata');
  }

  /**
   * 优雅停机排空超时前的原子交接预检：
   * 仅当当前代次匹配、未吐可见流、无在途非幂等写且未达最高代次上限时，原子标记 `handoffRequested = 1`
   * 并保存最新租约值供 `epoch + 1` CAS 接管。
   */
  async requestHandoffIfSafe({
    runId,
    expectedEpoch,
    maxEpochs = MAX_WORKFLOW_RECOVERY_EPOCHS,
    reason = 'shutdown',
    leaseExpectedValue = '',
    nowMs = Date.now()
  }: {
    runId: string;
    expectedEpoch: number;
    maxEpochs?: number;
    reason?: string;
    leaseExpectedValue?: string;
    nowMs?: number;
  }): Promise<WorkflowRunHandoffDecision> {
    const result = await this.redis.evalScript({
      script: REQUEST_HANDOFF_IF_SAFE_SCRIPT,
      keys: [getWorkflowRunGateKey(runId)],
      args: [expectedEpoch, maxEpochs, reason, leaseExpectedValue, this.ttlSeconds, nowMs]
    });
    if (!Array.isArray(result) || result.length < 2) {
      throw new RedisInvalidResponseError({
        operation: 'workflowRunGate.requestHandoffIfSafe',
        message: 'Unexpected Lua response for workflow handoff request'
      });
    }
    if (result[0] === 'allowed') {
      return { allowed: true, reason: 'ok' };
    }
    return {
      allowed: false,
      reason: String(result[1]) as WorkflowRunHandoffRejectionReason
    };
  }

  /**
   * 停机交接与 Worker 硬崩 stall 共用的统一原子接管入口：
   * 严格校验源代次 `curEpoch == expectedFromEpoch` 且未被观察者超时封口（`zombie_timeout`），
   * 原子推进 `epoch = targetEpoch` 并按双闸门裁决放行续跑（`resume`）或触发红线收敛（`redline_interrupted`）；
   * 若上代已执行 `claimTerminalIfEpochMatches` 但尚未提交 DB 即硬崩，返回 `terminal_sealed` 交由 DB 代次 CAS 安全收尾。
   */
  async claimTakeoverEpoch({
    runId,
    expectedFromEpoch,
    targetEpoch,
    maxEpochs = MAX_WORKFLOW_RECOVERY_EPOCHS,
    nowMs = Date.now()
  }: {
    runId: string;
    expectedFromEpoch: number;
    targetEpoch: number;
    maxEpochs?: number;
    nowMs?: number;
  }): Promise<WorkflowRunTakeoverClaimResult> {
    const result = await this.redis.evalScript({
      script: CLAIM_TAKEOVER_EPOCH_SCRIPT,
      keys: [getWorkflowRunGateKey(runId)],
      args: [expectedFromEpoch, targetEpoch, maxEpochs, this.ttlSeconds, nowMs]
    });
    if (!Array.isArray(result) || result.length < 12) {
      throw new RedisInvalidResponseError({
        operation: 'workflowRunGate.claimTakeoverEpoch',
        message: 'Unexpected Lua response for workflow takeover claim'
      });
    }
    const decision = String(result[0]) as WorkflowRunTakeoverDecisionKind;
    const reason = String(result[1]) as WorkflowRunTakeoverReason;
    const epoch = Number(result[2]);
    if (decision === 'missing') {
      return {
        decision,
        reason,
        epoch: Number.isSafeInteger(epoch) && epoch > 0 ? epoch : targetEpoch
      };
    }
    const inFlightWriteCount = Number(result[4] ?? '0');
    const handoffReason = parseOptionalNonEmpty(String(result[6] ?? ''));
    const leaseExpectedValue = parseOptionalNonEmpty(String(result[7] ?? ''));
    const usageId = parseOptionalNonEmpty(String(result[8] ?? ''));
    const chatId = parseOptionalNonEmpty(String(result[9] ?? ''));
    const responseChatItemId = parseOptionalNonEmpty(String(result[10] ?? ''));
    const humanDataId = parseOptionalNonEmpty(String(result[11] ?? ''));
    return {
      decision,
      reason,
      epoch,
      gate: {
        epoch,
        hasEmittedVisibleStream: String(result[3]) === '1',
        inFlightWriteCount: Number.isFinite(inFlightWriteCount) ? inFlightWriteCount : 0,
        handoffRequested: String(result[5]) === '1',
        ...(handoffReason ? { handoffReason } : {}),
        ...(leaseExpectedValue ? { leaseExpectedValue } : {}),
        ...(usageId ? { usageId } : {}),
        ...(chatId ? { chatId } : {}),
        ...(responseChatItemId ? { responseChatItemId } : {}),
        ...(humanDataId ? { humanDataId } : {})
      }
    };
  }

  /** 运行心跳期同步续期闸门键 TTL，避免长任务超 10 分钟后闸门提前过期。 */
  async touchGate(runId: string): Promise<boolean> {
    return this.redis.expire({
      key: getWorkflowRunGateKey(runId),
      ttlSeconds: this.ttlSeconds
    });
  }

  /** 原子封口运行闸门（供观察者防假死超时或终态收尾阻断迟到 Stall Worker 续跑）。 */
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
      script: SEAL_WORKFLOW_RUN_GATE_SCRIPT,
      keys: [getWorkflowRunGateKey(runId)],
      args: [reason, ttlSeconds]
    });
    return result === 1;
  }

  /**
   * 按预期代次原子认领终态发布与清理权（显式区分 `ok` / `conflict` / `missing`）：
   * 仅当键存在、未封口且 `epoch === expectedEpoch` 时置 `terminalSealed = 1` 并返回 `ok`；
   * 代次变更或已封口返回 `conflict`；键已过期或丢失返回 `missing` 交由上层核验 DB 权威状态。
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
  }): Promise<WorkflowRunGateMutationStatus> {
    const result = await this.redis.evalScript({
      script: CLAIM_TERMINAL_IF_EPOCH_MATCHES_SCRIPT,
      keys: [getWorkflowRunGateKey(runId)],
      args: [expectedEpoch, reason, ttlSeconds]
    });
    return parseGateMutationStatus(result, 'workflowRunGate.claimTerminalIfEpochMatches');
  }

  /** 按预期代次条件删除闸门键：仅当 `epoch === expectedEpoch` 时删除，严禁旧僵尸代次 `finally` 误删新代次闸门。 */
  async deleteGateIfEpochMatches({
    runId,
    expectedEpoch
  }: {
    runId: string;
    expectedEpoch: number;
  }): Promise<boolean> {
    const result = await this.redis.evalScript({
      script: DELETE_GATE_IF_EPOCH_MATCHES_SCRIPT,
      keys: [getWorkflowRunGateKey(runId)],
      args: [expectedEpoch]
    });
    return result === 1;
  }
}

export const workflowRunGateStore = new WorkflowRunGateStore();
