import { z } from 'zod';
import { strictEnum } from '@fastgpt/global/common/zod/enum';
import {
  createRedisLogicalKey,
  RedisInvalidResponseError,
  streamRedisCacheAdapter,
  type RedisCacheAdapter,
  type RedisDynamicChannelSubscription,
  type RedisLogicalKey,
  type RedisMemoryInfo,
  type RedisStreamEntry
} from '../adapter';
import { toPhysicalRedisKey } from '../runtime/keyspace';
import type { RedisCacheLogger } from '../types';

const WORKFLOW_STREAM_PREFIX = 'wf:stream';
const WORKFLOW_NOTIFY_PREFIX = 'wf:notify';

/** 运行中流默认 TTL（秒）。 */
export const WORKFLOW_STREAM_ACTIVE_TTL_SECONDS = 300;
/** 终止帧写入后的收尾保留 TTL（秒），供多标签页/断线重连追平后由 Redis 自然过期（读者永不 DEL）。 */
export const WORKFLOW_STREAM_TERMINAL_TTL_SECONDS = 30;

/**
 * 单 key 原子 Lua：在一次 RTT 内完成 `XADD + 按需 EXPIRE + 轻门铃 PUBLISH`。
 *
 * 运行中不做固定条数 `MAXLEN` 裁剪（由写侧累计字节硬上限与 TTL 共同兜底），防止高密小帧提前丢首帧；
 * 仅声明 1 个 `KEYS[1]`（Stream key），`PUBLISH` 的物理频道名通过 `ARGV[5]` 传入，
 * 避免 Redis Cluster 下多键跨槽位 `CROSSSLOT`。
 */
const APPEND_WORKFLOW_STREAM_AND_NOTIFY_SCRIPT = `
local id = redis.call("XADD", KEYS[1], "*", "seq", ARGV[1], "kind", ARGV[2], "payload", ARGV[3])
local ttl = tonumber(ARGV[4])
if ttl and ttl > 0 then
  redis.call("EXPIRE", KEYS[1], ttl)
elseif redis.call("TTL", KEYS[1]) == -1 then
  redis.call("EXPIRE", KEYS[1], ${WORKFLOW_STREAM_ACTIVE_TTL_SECONDS})
end
redis.call("PUBLISH", ARGV[5], ARGV[6])
return id
`;

/** 跨进程结构化脱敏错误载荷（Worker 经 `processError` 脱敏后写入，HTTP/resume 统一消费）。 */
export const WorkflowTransportErrorPayloadSchema = z.object({
  code: z.number().int().optional(),
  httpStatus: z.number().int().optional(),
  statusText: z.string().optional(),
  message: z.string().optional(),
  isUserError: z.boolean().optional(),
  data: z.unknown().optional(),
  zodError: z.unknown().optional()
});
export type WorkflowTransportErrorPayload = z.infer<typeof WorkflowTransportErrorPayloadSchema>;

export const WorkflowStreamSseItemSchema = z.object({
  event: z.string().optional(),
  data: z.string()
});
export type WorkflowStreamSseItem = z.infer<typeof WorkflowStreamSseItemSchema>;

export const WorkflowStreamStartedPayloadSchema = z.object({
  startedAt: z.number().int().nonnegative()
});

export const WorkflowStreamSseBatchPayloadSchema = z.object({
  items: z.array(WorkflowStreamSseItemSchema)
});

const WorkflowStreamTerminalStatusSchema = strictEnum(['completed', 'stopped', 'error'], {
  reason: '工作流流终止帧状态严格限于 completed / stopped / error'
});

export const WorkflowStreamTerminalPayloadSchema = z.object({
  status: WorkflowStreamTerminalStatusSchema,
  doneEvent: z.string().optional(),
  error: WorkflowTransportErrorPayloadSchema.optional(),
  /** 节点级软错误摘要（HTTP 200 正常收尾但需在 HTTP 请求级 profile 标记失败）。 */
  finalError: z.string().optional(),
  /** 写侧因累计字节超硬上限或流式 Redis 写入失败发生过缺帧截断；读者不可把残缺 SSE 视为完整成功。 */
  truncated: z.boolean().optional(),
  hasResultPayload: z.boolean().optional(),
  shouldBackfillFlowResponses: z.boolean().optional(),
  responseChatItemId: z.string().optional()
});
export type WorkflowStreamTerminalPayload = z.infer<typeof WorkflowStreamTerminalPayloadSchema>;

export const WorkflowStreamFrameSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('started'),
    seq: z.number().int().nonnegative(),
    payload: WorkflowStreamStartedPayloadSchema
  }),
  z.object({
    kind: z.literal('sse'),
    seq: z.number().int().nonnegative(),
    payload: WorkflowStreamSseBatchPayloadSchema
  }),
  z.object({
    kind: z.literal('terminal'),
    seq: z.number().int().nonnegative(),
    payload: WorkflowStreamTerminalPayloadSchema
  })
]);
export type WorkflowStreamFrame = z.infer<typeof WorkflowStreamFrameSchema>;

