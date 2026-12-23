import { existsSync, mkdtempSync, rmSync, statfsSync } from 'node:fs';
import { MongoMemoryReplSet } from 'mongodb-memory-server';

export const MIN_TMPFS_FREE_BYTES = 512 * 1024 * 1024;

/** @typedef {{ bavail: number | bigint; bsize: number | bigint }} TmpfsSpaceStat */
/** @typedef {(path: string) => TmpfsSpaceStat} TmpfsStatFsFn */

/**
 * 检查 `/dev/shm` 可用空间是否满足最小阈值，避免小配额容器下强行挂载导致 WiredTiger 写满崩溃。
 *
 * @param {{
 *   dir?: string;
 *   minFreeBytes?: number;
 *   statfs?: TmpfsStatFsFn;
 * }} [options]
 */
export const hasEnoughTmpfsSpace = ({
  dir = '/dev/shm',
  minFreeBytes = MIN_TMPFS_FREE_BYTES,
  statfs = statfsSync
} = {}) => {
  try {
    const stat = statfs(dir);
    return Number(stat.bavail) * Number(stat.bsize) >= minFreeBytes;
  } catch {
    return false;
  }
};

/**
 * 启动测试用单节点 `MongoMemoryReplSet`：
 * - Linux 且 `/dev/shm` 可用空间充足时优先使用内存盘目录消除磁盘 fsync 抖动；
 * - 内存盘启动异常时立即清理自建目录并自动回退至默认数据目录重试；
 * - 返回幂等 `stop()` 统一释放实例与临时目录。
 *
 * @param {{
 *   platform?: NodeJS.Platform;
 *   env?: Record<string, string | undefined>;
 *   tmpfsRoot?: string;
 *   minFreeBytes?: number;
 *   createReplSet?: (opts: Record<string, unknown>) => Promise<{ getUri: () => string; stop: () => Promise<unknown> }>;
 *   exists?: (path: string) => boolean;
 *   mkdtemp?: (prefix: string) => string;
 *   rm?: (path: string, opts: { recursive: boolean; force: boolean }) => void;
 *   statfs?: TmpfsStatFsFn;
 * }} [options]
 */
export const createTestMongoReplSet = async ({
  platform = process.platform,
  env = process.env,
  tmpfsRoot = '/dev/shm',
  minFreeBytes = MIN_TMPFS_FREE_BYTES,
  createReplSet = (opts) => MongoMemoryReplSet.create(opts),
  exists = existsSync,
  mkdtemp = mkdtempSync,
  rm = rmSync,
  statfs = statfsSync
} = {}) => {
  const replSetBaseOpts = {
    count: 1,
    // MongoDB 7+ can abort in the FTDC collector under highly concurrent test workloads.
    args: ['--setParameter', 'diagnosticDataCollectionEnabled=false']
  };

  let tmpfsDbPath;
  if (
    platform === 'linux' &&
    !env.MONGOMS_DBPATH &&
    exists(tmpfsRoot) &&
    hasEnoughTmpfsSpace({ dir: tmpfsRoot, minFreeBytes, statfs })
  ) {
    try {
      tmpfsDbPath = mkdtemp(`${tmpfsRoot}/fastgpt-mongoms-`);
    } catch {
      tmpfsDbPath = undefined;
    }
  }

  const cleanupTmpfs = () => {
    if (!tmpfsDbPath) return;
    const target = tmpfsDbPath;
    tmpfsDbPath = undefined;
    try {
      rm(target, { recursive: true, force: true });
    } catch {}
  };

  let replset;
  if (tmpfsDbPath) {
    try {
      replset = await createReplSet({
        instanceOpts: [{ dbPath: tmpfsDbPath }],
        replSet: replSetBaseOpts
      });
    } catch {
      // 启动异常（含空间不足或挂载受限）时先回收已建 /dev/shm 目录，再回退默认路径重试。
      cleanupTmpfs();
      replset = await createReplSet({ replSet: replSetBaseOpts });
    }
  } else {
    replset = await createReplSet({ replSet: replSetBaseOpts });
  }

  let stopPromise;
  const stop = () => {
    stopPromise ??= Promise.resolve()
      .then(() => replset.stop())
      .finally(() => {
        cleanupTmpfs();
      });
    return stopPromise;
  };

  return {
    replset,
    uri: replset.getUri(),
    tmpfsDbPath,
    stop
  };
};
