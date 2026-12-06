import { vi } from 'vitest';
import { configureRedisRuntime as configureTestRedisRuntime } from '@fastgpt/dal/redis/runtime';

// In-memory storage for mock Redis
const createRedisStorage = () => {
  const storage = new Map<string, any>();
  const expiryMap = new Map<string, number>();
  const zsets = new Map<string, Map<string, number>>();
  const streams = new Map<string, [string, string[]][]>();
  let streamSeq = 0;

  // Check and remove expired keys
  const isExpired = (key: string): boolean => {
    const expiry = expiryMap.get(key);
    if (expiry && expiry < Date.now()) {
      storage.delete(key);
      expiryMap.delete(key);
      zsets.delete(key);
      streams.delete(key);
      return true;
    }
    return false;
  };

  const hasKey = (key: string) => storage.has(key) || streams.has(key);

  const getZSet = (key: string) => {
    let zset = zsets.get(key);
    if (!zset) {
      zset = new Map<string, number>();
      zsets.set(key, zset);
    }
    return zset;
  };

  const pruneZSet = (zset: Map<string, number>, now: number) => {
    for (const [member, score] of zset.entries()) {
      if (score <= now) zset.delete(member);
    }
  };

  return {
    get: (key: string) => {
      if (isExpired(key)) return null;
      return storage.get(key) ?? null;
    },
    set: (key: string, value: any, ...args: any[]) => {
      let exMode: string | undefined;
      let exValue: number | undefined;
      let nx = false;
      const getPrevious = args.some((arg) => String(arg).toUpperCase() === 'GET');

      for (let i = 0; i < args.length; i++) {
        const arg = String(args[i]).toUpperCase();
        if (arg === 'NX') {
          nx = true;
          continue;
        }
        if ((arg === 'EX' || arg === 'PX') && args[i + 1] !== undefined) {
          exMode = arg;
          exValue = Number(args[i + 1]);
          i++;
        }
      }

      const previous = !isExpired(key) ? (storage.get(key) ?? null) : null;
      if (nx && previous !== null) {
        return getPrevious ? previous : null;
      }

      storage.set(key, value);
      // Handle EX (seconds) and PX (milliseconds) options
      if (exMode === 'EX' && typeof exValue === 'number') {
        expiryMap.set(key, Date.now() + exValue * 1000);
      } else if (exMode === 'PX' && typeof exValue === 'number') {
        expiryMap.set(key, Date.now() + exValue);
      }
      return getPrevious ? previous : 'OK';
    },
    del: (...keys: string[]) => {
      let deletedCount = 0;
      keys.forEach((key) => {
        if (hasKey(key)) {
          storage.delete(key);
          streams.delete(key);
          expiryMap.delete(key);
          deletedCount++;
        }
      });
      return deletedCount;
    },
    exists: (...keys: string[]) => {
      let count = 0;
      keys.forEach((key) => {
        if (!isExpired(key) && hasKey(key)) count++;
      });
      return count;
    },
    expire: (key: string, seconds: number, mode?: string) => {
      if (isExpired(key) || !hasKey(key)) return 0;
      if (String(mode ?? '').toUpperCase() === 'NX' && expiryMap.has(key)) return 0;
      expiryMap.set(key, Date.now() + seconds * 1000);
      return 1;
    },
    ttl: (key: string) => {
      if (isExpired(key) || !hasKey(key)) return -2;
      const expiry = expiryMap.get(key);
      if (!expiry) return -1;
      return Math.max(0, Math.ceil((expiry - Date.now()) / 1000));
    },
    incr: (key: string) => {
      if (isExpired(key)) storage.delete(key);
      const current = Number(storage.get(key) ?? 0);
      const next = current + 1;
      storage.set(key, String(next));
      return next;
    },
    incrbyfloat: (key: string, increment: number) => {
      if (isExpired(key)) storage.delete(key);
      const current = Number(storage.get(key) ?? 0);
      const next = current + Number(increment);
      storage.set(key, String(next));
      return String(next);
    },
    incrby: (key: string, increment: number) => {
      if (isExpired(key)) storage.delete(key);
      const current = Number(storage.get(key) ?? 0);
      const next = current + increment;
      storage.set(key, String(next));
      return next;
    },
    pexpire: (key: string, milliseconds: number) => {
      if (isExpired(key) || !hasKey(key)) return 0;
      expiryMap.set(key, Date.now() + milliseconds);
      return 1;
    },
    getStreamEntries: (key: string) => {
      if (isExpired(key)) return [];
      return [...(streams.get(key) ?? [])];
    },
    clear: () => {
      storage.clear();
      expiryMap.clear();
      zsets.clear();
      streams.clear();
      streamSeq = 0;
    },
    eval: (_script: string, numberOfKeys: number, ...args: any[]) => {
      const keys = args.slice(0, numberOfKeys);
      const argv = args.slice(numberOfKeys);
      const key = keys[0];
      const expectedValue = argv[0];

      const hasActiveOwner = (activeKey: string, marker: unknown) => {
        const active = isExpired(activeKey) ? null : storage.get(activeKey);
        return typeof active === 'string' && active.includes(String(marker));
      };

      if (
        _script.includes("redis.call('EXISTS', KEYS[1]) == 1") &&
        _script.includes("redis.call('HSET', KEYS[1], 'data', ARGV[1])")
      ) {
        if (!isExpired(key) && hasKey(key)) return 0;
        storage.set(key, { data: String(argv[0]) });
        expiryMap.set(key, Number(argv[1]));
        return 1;
      }

      if (_script.trim() === "return redis.call('HGET', KEYS[1], 'data')") {
        if (isExpired(key)) return null;
        const entry = storage.get(key);
        return typeof entry?.data === 'string' ? entry.data : null;
      }

      if (
        _script.includes("redis.call('HSET', KEYS[1], 'data', ARGV[1])") &&
        _script.includes("redis.call('DEL', KEYS[2])")
      ) {
        if (isExpired(key)) return 0;
        const entry = storage.get(key);
        if (typeof entry?.data !== 'string') return 0;
        const current = JSON.parse(entry.data);
        const next = JSON.parse(String(argv[0]));
        const now = Number(argv[1]);
        if (
          now >= current.refreshExpiresAt ||
          now >= current.absoluteExpiresAt ||
          current.generation !== Number(argv[2]) ||
          current.contextVersion !== Number(argv[3])
        ) {
          return 0;
        }
        storage.set(key, { data: String(argv[0]) });
        expiryMap.set(key, next.refreshExpiresAt);
        storage.delete(keys[1]);
        expiryMap.delete(keys[1]);
        return 1;
      }

      if (_script.includes('redis.call("DEL", KEYS[1], KEYS[2])')) {
        storage.delete(keys[0]);
        expiryMap.delete(keys[0]);
        storage.delete(keys[1]);
        streams.delete(keys[1]);
        expiryMap.delete(keys[1]);
        storage.set(keys[2], argv[0]);
        expiryMap.set(keys[2], Date.now() + Number(argv[1]));
        return 1;
      }

      if (_script.includes('redis.call("XADD", KEYS[2]')) {
        if (!hasActiveOwner(keys[0], argv[0])) return 0;
        const entries = streams.get(keys[1]) ?? [];
        const streamId = `${Date.now()}-${++streamSeq}`;
        const entryFields = ['raw', String(argv[1])];
        if (argv[6] !== undefined) {
          entryFields.push('token', String(argv[6]));
        }
        entries.push([streamId, entryFields]);
        streams.set(keys[1], entries);
        if (String(argv[2]) === '1') {
          expiryMap.set(keys[1], Date.now() + Number(argv[4]) * 1000);
          storage.set(keys[0], argv[3]);
          expiryMap.set(keys[0], Date.now() + Number(argv[5]));
        }
        return streamId;
      }

      if (_script.includes('redis.call("EXPIRE", KEYS[2], ARGV[3])')) {
        if (!hasActiveOwner(keys[0], argv[0])) return 0;
        if (hasKey(keys[1])) {
          expiryMap.set(keys[1], Date.now() + Number(argv[2]) * 1000);
        }
        storage.set(keys[0], argv[1]);
        expiryMap.set(keys[0], Date.now() + Number(argv[3]));
        return 1;
      }

      if (_script.includes('redis.call("EXPIRE", KEYS[1], ARGV[2])')) {
        if (!hasActiveOwner(keys[0], argv[0])) return 0;
        if (hasKey(keys[1])) {
          expiryMap.set(keys[1], Date.now() + Number(argv[1]) * 1000);
        }
        expiryMap.set(keys[0], Date.now() + Number(argv[1]) * 1000);
        return 1;
      }

      if (_script.includes('ZREMRANGEBYSCORE') && _script.includes('ZADD')) {
        const now = Date.now();
        const zset = getZSet(key);
        pruneZSet(zset, now);
        const ttlMs = Number(argv[1]);
        if (_script.includes('return redis.call("ZCARD"')) {
          zset.set(String(expectedValue), now + ttlMs);
          return zset.size;
        }
        const limit = Number(argv[2]);
        if (zset.size >= limit) return 0;
        zset.set(String(expectedValue), now + ttlMs);
        return 1;
      }

      if (_script.includes('ZSCORE')) {
        const now = Date.now();
        const zset = zsets.get(key);
        const member = String(expectedValue);
        const expires = zset?.get(member);
        if (expires === undefined) return 0;
        if (expires <= now) {
          zset?.delete(member);
          return 0;
        }
        zset?.set(member, now + Number(argv[1]));
        return 1;
      }

      if (_script.includes('ZREM')) {
        const zset = zsets.get(key);
        return zset?.delete(String(expectedValue)) ? 1 : 0;
      }

      if (_script.includes('redis.call("SET", KEYS[1]')) {
        if (!isExpired(key) && storage.has(key)) return [0, storage.get(key)];
        storage.set(key, expectedValue);
        expiryMap.set(key, Date.now() + Number(argv[1]));
        return [1, isExpired(keys[1]) ? null : (storage.get(keys[1]) ?? null)];
      }

      if (isExpired(key) || storage.get(key) !== expectedValue) {
        return 0;
      }

      const ttl = argv[1];
      const ttlMilliseconds = Number(ttl);
      if (ttl !== undefined && Number.isFinite(ttlMilliseconds)) {
        expiryMap.set(key, Date.now() + ttlMilliseconds);
        return 1;
      }

      storage.delete(key);
      expiryMap.delete(key);
      return 1;
    }
  };
};