export type ParsedWorkflowStreamEntry = WorkflowStreamFrame & {
  id: string;
};

export type WorkflowNotifyDoorbell = {
  runId: string;
  epoch: number;
  seq: number;
  isTerminal: boolean;
};

export const getWorkflowStreamKey = ({
  runId,
  epoch
}: {
  runId: string;
  epoch: number;
}): RedisLogicalKey =>
  createRedisLogicalKey({ namespace: WORKFLOW_STREAM_PREFIX, segments: [runId, epoch] });

export const getWorkflowNotifyChannel = (runId: string): RedisLogicalKey =>
  createRedisLogicalKey({ namespace: WORKFLOW_NOTIFY_PREFIX, segments: [runId] });

/** 编码轻量门铃消息（`<epoch>:<seq>:<0|1>`），绝不承载任何事件正文。 */
export const formatWorkflowNotifyDoorbell = ({
  epoch,
  seq,
  isTerminal
}: {
  epoch: number;
  seq: number;
  isTerminal: boolean;
}): string => `${epoch}:${seq}:${isTerminal ? 1 : 0}`;

/** 解析轻量门铃消息；畸形消息返回 undefined（由 1s 兜底补拉保障无损）。 */
export const parseWorkflowNotifyDoorbell = ({
  runId,
  message
}: {
  runId: string;
  message: string;
}): WorkflowNotifyDoorbell | undefined => {
  const parts = message.split(':');
  if (parts.length !== 3) return undefined;
  const epoch = Number(parts[0]);
  const seq = Number(parts[1]);
  const terminalFlag = parts[2];
  if (
    !Number.isSafeInteger(epoch) ||
    epoch <= 0 ||
    !Number.isSafeInteger(seq) ||
    seq < 0 ||
    (terminalFlag !== '0' && terminalFlag !== '1')
  ) {
    return undefined;
  }
  return {
    runId,
    epoch,
    seq,
    isTerminal: terminalFlag === '1'
  };
};

/** 校验并解析单条 Redis Stream entry 为强类型帧结构。 */
export const parseWorkflowStreamEntry = (entry: RedisStreamEntry): ParsedWorkflowStreamEntry => {
  const seq = Number(entry.fields.seq);
  const kind = entry.fields.kind;
  const rawPayload = entry.fields.payload;
  if (!Number.isSafeInteger(seq) || seq < 0 || typeof kind !== 'string' || !rawPayload) {
    throw new RedisInvalidResponseError({
      operation: 'workflowStream.parseEntry',
      message: 'Workflow stream entry is missing required fields'
    });
  }

  let decodedPayload: unknown;
  try {
    decodedPayload = JSON.parse(rawPayload);
  } catch {
    throw new RedisInvalidResponseError({
      operation: 'workflowStream.parseEntry',
      message: 'Workflow stream entry payload is not valid JSON'
    });
  }

  const parsed = WorkflowStreamFrameSchema.safeParse({
    kind,
    seq,
    payload: decodedPayload
  });
  if (!parsed.success) {
    throw new RedisInvalidResponseError({
      operation: 'workflowStream.parseEntry',
      message: `Workflow stream entry failed validation: ${parsed.error.message}`
    });
  }

  return {
    id: entry.id,
    ...parsed.data
  };
};

export type WorkflowStreamRedisClient = Pick<
  RedisCacheAdapter,
  | 'evalScript'
  | 'expireStream'
  | 'rangeStream'
  | 'readStreamsNonBlocking'
  | 'createDynamicChannelSubscriber'
  | 'getMemoryInfo'
>;

export type WorkflowStreamStoreOptions = {
  redis?: WorkflowStreamRedisClient;
};

/**
 * 生产级工作流流式通道 DAL 封装（默认路由至 `streamRedisCacheAdapter`）。
 */
export class WorkflowStreamStore {
  private readonly redis: WorkflowStreamRedisClient;

  constructor({ redis = streamRedisCacheAdapter }: WorkflowStreamStoreOptions = {}) {
    this.redis = redis;
  }

