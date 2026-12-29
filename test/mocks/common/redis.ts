import { vi } from 'vitest';
import { configureRedisRuntime as configureTestRedisRuntime } from '@fastgpt/dal/redis/runtime';
import { evalMemberWriteBarrierScriptInMemory } from '@fastgpt/dal/test/redis/memberWriteBarrierMockHelper';
import { evalWorkflowRunStateScriptInMemory } from '@fastgpt/dal/test/redis/workflow/runStateMockHelper';

// In-memory storage for mock Redis
const createRedisStorage = () => {
  const storage = new Map<string, any>();
  const hashes = new Map<string, Map<string, string>>();
  const expiryMap = new Map<string, number>();
  const zsets = new Map<string, Map<string, number>>();
  const streams = new Map<string, [string, string[]][]>();
  let streamSeq = 0;

  // Check and remove expired keys
  const isExpired = (key: string): boolean => {
    const expiry = expiryMap.get(key);
    if (expiry && expiry < Date.now()) {
      storage.delete(key);
      hashes.delete(key);
      expiryMap.delete(key);
      zsets.delete(key);
      streams.delete(key);
      return true;
    }
    return false;
  };

  const hasKey = (key: string) => storage.has(key) || hashes.has(key) || streams.has(key);

  const getHash = (key: string) => {
    if (isExpired(key)) return undefined;
    return hashes.get(key);
  };

  const getOrCreateHash = (key: string) => {
    if (isExpired(key)) hashes.delete(key);
    let hash = hashes.get(key);
    if (!hash) {
      hash = new Map<string, string>();
      hashes.set(key, hash);
    }
    return hash;
  };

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
          hashes.delete(key);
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
    rangeStream: (key: string, start: string, end: string, count?: number) => {
      if (isExpired(key)) return [];
      const entries = streams.get(key) ?? [];
      const compareStreamId = (a: string, b: string) => {
        const [aMs = 0, aSeq = 0] = a.split('-').map(Number);
        const [bMs = 0, bSeq = 0] = b.split('-').map(Number);
        if (aMs !== bMs) return aMs - bMs;
        return aSeq - bSeq;
      };
      const exclusiveStart = start.startsWith('(');
      const startId = exclusiveStart ? start.slice(1) : start;
      const filtered = entries.filter(([id]) => {
        if (start !== '-') {
          const cmp = compareStreamId(id, startId);
          if (exclusiveStart ? cmp <= 0 : cmp < 0) return false;
        }
        if (end !== '+') {
          const exclusiveEnd = end.startsWith('(');
          const endId = exclusiveEnd ? end.slice(1) : end;
          const cmp = compareStreamId(id, endId);
          if (exclusiveEnd ? cmp >= 0 : cmp > 0) return false;
        }
        return true;
      });
      return typeof count === 'number' && count > 0 ? filtered.slice(0, count) : filtered;
    },
    xaddStream: (key: string, fields: string[], maxLen?: number) => {
      const entries = streams.get(key) ?? [];
      const streamId = `${Date.now()}-${++streamSeq}`;
      entries.push([streamId, fields]);
      if (typeof maxLen === 'number' && maxLen > 0 && entries.length > maxLen) {
        entries.splice(0, entries.length - maxLen);
      }
      streams.set(key, entries);
      return streamId;
    },
    hget: (key: string, field: string) => {
      const hash = getHash(key);
      return hash?.get(field) ?? null;
    },
    hset: (key: string, ...args: any[]) => {
      const hash = getOrCreateHash(key);
      let added = 0;
      if (args.length === 1 && typeof args[0] === 'object' && args[0] !== null) {
        for (const [k, v] of Object.entries(args[0])) {
          if (!hash.has(k)) added += 1;
          hash.set(k, String(v));
        }
        return added;
      }
      for (let i = 0; i + 1 < args.length; i += 2) {
        const k = String(args[i]);
        const v = String(args[i + 1]);
        if (!hash.has(k)) added += 1;
        hash.set(k, v);
      }
      return added;
    },
    hdel: (key: string, ...fields: string[]) => {
      const hash = getHash(key);
      if (!hash) return 0;
      let removed = 0;
      for (const field of fields) {
        if (hash.delete(field)) removed += 1;
      }
      if (hash.size === 0) hashes.delete(key);
      return removed;
    },
    hgetall: (key: string) => {
      const hash = getHash(key);
      if (!hash) return {};
      const record: Record<string, string> = {};
      for (const [k, v] of hash.entries()) {
        record[k] = v;
      }
      return record;
    },
    clear: () => {
      storage.clear();
      hashes.clear();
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

      const runStateEval = evalWorkflowRunStateScriptInMemory({
        script: _script,
        key,
        argv,
        hasKey: (targetKey) => !isExpired(targetKey) && hasKey(targetKey),
        getHash,
        getOrCreateHash,
        deleteKey: (targetKey) => {
          expiryMap.delete(targetKey);
          return hashes.delete(targetKey) || storage.delete(targetKey);
        },
        setExpiryMs: (targetKey, ttlMs) => {
          expiryMap.set(targetKey, Date.now() + ttlMs);
        }
      });
      if (runStateEval.handled) {
        return runStateEval.result;
      }

      const barrierEval = evalMemberWriteBarrierScriptInMemory({
        script: _script,
        keys,
        argv,
        getString: (targetKey) => {
          if (isExpired(targetKey)) return null;
          const val = storage.get(targetKey);
          return typeof val === 'string' ? val : null;
        },
        setStringWithPx: (targetKey, value, ttlMs) => {
          storage.set(targetKey, value);
          expiryMap.set(targetKey, Date.now() + ttlMs);
        },
        deleteString: (targetKey) => {
          if (!storage.has(targetKey)) return 0;
          storage.delete(targetKey);
          expiryMap.delete(targetKey);
          return 1;
        },
        getZSet: (targetKey) => {
          if (isExpired(targetKey)) zsets.delete(targetKey);
          return getZSet(targetKey);
        },
        getExistingZSet: (targetKey) => {
          if (isExpired(targetKey)) return undefined;
          return zsets.get(targetKey);
        },
        deleteZSet: (targetKey) => {
          zsets.delete(targetKey);
          expiryMap.delete(targetKey);
        },
        pruneZSet,
        setExpiryAtMs: (targetKey, expireAtMs) => {
          expiryMap.set(targetKey, expireAtMs);
        }
      });
      if (barrierEval.handled) {
        return barrierEval.result;
      }

      if (
        _script.includes("redis.call('EXISTS', KEYS[1]) == 1") &&
        _script.includes("redis.call('HSET', KEYS[1], 'data', ARGV[1])")
      ) {
        if (!isExpired(key) && hasKey(key)) return 0;
        storage.set(key, { data: String(argv[0]) });
        expiryMap.set(key, Number(argv[1]));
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

      if (
        _script.includes('redis.call("XADD", KEYS[1]') &&
        _script.includes('redis.call("PUBLISH", ARGV[5], ARGV[6])')
      ) {
        const entries = streams.get(key) ?? [];
        const streamId = `${Date.now()}-${++streamSeq}`;
        entries.push([
          streamId,
          ['seq', String(argv[0]), 'kind', String(argv[1]), 'payload', String(argv[2])]
        ]);
        streams.set(key, entries);
        const ttlSec = Number(argv[3]);
        if (Number.isFinite(ttlSec) && ttlSec > 0) {
          expiryMap.set(key, Date.now() + ttlSec * 1000);
        } else if (!expiryMap.has(key)) {
          expiryMap.set(key, Date.now() + 300 * 1000);
        }
        const channel = String(argv[4]);
        const message = String(argv[5]);
        const subscribers = Array.from(pubsubSubscribersByChannel.get(channel) ?? []);
        queueMicrotask(() => {
          for (const sub of subscribers) {
            sub.emit('message', channel, message);
          }
        });
        return streamId;
      }

      if (_script.includes('redis.call("SET", KEYS[1], ARGV[2], "PX", ARGV[3])')) {
        if (isExpired(key) || storage.get(key) !== expectedValue) {
          return 0;
        }
        storage.set(key, argv[1]);
        expiryMap.set(key, Date.now() + Number(argv[2]));
        return 1;
      }

      if (_script.includes('redis.call("SET", KEYS[1], ARGV[2], "KEEPTTL")')) {
        if (isExpired(key) || storage.get(key) !== expectedValue) {
          return 0;
        }
        storage.set(key, argv[1]);
        return 1;
      }

      if (_script.includes('redis.call("SET", KEYS[1]')) {
        if (!isExpired(key) && storage.has(key)) return [0, storage.get(key)];
        storage.set(key, expectedValue);
        expiryMap.set(key, Date.now() + Number(argv[1]));
        return [1, isExpired(keys[1]) ? null : (storage.get(keys[1]) ?? null)];
      }

      if (_script.includes('string.sub(val, 1, #ARGV[1]) == ARGV[1]')) {
        if (isExpired(key)) {
          return 0;
        }
        const current = storage.get(key);
        const runPrefix = argv[1] !== undefined ? String(argv[1]) : undefined;
        if (
          typeof current === 'string' &&
          (current.startsWith(String(expectedValue)) ||
            (runPrefix !== undefined && !current.startsWith(runPrefix)))
        ) {
          storage.delete(key);
          expiryMap.delete(key);
          return 1;
        }
        return 0;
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
    hget: vi
      .fn()
      .mockImplementation((key: string, field: string) =>
        Promise.resolve(globalRedisStorage.hget(key, field))
      ),
    hset: vi
      .fn()
      .mockImplementation((key: string, ...args: any[]) =>
        Promise.resolve(globalRedisStorage.hset(key, ...args))
      ),
    hdel: vi
      .fn()
      .mockImplementation((key: string, ...fields: string[]) =>
        Promise.resolve(globalRedisStorage.hdel(key, ...fields))
      ),
    hgetall: vi
      .fn()
      .mockImplementation((key: string) => Promise.resolve(globalRedisStorage.hgetall(key))),
    hmset: vi.fn().mockImplementation((key: string, fields: Record<string, string>) => {
      globalRedisStorage.hset(key, fields);
      return Promise.resolve('OK');
    }),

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
    eval: vi.fn((script: string, numberOfKeys: number, ...args: any[]) =>
      Promise.resolve(globalRedisStorage.eval(script, numberOfKeys, ...args))
    ),
    call: vi.fn().mockImplementation((command: string, ...args: any[]) => {
      const upper = String(command).toUpperCase();
      if (upper === 'GETDEL') {
        const key = String(args[0]);
        const val = globalRedisStorage.get(key);
        if (val !== null) {
          globalRedisStorage.del(key);
        }
        return Promise.resolve(val);
      }
      if (upper === 'XADD') {
        const key = String(args[0]);
        const fields = args.slice(2).map(String);
        return Promise.resolve(globalRedisStorage.xaddStream(key, fields));
      }
      if (upper === 'XRANGE') {
        const key = String(args[0]);
        const start = String(args[1]);
        const end = String(args[2]);
        const countIdx = args.findIndex((item) => String(item).toUpperCase() === 'COUNT');
        const count = countIdx >= 0 ? Number(args[countIdx + 1]) : undefined;
        return Promise.resolve(globalRedisStorage.rangeStream(key, start, end, count));
      }
      if (upper === 'XREAD') {
        const countIdx = args.findIndex((item) => String(item).toUpperCase() === 'COUNT');
        const count = countIdx >= 0 ? Number(args[countIdx + 1]) : undefined;
        const streamsIdx = args.findIndex((item) => String(item).toUpperCase() === 'STREAMS');
        if (streamsIdx < 0) return Promise.resolve(null);
        const rest = args.slice(streamsIdx + 1).map(String);
        const half = Math.floor(rest.length / 2);
        const keys = rest.slice(0, half);
        const cursors = rest.slice(half);
        const result: Array<[string, [string, string[]][]]> = [];
        for (let i = 0; i < keys.length; i++) {
          const streamKey = keys[i];
          const cursor = cursors[i];
          const start = cursor === '0' || cursor === '0-0' ? '-' : `(${cursor}`;
          const entries = globalRedisStorage.rangeStream(streamKey, start, '+', count);
          if (entries.length > 0) {
            result.push([streamKey, entries]);
          }
        }
        return Promise.resolve(result.length > 0 ? result : null);
      }
      return Promise.reject(new Error(`Unsupported mock Redis call command: ${command}`));
    }),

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
        hmset: vi.fn((key: string, fields: Record<string, string>) => {
          commands.push(() => {
            globalRedisStorage.hset(key, fields);
            return [null, 'OK'];
          });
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

/** 恢复进程级内存 Redis 运行时，供切换过真实 Redis 的集成用例在 teardown 时复原。 */
export const restoreMockRedisRuntime = () =>
  configureTestRedisRuntime({
    redisUrl: 'redis://default:mypassword@localhost:6379',
    clientFactory: (options) => {
      const client = sharedRedisClient as any;
      // Runtime 的 blocking/worker 角色必须拥有独立连接，测试中按 ioredis 的
      // maxRetriesPerRequest=null 选项模拟 duplicate 生命周期，避免 XREAD 与 command 共用 mock。
      return options.maxRetriesPerRequest === null ? (client.duplicate?.() ?? client) : client;
    }
  });

// 通过公开配置入口让预加载的 service adapter 也使用内存 Redis，不依赖模块 mock 顺序。
restoreMockRedisRuntime();
