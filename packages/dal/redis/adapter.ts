import {
  RedisInvalidArgumentError,
  RedisInvalidResponseError,
  RedisOperationError
} from './runtime/errors';
import type { RedisLogicalKey } from './runtime/keyspace';
import {
  createChildRedisScanPattern,
  toLogicalRedisKey,
  toPhysicalRedisKey
} from './runtime/keyspace';
import { RedisOperationExecutor } from './runtime/operation';
import { parseRedisInfoNumber, parseStreamEntries } from './runtime/parse';
import { parseOptionalTtlMs, parsePositiveInteger } from './runtime/validation';
import { getRedisRuntime, getStreamRedisRuntime } from './runtime/connection';
import {
  FiniteNumberSchema,
  NonNegativeSafeIntegerSchema,
  PositiveSafeIntegerSchema
} from './runtime/schema';
import { z } from 'zod';
import type { RedisCacheLogger, RedisClient, RedisMemoryInfo, RedisStreamEntry } from './types';

export type { RedisMemoryInfo, RedisStreamEntry } from './types';

/** Adapter 内部使用的 command connection；Cache 层永远不会接触这个 raw client。 */
type RedisCommandClient = RedisClient;

/** Blocking reader 只允许发出 XREAD 类 command，连接释放仍由 Runtime 负责。 */
type RedisBlockingClient = Pick<RedisClient, 'call'>;

/** Pub/Sub subscriber 使用独立连接，避免进入订阅模式后污染共享 command 连接。 */
type RedisSubscriberClient = Pick<RedisClient, 'on' | 'subscribe'> &
  Partial<Pick<RedisClient, 'off' | 'removeListener' | 'unsubscribe'>>;

export type RedisChannelSubscription = {
  ready: Promise<void>;
  close: () => Promise<void>;
};

export type RedisDynamicChannelSubscription = {
  subscribe: (channel: RedisLogicalKey) => Promise<void>;
  unsubscribe: (channel: RedisLogicalKey) => Promise<void>;
  close: () => Promise<void>;
};

export type RedisCacheAdapterDependencies = {
  getCommandClient: () => RedisCommandClient;
  createBlockingConnection?: () => RedisBlockingClient;
  createSubscriberConnection?: () => RedisSubscriberClient;
  releaseConnection?: (client: RedisBlockingClient | RedisSubscriberClient) => Promise<void> | void;
};

const DEFAULT_SCAN_BATCH_SIZE = 1_000;
const MAX_SCAN_BATCH_SIZE = 10_000;

const RENEW_LEASE_SCRIPT = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("pexpire", KEYS[1], ARGV[2])
end
return 0
`;

const RELEASE_LEASE_SCRIPT = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
end
return 0
`;

const GET_AND_DELETE_SCRIPT = `
local value = redis.call("get", KEYS[1])
if value then
  redis.call("del", KEYS[1])
end
return value
`;

/**
 * Redis-backed Cache 的最小协议 adapter。
 *
 * Adapter 只接收 logical key，并集中完成 physical key 转换、operation policy 和返回值校验；
 * 构造过程不会创建 Redis 连接。新增命令必须由真实 Cache 迁移驱动，不能提前扩展为通用客户端。
 */
export class RedisCacheAdapter {
  private readonly getCommandClient: () => RedisCommandClient;
  private readonly createBlockingConnection?: () => RedisBlockingClient;
  private readonly createSubscriberConnection?: () => RedisSubscriberClient;
  private readonly releaseConnection?: (
    client: RedisBlockingClient | RedisSubscriberClient
  ) => Promise<void> | void;
  private readonly operationExecutor = new RedisOperationExecutor();

  constructor({
    getCommandClient,
    createBlockingConnection,
    createSubscriberConnection,
    releaseConnection
  }: RedisCacheAdapterDependencies) {
    this.getCommandClient = getCommandClient;
    this.createBlockingConnection = createBlockingConnection;
    this.createSubscriberConnection = createSubscriberConnection;
    this.releaseConnection = releaseConnection;
    this.iterateByPrefix = this.iterateByPrefix.bind(this);
  }

  async *iterateByPrefix({
    prefix,
    batchSize = DEFAULT_SCAN_BATCH_SIZE
  }: {
    prefix: RedisLogicalKey;
    batchSize?: number;
  }): AsyncGenerator<RedisLogicalKey[]> {
    const parsedBatchSize = parsePositiveInteger({
      value: batchSize,
      operation: 'scan.iterate',
      field: 'batchSize',
      maximum: MAX_SCAN_BATCH_SIZE
    });
    const pattern = createChildRedisScanPattern(prefix);
    const client = this.getCommandClient();
    let cursor = '0';

    do {
      const [nextCursor, logicalKeys] = await this.operationExecutor.read({
        operation: 'scan.iterate',
        execute: async () => {
          const result = await client.scan(cursor, 'MATCH', pattern, 'COUNT', parsedBatchSize);
          if (
            !Array.isArray(result) ||
            result.length !== 2 ||
            typeof result[0] !== 'string' ||
            !Array.isArray(result[1]) ||
            result[1].some((key) => typeof key !== 'string')
          ) {
            throw new RedisInvalidResponseError({
              operation: 'scan.iterate',
              message: 'Redis SCAN returned an unsupported response'
            });
          }

          const logicalKeys = result[1].map((key) => {
            try {
              return toLogicalRedisKey(key);
            } catch {
              throw new RedisInvalidResponseError({
                operation: 'scan.iterate',
                message: 'Redis SCAN returned a key outside the FastGPT keyspace'
              });
            }
          });
          return [result[0], logicalKeys] as const;
        }
      });
      cursor = nextCursor;
      if (logicalKeys.length > 0) {
        yield logicalKeys;
      }
    } while (cursor !== '0');
  }

