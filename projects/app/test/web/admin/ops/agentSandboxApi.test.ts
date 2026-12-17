import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn()
}));

vi.mock('@/web/common/api/request', () => ({
  GET: mocks.get,
  POST: mocks.post
}));

import {
  executeAgentSandboxOpsAction,
  getAgentSandboxOpsDetail,
  getAgentSandboxOpsEvents,
  getAgentSandboxOpsList,
  getAgentSandboxOpsOverview
} from '@/web/admin/ops/agentSandboxApi';

const baseEvent = {
  id: 'evt-1',
  createdAt: '2026-12-12T10:00:00.000Z',
  level: 'error',
  operation: 'provision',
  errorCategory: 'pod_ready_timeout',
  message: 'Pod ready timeout',
  sourceName: null,
  sourceDeleted: false,
  teamName: null,
  userName: null
};

describe('agentSandboxOps frontend API read boundary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('normalizes unknown cross-version enums on events list and folds unknown summaryByCategory counts', async () => {
    mocks.get.mockResolvedValueOnce({
      total: 2,
      list: [
        {
          ...baseEvent,
          sourceType: ChatSourceTypeEnum.app
        },
        {
          ...baseEvent,
          id: 'evt-2',
          level: 'fatal',
          operation: 'future_op',
          errorCategory: 'future_cat',
          sourceType: 'future_source'
        }
      ],
      summaryByCategory: [
        { category: 'pod_ready_timeout', count: 3 },
        { category: 'future_cat_a', count: 2 },
        { category: 'unknown', count: 1 },
        { category: 'future_cat_b', count: 4 }
      ]
    });

    const res = await getAgentSandboxOpsEvents({ range: '24h', pageNum: 1, pageSize: 20 });

    expect(res.list[0]).toMatchObject({
      level: 'error',
      operation: 'provision',
      errorCategory: 'pod_ready_timeout',
      sourceType: ChatSourceTypeEnum.app
    });
    expect(res.list[1]).toMatchObject({
      level: UNKNOWN_ENUM_VALUE,
      operation: UNKNOWN_ENUM_VALUE,
      errorCategory: 'unknown'
    });
    expect(res.list[1]?.sourceType).toBeUndefined();
    expect(res.summaryByCategory).toEqual([
      { category: 'pod_ready_timeout', count: 3 },
      { category: 'unknown', count: 7 }
    ]);
  });

  it('normalizes unknown cross-version enums on detail recentEvents', async () => {
    mocks.get.mockResolvedValueOnce({
      instance: null,
      probes: null,
      recentEvents: [
        {
          ...baseEvent,
          level: 'critical',
          operation: 'future_op',
          errorCategory: 'future_cat',
          sourceType: 'future_source'
        }
      ]
    });

    const res = await getAgentSandboxOpsDetail('app-recycled');

    expect(res.instance).toBeNull();
    expect(res.probes).toBeNull();
    expect(res.recentEvents).toHaveLength(1);
    expect(res.recentEvents[0]).toMatchObject({
      level: UNKNOWN_ENUM_VALUE,
      operation: UNKNOWN_ENUM_VALUE,
      errorCategory: 'unknown'
    });
    expect(res.recentEvents[0]?.sourceType).toBeUndefined();
  });

  it('rejects null or malformed outer payloads with TypeError while preserving valid empty arrays', async () => {
    mocks.get.mockResolvedValueOnce(null);
    await expect(
      getAgentSandboxOpsEvents({ range: '24h', pageNum: 1, pageSize: 20 })
    ).rejects.toThrow(TypeError);

    mocks.get.mockResolvedValueOnce({ total: 1, list: 'not-an-array', summaryByCategory: [] });
    await expect(
      getAgentSandboxOpsEvents({ range: '24h', pageNum: 1, pageSize: 20 })
    ).rejects.toThrow(TypeError);

    mocks.get.mockResolvedValueOnce({ total: 0, list: [], summaryByCategory: [] });
    await expect(
      getAgentSandboxOpsEvents({ range: '24h', pageNum: 1, pageSize: 20 })
    ).resolves.toEqual({ total: 0, list: [], summaryByCategory: [] });

    mocks.get.mockResolvedValueOnce(null);
    await expect(getAgentSandboxOpsDetail('app-1')).rejects.toThrow(TypeError);

    mocks.get.mockResolvedValueOnce({ instance: null, probes: null, recentEvents: null });
    await expect(getAgentSandboxOpsDetail('app-1')).rejects.toThrow(TypeError);

    mocks.get.mockResolvedValueOnce({ instance: null, probes: null, recentEvents: 'invalid' });
    await expect(getAgentSandboxOpsDetail('app-1')).rejects.toThrow(TypeError);

    // 滚动升级期旧节点 /detail 未返回 recentEvents 时降级为空数组
    mocks.get.mockResolvedValueOnce({ instance: null, probes: null });
    await expect(getAgentSandboxOpsDetail('app-1')).resolves.toEqual({
      instance: null,
      probes: null,
      recentEvents: []
    });

    mocks.get.mockResolvedValueOnce({ instance: null, probes: null, recentEvents: [] });
    await expect(getAgentSandboxOpsDetail('app-1')).resolves.toEqual({
      instance: null,
      probes: null,
      recentEvents: []
    });
  });

  it('normalizes unknown cross-version enums on overview, list, detail instance/probes, and action responses', async () => {
    mocks.get.mockResolvedValueOnce({
      config: { enabled: true, runtime: 'firecracker', currentImage: 'img:v1' },
      quota: { activeCount: 1, maxEditDebug: 10, maxPerTeam: null, teamsAtLimitCount: 0 },
      statusCounts: {
        total: 1,
        running: 1,
        stopped: 0,
        archived: 0,
        transitional: 0,
        errorCount: 0
      },
      storage: { totalArchiveSizeBytes: 0, warmVolumeCount: 1 },
      outdatedImageCount: 0,
      topTeams: [],
      recentEvents24hCount: 0
    });
    const overview = await getAgentSandboxOpsOverview();
    expect(overview.config.runtime).toBe(UNKNOWN_ENUM_VALUE);

    const rawInstance = {
      sandboxId: 'sb-1',
      sourceType: 'future_source',
      sourceId: 'src-1',
      sourceName: null,
      sourceDeleted: false,
      teamName: null,
      userId: 'u-1',
      userName: null,
      status: 'future_status',
      isOutdatedImage: false,
      operation: {
        type: 'future_op',
        phase: 'claimed',
        previousStatus: 'future_stable',
        startedAt: '2026-12-12T10:00:00.000Z',
        heartbeatAt: '2026-12-12T10:00:00.000Z',
        isStale: false
      },
      lastActiveAt: '2026-12-12T10:00:00.000Z',
      createdAt: '2026-12-12T10:00:00.000Z'
    };

    mocks.get.mockResolvedValueOnce({ total: 1, list: [rawInstance] });
    const list = await getAgentSandboxOpsList({ pageNum: 1, pageSize: 20 });
    expect(list.list[0]).toMatchObject({
      sourceType: UNKNOWN_ENUM_VALUE,
      status: UNKNOWN_ENUM_VALUE,
      operation: {
        type: UNKNOWN_ENUM_VALUE,
        previousStatus: UNKNOWN_ENUM_VALUE
      }
    });

    mocks.get.mockResolvedValueOnce({
      instance: rawInstance,
      probes: {
        remote: {
          status: 'future_probe_status',
          data: { exists: true, state: 'FutureRemoteState', drifted: false }
        },
        metrics: { status: 'future_probe_status' },
        diskUsage: { status: 'skipped' },
        volume: { status: 'ok', data: { claimName: 'pvc-1', exists: true } }
      },
      recentEvents: []
    });
    const detail = await getAgentSandboxOpsDetail('sb-1');
    expect(detail.instance).toMatchObject({
      sourceType: UNKNOWN_ENUM_VALUE,
      status: UNKNOWN_ENUM_VALUE,
      operation: { type: UNKNOWN_ENUM_VALUE, previousStatus: UNKNOWN_ENUM_VALUE }
    });
    expect(detail.probes?.remote.status).toBe(UNKNOWN_ENUM_VALUE);
    expect(detail.probes?.remote.data?.state).toBe(UNKNOWN_ENUM_VALUE);
    expect(detail.probes?.metrics.status).toBe(UNKNOWN_ENUM_VALUE);

    mocks.post.mockResolvedValueOnce({
      sandboxId: 'sb-1',
      action: 'stop',
      outcome: 'queued',
      status: 'future_status'
    });
    const actionRes = await executeAgentSandboxOpsAction({ sandboxId: 'sb-1', action: 'stop' });
    expect(actionRes).toMatchObject({
      outcome: UNKNOWN_ENUM_VALUE,
      status: UNKNOWN_ENUM_VALUE
    });
  });
});
