import { beforeEach, describe, expect, it, vi } from 'vitest';

const aggregateMock = vi.hoisted(() => vi.fn());

vi.mock('../../../src/service/mongo/models/download', () => ({
  MongoDownloadCount: {
    aggregate: aggregateMock,
    bulkWrite: vi.fn()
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

  it('aggregates marketplace-wide and per-plugin download stats', async () => {
    aggregateMock
      .mockResolvedValueOnce([
        { _id: { type: 'tool', toolId: 'tool-a' }, total: 100, last7d: 12, last30d: 40 },
        { _id: { type: 'moderation', toolId: 'mod-a' }, total: 25, last7d: 3, last30d: 10 }
      ])
      .mockResolvedValueOnce([
        { _id: '2026-05-02', count: 7 },
        { _id: '2026-05-03', count: 8 }
      ]);

    const { getAdminDownloadStats, getPluginDownloadStatKey } =
      await import('../../../src/service/downloadCount');
    const result = await getAdminDownloadStats({
      days: 3,
      now: new Date('2026-05-03T10:00:00.000Z')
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
  });

  it('returns per-plugin download summary and daily series', async () => {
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
  });
});