  /** 原子递增固定窗口计数，并在同一事务中建立窗口 TTL 后返回窗口剩余秒数。 */
  consumeFixedWindow = ({
    key,
    windowSeconds,
    increment = 1
  }: {
    key: RedisLogicalKey;
    windowSeconds: number;
    increment?: number;
  }) => {
    const operation = 'rateLimit.consume';
    const parsedWindowSeconds = parsePositiveInteger({
      value: windowSeconds,
      operation,
      field: 'windowSeconds'
    });
    const parsedIncrement = parsePositiveInteger({
      value: increment,
      operation,
      field: 'increment'
    });

    return this.operationExecutor.uncertainWrite({
      operation,
      execute: async () => {
        const physicalKey = toPhysicalRedisKey(key);
        const result = await this.getCommandClient()
          .multi()
          .incrby(physicalKey, parsedIncrement)
          .expire(physicalKey, parsedWindowSeconds, 'NX')
          .ttl(physicalKey)
          .exec();

        if (!Array.isArray(result) || result.length !== 3) {
          throw new RedisInvalidResponseError({
            operation,
            message: 'Redis fixed window transaction returned an unsupported response'
          });
        }

        const parseResult = (entry: unknown, field: string) => {
          if (!Array.isArray(entry) || entry.length !== 2 || entry[0] !== null) {
            throw new RedisInvalidResponseError({
              operation,
              message: `Redis fixed window ${field} result is invalid`
            });
          }
          return entry[1];
        };

        const currentCount = NonNegativeSafeIntegerSchema.safeParse(
          parseResult(result[0], 'INCRBY')
        );
        const expireResult = z
          .union([z.literal(0), z.literal(1)])
          .safeParse(parseResult(result[1], 'EXPIRE'));
        const ttlSeconds = NonNegativeSafeIntegerSchema.safeParse(parseResult(result[2], 'TTL'));

        if (!currentCount.success || !expireResult.success || !ttlSeconds.success) {
          throw new RedisInvalidResponseError({
            operation,
            message: 'Redis fixed window transaction returned invalid numeric values'
          });
        }

        return {
          currentCount: currentCount.data,
          ttlSeconds: ttlSeconds.data
        };
      }
    });
  };

  /** 在一个事务中读取两个字符串 key，避免双 key cache 读到交叉版本。 */
  getPair = ({ first, second }: { first: RedisLogicalKey; second: RedisLogicalKey }) =>
    this.operationExecutor.read({
      operation: 'string.getPair',
      execute: async () => {
        const result = await this.getCommandClient()
          .multi()
          .get(toPhysicalRedisKey(first))
          .get(toPhysicalRedisKey(second))
          .exec();

        if (
          !Array.isArray(result) ||
          result.length !== 2 ||
          result.some(
            (entry) =>
              !Array.isArray(entry) ||
              entry.length !== 2 ||
              entry[0] !== null ||
              (entry[1] !== null && typeof entry[1] !== 'string')
          )
        ) {
          throw new RedisInvalidResponseError({
            operation: 'string.getPair',
            message: 'Redis GET pair returned an unsupported response'
          });
        }

        return [result[0][1] as string | null, result[1][1] as string | null] as const;
      }
    });

  /** 在同一事务中追加字符串并刷新 TTL，避免追加成功后留下无期限 key。 */
  appendStringWithTtl = ({
    key,
    value,
    ttlSeconds
  }: {
    key: RedisLogicalKey;
    value: string;
    ttlSeconds: number;
  }) => {
    const operation = 'string.appendWithTtl';
    if (typeof value !== 'string') {
      throw new RedisInvalidArgumentError({
        operation,
        message: 'value must be a string'
      });
    }
    const parsedTtlSeconds = parsePositiveInteger({
      value: ttlSeconds,
      operation,
      field: 'ttlSeconds'
    });

    return this.operationExecutor.uncertainWrite({
      operation,
      execute: async () => {
        const physicalKey = toPhysicalRedisKey(key);
        const result = await this.getCommandClient()
          .multi()
          .append(physicalKey, value)
          .expire(physicalKey, parsedTtlSeconds)
          .exec();

        if (
          !Array.isArray(result) ||
          result.length !== 2 ||
          result.some((entry) => !Array.isArray(entry) || entry.length !== 2 || entry[0] !== null)
        ) {
          throw new RedisInvalidResponseError({
            operation,
            message: 'Redis APPEND transaction returned an unsupported response'
          });
        }

        const appendedLength = NonNegativeSafeIntegerSchema.safeParse(result[0][1]);
        const expireResult = z.literal(1).safeParse(result[1][1]);
        if (!appendedLength.success || !expireResult.success) {
          throw new RedisInvalidResponseError({
            operation,
            message: 'Redis APPEND transaction returned invalid values'
          });
        }

        return appendedLength.data;
      }
    });
  };

  /** 在一个事务中设置两个带 TTL 的字符串 key（支持按 key 分别指定 TTL，缺省回退顶层 ttlMs）。 */
  setPair = ({
    first,
    second,
    ttlMs
  }: {
    first: { key: RedisLogicalKey; value: string; ttlMs?: number };
    second: { key: RedisLogicalKey; value: string; ttlMs?: number };
    ttlMs?: number;
  }) => {
    const operation = 'string.setPair';
    if (typeof first.value !== 'string' || typeof second.value !== 'string') {
      throw new RedisInvalidArgumentError({
        operation,
        message: 'pair values must be strings'
      });
    }
    const firstTtlMs = parsePositiveInteger({
      value: first.ttlMs ?? ttlMs,
      operation,
      field: first.ttlMs !== undefined ? 'first.ttlMs' : 'ttlMs'
    });
    const secondTtlMs = parsePositiveInteger({
      value: second.ttlMs ?? ttlMs,
      operation,
      field: second.ttlMs !== undefined ? 'second.ttlMs' : 'ttlMs'
    });

    return this.operationExecutor.uncertainWrite({
      operation,
      execute: async () => {
        const result = await this.getCommandClient()
          .multi()
          .set(toPhysicalRedisKey(first.key), first.value, 'PX', firstTtlMs)
          .set(toPhysicalRedisKey(second.key), second.value, 'PX', secondTtlMs)
          .exec();

        if (
          !Array.isArray(result) ||
          result.length !== 2 ||
          result.some(
            (entry) =>
              !Array.isArray(entry) || entry.length !== 2 || entry[0] !== null || entry[1] !== 'OK'
          )
        ) {
          throw new RedisInvalidResponseError({
            operation,
            message: 'Redis SET pair returned an unsupported response'
          });
        }
      }
    });
  };