// Shared global Redis storage for all mock clients
const globalRedisStorage = createRedisStorage();
const pubsubSubscribersByChannel = new Map<string, Set<any>>();

// Create mock client with shared storage
const createSharedMockRedisClient = () => {
  const listeners = new Map<string, Set<(...args: any[]) => void>>();
  const subscribedChannels = new Set<string>();

  const removeListener = (event: string, listener: (...args: any[]) => void) => {
    listeners.get(event)?.delete(listener);
    return mockClient;
  };

  const mockClient: Record<string, any> = {
    status: 'ready',
    // Connection methods
    on: vi.fn((event: string, listener: (...args: any[]) => void) => {
      const set = listeners.get(event) ?? new Set();
      set.add(listener);
      listeners.set(event, set);
      return mockClient;
    }),
    off: vi.fn(removeListener),
    removeListener: vi.fn(removeListener),
    emit: (event: string, ...args: any[]) => {
      for (const listener of listeners.get(event) ?? []) {
        listener(...args);
      }
      return true;
    },
    subscribe: vi.fn(async (...channels: string[]) => {
      for (const channel of channels) {
        subscribedChannels.add(channel);
        const set = pubsubSubscribersByChannel.get(channel) ?? new Set();
        set.add(mockClient);
        pubsubSubscribersByChannel.set(channel, set);
      }
      return subscribedChannels.size;
    }),
    unsubscribe: vi.fn(async (...channels: string[]) => {
      const targets = channels.length > 0 ? channels : Array.from(subscribedChannels);
      for (const channel of targets) {
        subscribedChannels.delete(channel);
        pubsubSubscribersByChannel.get(channel)?.delete(mockClient);
      }
      return subscribedChannels.size;
    }),
    publish: vi.fn(async (channel: string, message: string) => {
      const subscribers = Array.from(pubsubSubscribersByChannel.get(channel) ?? []);
      queueMicrotask(() => {
        for (const sub of subscribers) {
          sub.emit('message', channel, message);
        }
      });
      return subscribers.length;
    }),
    connect: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn(async () => {
      for (const channel of subscribedChannels) {
        pubsubSubscribersByChannel.get(channel)?.delete(mockClient);
      }
      subscribedChannels.clear();
    }),
    quit: vi.fn(async () => {
      for (const channel of subscribedChannels) {
        pubsubSubscribersByChannel.get(channel)?.delete(mockClient);
      }
      subscribedChannels.clear();
      return 'OK';
    }),
    duplicate: vi.fn(function (this: any) {
      return createSharedMockRedisClient();
    }),

    // Key-value operations with shared storage
    get: vi.fn().mockImplementation((key: string) => Promise.resolve(globalRedisStorage.get(key))),
    mget: vi
      .fn()
      .mockImplementation((...keys: string[]) =>
        Promise.resolve(keys.map((key) => globalRedisStorage.get(key)))
      ),
    set: vi
      .fn()
      .mockImplementation((key: string, value: any, ...args: any[]) =>
        Promise.resolve(globalRedisStorage.set(key, value, ...args))
      ),
    del: vi
      .fn()
      .mockImplementation((...keys: string[]) => Promise.resolve(globalRedisStorage.del(...keys))),
    exists: vi
      .fn()
      .mockImplementation((...keys: string[]) =>
        Promise.resolve(globalRedisStorage.exists(...keys))
      ),
    pexpire: vi
      .fn()
      .mockImplementation((key: string, milliseconds: number) =>
        Promise.resolve(globalRedisStorage.pexpire(key, milliseconds))
      ),
    keys: vi.fn().mockResolvedValue([]),
    scan: vi.fn().mockResolvedValue(['0', []]),

    // Hash operations
    hget: vi.fn().mockResolvedValue(null),
    hset: vi.fn().mockResolvedValue(1),
    hdel: vi.fn().mockResolvedValue(1),
    hgetall: vi.fn().mockResolvedValue({}),
    hmset: vi.fn().mockResolvedValue('OK'),

    // Expiry operations
    expire: vi
      .fn()
      .mockImplementation((key: string, seconds: number, mode?: string) =>
        Promise.resolve(globalRedisStorage.expire(key, seconds, mode))
      ),
    ttl: vi.fn().mockImplementation((key: string) => Promise.resolve(globalRedisStorage.ttl(key))),
    expireat: vi.fn().mockResolvedValue(1),

    // Increment operations
    incr: vi
      .fn()
      .mockImplementation((key: string) => Promise.resolve(globalRedisStorage.incr(key))),
    decr: vi.fn().mockResolvedValue(1),
    incrby: vi
      .fn()
      .mockImplementation((key: string, increment: number) =>
        Promise.resolve(globalRedisStorage.incrby(key, increment))
      ),
    decrby: vi.fn().mockResolvedValue(1),
    incrbyfloat: vi.fn().mockResolvedValue(1),

    // Server commands
    info: vi.fn().mockResolvedValue(''),
    ping: vi.fn().mockResolvedValue('PONG'),
    flushdb: vi.fn().mockImplementation(() => {
      globalRedisStorage.clear();
      return Promise.resolve('OK');
    }),
    eval: vi
      .fn()
      .mockImplementation((script: string, numberOfKeys: number, ...args: any[]) =>
        Promise.resolve(globalRedisStorage.eval(script, numberOfKeys, ...args))
      ),

    // List operations
    lpush: vi.fn().mockResolvedValue(1),
    rpush: vi.fn().mockResolvedValue(1),
    lpop: vi.fn().mockResolvedValue(null),
    rpop: vi.fn().mockResolvedValue(null),
    llen: vi.fn().mockResolvedValue(0),

    // Set operations
    sadd: vi.fn().mockResolvedValue(1),
    srem: vi.fn().mockResolvedValue(1),
    smembers: vi.fn().mockResolvedValue([]),
    sismember: vi.fn().mockResolvedValue(0),

    // pipeline
    pipeline: vi.fn(() => ({
      del: vi.fn().mockReturnThis(),
      unlink: vi.fn().mockReturnThis(),
      exec: vi.fn().mockResolvedValue([])
    })),
    multi: vi.fn(() => {
      const commands: Array<() => [null, unknown]> = [];
      const pipeline = {
        get: vi.fn((key: string) => {
          commands.push(() => [null, globalRedisStorage.get(key)]);
          return pipeline;
        }),
        hmset: vi.fn((_key: string, _fields: Record<string, string>) => {
          commands.push(() => [null, globalRedisStorage.set(_key, _fields)]);
          return pipeline;
        }),
        set: vi.fn((key: string, value: any, ...args: any[]) => {
          commands.push(() => [null, globalRedisStorage.set(key, value, ...args)]);
          return pipeline;
        }),
        incr: vi.fn((key: string) => {
          commands.push(() => [null, globalRedisStorage.incr(key)]);
          return pipeline;
        }),
        incrbyfloat: vi.fn((key: string, increment: number) => {
          commands.push(() => [null, globalRedisStorage.incrbyfloat(key, increment)]);
          return pipeline;
        }),
        incrby: vi.fn((key: string, increment: number) => {
          commands.push(() => [null, globalRedisStorage.incrby(key, increment)]);
          return pipeline;
        }),
        expire: vi.fn((key: string, seconds: number, mode?: string) => {
          commands.push(() => [null, globalRedisStorage.expire(key, seconds, mode)]);
          return pipeline;
        }),
        ttl: vi.fn((key: string) => {
          commands.push(() => [null, globalRedisStorage.ttl(key)]);
          return pipeline;
        }),
        exec: vi
          .fn()
          .mockImplementation(() => Promise.resolve(commands.map((command) => command())))
      };
      return pipeline;
    }),

    // Internal storage for testing purposes
    _storage: globalRedisStorage
  };
  return mockClient;
};

const sharedRedisClient = createSharedMockRedisClient();

// 通过公开配置入口让预加载的 service adapter 也使用内存 Redis，不依赖模块 mock 顺序。
configureTestRedisRuntime({
  redisUrl: 'redis://default:mypassword@localhost:6379',
  clientFactory: (options) => {
    const client = sharedRedisClient as any;
    // Runtime 的 blocking/worker 角色必须拥有独立连接，测试中按 ioredis 的
    // maxRetriesPerRequest=null 选项模拟 duplicate 生命周期，避免 XREAD 与 command 共用 mock。
    return options.maxRetriesPerRequest === null ? (client.duplicate?.() ?? client) : client;
  }
});
