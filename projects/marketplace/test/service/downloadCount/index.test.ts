import { MARKETPLACE_PLUGIN_TYPES } from '@fastgpt/global/core/plugin/marketplace/type';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const aggregateMock = vi.hoisted(() => vi.fn());
const bulkWriteMock = vi.hoisted(() => vi.fn());

vi.mock('../../../src/service/mongo/models/download', () => ({
  MongoDownloadCount: {
    aggregate: aggregateMock,
    bulkWrite: bulkWriteMock
  }
}));

vi.mock('../../../src/service/logger', () => ({
  LogCategories: {
    MODULE: {
      DOWNLOAD: 'download'
    }
  },
  getLogger: () => ({
    info: vi.fn(),
    error: vi.fn()
  })
}));

describe('downloadCount admin stats helpers', () => {
  beforeEach(() => {
    aggregateMock.mockReset();
  });

  it('fills contiguous UTC day buckets with zero defaults', async () => {
    const { buildDailyDownloadSeries } = await import('../../../src/service/downloadCount');

    const series = buildDailyDownloadSeries({
      countByDate: new Map([
        ['2026-05-01', 4],
        ['2026-05-03', 9]
      ]),
      days: 4,
      now: new Date('2026-05-03T15:30:00.000Z')
    });

    expect(series).toEqual([
      { date: '2026-04-30', count: 0 },
      { date: '2026-05-01', count: 4 },
      { date: '2026-05-02', count: 0 },
      { date: '2026-05-03', count: 9 }
    ]);
  });

  it('aggregates marketplace-wide and per-plugin download stats with fixed 30d window and consistent legacy type matching', async () => {
    aggregateMock
      .mockResolvedValueOnce([
        { _id: { type: 'tool', toolId: 'tool-a' }, total: 100, last7d: 12, last30d: 40 },
        { _id: { type: 'moderation', toolId: 'mod-a' }, total: 25, last7d: 3, last30d: 10 }
      ])
      .mockResolvedValueOnce([
        { _id: '2026-05-02', count: 7 },
        { _id: '2026-05-03', count: 8 }
      ]);

    const { getAdminDownloadStats } = await import('../../../src/service/downloadCount');
    const { getPluginDownloadStatKey } = await import('../../../src/global/admin/utils');
    const now = new Date('2026-05-03T10:00:00.000Z');
    const result = await getAdminDownloadStats({
      days: 3,
      now
    });

    expect(result.totalDownloads).toBe(125);
    expect(result.downloads7d).toBe(15);
    expect(result.downloads30d).toBe(50);
    expect(
      result.byPlugin.get(getPluginDownloadStatKey({ type: 'tool', pluginId: 'tool-a' }))
    ).toEqual({
      total: 100,
      last7d: 12,
      last30d: 40
    });
    expect(result.dailyDownloads).toEqual([
      { date: '2026-05-01', count: 0 },
      { date: '2026-05-02', count: 7 },
      { date: '2026-05-03', count: 8 }
    ]);

    expect(aggregateMock).toHaveBeenCalledTimes(2);
    const [summaryPipeline] = aggregateMock.mock.calls[0] ?? [];
    const [dailyPipeline] = aggregateMock.mock.calls[1] ?? [];

    const expectedValidMatch = {
      toolId: { $type: 'string', $regex: '^[^/]' },
      $or: [
        { type: { $in: [...MARKETPLACE_PLUGIN_TYPES] } },
        { type: { $exists: false } },
        { type: null }
      ]
    };

    expect(summaryPipeline).toEqual([
      { $match: expectedValidMatch },
      {
        $group: {
          _id: {
            type: { $ifNull: ['$type', 'tool'] },
            toolId: { $arrayElemAt: [{ $split: ['$toolId', '/'] }, 0] }
          },
          total: { $sum: '$downloadCount' },
          last7d: {
            $sum: {
              $cond: [
                { $gte: ['$time', new Date('2026-04-27T00:00:00.000Z')] },
                '$downloadCount',
                0
              ]
            }
          },
          last30d: {
            $sum: {
              $cond: [
                { $gte: ['$time', new Date('2026-04-04T00:00:00.000Z')] },
                '$downloadCount',
                0
              ]
            }
          }
        }
      }
    ]);

    expect(dailyPipeline).toEqual([
      {
        $match: {
          ...expectedValidMatch,
          time: { $gte: new Date('2026-05-01T00:00:00.000Z') }
        }
      },
      {
        $group: {
          _id: { $dateToString: { format: '%Y-%m-%d', date: '$time' } },
          count: { $sum: '$downloadCount' }
        }
      }
    ]);
  });

  it('returns per-plugin download summary and daily series with fixed 30d window and legacy tool fallback', async () => {
    aggregateMock
      .mockResolvedValueOnce([{ _id: null, total: 55, last7d: 6, last30d: 21 }])
      .mockResolvedValueOnce([{ _id: '2026-05-03', count: 6 }]);

    const { getPluginDownloadStats } = await import('../../../src/service/downloadCount');
    const result = await getPluginDownloadStats({
      pluginId: 'tool-a',
      type: 'tool',
      days: 2,
      now: new Date('2026-05-03T12:00:00.000Z')
    });

    expect(result).toEqual({
      total: 55,
      last7d: 6,
      last30d: 21,
      daily: [
        { date: '2026-05-02', count: 0 },
        { date: '2026-05-03', count: 6 }
      ]
    });

    const [summaryPipeline] = aggregateMock.mock.calls[0] ?? [];
    const [dailyPipeline] = aggregateMock.mock.calls[1] ?? [];

    expect(summaryPipeline).toEqual([
      {
        $match: {
          toolId: { $regex: '^tool-a(?:/|$)' },
          $or: [{ type: 'tool' }, { type: { $exists: false } }, { type: null }]
        }
      },
      {
        $group: {
          _id: null,
          total: { $sum: '$downloadCount' },
          last7d: {
            $sum: {
              $cond: [
                { $gte: ['$time', new Date('2026-04-27T00:00:00.000Z')] },
                '$downloadCount',
                0
              ]
            }
          },
          last30d: {
            $sum: {
              $cond: [
                { $gte: ['$time', new Date('2026-04-04T00:00:00.000Z')] },
                '$downloadCount',
                0
              ]
            }
          }
        }
      }
    ]);

    expect(dailyPipeline).toEqual([
      {
        $match: {
          toolId: { $regex: '^tool-a(?:/|$)' },
          $or: [{ type: 'tool' }, { type: { $exists: false } }, { type: null }],
          time: { $gte: new Date('2026-05-02T00:00:00.000Z') }
        }
      },
      {
        $group: {
          _id: { $dateToString: { format: '%Y-%m-%d', date: '$time' } },
          count: { $sum: '$downloadCount' }
        }
      }
    ]);
  });

  it('escapes regex metacharacters and matches parent/child toolIds without matching sibling prefixes', async () => {
    aggregateMock.mockResolvedValueOnce([]).mockResolvedValueOnce([]);

    const { getPluginDownloadStats } = await import('../../../src/service/downloadCount');
    await getPluginDownloadStats({
      pluginId: 'tool.v1+beta',
      type: 'tool',
      days: 3,
      now: new Date('2026-05-03T12:00:00.000Z')
    });

    const [summaryPipeline] = aggregateMock.mock.calls[0] ?? [];
    const regexPattern = summaryPipeline[0].$match.toolId.$regex as string;
    expect(regexPattern).toBe('^tool\\.v1\\+beta(?:/|$)');

    const matcher = new RegExp(regexPattern);
    expect(matcher.test('tool.v1+beta')).toBe(true);
    expect(matcher.test('tool.v1+beta/child-search')).toBe(true);
    expect(matcher.test('tool.v1+beta2')).toBe(false);
    expect(matcher.test('toolXv1+beta')).toBe(false);
  });

  it('matches moderation plugins strictly by type without legacy missing-type records', async () => {
    aggregateMock.mockResolvedValueOnce([]).mockResolvedValueOnce([]);

    const { getPluginDownloadStats } = await import('../../../src/service/downloadCount');
    await getPluginDownloadStats({
      pluginId: 'mod-a',
      type: 'moderation',
      days: 5,
      now: new Date('2026-05-03T12:00:00.000Z')
    });

    const [summaryPipeline] = aggregateMock.mock.calls[0] ?? [];
    expect(summaryPipeline[0]).toEqual({
      $match: {
        type: 'moderation',
        toolId: { $regex: '^mod-a(?:/|$)' }
      }
    });
  });
});