  /** 原子递增浮点值，并只在 key 没有 TTL 时建立 TTL。 */
  incrementWithTtl = ({
    key,
    increment,
    ttlSeconds
  }: {
    key: RedisLogicalKey;
    increment: number;
    ttlSeconds: number;
  }) => {
    const operation = 'number.incrementWithTtl';
    const parsedIncrement = FiniteNumberSchema.safeParse(increment);
    if (!parsedIncrement.success) {
      throw new RedisInvalidArgumentError({
        operation,
        message: 'increment must be a finite number'
      });
    }
    const parsedTtlSeconds = parsePositiveInteger({
      value: ttlSeconds,
      operation,
      field: 'ttlSeconds'
    });

    return this.operationExecutor.uncertainWrite({
      operation,
      execute: async () => {
        const physicalKey = toPhysicalRedisKey(key);
        const result = await this.getCommandClient()
          .multi()
          .incrbyfloat(physicalKey, parsedIncrement.data)
          .expire(physicalKey, parsedTtlSeconds, 'NX')
          .exec();

        if (
          !Array.isArray(result) ||
          result.length !== 2 ||
          result.some((entry) => !Array.isArray(entry) || entry.length !== 2 || entry[0] !== null)
        ) {
          throw new RedisInvalidResponseError({
            operation,
            message: 'Redis increment transaction returned an unsupported response'
          });
        }

        const rawValue = result[0][1];
        const parsedValue = (() => {
          if (typeof rawValue === 'number') return FiniteNumberSchema.safeParse(rawValue);
          if (typeof rawValue !== 'string' || rawValue.trim() === '') {
            return { success: false } as const;
          }
          return FiniteNumberSchema.safeParse(Number(rawValue));
        })();
        const expireResult = z.union([z.literal(0), z.literal(1)]).safeParse(result[1][1]);

        if (!parsedValue.success || !expireResult.success) {
          throw new RedisInvalidResponseError({
            operation,
            message: 'Redis increment transaction returned invalid numeric values'
          });
        }

        return parsedValue.data;
      }
    });
  };

  /** 原子递增整数计数，并只在 key 没有 TTL 时建立 TTL。 */
  incrementIntegerWithTtl = ({
    key,
    increment,
    ttlSeconds
  }: {
    key: RedisLogicalKey;
    increment: number;
    ttlSeconds: number;
  }) => {
    const operation = 'number.incrementIntegerWithTtl';
    const parsedIncrement = PositiveSafeIntegerSchema.safeParse(increment);
    if (!parsedIncrement.success) {
      throw new RedisInvalidArgumentError({
        operation,
        message: 'increment must be a positive safe integer'
      });
    }
    const parsedTtlSeconds = parsePositiveInteger({
      value: ttlSeconds,
      operation,
      field: 'ttlSeconds'
    });

    return this.operationExecutor.uncertainWrite({
      operation,
      execute: async () => {
        const physicalKey = toPhysicalRedisKey(key);
        const result = await this.getCommandClient()
          .multi()
          .incrby(physicalKey, parsedIncrement.data)
          .expire(physicalKey, parsedTtlSeconds, 'NX')
          .exec();

        if (
          !Array.isArray(result) ||
          result.length !== 2 ||
          result.some((entry) => !Array.isArray(entry) || entry.length !== 2 || entry[0] !== null)
        ) {
          throw new RedisInvalidResponseError({
            operation,
            message: 'Redis integer increment transaction returned an unsupported response'
          });
        }

        const currentValue = NonNegativeSafeIntegerSchema.safeParse(result[0][1]);
        const expireResult = z.union([z.literal(0), z.literal(1)]).safeParse(result[1][1]);
        if (!currentValue.success || !expireResult.success) {
          throw new RedisInvalidResponseError({
            operation,
            message: 'Redis integer increment transaction returned invalid values'
          });
        }

        return currentValue.data;
      }
    });
  };

  get = (key: RedisLogicalKey) =>
    this.operationExecutor.read({
      operation: 'string.get',
      execute: async () => {
        const value = await this.getCommandClient().get(toPhysicalRedisKey(key));
        if (value !== null && typeof value !== 'string') {
          throw new RedisInvalidResponseError({
            operation: 'string.get',
            message: 'Redis GET returned an unsupported response'
          });
        }
        return value;
      }
    });

  /** 批量读取字符串 key，保持输入顺序；空列表不访问 Redis，读取失败不能当作全部 miss。 */
  getMany = async (keys: readonly RedisLogicalKey[]): Promise<(string | null)[]> => {
    if (keys.length === 0) return [];

    return this.operationExecutor.read({
      operation: 'string.getMany',
      execute: async () => {
        const values = await this.getCommandClient().mget(...keys.map(toPhysicalRedisKey));
        if (
          !Array.isArray(values) ||
          values.length !== keys.length ||
          values.some((value) => value !== null && typeof value !== 'string')
        ) {
          throw new RedisInvalidResponseError({
            operation: 'string.getMany',
            message: 'Redis MGET returned an unsupported response'
          });
        }
        return values;
      }
    });
  };

  /**
   * 原子读取并删除字符串 key。优先使用 Redis GETDEL；旧版本 Redis 不支持时，
   * 在 Adapter 内部降级为等价 Lua 原子操作，业务 Cache 不感知具体实现。
   */
  getAndDelete = (key: RedisLogicalKey) =>
    this.operationExecutor.uncertainWrite({
      operation: 'string.getAndDelete',
      execute: async () => {
        const client = this.getCommandClient();
        const physicalKey = toPhysicalRedisKey(key);
        let value: unknown;
        try {
          value = await client.call('GETDEL', physicalKey);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (!message.toLowerCase().includes('unknown command')) throw error;
          value = await client.eval(GET_AND_DELETE_SCRIPT, 1, physicalKey);
        }

        if (value !== null && typeof value !== 'string') {
          throw new RedisInvalidResponseError({
            operation: 'string.getAndDelete',
            message: 'Redis GETDEL returned an unsupported response'
          });
        }
        return value;
      }
    });

  /** 读取 Redis memory section；缺失字段保留为 undefined，由上层决定 fail-open 策略。 */
  getMemoryInfo = (): Promise<RedisMemoryInfo> =>
    this.operationExecutor.read({
      operation: 'server.memoryInfo',
      execute: async () => {
        const info = await this.getCommandClient().info('memory');
        if (typeof info !== 'string') {
          throw new RedisInvalidResponseError({
            operation: 'server.memoryInfo',
            message: 'Redis INFO MEMORY returned an unsupported response'
          });
        }

        return {
          usedMemory: parseRedisInfoNumber(info, 'used_memory'),
          maxMemory: parseRedisInfoNumber(info, 'maxmemory')
        };
      }
    });

  /** 原子返回已有值；key 不存在时写入并返回候选值。 */
  getOrSet = ({ key, value }: { key: RedisLogicalKey; value: string }) => {
    const operation = 'string.getOrSet';
    if (typeof value !== 'string') {
      throw new RedisInvalidArgumentError({ operation, message: 'value must be a string' });
    }

    return this.operationExecutor.uncertainWrite({
      operation,
      execute: async () => {
        const previousValue = await this.getCommandClient().set(
          toPhysicalRedisKey(key),
          value,
          'NX',
          'GET'
        );
        if (previousValue !== null && typeof previousValue !== 'string') {
          throw new RedisInvalidResponseError({
            operation,
            message: 'Redis SET NX GET returned an unsupported response'
          });
        }
        return previousValue ?? value;
      }
    });
  };

