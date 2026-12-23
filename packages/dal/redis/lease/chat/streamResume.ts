import { randomUUID } from 'node:crypto';
import { NormalizedIdSchema } from '@fastgpt/global/common/string/entityId';
import { ChatIdSchema } from '@fastgpt/global/core/chat/schema';
import {
  asRedisLogicalKey,
  redisCacheAdapter,
  type RedisLogicalKey,
  type RedisCacheAdapter
} from '../../adapter';
import { PositiveSafeIntegerSchema } from '../../runtime/schema';
import type { RedisCacheLogger, RedisStreamEntry } from '../../types';
import { z } from 'zod';

const STREAM_RESUME_NAMESPACE = 'stream:resume';

// 原子清理上一轮缓存并写入本轮 owner token，确保新旧轮次按 Redis 执行顺序严格切分。
const INIT_STREAM_MIRROR_SCRIPT = `
redis.call("DEL", KEYS[1], KEYS[2])
redis.call("SET", KEYS[3], ARGV[1], "PX", ARGV[2])
return 1
`;

// 仅当 active key 仍归属本轮 mirror token 时才追加流帧（附带 token 字段供读侧逐帧校验）并按需续期，阻断跨轮串写与串读。
const APPEND_STREAM_MIRROR_SCRIPT = `
local active = redis.call("GET", KEYS[1])
if not active or not string.find(active, ARGV[1], 1, true) then
  return 0
end
local streamId = redis.call("XADD", KEYS[2], "*", "raw", ARGV[2], "token", ARGV[7])
if ARGV[3] == "1" then
  redis.call("EXPIRE", KEYS[2], ARGV[5])
  redis.call("SET", KEYS[1], ARGV[4], "PX", ARGV[6])
end
return streamId
`;

const TOUCH_STREAM_MIRROR_SCRIPT = `
local active = redis.call("GET", KEYS[1])
if not active or not string.find(active, ARGV[1], 1, true) then
  return 0
end
redis.call("EXPIRE", KEYS[2], ARGV[3])
redis.call("SET", KEYS[1], ARGV[2], "PX", ARGV[4])
return 1
`;

const SHRINK_STREAM_MIRROR_TTL_SCRIPT = `
local active = redis.call("GET", KEYS[1])
if not active or not string.find(active, ARGV[1], 1, true) then
  return 0
end
redis.call("EXPIRE", KEYS[2], ARGV[2])
redis.call("EXPIRE", KEYS[1], ARGV[2])
return 1
`;

export const StreamResumeParamsSchema = z.object({
  teamId: NormalizedIdSchema,
  sourceType: z.string().min(1),
  sourceId: NormalizedIdSchema,
  chatId: ChatIdSchema.min(1)
});
export type StreamResumeParams = z.infer<typeof StreamResumeParamsSchema>;

export const StreamResumeUnavailableStateSchema = z.object({
  reason: z.string().min(1),
  token: z.string().min(1).optional()
});
export type StreamResumeUnavailableState = z.infer<typeof StreamResumeUnavailableStateSchema>;

export const StreamResumeActiveStateSchema = z.object({
  updatedAt: PositiveSafeIntegerSchema,
  token: z.string().min(1).optional()
});
export type StreamResumeActiveState = z.infer<typeof StreamResumeActiveStateSchema>;

export type StreamResumeKeys = {
  keyOfStream: RedisLogicalKey;
  keyOfUnavailable: RedisLogicalKey;
  keyOfActive: RedisLogicalKey;
};

export type StreamResumeCacheOptions = {
  redis?: RedisCacheAdapter;
  logger: RedisCacheLogger<'error'>;
  streamTtlSeconds: number;
  postCompleteTtlSeconds: number;
  ttlTouchIntervalMs: number;
};

type StreamResumeBlockingReader = ReturnType<RedisCacheAdapter['createBlockingStreamReader']>;

const parsePositiveConfig = ({
  operation,
  field,
  value
}: {
  operation: string;
  field: string;
  value: number;
}) => {
  const parsed = PositiveSafeIntegerSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(`${operation}.${field} must be a positive safe integer`);
  }
  return parsed.data;
};

/**
 * Stream Resume Cache。
 *
 * Cache 固定历史 stream/state key 和 TTL，负责镜像写入的顺序、Stream 返回解析以及
 * blocking reader 生命周期；HTTP/SSE response 和终止事件由 service 层继续编排。
 */