describe('increaseDownloadCount batching', () => {
  const sumIncrements = (callIndex: number) =>
    (bulkWriteMock.mock.calls[callIndex]?.[0] ?? []).reduce(
      (sum: number, op: { updateOne: { update: { $inc: { downloadCount: number } } } }) =>
        sum + op.updateOne.update.$inc.downloadCount,
      0
    );

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-03T10:15:00.000Z'));
    bulkWriteMock.mockReset();
    global.__downloadCache = [];
    global.__batchTimer = undefined;
    global.__batchWriteInFlight = undefined;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(['succeeds', 'fails'] as const)(
    'keeps downloads recorded while a batch write is in flight for the next batch (write %s)',
    async (outcome) => {
      let finishFirstWrite: () => void = () => {};
      bulkWriteMock
        .mockImplementationOnce(
          () =>
            new Promise<void>((resolve, reject) => {
              finishFirstWrite =
                outcome === 'succeeds' ? resolve : () => reject(new Error('write failed'));
            })
        )
        .mockResolvedValue({});

      const { increaseDownloadCount } = await import('../../../src/service/downloadCount');

      await increaseDownloadCount('tool-a', 'tool');
      await vi.advanceTimersByTimeAsync(10000);
      expect(bulkWriteMock).toHaveBeenCalledTimes(1);
      expect(sumIncrements(0)).toBe(1);

      // Two more downloads arrive while the first bulkWrite is still pending.
      await increaseDownloadCount('tool-a', 'tool');
      await increaseDownloadCount('tool-b', 'tool');
      finishFirstWrite();
      await vi.advanceTimersByTimeAsync(10000);

      expect(bulkWriteMock).toHaveBeenCalledTimes(2);
      expect(sumIncrements(1)).toBe(2);
      expect(global.__downloadCache).toEqual([]);
    }
  );

  it.each(['succeeds', 'fails'] as const)(
    'keeps at most one batch write in flight under sustained slow writes (first write %s)',
    async (outcome) => {
      let finishFirstWrite: () => void = () => {};
      bulkWriteMock
        .mockImplementationOnce(
          () =>
            new Promise<void>((resolve, reject) => {
              finishFirstWrite =
                outcome === 'succeeds' ? resolve : () => reject(new Error('write failed'));
            })
        )
        .mockResolvedValue({});

      const { increaseDownloadCount } = await import('../../../src/service/downloadCount');

      // One download every cycle while the first bulkWrite never finishes.
      await increaseDownloadCount('tool-a', 'tool');
      await vi.advanceTimersByTimeAsync(10000);
      for (let i = 0; i < 4; i++) {
        await increaseDownloadCount('tool-a', 'tool');
        await vi.advanceTimersByTimeAsync(10000);
      }

      expect(bulkWriteMock).toHaveBeenCalledTimes(1);
      expect(global.__downloadCache).toHaveLength(4);

      // Releasing the slot schedules the pending records, which are written exactly once.
      finishFirstWrite();
      await vi.advanceTimersByTimeAsync(10000);
      expect(bulkWriteMock).toHaveBeenCalledTimes(2);
      expect(sumIncrements(1)).toBe(4);

      await vi.advanceTimersByTimeAsync(30000);
      expect(bulkWriteMock).toHaveBeenCalledTimes(2);
      expect(global.__downloadCache).toEqual([]);
      expect(global.__batchTimer).toBeUndefined();
    }
  );
});