  set = ({ key, value, ttlMs }: { key: RedisLogicalKey; value: string; ttlMs?: number }) => {
    const operation = 'string.set';
    if (typeof value !== 'string') {
      throw new RedisInvalidArgumentError({ operation, message: 'value must be a string' });
    }
    const parsedTtlMs = parseOptionalTtlMs({ ttlMs, operation });

    return this.operationExecutor.idempotentWrite({
      operation,
      execute: async () => {
        const physicalKey = toPhysicalRedisKey(key);
        const result = await (parsedTtlMs === undefined
          ? this.getCommandClient().set(physicalKey, value)
          : this.getCommandClient().set(physicalKey, value, 'PX', parsedTtlMs));
        if (result !== 'OK') {
          throw new RedisInvalidResponseError({
            operation,
            message: 'Redis SET returned an unsupported response'
          });
        }
      }
    });
  };

  /** 使用单条 SET NX EX 原子声明一个带秒级 TTL 的 key。 */
  setIfAbsent = ({
    key,
    value,
    ttlSeconds
  }: {
    key: RedisLogicalKey;
    value: string;
    ttlSeconds: number;
  }) => {
    const operation = 'string.setIfAbsent';
    if (typeof value !== 'string') {
      throw new RedisInvalidArgumentError({ operation, message: 'value must be a string' });
    }
    const parsedTtlSeconds = parsePositiveInteger({
      value: ttlSeconds,
      operation,
      field: 'ttlSeconds'
    });

    return this.operationExecutor.uncertainWrite({
      operation,
      execute: async () => {
        const result = await this.getCommandClient().set(
          toPhysicalRedisKey(key),
          value,
          'EX',
          parsedTtlSeconds,
          'NX'
        );
        if (result === 'OK') return true;
        if (result === null) return false;

        throw new RedisInvalidResponseError({
          operation,
          message: 'Redis SET NX returned an unsupported response'
        });
      }
    });
  };

  /** 执行一次由具体 Cache 负责定义的 Lua 脚本，并统一转换 logical key。 */
  evalScript = ({
    script,
    keys,
    args = []
  }: {
    script: string;
    keys: readonly RedisLogicalKey[];
    args?: readonly (string | number)[];
  }) => {
    const operation = 'script.eval';
    if (typeof script !== 'string' || script.length === 0) {
      throw new RedisInvalidArgumentError({
        operation,
        message: 'script must be a non-empty string'
      });
    }
    if (
      args.some(
        (arg) =>
          (typeof arg !== 'string' && typeof arg !== 'number') ||
          (typeof arg === 'number' && !Number.isFinite(arg))
      )
    ) {
      throw new RedisInvalidArgumentError({
        operation,
        message: 'script arguments must be strings or finite numbers'
      });
    }

    return this.operationExecutor.uncertainWrite({
      operation,
      execute: () =>
        this.getCommandClient().eval(
          script,
          keys.length,
          ...keys.map(toPhysicalRedisKey),
          ...args.map(String)
        )
    });
  };

  /** 原子获取一个带毫秒 TTL 的 token lease；已被其他持有者占用时返回 false。 */
  acquireLease = ({
    key,
    token,
    ttlMs,
    requireReady = false
  }: {
    key: RedisLogicalKey;
    token: string;
    ttlMs: number;
    requireReady?: boolean;
  }) => {
    const operation = 'lease.acquire';
    if (typeof token !== 'string' || token.length === 0) {
      throw new RedisInvalidArgumentError({
        operation,
        message: 'token must be a non-empty string'
      });
    }
    const parsedTtlMs = parsePositiveInteger({ value: ttlMs, operation, field: 'ttlMs' });

    let settled = false;
    const acquisition = this.operationExecutor.uncertainWrite({
      operation,
      execute: async () => {
        const client = this.getCommandClient();
        if (requireReady) {
          const isWritable = () => client.status === 'ready' && client.stream?.writable !== false;
          // 半开连接仍可能显示可写。先在同一连接上等 PING 返回，避免超时后 TCP 补发 SET。
          if (client.status === 'connecting' || client.status === 'connect' || isWritable()) {
            await client.ping();
          }
          // 超时后 PING 仍可能返回。检查与 SET 之间不能让出执行权，避免写入离线队列。
          if (settled || !isWritable()) {
            throw new RedisOperationError({
              code: 'REDIS_OPERATION_FAILED',
              operation,
              role: 'command',
              outcome: 'not-started',
              message: 'Redis connection is not writable'
            });
          }
        }
        const result = await client.set(toPhysicalRedisKey(key), token, 'PX', parsedTtlMs, 'NX');
        if (result === 'OK') return true;
        if (result === null) return false;

        throw new RedisInvalidResponseError({
          operation,
          message: 'Redis lease acquire returned an unsupported response'
        });
      }
    });
    if (!requireReady) return acquisition;
    return acquisition.finally(() => {
      settled = true;
    });
  };

  /** 只有 token 仍匹配时才续租，返回 Redis PEXPIRE 的 0/1 结果。 */
  renewLease = ({ key, token, ttlMs }: { key: RedisLogicalKey; token: string; ttlMs: number }) => {
    const operation = 'lease.renew';
    if (typeof token !== 'string' || token.length === 0) {
      throw new RedisInvalidArgumentError({
        operation,
        message: 'token must be a non-empty string'
      });
    }
    const parsedTtlMs = parsePositiveInteger({ value: ttlMs, operation, field: 'ttlMs' });

    return this.operationExecutor.uncertainWrite({
      operation,
      execute: async () => {
        const result = await this.getCommandClient().eval(
          RENEW_LEASE_SCRIPT,
          1,
          toPhysicalRedisKey(key),
          token,
          String(parsedTtlMs)
        );
        if (result !== 0 && result !== 1) {
          throw new RedisInvalidResponseError({
            operation,
            message: 'Redis lease renew returned an unsupported response'
          });
        }
        return result === 1;
      }
    });
  };

  /** 只有 token 仍匹配时才释放 lease，避免误删后续持有者。 */
  releaseLease = ({ key, token }: { key: RedisLogicalKey; token: string }) => {
    const operation = 'lease.release';
    if (typeof token !== 'string' || token.length === 0) {
      throw new RedisInvalidArgumentError({
        operation,
        message: 'token must be a non-empty string'
      });
    }

    return this.operationExecutor.uncertainWrite({
      operation,
      execute: async () => {
        const result = await this.getCommandClient().eval(
          RELEASE_LEASE_SCRIPT,
          1,
          toPhysicalRedisKey(key),
          token
        );
        if (result !== 0 && result !== 1) {
          throw new RedisInvalidResponseError({
            operation,
            message: 'Redis lease release returned an unsupported response'
          });
        }
        return result === 1;
      }
    });
  };

