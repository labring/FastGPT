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
  getAgentSandboxOpsDetail,
  getAgentSandboxOpsEvents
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
});
