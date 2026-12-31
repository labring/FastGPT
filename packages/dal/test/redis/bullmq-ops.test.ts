import { describe, expect, it, vi } from 'vitest';
import {
  getInspectableOpsQueueNames,
  OPS_QUEUE_MAX_PAGE_SIZE,
  OPS_QUEUE_METADATA_MAP,
  OpsQueueNameValues
} from '@fastgpt/global/common/opsQueue/constants';
import { QueueNames } from '../../redis/bullmq/names';
import { BullMQOpsInspector } from '../../redis/bullmq/ops/inspector';
import type { BullMQOpsRedisClient } from '../../redis/bullmq/ops/types';

type MockPipelineCommand = {
  cmd: string;
  args: unknown[];
};

/**
 * 内存 Redis 桩：仅模拟 BullMQOpsInspector 使用的 O(1) 只读命令与 Pipeline，
 * 同时记录每次调用的命令名，强断言绝不触发 `keys` / `scan` / 写命令。
 */
const createInMemoryBullMQRedisStub = () => {
  const lists = new Map<string, string[]>();
  const zsets = new Map<string, Array<{ member: string; score: number }>>();
  const hashes = new Map<string, Record<string, string>>();
  const executedCommands: MockPipelineCommand[] = [];
  let pipelineExecCount = 0;

  const setList = (key: string, items: string[]) => {
    lists.set(key, [...items]);
  };
  const setZset = (key: string, entries: Array<{ member: string; score: number }>) => {
    zsets.set(
      key,
      [...entries].sort((a, b) => a.score - b.score || a.member.localeCompare(b.member))
    );
  };
  const setHash = (key: string, fields: Record<string, string>) => {
    hashes.set(key, { ...fields });
  };

  const resolveSlice = <T>(arr: readonly T[], start: number, stop: number): T[] => {
    const len = arr.length;
    if (len === 0) return [];
    const normStart = start < 0 ? Math.max(0, len + start) : start;
    const normStop = stop < 0 ? len + stop : Math.min(len - 1, stop);
    if (normStart >= len || normStop < normStart) return [];
    return arr.slice(normStart, normStop + 1);
  };

  const runCommand = (cmd: string, args: unknown[]): unknown => {
    executedCommands.push({ cmd, args });
    switch (cmd) {
      case 'llen': {
        return lists.get(String(args[0]))?.length ?? 0;
      }
      case 'lindex': {
        const list = lists.get(String(args[0])) ?? [];
        const rawIdx = Number(args[1]);
        const idx = rawIdx < 0 ? list.length + rawIdx : rawIdx;
        return list[idx] ?? null;
      }
      case 'lrange': {
        const list = lists.get(String(args[0])) ?? [];
        return resolveSlice(list, Number(args[1]), Number(args[2]));
      }
      case 'zcard': {
        return zsets.get(String(args[0]))?.length ?? 0;
      }
      case 'zrange': {
        const entries = zsets.get(String(args[0])) ?? [];
        const sliced = resolveSlice(entries, Number(args[1]), Number(args[2]));
        if (args[3] === 'WITHSCORES') {
          return sliced.flatMap((entry) => [entry.member, String(entry.score)]);
        }
        return sliced.map((entry) => entry.member);
      }
      case 'zrevrange': {
        const entries = [...(zsets.get(String(args[0])) ?? [])].reverse();
        const sliced = resolveSlice(entries, Number(args[1]), Number(args[2]));
        return sliced.map((entry) => entry.member);
      }
      case 'hget': {
        const hash = hashes.get(String(args[0]));
        return hash ? (hash[String(args[1])] ?? null) : null;
      }
      case 'hmget': {
        const hash = hashes.get(String(args[0])) ?? {};
        const fields = args.slice(1).map(String);
        return fields.map((field) => (field in hash ? hash[field] : null));
      }
      case 'hgetall': {
        return { ...(hashes.get(String(args[0])) ?? {}) };
      }
      default:
        throw new Error(`Unexpected Redis command in read-only inspector: ${cmd}`);
    }
  };

  const client: BullMQOpsRedisClient = {
    pipeline: () => {
      const queued: MockPipelineCommand[] = [];
      const pipe = {
        llen: (...args: unknown[]) => {
          queued.push({ cmd: 'llen', args });
          return pipe;
        },
        lindex: (...args: unknown[]) => {
          queued.push({ cmd: 'lindex', args });
          return pipe;
        },
        lrange: (...args: unknown[]) => {
          queued.push({ cmd: 'lrange', args });
          return pipe;
        },
        zcard: (...args: unknown[]) => {
          queued.push({ cmd: 'zcard', args });
          return pipe;
        },
        zrange: (...args: unknown[]) => {
          queued.push({ cmd: 'zrange', args });
          return pipe;
        },
        zrevrange: (...args: unknown[]) => {
          queued.push({ cmd: 'zrevrange', args });
          return pipe;
        },
        hget: (...args: unknown[]) => {
          queued.push({ cmd: 'hget', args });
          return pipe;
        },
        hmget: (...args: unknown[]) => {
          queued.push({ cmd: 'hmget', args });
          return pipe;
        },
        hgetall: (...args: unknown[]) => {
          queued.push({ cmd: 'hgetall', args });
          return pipe;
        },
        exec: async () => {
          pipelineExecCount += 1;
          return queued.map<[Error | null, unknown]>(({ cmd, args }) => [
            null,
            runCommand(cmd, args)
          ]);
        }
      };
      return pipe;
    }
  };

  return {
    client,
    setList,
    setZset,
    setHash,
    executedCommands,
    getPipelineExecCount: () => pipelineExecCount
  };
};