  /** 读取 hash 全部字段，并严格校验 ioredis 返回的字符串 map。 */
  getHashAll = (key: RedisLogicalKey) =>
    this.operationExecutor.read({
      operation: 'hash.getAll',
      execute: async () => {
        const value = await this.getCommandClient().hgetall(toPhysicalRedisKey(key));
        if (
          value === null ||
          typeof value !== 'object' ||
          Array.isArray(value) ||
          Object.entries(value).some(
            ([field, fieldValue]) => typeof field !== 'string' || typeof fieldValue !== 'string'
          )
        ) {
          throw new RedisInvalidResponseError({
            operation: 'hash.getAll',
            message: 'Redis HGETALL returned an unsupported response'
          });
        }
        return value as Record<string, string>;
      }
    });

  /** 在一个事务中写入 hash 并设置 TTL，避免 hash 无过期时间。 */
  setHashWithTtl = ({
    key,
    fields,
    ttlSeconds
  }: {
    key: RedisLogicalKey;
    fields: Record<string, string>;
    ttlSeconds: number;
  }) => {
    const operation = 'hash.setWithTtl';
    if (
      !fields ||
      Object.keys(fields).length === 0 ||
      Object.values(fields).some((value) => typeof value !== 'string')
    ) {
      throw new RedisInvalidArgumentError({
        operation,
        message: 'hash fields must contain at least one string value'
      });
    }
    const parsedTtlSeconds = parsePositiveInteger({
      value: ttlSeconds,
      operation,
      field: 'ttlSeconds'
    });

    return this.operationExecutor.uncertainWrite({
      operation,
      execute: async () => {
        const physicalKey = toPhysicalRedisKey(key);
        const result = await this.getCommandClient()
          .multi()
          .hmset(physicalKey, fields)
          .expire(physicalKey, parsedTtlSeconds)
          .exec();

        if (
          !Array.isArray(result) ||
          result.length !== 2 ||
          !Array.isArray(result[0]) ||
          result[0].length !== 2 ||
          result[0][0] !== null ||
          result[0][1] !== 'OK' ||
          !Array.isArray(result[1]) ||
          result[1].length !== 2 ||
          result[1][0] !== null ||
          result[1][1] !== 1
        ) {
          throw new RedisInvalidResponseError({
            operation,
            message: 'Redis hash set transaction returned an unsupported response'
          });
        }
      }
    });
  };

  /** 追加一个 Stream entry；写入超时不自动重放，因为 XADD 结果可能已经生效。 */
  appendStreamEntry = ({
    key,
    fields
  }: {
    key: RedisLogicalKey;
    fields: Record<string, string>;
  }) => {
    const operation = 'stream.append';
    if (
      !fields ||
      Object.keys(fields).length === 0 ||
      Object.values(fields).some((value) => typeof value !== 'string')
    ) {
      throw new RedisInvalidArgumentError({
        operation,
        message: 'stream fields must contain at least one string value'
      });
    }

    const commandArguments = Object.entries(fields).flatMap(([field, value]) => [field, value]);
    return this.operationExecutor.uncertainWrite({
      operation,
      execute: async () => {
        const streamId = await this.getCommandClient().call(
          'XADD',
          toPhysicalRedisKey(key),
          '*',
          ...commandArguments
        );
        if (typeof streamId !== 'string' || streamId.length === 0) {
          throw new RedisInvalidResponseError({
            operation,
            message: 'Redis XADD returned an unsupported response'
          });
        }
        return streamId;
      }
    });
  };

  private expireKey = ({
    key,
    ttlSeconds,
    operation
  }: {
    key: RedisLogicalKey;
    ttlSeconds: number;
    operation: 'key.expire' | 'stream.expire';
  }): Promise<boolean> => {
    const parsedTtlSeconds = parsePositiveInteger({
      value: ttlSeconds,
      operation,
      field: 'ttlSeconds'
    });

    return this.operationExecutor.uncertainWrite({
      operation,
      execute: async () => {
        const result = await this.getCommandClient().expire(
          toPhysicalRedisKey(key),
          parsedTtlSeconds
        );
        if (result !== 0 && result !== 1) {
          throw new RedisInvalidResponseError({
            operation,
            message: 'Redis EXPIRE returned an unsupported response'
          });
        }
        return result === 1;
      }
    });
  };

  /** 刷新指定 logical key 的秒级 TTL，key 存在返回 true，不存在返回 false。 */
  expire = ({ key, ttlSeconds }: { key: RedisLogicalKey; ttlSeconds: number }) =>
    this.expireKey({ key, ttlSeconds, operation: 'key.expire' });

  /** 刷新 Stream key 的秒级 TTL，0/1 以外的返回值视为协议错误。 */
  expireStream = ({
    key,
    ttlSeconds
  }: {
    key: RedisLogicalKey;
    ttlSeconds: number;
  }): Promise<void> =>
    this.expireKey({ key, ttlSeconds, operation: 'stream.expire' }).then(() => undefined);

  /** 分页读取 Stream history，并将 Redis 的交替 field 数组解析为 typed entry。 */
  rangeStream = ({
    key,
    start,
    end,
    count
  }: {
    key: RedisLogicalKey;
    start: string;
    end: string;
    count: number;
  }) => {
    const operation = 'stream.range';
    if (typeof start !== 'string' || typeof end !== 'string') {
      throw new RedisInvalidArgumentError({
        operation,
        message: 'stream range bounds must be strings'
      });
    }
    const parsedCount = parsePositiveInteger({ value: count, operation, field: 'count' });

    return this.operationExecutor.read({
      operation,
      execute: async () => {
        const rawEntries = await this.getCommandClient().call(
          'XRANGE',
          toPhysicalRedisKey(key),
          start,
          end,
          'COUNT',
          parsedCount
        );
        return parseStreamEntries({ operation, rawEntries });
      }
    });
  };

