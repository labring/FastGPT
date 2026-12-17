import {
  PendingInterruptEntrySchema,
  WorkflowInterruptAnswerItemSchema,
  type PendingInterruptEntry,
  type WorkflowInterruptAnswerItem
} from '@fastgpt/global/core/workflow/checkpoint/type';
import {
  RedisInvalidResponseError,
  streamRedisCacheAdapter,
  type RedisCacheAdapter,
  type RedisDynamicChannelSubscription,
  type RedisLogicalKey
} from '../adapter';
import { asRedisLogicalKey, toPhysicalRedisKey } from '../runtime/keyspace';
import type { RedisCacheLogger } from '../types';

/** 热中断控制态默认 TTL（秒），由每次写入刷新并在落库释租后显式清理。 */
export const WORKFLOW_INTERRUPT_CONTROL_TTL_SECONDS = 3_600;
/** CLOSING 围栏兜底 TTL（秒），防止 Worker 异常退出导致 API 永久误判。 */
export const WORKFLOW_INTERRUPT_CLOSING_TTL_SECONDS = 120;

const encodeHashTagSegment = (runId: string): string => {
  if (!runId) {
    throw new Error('Workflow runId must not be empty');
  }
  return encodeURIComponent(runId).replace(
    /[!'()*{}]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
};

/** 构造同槽位 Redis Cluster 安全的 4 键集合（共享 `{encodedRunId}` Hash Tag）。 */
export const getWorkflowInterruptControlKeys = (
  runId: string
): {
  stateKey: RedisLogicalKey;
  activeKey: RedisLogicalKey;
  cmdsKey: RedisLogicalKey;
  consumedKey: RedisLogicalKey;
} => {
  const tag = encodeHashTagSegment(runId);
  return {
    stateKey: asRedisLogicalKey(`wf:int:{${tag}}:state`),
    activeKey: asRedisLogicalKey(`wf:int:{${tag}}:active`),
    cmdsKey: asRedisLogicalKey(`wf:int:{${tag}}:cmds`),
    consumedKey: asRedisLogicalKey(`wf:int:{${tag}}:consumed`)
  };
};

/** 构造热答卷轻量唤醒 Pub/Sub 频道名（仅通过 ARGV 传递，避免参与 Lua KEYS 槽位计算）。 */
export const getWorkflowCommandChannel = (runId: string): RedisLogicalKey =>
  asRedisLogicalKey(`wf:cmd:${encodeHashTagSegment(runId)}`);

const INIT_RUN_SCRIPT = `
redis.call("DEL", KEYS[2], KEYS[3], KEYS[4])
redis.call("SET", KEYS[1], "RUNNING", "EX", tonumber(ARGV[1]))
return "OK"
`;

const REGISTER_ACTIVE_INTERRUPT_SCRIPT = `
local state = redis.call("GET", KEYS[1])
if state ~= "RUNNING" then
  return 0
end
if redis.call("SISMEMBER", KEYS[4], ARGV[1]) == 1 then
  return 0
end
local ttl = tonumber(ARGV[3])
redis.call("HSET", KEYS[2], ARGV[1], ARGV[2])
redis.call("EXPIRE", KEYS[1], ttl)
redis.call("EXPIRE", KEYS[2], ttl)
return 1
`;

const SUBMIT_HOT_ANSWERS_SCRIPT = `
local state = redis.call("GET", KEYS[1])
if not state then
  return {"not_running"}
end
if state ~= "RUNNING" then
  return {"closing"}
end
local count = tonumber(ARGV[3])
local seen = {}
for i = 1, count do
  local id = ARGV[3 + i * 2 - 1]
  if seen[id] then
    return {"invalid_interrupt", id}
  end
  seen[id] = true
  if redis.call("HEXISTS", KEYS[2], id) == 0 then
    if redis.call("SISMEMBER", KEYS[4], id) == 1 then
      return {"already_submitted", id}
    end
    return {"invalid_interrupt", id}
  end
end
local accepted = {"hot_accepted"}
for i = 1, count do
  local id = ARGV[3 + i * 2 - 1]
  local cmdJson = ARGV[3 + i * 2]
  redis.call("HDEL", KEYS[2], id)
  redis.call("SADD", KEYS[4], id)
  redis.call("RPUSH", KEYS[3], cmdJson)
  table.insert(accepted, id)
end
local ttl = tonumber(ARGV[1])
redis.call("EXPIRE", KEYS[1], ttl)
redis.call("EXPIRE", KEYS[3], ttl)
redis.call("EXPIRE", KEYS[4], ttl)
if redis.call("HLEN", KEYS[2]) > 0 then
  redis.call("EXPIRE", KEYS[2], ttl)
end
redis.call("PUBLISH", ARGV[2], "wake")
return accepted
`;

const DRAIN_PENDING_CMDS_SCRIPT = `
local items = redis.call("LRANGE", KEYS[1], 0, -1)
if #items > 0 then
  redis.call("DEL", KEYS[1])
end
return items
`;

const TRY_BEGIN_CLOSING_SCRIPT = `
local items = redis.call("LRANGE", KEYS[3], 0, -1)
if #items > 0 then
  redis.call("DEL", KEYS[3])
  return {"has_pending_cmds", items}
end
local state = redis.call("GET", KEYS[1])
if not state then
  return {"not_running"}
end
redis.call("SET", KEYS[1], "CLOSING", "EX", tonumber(ARGV[1]))
return {"closing"}
`;

const LIST_ACTIVE_INTERRUPTS_SCRIPT = `
local state = redis.call("GET", KEYS[1])
if state ~= "RUNNING" then
  return {}
end
return redis.call("HVALS", KEYS[2])
`;

const CLEANUP_RUN_SCRIPT = `
return redis.call("DEL", KEYS[1], KEYS[2], KEYS[3], KEYS[4])
`;

export type SubmitHotAnswersResult =
  | { status: 'hot_accepted'; acceptedInterruptIds: string[] }
  | { status: 'closing' }
  | { status: 'not_running' }
  | { status: 'already_submitted'; interruptId: string }
  | { status: 'invalid_interrupt'; interruptId: string };

export type TryBeginClosingResult =
  | { status: 'closing' }
  | { status: 'not_running' }
  | { status: 'has_pending_cmds'; answers: WorkflowInterruptAnswerItem[] };

const parseAnswerItems = (rawItems: unknown, operation: string): WorkflowInterruptAnswerItem[] => {
  if (!Array.isArray(rawItems)) {
    throw new RedisInvalidResponseError({
      operation,
      message: 'Expected array of serialized interrupt answers'
    });
  }
  return rawItems.map((raw) => {
    if (typeof raw !== 'string') {
      throw new RedisInvalidResponseError({
        operation,
        message: 'Serialized interrupt answer must be a string'
      });
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(raw);
    } catch {
      throw new RedisInvalidResponseError({
        operation,
        message: 'Failed to parse serialized interrupt answer JSON'
      });
    }
    return WorkflowInterruptAnswerItemSchema.parse(decoded);
  });
};

export type WorkflowInterruptControlRedisClient = Pick<
  RedisCacheAdapter,
  'evalScript' | 'createDynamicChannelSubscriber'
>;

export type WorkflowInterruptControlStoreOptions = {
  redis?: WorkflowInterruptControlRedisClient;
};

/**
 * 热冷双模工作流中断控制面 Redis 存储：
 * - 四键共享 `{runId}` Hash Tag，100% 兼容 Redis Cluster 单槽位多键 Lua；
 * - 通过 `RUNNING <-> CLOSING` 原子状态机围栏消除 Worker 退出与 API 热提交的临界竞态；
 * - Pub/Sub 仅做轻量门铃通知（`ARGV` 传物理频道名），正文权威存储在同槽位 List 中，掉通知由 1s 轮询兜底。
 */
export class WorkflowInterruptControlStore {
  private readonly redis: WorkflowInterruptControlRedisClient;

  constructor({ redis = streamRedisCacheAdapter }: WorkflowInterruptControlStoreOptions = {}) {
    this.redis = redis;
  }

  /** 初始化新运行的控制面状态为 RUNNING 并清空同 runId 残留键。 */
  async initRun({
    runId,
    ttlSeconds = WORKFLOW_INTERRUPT_CONTROL_TTL_SECONDS
  }: {
    runId: string;
    ttlSeconds?: number;
  }): Promise<void> {
    const { stateKey, activeKey, cmdsKey, consumedKey } = getWorkflowInterruptControlKeys(runId);
    await this.redis.evalScript({
      script: INIT_RUN_SCRIPT,
      keys: [stateKey, activeKey, cmdsKey, consumedKey],
      args: [ttlSeconds]
    });
  }

  /** 登记一个待用户响应的活跃中断项（仅当状态为 RUNNING 且尚未消费时生效）。 */
  async registerActiveInterrupt({
    runId,
    entry,
    ttlSeconds = WORKFLOW_INTERRUPT_CONTROL_TTL_SECONDS
  }: {
    runId: string;
    entry: PendingInterruptEntry;
    ttlSeconds?: number;
  }): Promise<boolean> {
    const parsedEntry = PendingInterruptEntrySchema.parse(entry);
    const { stateKey, activeKey, cmdsKey, consumedKey } = getWorkflowInterruptControlKeys(runId);
    const result = await this.redis.evalScript({
      script: REGISTER_ACTIVE_INTERRUPT_SCRIPT,
      keys: [stateKey, activeKey, cmdsKey, consumedKey],
      args: [parsedEntry.interruptId, JSON.stringify(parsedEntry), ttlSeconds]
    });
    return Number(result) === 1;
  }

  /** 原子校验并提交一条或多条热答卷（全有或全无），成功后入队指令并发送轻量唤醒门铃。 */
  async submitHotAnswers({
    runId,
    answers,
    ttlSeconds = WORKFLOW_INTERRUPT_CONTROL_TTL_SECONDS
  }: {
    runId: string;
    answers: readonly WorkflowInterruptAnswerItem[];
    ttlSeconds?: number;
  }): Promise<SubmitHotAnswersResult> {
    if (answers.length === 0) {
      return { status: 'invalid_interrupt', interruptId: '' };
    }
    const parsedAnswers = answers.map((item) => WorkflowInterruptAnswerItemSchema.parse(item));
    const { stateKey, activeKey, cmdsKey, consumedKey } = getWorkflowInterruptControlKeys(runId);
    const physicalCmdChannel = toPhysicalRedisKey(getWorkflowCommandChannel(runId));

    const args: Array<string | number> = [ttlSeconds, physicalCmdChannel, parsedAnswers.length];
    for (const item of parsedAnswers) {
      args.push(item.interruptId, JSON.stringify(item));
    }

    const raw = await this.redis.evalScript({
      script: SUBMIT_HOT_ANSWERS_SCRIPT,
      keys: [stateKey, activeKey, cmdsKey, consumedKey],
      args
    });

    if (!Array.isArray(raw) || raw.length === 0 || typeof raw[0] !== 'string') {
      throw new RedisInvalidResponseError({
        operation: 'workflowInterruptControl.submitHotAnswers',
        message: 'submitHotAnswers Lua returned an unexpected payload'
      });
    }

    const status = raw[0];
    if (status === 'hot_accepted') {
      return {
        status: 'hot_accepted',
        acceptedInterruptIds: raw.slice(1).map((id) => String(id))
      };
    }
    if (status === 'closing') return { status: 'closing' };
    if (status === 'not_running') return { status: 'not_running' };
    if (status === 'already_submitted') {
      return { status: 'already_submitted', interruptId: String(raw[1] ?? '') };
    }
    if (status === 'invalid_interrupt') {
      return { status: 'invalid_interrupt', interruptId: String(raw[1] ?? '') };
    }

    throw new RedisInvalidResponseError({
      operation: 'workflowInterruptControl.submitHotAnswers',
      message: `Unknown submitHotAnswers status: ${status}`
    });
  }

  /** 原子取出并清空当前已到达的全部热答卷指令。 */
  async drainPendingCmds({ runId }: { runId: string }): Promise<WorkflowInterruptAnswerItem[]> {
    const { cmdsKey } = getWorkflowInterruptControlKeys(runId);
    const raw = await this.redis.evalScript({
      script: DRAIN_PENDING_CMDS_SCRIPT,
      keys: [cmdsKey],
      args: []
    });
    return parseAnswerItems(raw, 'workflowInterruptControl.drainPendingCmds');
  }

  /**
   * Worker 退出前调用的原子收口围栏：
   * - 若此刻队列中仍有未消费热答卷，立即弹出并返回 `has_pending_cmds`（保持 RUNNING），绝不丢答案；
   * - 否则原子翻转状态为 `CLOSING`，此后 API 侧收到 `closing` 将等待释租后无缝切入冷恢复。
   */
  async tryBeginClosing({
    runId,
    closingTtlSeconds = WORKFLOW_INTERRUPT_CLOSING_TTL_SECONDS
  }: {
    runId: string;
    closingTtlSeconds?: number;
  }): Promise<TryBeginClosingResult> {
    const { stateKey, activeKey, cmdsKey, consumedKey } = getWorkflowInterruptControlKeys(runId);
    const raw = await this.redis.evalScript({
      script: TRY_BEGIN_CLOSING_SCRIPT,
      keys: [stateKey, activeKey, cmdsKey, consumedKey],
      args: [closingTtlSeconds]
    });

    if (!Array.isArray(raw) || raw.length === 0 || typeof raw[0] !== 'string') {
      throw new RedisInvalidResponseError({
        operation: 'workflowInterruptControl.tryBeginClosing',
        message: 'tryBeginClosing Lua returned an unexpected payload'
      });
    }

    const status = raw[0];
    if (status === 'has_pending_cmds') {
      return {
        status: 'has_pending_cmds',
        answers: parseAnswerItems(raw[1], 'workflowInterruptControl.tryBeginClosing')
      };
    }
    if (status === 'closing') return { status: 'closing' };
    if (status === 'not_running') return { status: 'not_running' };

    throw new RedisInvalidResponseError({
      operation: 'workflowInterruptControl.tryBeginClosing',
      message: `Unknown tryBeginClosing status: ${status}`
    });
  }

  /** 读取运行中尚未提交的活跃中断列表（供刷新页面时 `/api/core/chat/init` 合并实时卡片）。 */
  async listActiveInterrupts({ runId }: { runId: string }): Promise<PendingInterruptEntry[]> {
    const { stateKey, activeKey } = getWorkflowInterruptControlKeys(runId);
    const raw = await this.redis.evalScript({
      script: LIST_ACTIVE_INTERRUPTS_SCRIPT,
      keys: [stateKey, activeKey],
      args: []
    });
    if (!Array.isArray(raw)) return [];
    const entries: PendingInterruptEntry[] = [];
    for (const item of raw) {
      if (typeof item !== 'string') continue;
      try {
        const parsed = PendingInterruptEntrySchema.safeParse(JSON.parse(item));
        if (parsed.success) {
          entries.push(parsed.data);
        }
      } catch {
        // 忽略损坏单条，不影响其他有效卡片展示
      }
    }
    return entries;
  }

  /** DB 落库并释放生成租约后显式清理控制面 4 个临时键。 */
  async cleanupRun({ runId }: { runId: string }): Promise<void> {
    const { stateKey, activeKey, cmdsKey, consumedKey } = getWorkflowInterruptControlKeys(runId);
    await this.redis.evalScript({
      script: CLEANUP_RUN_SCRIPT,
      keys: [stateKey, activeKey, cmdsKey, consumedKey],
      args: []
    });
  }

  /** 创建进程单例共享的命令唤醒订阅器（独占 1 条 subscriber 连接，按活跃 runId 动态增删）。 */
  createCommandSubscriber({
    onWake,
    onReconnect,
    logger
  }: {
    onWake: (runId: string) => Promise<void> | void;
    onReconnect?: () => Promise<void> | void;
    logger?: RedisCacheLogger<'warn' | 'error'>;
  }): {
    subscribeRun: (runId: string) => Promise<void>;
    unsubscribeRun: (runId: string) => Promise<void>;
    close: () => Promise<void>;
  } {
    const channelToRunId = new Map<RedisLogicalKey, string>();
    const subscription: RedisDynamicChannelSubscription = this.redis.createDynamicChannelSubscriber(
      {
        onMessage: ({ channel }) => {
          const runId = channelToRunId.get(channel);
          if (!runId) return;
          return onWake(runId);
        },
        onReconnect,
        logger
      }
    );

    return {
      subscribeRun: async (runId) => {
        const channel = getWorkflowCommandChannel(runId);
        channelToRunId.set(channel, runId);
        await subscription.subscribe(channel);
      },
      unsubscribeRun: async (runId) => {
        const channel = getWorkflowCommandChannel(runId);
        channelToRunId.delete(channel);
        await subscription.unsubscribe(channel);
      },
      close: async () => {
        channelToRunId.clear();
        await subscription.close();
      }
    };
  }
}

export const workflowInterruptControlStore = new WorkflowInterruptControlStore();