export class StreamResumeCache {
  private readonly redis: RedisCacheAdapter;
  private readonly logger: RedisCacheLogger<'error'>;
  private readonly parsedStreamTtlSeconds: number;
  private readonly parsedPostCompleteTtlSeconds: number;
  private readonly parsedTtlTouchIntervalMs: number;

  constructor({
    redis = redisCacheAdapter,
    logger,
    streamTtlSeconds,
    postCompleteTtlSeconds,
    ttlTouchIntervalMs
  }: StreamResumeCacheOptions) {
    this.redis = redis;
    this.logger = logger;
    this.parsedStreamTtlSeconds = parsePositiveConfig({
      operation: 'streamResume',
      field: 'streamTtlSeconds',
      value: streamTtlSeconds
    });
    this.parsedPostCompleteTtlSeconds = parsePositiveConfig({
      operation: 'streamResume',
      field: 'postCompleteTtlSeconds',
      value: postCompleteTtlSeconds
    });
    this.parsedTtlTouchIntervalMs = parsePositiveConfig({
      operation: 'streamResume',
      field: 'ttlTouchIntervalMs',
      value: ttlTouchIntervalMs
    });
  }

  private parseParams = (params: StreamResumeParams): StreamResumeParams =>
    StreamResumeParamsSchema.parse(params);

  getKeys = (params: StreamResumeParams): StreamResumeKeys => {
    const parsed = this.parseParams(params);
    const { teamId, sourceType, sourceId, chatId } = parsed;
    return {
      keyOfStream: asRedisLogicalKey(
        `${STREAM_RESUME_NAMESPACE}:data:${teamId}:${sourceType}:${sourceId}:${chatId}`
      ),
      keyOfUnavailable: asRedisLogicalKey(
        `${STREAM_RESUME_NAMESPACE}:unavailable:${teamId}:${sourceType}:${sourceId}:${chatId}`
      ),
      keyOfActive: asRedisLogicalKey(
        `${STREAM_RESUME_NAMESPACE}:active:${teamId}:${sourceType}:${sourceId}:${chatId}`
      )
    };
  };

  private serializeActiveState = (ownerToken: string) =>
    JSON.stringify({
      updatedAt: Date.now(),
      token: ownerToken
    } satisfies StreamResumeActiveState);

  private getOwnerTokenMarker = (ownerToken: string) =>
    JSON.stringify({ token: ownerToken }).slice(1, -1);

  private initMirror = async ({
    keys,
    ownerToken
  }: {
    keys: StreamResumeKeys;
    ownerToken: string;
  }) => {
    await this.redis.evalScript({
      script: INIT_STREAM_MIRROR_SCRIPT,
      keys: [keys.keyOfUnavailable, keys.keyOfStream, keys.keyOfActive],
      args: [this.serializeActiveState(ownerToken), this.parsedStreamTtlSeconds * 1000]
    });
  };

  /** 持久化当前请求无法创建镜像的原因。 */
  async setUnavailable(params: StreamResumeParams, state: StreamResumeUnavailableState) {
    const parsedState = StreamResumeUnavailableStateSchema.parse(state);
    await this.redis.set({
      key: this.getKeys(params).keyOfUnavailable,
      value: JSON.stringify(parsedState),
      ttlMs: this.parsedStreamTtlSeconds * 1000
    });
  }

  /** 健康建流后清理同会话残留的不可用标记，避免上一轮降级污染后续轮次。 */
  async clearUnavailable(params: StreamResumeParams) {
    await this.redis.delete(this.getKeys(params).keyOfUnavailable);
  }

  /** 读取 unavailable 状态；miss 由调用方解释为可继续读取 Stream。 */
  async getUnavailable(params: StreamResumeParams) {
    const value = await this.redis.get(this.getKeys(params).keyOfUnavailable);
    if (!value) return;

    try {
      const parsed = StreamResumeUnavailableStateSchema.safeParse(JSON.parse(value));
      return parsed.success ? parsed.data : undefined;
    } catch {
      return;
    }
  }

  /** 读取 active 状态；损坏 JSON 按 miss 处理。 */
  async getActive(params: StreamResumeParams) {
    const value = await this.redis.get(this.getKeys(params).keyOfActive);
    if (!value) return;

    try {
      const parsed = StreamResumeActiveStateSchema.safeParse(JSON.parse(value));
      return parsed.success ? parsed.data : undefined;
    } catch {
      return;
    }
  }