describe('BullMQOpsInspector & Queue metadata parity', () => {
  it('keeps OpsQueueNameValues and QueueNames in strict 1:1 parity with accurate edition splits', () => {
    const enumValues = Object.values(QueueNames).sort();
    const globalValues = [...OpsQueueNameValues].sort();
    expect(globalValues).toEqual(enumValues);
    expect(enumValues).toHaveLength(25);

    const communityQueues = getInspectableOpsQueueNames({ isProService: false });
    const proQueues = getInspectableOpsQueueNames({ isProService: true });
    expect(communityQueues).toHaveLength(17);
    expect(proQueues).toHaveLength(24);
    expect(communityQueues).not.toContain(QueueNames.websiteSync);
    expect(proQueues).not.toContain(QueueNames.websiteSync);
    expect(OPS_QUEUE_METADATA_MAP.websiteSync.deprecated).toBe(true);

    const proOnly = proQueues.filter((name) => !communityQueues.includes(name)).sort();
    expect(proOnly).toEqual(
      [
        'accountCancellation',
        'datasetSync',
        'evaluation',
        'modelDeprecationInform',
        'sendInform',
        'teamMemberLeaveHandover',
        'usageSettlement'
      ].sort()
    );
  });

  it('inspects all queues in at most 2 pipelined RTTs, handles wait markers without mutating Redis, and subtracts delay from queue lag', async () => {
    const nowMs = 1_750_000_100_000;
    const stub = createInMemoryBullMQRedisStub();

    // 1. collectionUpdate：带 5s delay 的任务刚到期入 wait 12s，真实 Queue Lag 应为 12_000ms（非 17_000ms）。
    // 同时尾部含 BullMQ v5 历史遗留 "0:" marker，只读扣减计数且不触发 RPOP。
    stub.setList('bull:collectionUpdate:wait', ['job-new', 'job-old', '0:1750000000000']);
    stub.setHash('bull:collectionUpdate:job-old', {
      timestamp: String(nowMs - 17_000),
      delay: '0',
      opts: JSON.stringify({ delay: 5000 })
    });

    // 2. modelIssueScan：BullMQ v5 promoteDelayedJobs.lua 晋升到 wait 时会将 Hash delay 置为 '0'，
    // 仅在 opts JSON 中保留原始 1h delay；刚入 wait 2s 时真实 Lag 必须为 2_000ms，绝不能误报 1 小时。
    stub.setList('bull:modelIssueScan:wait', ['scan-1']);
    stub.setHash('bull:modelIssueScan:scan-1', {
      timestamp: String(nowMs - 3_602_000),
      delay: '0',
      opts: JSON.stringify({ delay: 3_600_000 })
    });

    // 3. datasetSync：暂停态队列 + paused 列表等待任务 + 定时规则 + 失败任务。
    stub.setHash('bull:datasetSync:meta', { paused: '1' });
    stub.setList('bull:datasetSync:paused', ['sync-head']);
    stub.setHash('bull:datasetSync:sync-head', {
      timestamp: String(nowMs - 45_000),
      delay: '0'
    });
    stub.setZset('bull:datasetSync:failed', [{ member: 'sync-fail-1', score: nowMs - 10_000 }]);
    stub.setZset('bull:datasetSync:repeat', [{ member: 'ds-1', score: nowMs + 60_000 }]);

    // 4. websiteSync：空队列 hasData = false。
    const getClient = vi.fn(() => stub.client);
    const inspector = new BullMQOpsInspector({
      getClient,
      now: () => nowMs
    });

    const snapshots = await inspector.inspectQueues([
      'collectionUpdate',
      'modelIssueScan',
      'datasetSync',
      'websiteSync'
    ]);

    expect(getClient).toHaveBeenCalledTimes(1);
    expect(stub.getPipelineExecCount()).toBe(2);
    expect(stub.executedCommands.some((c) => c.cmd === 'keys' || c.cmd === 'scan')).toBe(false);

    expect(snapshots).toEqual([
      {
        queueName: 'collectionUpdate',
        counts: {
          waiting: 2,
          active: 0,
          delayed: 0,
          failed: 0,
          completed: 0,
          waitingChildren: 0
        },
        isPaused: false,
        schedulerCount: 0,
        oldestWaitingMs: 12_000,
        hasData: true
      },
      {
        queueName: 'modelIssueScan',
        counts: {
          waiting: 1,
          active: 0,
          delayed: 0,
          failed: 0,
          completed: 0,
          waitingChildren: 0
        },
        isPaused: false,
        schedulerCount: 0,
        oldestWaitingMs: 2_000,
        hasData: true
      },
      {
        queueName: 'datasetSync',
        counts: {
          waiting: 1,
          active: 0,
          delayed: 0,
          failed: 1,
          completed: 0,
          waitingChildren: 0
        },
        isPaused: true,
        schedulerCount: 1,
        oldestWaitingMs: 45_000,
        hasData: true
      },
      {
        queueName: 'websiteSync',
        counts: {
          waiting: 0,
          active: 0,
          delayed: 0,
          failed: 0,
          completed: 0,
          waitingChildren: 0
        },
        isPaused: false,
        schedulerCount: 0,
        oldestWaitingMs: 0,
        hasData: false
      }
    ]);
  });

  it('paginates failed (newest first), waiting (oldest first across prioritized/wait/paused), delayed (score bitshift decoded), and clamps limit <= 50', async () => {
    const stub = createInMemoryBullMQRedisStub();
    const baseMs = 1_750_000_000_000;

    // 超过 50 条失败任务，验证强制截断 <= 50 且最新失败在前
    const failedEntries = Array.from({ length: 65 }, (_, i) => ({
      member: `fail-${i}`,
      score: baseMs + i * 1000
    }));
    stub.setZset('bull:s3FileDelete:failed', failedEntries);
    for (let i = 0; i < 65; i++) {
      stub.setHash(`bull:s3FileDelete:fail-${i}`, {
        name: 'delete-s3-files',
        data: JSON.stringify({ bucketName: 'private', ttlId: `ttl-${i}` }),
        opts: JSON.stringify({ attempts: 10 }),
        timestamp: String(baseMs + i * 1000),
        finishedOn: String(baseMs + i * 1000 + 50),
        failedReason: `S3 error #${i}`,
        stacktrace: JSON.stringify([`Error: S3 error #${i}`]),
        atm: '10'
      });
    }

    // waiting：prioritized -> wait (LPUSH 最旧在 -1，含 "0:" marker) -> paused
    stub.setZset('bull:datasetTraining:prioritized', [{ member: 'prio-1', score: 1 }]);
    stub.setList('bull:datasetTraining:wait', ['wait-2', 'wait-1', '0:marker']);
    stub.setList('bull:datasetTraining:paused', ['paused-1']);
    for (const id of ['prio-1', 'wait-1', 'wait-2', 'paused-1']) {
      stub.setHash(`bull:datasetTraining:${id}`, {
        name: 'datasetTraining',
        data: JSON.stringify({ collectionId: `col-${id}` }),
        timestamp: String(baseMs)
      });
    }

    // delayed：score = dueMs * 0x1000 + seq
    const dueMs = baseMs + 60_000;
    stub.setZset('bull:collectionUpdate:delayed', [
      { member: 'delay-1', score: dueMs * 0x1000 + 7 }
    ]);
    stub.setHash('bull:collectionUpdate:delay-1', {
      name: 'updateCollection',
      data: JSON.stringify({ teamId: 't1', datasetId: 'd1', collectionId: 'c1' }),
      timestamp: String(baseMs),
      delay: '60000'
    });

    const inspector = new BullMQOpsInspector({ getClient: () => stub.client });

    // 传入 500 必须被强限为 OPS_QUEUE_MAX_PAGE_SIZE (50)
    const failedPage = await inspector.listJobs({
      queueName: 's3FileDelete',
      state: 'failed',
      offset: 0,
      limit: 500
    });
    expect(failedPage.total).toBe(65);
    expect(failedPage.list).toHaveLength(OPS_QUEUE_MAX_PAGE_SIZE);
    expect(failedPage.list[0]).toMatchObject({
      id: 'fail-64',
      attemptsMade: 10,
      maxAttempts: 10,
      failedReason: 'S3 error #64'
    });

    const waitingPage = await inspector.listJobs({
      queueName: 'datasetTraining',
      state: 'waiting',
      offset: 0,
      limit: 10
    });
    expect(waitingPage.total).toBe(4);
    expect(waitingPage.list.map((job) => job.id)).toEqual([
      'prio-1',
      'wait-1',
      'wait-2',
      'paused-1'
    ]);

    const delayedPage = await inspector.listJobs({
      queueName: 'collectionUpdate',
      state: 'delayed',
      offset: 0,
      limit: 10
    });
    expect(delayedPage.total).toBe(1);
    expect(delayedPage.list[0]?.delayUntilMs).toBe(dueMs);
  });

  it('lists job schedulers with bounded pagination, parses repeat metadata safely, and skips concurrently deleted hashes', async () => {
    const stub = createInMemoryBullMQRedisStub();
    const nextRunMs = 1_750_086_400_000;

    stub.setZset('bull:datasetSync:repeat', [
      { member: '68ad85a7463006c963799a05', score: nextRunMs },
      { member: 'deleted-concurrently', score: nextRunMs + 1_000 }
    ]);
    stub.setHash('bull:datasetSync:repeat:68ad85a7463006c963799a05', {
      name: '68ad85a7463006c963799a05',
      every: '86400000',
      ic: '5',
      tz: 'Asia/Shanghai',
      data: JSON.stringify({ datasetId: '68ad85a7463006c963799a05' })
    });
    // deleted-concurrently 无对应 Hash（模拟 Pipeline 1 与 Pipeline 2 间隙被删除）

    // 同样验证 listJobs 对并发删除（全 null Hash）的安全跳过
    stub.setZset('bull:s3FileDelete:failed', [
      { member: 'alive-job', score: nextRunMs },
      { member: 'vanished-job', score: nextRunMs + 500 }
    ]);
    stub.setHash('bull:s3FileDelete:alive-job', {
      name: 'delete-s3-files',
      data: JSON.stringify({ bucketName: 'private', ttlId: 'ttl-alive' }),
      timestamp: String(nextRunMs)
    });

    const inspector = new BullMQOpsInspector({ getClient: () => stub.client });
    const result = await inspector.listSchedulers({
      queueName: 'datasetSync',
      offset: 0,
      limit: 20
    });

    expect(result.total).toBe(2);
    expect(result.list).toEqual([
      {
        key: '68ad85a7463006c963799a05',
        name: '68ad85a7463006c963799a05',
        nextRunMs,
        pattern: undefined,
        everyMs: 86_400_000,
        tz: 'Asia/Shanghai',
        iterationCount: 5,
        limit: undefined,
        endDateMs: undefined,
        rawData: { datasetId: '68ad85a7463006c963799a05' }
      }
    ]);

    const jobsResult = await inspector.listJobs({
      queueName: 's3FileDelete',
      state: 'failed',
      offset: 0,
      limit: 20
    });
    expect(jobsResult.total).toBe(2);
    expect(jobsResult.list.map((j) => j.id)).toEqual(['alive-job']);
  });
});