  /** 非阻塞批量 XREAD 多个 Stream；遇到 Redis Cluster CROSSSLOT 时自动降级为单 key 并发 XREAD。 */
  readStreamsNonBlocking = ({
    streams,
    count
  }: {
    streams: ReadonlyArray<{ key: RedisLogicalKey; cursor: string }>;
    count: number;
  }) => {
    const operation = 'stream.readBatch';
    const parsedCount = parsePositiveInteger({ value: count, operation, field: 'count' });
    if (streams.length === 0) {
      return Promise.resolve(new Map<RedisLogicalKey, RedisStreamEntry[]>());
    }

    const physicalEntries: Array<{
      logicalKey: RedisLogicalKey;
      physicalKey: string;
      cursor: string;
    }> = [];
    const seenPhysical = new Set<string>();
    const physicalToLogical = new Map<string, RedisLogicalKey>();

    for (const item of streams) {
      if (typeof item.cursor !== 'string' || item.cursor.length === 0) {
        throw new RedisInvalidArgumentError({
          operation,
          message: 'stream cursor must be a non-empty string'
        });
      }
      const physicalKey = toPhysicalRedisKey(item.key);
      if (seenPhysical.has(physicalKey)) {
        continue;
      }
      seenPhysical.add(physicalKey);
      physicalToLogical.set(physicalKey, item.key);
      physicalEntries.push({
        logicalKey: item.key,
        physicalKey,
        cursor: item.cursor
      });
    }

    const parseBatchResult = (rawResult: unknown) => {
      const output = new Map<RedisLogicalKey, RedisStreamEntry[]>();
      if (rawResult === null) return output;
      if (!Array.isArray(rawResult)) {
        throw new RedisInvalidResponseError({
          operation,
          message: 'Redis XREAD returned an unsupported response'
        });
      }

      for (const streamResult of rawResult) {
        if (
          !Array.isArray(streamResult) ||
          streamResult.length !== 2 ||
          typeof streamResult[0] !== 'string'
        ) {
          throw new RedisInvalidResponseError({
            operation,
            message: 'Redis XREAD stream entry returned an unsupported response'
          });
        }
        const logicalKey = physicalToLogical.get(streamResult[0]);
        if (logicalKey === undefined) {
          throw new RedisInvalidResponseError({
            operation,
            message: 'Redis XREAD returned an unexpected stream key'
          });
        }
        output.set(logicalKey, parseStreamEntries({ operation, rawEntries: streamResult[1] }));
      }
      return output;
    };

    const readSubset = async (
      subset: ReadonlyArray<{
        logicalKey: RedisLogicalKey;
        physicalKey: string;
        cursor: string;
      }>
    ) => {
      const keys = subset.map((item) => item.physicalKey);
      const cursors = subset.map((item) => item.cursor);
      const rawResult = await this.getCommandClient().call(
        'XREAD',
        'COUNT',
        parsedCount,
        'STREAMS',
        ...keys,
        ...cursors
      );
      return parseBatchResult(rawResult);
    };

    return this.operationExecutor.read({
      operation,
      execute: async () => {
        try {
          return await readSubset(physicalEntries);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          // Redis Cluster 下多 Stream 跨槽位时降级为单 key 并行 XREAD，保证业务侧无感兼容。
          if (physicalEntries.length > 1 && message.toUpperCase().includes('CROSSSLOT')) {
            const perStreamResults = await Promise.all(
              physicalEntries.map((entry) => readSubset([entry]))
            );
            const merged = new Map<RedisLogicalKey, RedisStreamEntry[]>();
            for (const part of perStreamResults) {
              for (const [key, entries] of part) {
                merged.set(key, entries);
              }
            }
            return merged;
          }
          throw error;
        }
      }
    });
  };

  /**
   * 创建支持动态增删频道的单连接 Pub/Sub 订阅器（供进程级 WorkflowStreamMux 按活跃 runId 精确订阅）。
   *
   * 对同一频道的 subscribe/unsubscribe 串行排队，确保 `await subscribe(ch)` 返回时
   * Redis 侧已完成 SUBSCRIBE 确认，从而与后续 XRANGE 追平构成无丢失窗口。
   */
  createDynamicChannelSubscriber = ({
    onMessage,
    onReconnect,
    logger
  }: {
    onMessage: (event: { channel: RedisLogicalKey; message: string }) => Promise<void> | void;
    onReconnect?: () => Promise<void> | void;
    logger?: RedisCacheLogger<'warn' | 'error'>;
  }): RedisDynamicChannelSubscription => {
    const createSubscriber =
      this.createSubscriberConnection ?? (() => getRedisRuntime().createSubscriberConnection());
    const releaseSubscriber =
      this.releaseConnection ??
      ((subscriber: RedisSubscriberClient) =>
        getRedisRuntime().releaseConnection(subscriber as RedisClient));
    const client = createSubscriber();

    const desiredChannels = new Map<string, RedisLogicalKey>();
    const subscribedChannels = new Set<string>();
    const channelQueues = new Map<string, Promise<void>>();

    let stopped = false;
    let hasEverSubscribed = false;
    let sawDisconnect = false;
    let closePromise: Promise<void> | undefined;

    const invokeSafe = (label: string, callback: () => Promise<void> | void) => {
      try {
        void Promise.resolve(callback()).catch((error) => {
          logger?.error(`Redis dynamic pubsub ${label} failed`, { error });
        });
      } catch (error) {
        logger?.error(`Redis dynamic pubsub ${label} failed`, { error });
      }
    };

    const detachListener = (event: string, listener: (...args: any[]) => void) => {
      if (typeof client.off === 'function') {
        client.off(event, listener);
      } else {
        client.removeListener?.(event, listener);
      }
    };

    const handleMessage = (rawChannel: unknown, rawMessage: unknown) => {
      if (stopped || typeof rawChannel !== 'string' || typeof rawMessage !== 'string') {
        return;
      }
      const logicalChannel = desiredChannels.get(rawChannel);
      if (logicalChannel === undefined) {
        return;
      }
      invokeSafe('message handler', () =>
        onMessage({ channel: logicalChannel, message: rawMessage })
      );
    };

    const handleDisconnect = () => {
      if (!stopped && hasEverSubscribed) {
        sawDisconnect = true;
      }
    };

    const handleReady = () => {
      if (stopped || !hasEverSubscribed || !sawDisconnect) {
        return;
      }
      sawDisconnect = false;
      if (onReconnect !== undefined) {
        invokeSafe('reconnect handler', onReconnect);
      }
    };

    client.on('message', handleMessage);
    client.on('close', handleDisconnect);
    client.on('reconnecting', handleDisconnect);
    client.on('ready', handleReady);

    const enqueueChannelOp = (physicalKey: string, task: () => Promise<void>) => {
      const previous = channelQueues.get(physicalKey) ?? Promise.resolve();
      const next = previous.catch(() => undefined).then(task);
      const cleanup = next.finally(() => {
        if (channelQueues.get(physicalKey) === cleanup) {
          channelQueues.delete(physicalKey);
        }
      });
      // 防止 next 拒绝时 cleanup 派生 Promise 触发 UnhandledRejection；真实错误继续通过 return next 向上抛出。
      cleanup.catch(() => undefined);
      channelQueues.set(physicalKey, cleanup);
      return next;
    };

    const DYNAMIC_SUBSCRIBE_TIMEOUT_MS = 5_000;

    return {
      subscribe: (channel) => {
        if (stopped) {
          return Promise.reject(new Error('Redis dynamic channel subscriber is closed'));
        }
        const physicalKey = toPhysicalRedisKey(channel);
        desiredChannels.set(physicalKey, channel);
        return enqueueChannelOp(physicalKey, async () => {
          if (stopped || !desiredChannels.has(physicalKey) || subscribedChannels.has(physicalKey)) {
            return;
          }
          let timedOut = false;
          let timer: ReturnType<typeof setTimeout> | undefined;
          const subscribeTask = Promise.resolve(client.subscribe(physicalKey));
          try {
            await Promise.race([
              subscribeTask,
              new Promise<never>((_, reject) => {
                timer = setTimeout(() => {
                  timedOut = true;
                  reject(
                    new Error(
                      `Redis dynamic SUBSCRIBE timed out after ${DYNAMIC_SUBSCRIBE_TIMEOUT_MS}ms`
                    )
                  );
                }, DYNAMIC_SUBSCRIBE_TIMEOUT_MS);
                timer.unref?.();
              })
            ]);
          } catch (error) {
            if (timedOut) {
              // 若超时的 SUBSCRIBE 稍后在网络恢复时落地，而该频道已被取消或订阅器已关闭，立即补发 UNSUBSCRIBE 防频道泄漏。
              desiredChannels.delete(physicalKey);
              void subscribeTask
                .then(() => {
                  if (stopped || !desiredChannels.has(physicalKey)) {
                    return client.unsubscribe?.(physicalKey);
                  }
                  subscribedChannels.add(physicalKey);
                  hasEverSubscribed = true;
                  return undefined;
                })
                .catch(() => undefined);
            }
            throw error;
          } finally {
            if (timer !== undefined) {
              clearTimeout(timer);
            }
          }

          if (stopped || !desiredChannels.has(physicalKey)) {
            await client.unsubscribe?.(physicalKey).catch(() => undefined);
            return;
          }
          subscribedChannels.add(physicalKey);
          hasEverSubscribed = true;
        });
      },
      unsubscribe: (channel) => {
        const physicalKey = toPhysicalRedisKey(channel);
        desiredChannels.delete(physicalKey);
        if (stopped) {
          return Promise.resolve();
        }
        return enqueueChannelOp(physicalKey, async () => {
          if (stopped || desiredChannels.has(physicalKey) || !subscribedChannels.has(physicalKey)) {
            return;
          }
          try {
            await client.unsubscribe?.(physicalKey);
          } finally {
            subscribedChannels.delete(physicalKey);
          }
        });
      },
      close: () => {
        closePromise ??= (async () => {
          stopped = true;
          detachListener('message', handleMessage);
          detachListener('close', handleDisconnect);
          detachListener('reconnecting', handleDisconnect);
          detachListener('ready', handleReady);

          const activeChannels = Array.from(subscribedChannels);
          desiredChannels.clear();
          subscribedChannels.clear();

          if (activeChannels.length > 0) {
            try {
              await client.unsubscribe?.(...activeChannels);
            } catch {
              // 连接释放期间忽略取消订阅失败，由 releaseSubscriber 统一回收连接。
            }
          }
          await releaseSubscriber(client);
        })();
        return closePromise;
      }
    };
  };