  /** 读取 Redis 内存水位；是否阻止创建镜像由 service 的运行策略决定。 */
  getMemoryInfo = () => this.redis.getMemoryInfo();

  /** 创建一个带轮次归属校验的顺序写入镜像；Redis 写入失败只记录日志并保持后续 flush 可完成。 */
  createMirror(params: StreamResumeParams, options?: { ownerToken?: string }) {
    const parsedParams = this.parseParams(params);
    const keys = this.getKeys(parsedParams);
    const ownerToken = options?.ownerToken || randomUUID();
    const ownerTokenMarker = this.getOwnerTokenMarker(ownerToken);
    let initialized = false;
    const ready: Promise<boolean> = this.initMirror({ keys, ownerToken })
      .then(() => {
        initialized = true;
        return true;
      })
      .catch((error) => {
        this.logger.error('Failed to clear stream resume redis keys before mirror', {
          params: parsedParams,
          error
        });
        return false;
      });
    let queue: Promise<void> = ready.then(() => undefined);
    let lastTouchedAt = 0;

    const enqueueRaw = (raw: string) => {
      queue = queue
        .then(async () => {
          if (!initialized) return;
          const now = Date.now();
          const shouldTouch =
            lastTouchedAt === 0 || now - lastTouchedAt >= this.parsedTtlTouchIntervalMs;
          const appended = await this.redis.evalScript({
            script: APPEND_STREAM_MIRROR_SCRIPT,
            keys: [keys.keyOfActive, keys.keyOfStream],
            args: [
              ownerTokenMarker,
              raw,
              shouldTouch ? '1' : '0',
              this.serializeActiveState(ownerToken),
              this.parsedStreamTtlSeconds,
              this.parsedStreamTtlSeconds * 1000,
              ownerToken
            ]
          });
          if (shouldTouch && appended !== 0) {
            lastTouchedAt = now;
          }
        })
        .catch((error) => {
          this.logger.error('Failed to mirror stream response to redis', {
            params: parsedParams,
            error
          });
        });

      return queue;
    };

    const touch = () => {
      queue = queue
        .then(async () => {
          if (!initialized) return;
          await this.redis.evalScript({
            script: TOUCH_STREAM_MIRROR_SCRIPT,
            keys: [keys.keyOfActive, keys.keyOfStream],
            args: [
              ownerTokenMarker,
              this.serializeActiveState(ownerToken),
              this.parsedStreamTtlSeconds,
              this.parsedStreamTtlSeconds * 1000
            ]
          });
        })
        .catch((error) => {
          this.logger.error('Failed to touch stream resume redis ttl', {
            params: parsedParams,
            error
          });
        });

      return queue;
    };

    return {
      ...keys,
      ready,
      enqueueRaw,
      touch,
      flush: async () => {
        await queue;
      },
      shrinkTTLAfterComplete: async () => {
        if (!(await ready)) return;
        try {
          await this.redis.evalScript({
            script: SHRINK_STREAM_MIRROR_TTL_SCRIPT,
            keys: [keys.keyOfActive, keys.keyOfStream],
            args: [ownerTokenMarker, this.parsedPostCompleteTtlSeconds]
          });
        } catch (error) {
          this.logger.error('Failed to shrink stream resume redis ttl', {
            params: parsedParams,
            error
          });
        }
      }
    };
  }

  /** 读取 history；返回值已脱离 Redis 的交替数组协议。 */
  async range({
    params,
    start,
    end,
    count
  }: {
    params: StreamResumeParams;
    start: string;
    end: string;
    count: number;
  }): Promise<RedisStreamEntry[]> {
    return this.redis.rangeStream({ key: this.getKeys(params).keyOfStream, start, end, count });
  }

  /**
   * 在 DAL 内运行请求级 blocking reader，并保证无论读取循环如何结束都会释放连接。
   * callback 只接收 typed reader，不会获得 raw ioredis client。
   */
  async withBlockingReader<T>({
    params,
    blockMs,
    count,
    callback
  }: {
    params: StreamResumeParams;
    blockMs: number;
    count?: number;
    callback: (reader: StreamResumeBlockingReader) => Promise<T> | T;
  }): Promise<T> {
    const reader = this.redis.createBlockingStreamReader({
      key: this.getKeys(params).keyOfStream,
      blockMs,
      count
    });
    try {
      return await callback(reader);
    } finally {
      await reader.close();
    }
  }
}
