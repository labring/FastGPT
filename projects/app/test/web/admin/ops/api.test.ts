import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  GET: vi.fn()
}));

vi.mock('@/web/admin/common/request', () => ({
  GET: mocks.GET
}));

import { getDatasetSearchPerfEvents, getDatasetSearchPerfOverview } from '@/web/admin/ops/api';
import {
  getOpsPerfEventReasonMeta,
  getOpsPerfEventStatusMeta
} from '@/pageComponents/admin/ops/performance/utils';

describe('admin ops performance api boundary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns undefined when overview request degrades to silentDegrade404 empty list payload', async () => {
    mocks.GET.mockResolvedValueOnce({ total: 0, list: [] });
    const res = await getDatasetSearchPerfOverview({ rangeHours: 24 });
    expect(res).toBeUndefined();
  });

  it('returns overview payload when pro service responds with valid overview shape', async () => {
    const validPayload = {
      meta: { searchEngine: 'pg', bucketGranularity: 'hour' },
      summary: { totalCount: 10 },
      trend: [],
      stageStats: []
    };
    mocks.GET.mockResolvedValueOnce(validPayload);
    const res = await getDatasetSearchPerfOverview({ rangeHours: 24 });
    expect(res).toEqual(validPayload);
  });

  it('normalizes unknown overview enums and folds duplicate unknown index scales', async () => {
    mocks.GET.mockResolvedValueOnce({
      meta: { searchEngine: 'future_engine', bucketGranularity: 'week' },
      summary: { totalCount: 10 },
      trend: [],
      stageStats: [
        {
          key: 'futureStage',
          step: '9',
          group: 'parallel-future',
          triggerCount: 10,
          triggerRate: 1,
          avgMs: 20,
          p95Ms: 30,
          maxMs: 40,
          errorCount: 0,
          globalContributionMs: 20
        }
      ],
      indexScaleStats: [
        {
          scale: 's_10k',
          count: 4,
          ratio: 0.4,
          avgMs: 50,
          p50Ms: 45,
          p95Ms: 80,
          p99Ms: 90,
          errorRate: 0,
          pgHnswRate: 1
        },
        {
          scale: 'future_scale_a',
          count: 2,
          ratio: 0.2,
          avgMs: 100,
          p50Ms: 90,
          p95Ms: 150,
          p99Ms: 200,
          errorRate: 0.5,
          pgHnswRate: 0.5
        },
        {
          scale: 'future_scale_b',
          count: 4,
          ratio: 0.4,
          avgMs: 250,
          p50Ms: 200,
          p95Ms: 400,
          p99Ms: 500,
          errorRate: 0.25,
          pgHnswRate: 1
        }
      ]
    });

    const res = await getDatasetSearchPerfOverview({ rangeHours: 24 });
    expect(res?.meta.searchEngine).toBe('unknown');
    expect(res?.meta.bucketGranularity).toBe('unknown');
    expect(res?.stageStats[0]?.group).toBe('serial');
    expect(res?.indexScaleStats).toHaveLength(2);
    expect(res?.indexScaleStats[0]?.scale).toBe('s_10k');
    expect(res?.indexScaleStats[1]).toEqual({
      scale: 'unknown',
      count: 6,
      ratio: expect.closeTo(0.6, 5),
      avgMs: 200,
      p50Ms: 200,
      p95Ms: 400,
      p99Ms: 500,
      errorRate: expect.closeTo(1 / 3, 5),
      pgHnswRate: expect.closeTo(5 / 6, 5)
    });
  });

  it('normalizes malformed events payload to empty pagination shape', async () => {
    mocks.GET.mockResolvedValueOnce(undefined);
    const res = await getDatasetSearchPerfEvents({ rangeHours: 24 });
    expect(res).toEqual({ total: 0, list: [] });
  });

  it('normalizes unknown enum values in events list response', async () => {
    mocks.GET.mockResolvedValueOnce({
      total: 1,
      list: [
        {
          id: 'evt-1',
          createTime: '2026-11-23T08:30:00.000Z',
          reason: 'future_reason',
          status: 'future_status',
          errorCode: 'FUTURE_ERR',
          resourceIds: [],
          datasets: [],
          totalMs: 120,
          dims: {
            searchMode: 'future_mode',
            indexScale: 'future_scale',
            usingReRank: false,
            usingExtension: false,
            searchEngine: 'future_engine'
          },
          stages: {},
          detail: {}
        }
      ]
    });

    const res = await getDatasetSearchPerfEvents({ rangeHours: 24 });
    expect(res.total).toBe(1);
    expect(res.list[0]).toMatchObject({
      reason: 'unknown',
      status: 'unknown',
      dims: {
        searchMode: 'unknown',
        indexScale: 'unknown',
        searchEngine: 'unknown'
      }
    });
    expect('errorCode' in res.list[0]!).toBe(false);
  });

  it('maps unknown event reason and status to gray unknown display metadata', () => {
    expect(getOpsPerfEventReasonMeta('unknown')).toEqual({
      labelKey: 'common:UnKnow',
      color: 'gray'
    });
    expect(getOpsPerfEventStatusMeta('unknown')).toEqual({
      labelKey: 'common:UnKnow',
      colorSchema: 'gray',
      durationColor: 'myGray.900'
    });
  });
});