  /**
   * 创建请求级 blocking reader。连接只在 reader 生命周期内存在，close 幂等且由调用方
   * 的 finally 触发；reader 不向上层暴露 raw ioredis client。
   */
  createBlockingStreamReader = ({
    key,
    blockMs,
    count = 1
  }: {
    key: RedisLogicalKey;
    blockMs: number;
    count?: number;
  }) => {
    const operation = 'stream.read';
    const parsedBlockMs = parsePositiveInteger({ value: blockMs, operation, field: 'blockMs' });
    const parsedCount = parsePositiveInteger({ value: count, operation, field: 'count' });
    const createBlockingClient =
      this.createBlockingConnection ?? (() => getRedisRuntime().createBlockingConnection());
    const releaseBlockingClient =
      this.releaseConnection ??
      ((client: RedisBlockingClient) => getRedisRuntime().releaseConnection(client as RedisClient));
    const client = createBlockingClient();
    const physicalKey = toPhysicalRedisKey(key);
    let closePromise: Promise<void> | undefined;

    return {
      read: (cursor: string) => {
        if (typeof cursor !== 'string' || cursor.length === 0) {
          throw new RedisInvalidArgumentError({
            operation,
            message: 'stream cursor must be a non-empty string'
          });
        }

        return this.operationExecutor.read({
          operation,
          timeoutMs: parsedBlockMs + 5_000,
          execute: async () => {
            const rawResult = await client.call(
              'XREAD',
              'BLOCK',
              parsedBlockMs,
              'COUNT',
              parsedCount,
              'STREAMS',
              physicalKey,
              cursor
            );

            if (rawResult === null) return [];
            if (!Array.isArray(rawResult) || rawResult.length !== 1) {
              throw new RedisInvalidResponseError({
                operation,
                message: 'Redis XREAD returned an unsupported response'
              });
            }

            const streamResult = rawResult[0];
            if (
              !Array.isArray(streamResult) ||
              streamResult.length !== 2 ||
              streamResult[0] !== physicalKey
            ) {
              throw new RedisInvalidResponseError({
                operation,
                message: 'Redis XREAD stream key returned an unsupported response'
              });
            }

            return parseStreamEntries({ operation, rawEntries: streamResult[1] });
          }
        });
      },
      close: () => {
        closePromise ??= Promise.resolve(releaseBlockingClient(client));
        return closePromise;
      }
    };
  };

  /** 向指定 logical channel 发布 Pub/Sub 消息，返回接收到消息的订阅方数量。 */
  publish = ({ channel, message }: { channel: RedisLogicalKey; message: string }) => {
    const operation = 'pubsub.publish';
    if (typeof message !== 'string') {
      throw new RedisInvalidArgumentError({
        operation,
        message: 'pubsub message must be a string'
      });
    }

    return this.operationExecutor.uncertainWrite({
      operation,
      execute: async () => {
        const receivers = await this.getCommandClient().publish(
          toPhysicalRedisKey(channel),
          message
        );
        const parsed = NonNegativeSafeIntegerSchema.safeParse(receivers);
        if (!parsed.success) {
          throw new RedisInvalidResponseError({
            operation,
            message: 'Redis PUBLISH returned an invalid receiver count'
          });
        }
        return parsed.data;
      }
    });
  };

