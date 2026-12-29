/**
 * 单一事实源的 `member-write-barrier` 内存 Lua 语义模拟器（仅测试用）：
 * 供根 `test/mocks/common/redis.ts` 在单测无真实 Redis 环境下准确模拟 6 条原子脚本，
 * 真实 Lua 语法与 Redis 服务端 `TIME` 语义由 `packages/dal/test/integrations/redis/memberWriteBarrier.integration.test.ts` 直连真实 Redis 7 校验。
 */
export const evalMemberWriteBarrierScriptInMemory = ({
  script,
  keys,
  argv,
  getString,
  setStringWithPx,
  deleteString,
  getZSet,
  getExistingZSet,
  deleteZSet,
  pruneZSet,
  setExpiryAtMs
}: {
  script: string;
  keys: readonly string[];
  argv: readonly unknown[];
  getString: (key: string) => string | null;
  setStringWithPx: (key: string, value: string, ttlMs: number) => void;
  deleteString: (key: string) => number;
  getZSet: (key: string) => Map<string, number>;
  getExistingZSet: (key: string) => Map<string, number> | undefined;
  deleteZSet: (key: string) => void;
  pruneZSet: (zset: Map<string, number>, now: number) => void;
  setExpiryAtMs: (key: string, expireAtMs: number) => void;
}): { handled: true; result: unknown } | { handled: false } => {
  const args = argv.map(String);
  const updateZSetMaxExpiry = (key: string, zset: Map<string, number>) => {
    let maxScore = -Infinity;
    for (const score of zset.values()) {
      if (score > maxScore) maxScore = score;
    }
    if (Number.isFinite(maxScore)) {
      setExpiryAtMs(key, maxScore);
    } else {
      deleteZSet(key);
    }
  };

  if (script.includes('-- member-write-barrier:enter-write')) {
    const [fenceKey, inflightKey] = keys;
    if (getString(fenceKey) !== null) {
      return { handled: true, result: 0 };
    }
    const now = Date.now();
    const ttlMs = Number(args[1]);
    const zset = getZSet(inflightKey);
    pruneZSet(zset, now);
    zset.set(args[0], now + ttlMs);
    updateZSetMaxExpiry(inflightKey, zset);
    return { handled: true, result: 1 };
  }

  if (script.includes('-- member-write-barrier:renew-write')) {
    const [inflightKey] = keys;
    const now = Date.now();
    const zset = getExistingZSet(inflightKey);
    const expires = zset?.get(args[0]);
    if (expires === undefined) {
      return { handled: true, result: 0 };
    }
    if (expires <= now) {
      zset?.delete(args[0]);
      return { handled: true, result: 0 };
    }
    const ttlMs = Number(args[1]);
    zset?.set(args[0], now + ttlMs);
    if (zset) {
      updateZSetMaxExpiry(inflightKey, zset);
    }
    return { handled: true, result: 1 };
  }

  if (script.includes('-- member-write-barrier:exit-write')) {
    const [inflightKey] = keys;
    const zset = getExistingZSet(inflightKey);
    const removed = zset?.delete(args[0]) ? 1 : 0;
    if (zset) {
      updateZSetMaxExpiry(inflightKey, zset);
    }
    return { handled: true, result: removed };
  }

  if (script.includes('-- member-write-barrier:acquire-or-renew-fence')) {
    const [fenceKey, inflightKey] = keys;
    const current = getString(fenceKey);
    if (current !== null) {
      if (current !== args[0]) {
        return { handled: true, result: -1 };
      }
    } else if (args[2] !== '1') {
      return { handled: true, result: -2 };
    }
    const ttlMs = Number(args[1]);
    setStringWithPx(fenceKey, args[0], ttlMs);
    const now = Date.now();
    const zset = getExistingZSet(inflightKey);
    if (zset) {
      pruneZSet(zset, now);
      if (zset.size === 0) {
        deleteZSet(inflightKey);
      }
    }
    return { handled: true, result: zset?.size ?? 0 };
  }

  if (script.includes('-- member-write-barrier:renew-fence')) {
    const [fenceKey] = keys;
    if (getString(fenceKey) !== args[0]) {
      return { handled: true, result: 0 };
    }
    setStringWithPx(fenceKey, args[0], Number(args[1]));
    return { handled: true, result: 1 };
  }

  if (script.includes('-- member-write-barrier:release-fence')) {
    const [fenceKey] = keys;
    if (getString(fenceKey) === args[0]) {
      return { handled: true, result: deleteString(fenceKey) };
    }
    return { handled: true, result: 0 };
  }

  return { handled: false };
};