  /** 原子写入单帧并发送轻量门铃通知；`ttlSeconds > 0` 时一并刷新 Stream TTL。 */
  async appendFrameAndNotify({
    runId,
    epoch,
    frame,
    ttlSeconds = 0
  }: {
    runId: string;
    epoch: number;
    frame: WorkflowStreamFrame;
    ttlSeconds?: number;
  }): Promise<string> {
    const parsedFrame = WorkflowStreamFrameSchema.parse(frame);
    const streamKey = getWorkflowStreamKey({ runId, epoch });
    const notifyChannelPhysical = toPhysicalRedisKey(getWorkflowNotifyChannel(runId));
    const doorbell = formatWorkflowNotifyDoorbell({
      epoch,
      seq: parsedFrame.seq,
      isTerminal: parsedFrame.kind === 'terminal'
    });

    const streamId = await this.redis.evalScript({
      script: APPEND_WORKFLOW_STREAM_AND_NOTIFY_SCRIPT,
      keys: [streamKey],
      args: [
        parsedFrame.seq,
        parsedFrame.kind,
        JSON.stringify(parsedFrame.payload),
        ttlSeconds,
        notifyChannelPhysical,
        doorbell
      ]
    });

    if (typeof streamId !== 'string' || streamId.length === 0) {
      throw new RedisInvalidResponseError({
        operation: 'workflowStream.appendFrameAndNotify',
        message: 'Workflow stream append Lua returned an invalid stream id'
      });
    }
    return streamId;
  }

  /** 单独刷新活跃 Stream 的 TTL（长推理无输出期间保活）。 */
  expireStream({
    runId,
    epoch,
    ttlSeconds
  }: {
    runId: string;
    epoch: number;
    ttlSeconds: number;
  }): Promise<void> {
    return this.redis.expireStream({
      key: getWorkflowStreamKey({ runId, epoch }),
      ttlSeconds
    });
  }

  /** 顺序范围读取（用于 SUBSCRIBE 完成后的历史首帧追平）。 */
  async rangeEntries({
    runId,
    epoch,
    start,
    end = '+',
    count
  }: {
    runId: string;
    epoch: number;
    start: string;
    end?: string;
    count: number;
  }): Promise<ParsedWorkflowStreamEntry[]> {
    const rawEntries = await this.redis.rangeStream({
      key: getWorkflowStreamKey({ runId, epoch }),
      start,
      end,
      count
    });
    return rawEntries.map(parseWorkflowStreamEntry);
  }

  /**
   * 非阻塞批量拉取多条活跃流的新帧。
   * 单流帧解析失败按流隔离，通过 `onStreamError` 回调通知调用方摘除损坏流，绝不中断同批其余正常流。
   */
  async readStreamsNonBlocking({
    streams,
    count,
    onStreamError
  }: {
    streams: ReadonlyArray<{ runId: string; epoch: number; cursor: string }>;
    count: number;
    onStreamError?: (info: { streamRef: string; error: unknown }) => void;
  }): Promise<Map<string, ParsedWorkflowStreamEntry[]>> {
    if (streams.length === 0) {
      return new Map();
    }

    const keyToStreamRef = new Map<RedisLogicalKey, string>();
    const requests = streams.map((item) => {
      const key = getWorkflowStreamKey({ runId: item.runId, epoch: item.epoch });
      const streamRef = `${item.runId}:${item.epoch}`;
      keyToStreamRef.set(key, streamRef);
      return { key, cursor: item.cursor };
    });

    const rawMap = await this.redis.readStreamsNonBlocking({
      streams: requests,
      count
    });

    const parsedMap = new Map<string, ParsedWorkflowStreamEntry[]>();
    for (const [key, entries] of rawMap) {
      const streamRef = keyToStreamRef.get(key);
      if (!streamRef) continue;
      try {
        parsedMap.set(streamRef, entries.map(parseWorkflowStreamEntry));
      } catch (error) {
        if (onStreamError) {
          onStreamError({ streamRef, error });
        } else {
          throw error;
        }
      }
    }
    return parsedMap;
  }

  /** 创建进程级动态门铃订阅器（独占 1 条 subscriber 连接，按活跃 runId 动态增删频道）。 */
  createNotifySubscriber({
    onDoorbell,
    onReconnect,
    logger
  }: {
    onDoorbell: (doorbell: WorkflowNotifyDoorbell) => Promise<void> | void;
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
        onMessage: ({ channel, message }) => {
          const runId = channelToRunId.get(channel);
          if (!runId) return;
          const doorbell = parseWorkflowNotifyDoorbell({ runId, message });
          if (!doorbell) return;
          return onDoorbell(doorbell);
        },
        onReconnect,
        logger
      }
    );

    return {
      subscribeRun: async (runId) => {
        const channel = getWorkflowNotifyChannel(runId);
        channelToRunId.set(channel, runId);
        await subscription.subscribe(channel);
      },
      unsubscribeRun: async (runId) => {
        const channel = getWorkflowNotifyChannel(runId);
        channelToRunId.delete(channel);
        await subscription.unsubscribe(channel);
      },
      close: async () => {
        channelToRunId.clear();
        await subscription.close();
      }
    };
  }

  /** 读取流式 Redis 的内存水位信息（供准入护栏使用）。 */
  getMemoryInfo(): Promise<RedisMemoryInfo> {
    return this.redis.getMemoryInfo();
  }
}

export const workflowStreamStore = new WorkflowStreamStore();