  /**
   * 创建基于独立订阅连接的 Pub/Sub 订阅器。
   *
   * `ioredis` 进入 SUBSCRIBE 模式后无法继续执行普通命令，且断线重连后会自动重新订阅并触发 `ready`；
   * 仅在曾发生过断线后的再次 `ready` 时触发 `onReconnect` 补偿回调，避免启动时重复执行。
   */
  createChannelSubscriber = ({
    channels,
    onMessage,
    onReconnect,
    logger
  }: {
    channels: readonly RedisLogicalKey[];
    onMessage: (event: { channel: RedisLogicalKey; message: string }) => Promise<void> | void;
    onReconnect?: () => Promise<void> | void;
    logger?: RedisCacheLogger<'warn' | 'error'>;
  }): RedisChannelSubscription => {
    const operation = 'pubsub.subscribe';
    const physicalToLogical = new Map<string, RedisLogicalKey>();
    for (const channel of channels) {
      physicalToLogical.set(toPhysicalRedisKey(channel), channel);
    }
    if (physicalToLogical.size === 0) {
      throw new RedisInvalidArgumentError({
        operation,
        message: 'pubsub channels must not be empty'
      });
    }

    const createSubscriber =
      this.createSubscriberConnection ?? (() => getRedisRuntime().createSubscriberConnection());
    const releaseSubscriber =
      this.releaseConnection ??
      ((subscriber: RedisSubscriberClient) =>
        getRedisRuntime().releaseConnection(subscriber as RedisClient));
    const client = createSubscriber();
    const physicalChannels = Array.from(physicalToLogical.keys());

    let stopped = false;
    let subscribedOnce = false;
    let sawDisconnect = false;
    let closePromise: Promise<void> | undefined;

    const invokeSafe = (label: string, callback: () => Promise<void> | void) => {
      try {
        void Promise.resolve(callback()).catch((error) => {
          logger?.error(`Redis pubsub ${label} failed`, { error });
        });
      } catch (error) {
        logger?.error(`Redis pubsub ${label} failed`, { error });
      }
    };

    const detachListener = (event: string, listener: (...args: any[]) => void) => {
      if (typeof client.off === 'function') {
        client.off(event, listener);
      } else {
        client.removeListener?.(event, listener);
      }
    };

    const handleMessage = (rawChannel: unknown, rawMessage: unknown) => {
      if (stopped || typeof rawChannel !== 'string' || typeof rawMessage !== 'string') {
        return;
      }
      const logicalChannel = physicalToLogical.get(rawChannel);
      if (logicalChannel === undefined) {
        return;
      }
      invokeSafe('message handler', () =>
        onMessage({ channel: logicalChannel, message: rawMessage })
      );
    };

    const handleDisconnect = () => {
      if (!stopped && subscribedOnce) {
        sawDisconnect = true;
      }
    };

    const handleReady = () => {
      if (stopped || !subscribedOnce || !sawDisconnect) {
        return;
      }
      sawDisconnect = false;
      if (onReconnect !== undefined) {
        invokeSafe('reconnect handler', onReconnect);
      }
    };

    const cleanupSubscriber = () => {
      closePromise ??= (async () => {
        stopped = true;
        detachListener('message', handleMessage);
        detachListener('close', handleDisconnect);
        detachListener('reconnecting', handleDisconnect);
        detachListener('ready', handleReady);

        try {
          await client.unsubscribe?.(...physicalChannels);
        } catch {
          // 连接已关闭或释放期间忽略取消订阅失败，交由 releaseConnection 彻底回收。
        }
        await releaseSubscriber(client);
      })();
      return closePromise;
    };

    client.on('message', handleMessage);
    client.on('close', handleDisconnect);
    client.on('reconnecting', handleDisconnect);
    client.on('ready', handleReady);

    const ready = Promise.resolve()
      .then(() => client.subscribe(...physicalChannels))
      .then(
        () => {
          if (!stopped) {
            subscribedOnce = true;
            sawDisconnect = false;
          }
        },
        async (error) => {
          const wasStopped = stopped;
          await cleanupSubscriber().catch(() => undefined);
          if (wasStopped) {
            return;
          }
          throw error;
        }
      );
    ready.catch(() => undefined);

    return {
      ready,
      close: cleanupSubscriber
    };
  };

  delete = (key: RedisLogicalKey) =>
    this.operationExecutor.uncertainWrite({
      operation: 'string.delete',
      execute: async () => {
        const deleted = await this.getCommandClient().del(toPhysicalRedisKey(key));
        if (deleted !== 0 && deleted !== 1) {
          throw new RedisInvalidResponseError({
            operation: 'string.delete',
            message: 'Redis DEL returned an unsupported response'
          });
        }
        return deleted === 1;
      }
    });

  /** 用单条 DEL 删除一批 logical key；空批次不会获取 Redis connection。 */
  deleteMany = (keys: readonly RedisLogicalKey[]) => {
    if (keys.length === 0) return Promise.resolve();

    const operation = 'string.deleteMany';
    return this.operationExecutor.idempotentWrite({
      operation,
      execute: async () => {
        const deleted = await this.getCommandClient().del(...keys.map(toPhysicalRedisKey));
        if (!Number.isSafeInteger(deleted) || deleted < 0 || deleted > keys.length) {
          throw new RedisInvalidResponseError({
            operation,
            message: 'Redis DEL returned an unsupported response'
          });
        }
      }
    });
  };
}

/** 默认 Cache adapter；仅在具体操作执行时获取已经由应用配置的 Runtime。 */
export const redisCacheAdapter = new RedisCacheAdapter({
  getCommandClient: () => getRedisRuntime().getCommandConnection(),
  createBlockingConnection: () => getRedisRuntime().createBlockingConnection(),
  createSubscriberConnection: () => getRedisRuntime().createSubscriberConnection(),
  releaseConnection: (client) => getRedisRuntime().releaseConnection(client as RedisClient)
});

/**
 * 工作流流式通道专用 Cache adapter。
 *
 * 配置了独立 `STREAM_REDIS_URL` 时路由至独立流式 Redis；未配置时自动复用默认 Redis Runtime。
 */
export const streamRedisCacheAdapter = new RedisCacheAdapter({
  getCommandClient: () => getStreamRedisRuntime().getCommandConnection(),
  createBlockingConnection: () => getStreamRedisRuntime().createBlockingConnection(),
  createSubscriberConnection: () => getStreamRedisRuntime().createSubscriberConnection(),
  releaseConnection: (client) => getStreamRedisRuntime().releaseConnection(client as RedisClient)
});

export {
  RedisInvalidArgumentError,
  RedisInvalidResponseError,
  RedisOperationError
} from './runtime/errors';
export { asRedisLogicalKey, createRedisLogicalKey } from './runtime/keyspace';
export type { RedisLogicalKey } from './runtime/keyspace';
