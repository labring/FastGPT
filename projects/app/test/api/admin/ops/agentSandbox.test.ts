import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Call } from '@test/utils/request';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import { ApiRequestInputParseError } from '@fastgpt/service/common/zod/requestParseError';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { SandboxInstanceStatusEnum } from '@fastgpt/global/core/ai/sandbox/constants';
import { PaginationPageSizeLimit } from '@fastgpt/global/openapi/api';

const mocks = vi.hoisted(() => ({
  authSystemAdmin: vi.fn(),
  getAgentSandboxOpsOverviewData: vi.fn(),
  listAgentSandboxOpsInstancesData: vi.fn(),
  listAgentSandboxOpsEventsData: vi.fn(),
  getAgentSandboxOpsInstanceDetailData: vi.fn(),
  executeAgentSandboxOpsAction: vi.fn(),
  dispatchAgentSandboxOpsArchive: vi.fn(),
  getAgentSandboxOpsArchiveRun: vi.fn(),
  getTeamNameMap: vi.fn(),
  enrichSandboxOpsInstances: vi.fn(),
  enrichSandboxOpsEvents: vi.fn(),
  resolveSandboxOpsKeywordUserIds: vi.fn()
}));

vi.mock('@fastgpt/service/support/permission/user/auth', () => ({
  authSystemAdmin: mocks.authSystemAdmin
}));
vi.mock('@fastgpt/service/support/user/team/utils', () => ({
  getTeamNameMap: mocks.getTeamNameMap
}));
vi.mock('@fastgpt/service/core/ai/sandbox/application/ops', () => ({
  getAgentSandboxOpsOverviewData: mocks.getAgentSandboxOpsOverviewData,
  listAgentSandboxOpsInstancesData: mocks.listAgentSandboxOpsInstancesData,
  listAgentSandboxOpsEventsData: mocks.listAgentSandboxOpsEventsData,
  getAgentSandboxOpsInstanceDetailData: mocks.getAgentSandboxOpsInstanceDetailData,
  executeAgentSandboxOpsAction: mocks.executeAgentSandboxOpsAction,
  dispatchAgentSandboxOpsArchive: mocks.dispatchAgentSandboxOpsArchive,
  getAgentSandboxOpsArchiveRun: mocks.getAgentSandboxOpsArchiveRun
}));
vi.mock('@/service/admin/agentSandboxOps', () => ({
  enrichSandboxOpsInstances: mocks.enrichSandboxOpsInstances,
  enrichSandboxOpsEvents: mocks.enrichSandboxOpsEvents,
  resolveSandboxOpsKeywordUserIds: mocks.resolveSandboxOpsKeywordUserIds
}));

import overviewHandler from '@/pages/api/admin/ops/agentSandbox/overview';
import listHandler from '@/pages/api/admin/ops/agentSandbox/list';
import eventsHandler from '@/pages/api/admin/ops/agentSandbox/events';
import detailHandler from '@/pages/api/admin/ops/agentSandbox/detail';
import actionHandler from '@/pages/api/admin/ops/agentSandbox/action';
import archiveHandler from '@/pages/api/admin/ops/agentSandbox/archive';
import archiveRunHandler from '@/pages/api/admin/ops/agentSandbox/archiveRun';

const sampleRawItem = {
  sandboxId: 'app-0123456789abcdef',
  instanceId: 'sbx-1',
  sourceType: ChatSourceTypeEnum.app,
  sourceId: '68ad85a7463006c963799a05',
  teamId: '68ad85a7463006c963799a01',
  userId: '68ad85a7463006c963799a02',
  status: SandboxInstanceStatusEnum.running,
  isOutdatedImage: false,
  claimName: 'fastgpt-session-app-0123456789abcdef-0',
  lastActiveAt: '2026-11-30T01:00:00.000Z',
  createdAt: '2026-11-29T01:00:00.000Z'
};

const sampleEnrichedItem = {
  ...sampleRawItem,
  sourceName: 'Data Assistant',
  sourceDeleted: false,
  teamName: 'Core Team',
  userName: 'alice'
};

const sampleRawEvent = {
  id: '68ad85a7463006c963799b01',
  createdAt: '2026-11-30T01:30:00.000Z',
  level: 'error' as const,
  operation: 'provision' as const,
  phase: 'volumeAssigned',
  errorCategory: 'pod_ready_timeout' as const,
  upstreamStatus: 504,
  upstreamCode: 'KUBERNETES::POD_READY_TIMEOUT',
  message: 'Failed to create sandbox: [504 KUBERNETES::POD_READY_TIMEOUT]',
  sandboxId: 'app-0123456789abcdef',
  sourceType: ChatSourceTypeEnum.app,
  sourceId: '68ad85a7463006c963799a05',
  teamId: '68ad85a7463006c963799a01',
  userId: '68ad85a7463006c963799a02',
  durationMs: 120_450,
  traceId: '4bf92f3577b34da6a3ce929d0e0e4736'
};

const sampleEnrichedEvent = {
  ...sampleRawEvent,
  sourceName: 'Data Assistant',
  sourceDeleted: false,
  teamName: 'Core Team',
  userName: 'alice'
};

const opsRoutes = [
  ['GET /overview', overviewHandler, 'GET', 'POST', () => mocks.getAgentSandboxOpsOverviewData],
  ['GET /list', listHandler, 'GET', 'POST', () => mocks.listAgentSandboxOpsInstancesData],
  ['GET /events', eventsHandler, 'GET', 'POST', () => mocks.listAgentSandboxOpsEventsData],
  ['GET /detail', detailHandler, 'GET', 'POST', () => mocks.getAgentSandboxOpsInstanceDetailData],
  ['POST /action', actionHandler, 'POST', 'GET', () => mocks.executeAgentSandboxOpsAction],
  ['POST /archive', archiveHandler, 'POST', 'GET', () => mocks.dispatchAgentSandboxOpsArchive],
  ['GET /archiveRun', archiveRunHandler, 'GET', 'POST', () => mocks.getAgentSandboxOpsArchiveRun]
] as const;

describe('Admin Agent Sandbox Ops API routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authSystemAdmin.mockResolvedValue({ userId: 'root' });
  });

  it.each(opsRoutes)(
    '%s enforces HTTP method and root admin authentication',
    async (_name, handler, method, wrongMethod, getServiceMock) => {
      const wrongRes = await Call(handler, { method: wrongMethod });
      expect(wrongRes).toMatchObject({ code: 500, error: CommonErrEnum.invalidParams });
      expect(mocks.authSystemAdmin).not.toHaveBeenCalled();

      mocks.authSystemAdmin.mockRejectedValueOnce(ERROR_ENUM.unAuthorization);
      const unauthRes = await Call(handler, { method });
      expect(unauthRes).toMatchObject({ code: 500, error: ERROR_ENUM.unAuthorization });
      expect(getServiceMock()).not.toHaveBeenCalled();
    }
  );

  it.each<[Parameters<typeof Call>[0], Record<string, unknown>, () => ReturnType<typeof vi.fn>]>([
    [
      listHandler,
      { method: 'GET' as const, query: { teamId: 'a'.repeat(65) } },
      () => mocks.listAgentSandboxOpsInstancesData
    ],
    [
      listHandler,
      { method: 'GET' as const, query: { keyword: 'k'.repeat(201) } },
      () => mocks.listAgentSandboxOpsInstancesData
    ],
    [
      eventsHandler,
      { method: 'GET' as const, query: { range: '30d' } },
      () => mocks.listAgentSandboxOpsEventsData
    ],
    [
      eventsHandler,
      { method: 'GET' as const, query: { keyword: 'k'.repeat(201) } },
      () => mocks.listAgentSandboxOpsEventsData
    ],
    [
      eventsHandler,
      { method: 'GET' as const, query: { level: 'info' } },
      () => mocks.listAgentSandboxOpsEventsData
    ],
    [
      detailHandler,
      { method: 'GET' as const, query: { sandboxId: '   ' } },
      () => mocks.getAgentSandboxOpsInstanceDetailData
    ],
    [
      detailHandler,
      { method: 'GET' as const, query: { sandboxId: 's'.repeat(129) } },
      () => mocks.getAgentSandboxOpsInstanceDetailData
    ],
    [
      actionHandler,
      { method: 'POST' as const, body: { sandboxId: 'app-1', action: 'archive' } },
      () => mocks.executeAgentSandboxOpsAction
    ],
    [
      archiveHandler,
      { method: 'POST' as const, body: { scope: 'batch' } },
      () => mocks.dispatchAgentSandboxOpsArchive
    ],
    [
      archiveRunHandler,
      { method: 'GET' as const, query: { runId: '   ' } },
      () => mocks.getAgentSandboxOpsArchiveRun
    ]
  ])('rejects invalid input before calling service', async (handler, req, getMock) => {
    const res = await Call(handler, req as any);
    expect(res.error).toBeInstanceOf(ApiRequestInputParseError);
    expect(getMock()).not.toHaveBeenCalled();
  });

  it('handles overview, list, detail, action, archive, and archiveRun contracts end-to-end', async () => {
    mocks.getAgentSandboxOpsOverviewData.mockResolvedValueOnce({
      config: {
        enabled: true,
        runtime: 'kubernetes',
        currentImage: 'registry.local/sandbox:v0.5.0'
      },
      quota: { activeCount: 10, maxEditDebug: 100, maxPerTeam: 10, teamsAtLimitCount: 1 },
      statusCounts: {
        total: 20,
        running: 10,
        stopped: 5,
        archived: 5,
        transitional: 0,
        errorCount: 0
      },
      storage: { totalArchiveSizeBytes: 4096, warmVolumeCount: 15 },
      outdatedImageCount: 3,
      topTeams: [
        { teamId: '68AD85A7463006C963799A01', activeCount: 10, totalCount: 12 },
        { teamId: '68ad85a7463006c963799a99', activeCount: 2, totalCount: 3 }
      ],
      recentEvents24hCount: 12
    });
    mocks.getTeamNameMap.mockResolvedValueOnce(
      new Map([['68ad85a7463006c963799a01', 'Core Team']])
    );
    const overviewRes = await Call(overviewHandler, { method: 'GET' });
    expect(overviewRes.code).toBe(200);
    expect(overviewRes.data?.topTeams.map((t: { teamName: string | null }) => t.teamName)).toEqual([
      'Core Team',
      null
    ]);
    expect(overviewRes.data?.recentEvents24hCount).toBe(12);

    mocks.resolveSandboxOpsKeywordUserIds.mockResolvedValueOnce(['68ad85a7463006c963799a02']);
    mocks.listAgentSandboxOpsInstancesData.mockResolvedValueOnce({
      total: 1,
      list: [sampleRawItem]
    });
    mocks.enrichSandboxOpsInstances.mockResolvedValueOnce([sampleEnrichedItem]);
    const listRes = await Call(listHandler, {
      method: 'GET',
      query: {
        pageNum: 2,
        pageSize: 10,
        status: 'transitional',
        onlyError: 'true',
        keyword: 'app-0123'
      }
    });
    expect(listRes.code).toBe(200);
    expect(mocks.resolveSandboxOpsKeywordUserIds).toHaveBeenCalledWith({
      keyword: 'app-0123',
      teamId: undefined
    });
    expect(mocks.listAgentSandboxOpsInstancesData).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'transitional',
        onlyError: true,
        keyword: 'app-0123',
        matchedUserIds: ['68ad85a7463006c963799a02'],
        offset: 10,
        pageSize: 10
      })
    );

    mocks.resolveSandboxOpsKeywordUserIds.mockResolvedValueOnce(['68ad85a7463006c963799a02']);
    mocks.listAgentSandboxOpsEventsData.mockResolvedValueOnce({
      total: 1,
      list: [sampleRawEvent],
      summaryByCategory: [{ category: 'pod_ready_timeout', count: 1 }]
    });
    mocks.enrichSandboxOpsEvents.mockResolvedValueOnce([sampleEnrichedEvent]);
    const eventsRes = await Call(eventsHandler, {
      method: 'GET',
      query: {
        pageNum: 1,
        pageSize: 20,
        level: 'error',
        errorCategory: 'pod_ready_timeout',
        keyword: 'TIMEOUT'
      }
    });
    expect(eventsRes.code).toBe(200);
    expect(mocks.resolveSandboxOpsKeywordUserIds).toHaveBeenCalledWith({
      keyword: 'TIMEOUT',
      teamId: undefined
    });
    expect(mocks.listAgentSandboxOpsEventsData).toHaveBeenCalledWith(
      expect.objectContaining({
        range: '24h',
        level: 'error',
        errorCategory: 'pod_ready_timeout',
        keyword: 'TIMEOUT',
        matchedUserIds: ['68ad85a7463006c963799a02'],
        offset: 0,
        pageSize: 20
      })
    );
    expect(eventsRes.data?.summaryByCategory).toEqual([
      { category: 'pod_ready_timeout', count: 1 }
    ]);
    expect(eventsRes.data?.list[0].teamName).toBe('Core Team');

    const skipped = { status: 'skipped' as const };
    mocks.getAgentSandboxOpsInstanceDetailData.mockResolvedValueOnce({
      instance: sampleRawItem,
      probes: { remote: skipped, metrics: skipped, diskUsage: skipped, volume: skipped },
      recentEvents: [sampleRawEvent]
    });
    mocks.enrichSandboxOpsInstances.mockResolvedValueOnce([sampleEnrichedItem]);
    mocks.enrichSandboxOpsEvents.mockResolvedValueOnce([sampleEnrichedEvent]);
    const detailRes = await Call(detailHandler, {
      method: 'GET',
      query: { sandboxId: '  app-0123456789abcdef  ' }
    });
    expect(detailRes.code).toBe(200);
    expect(mocks.getAgentSandboxOpsInstanceDetailData).toHaveBeenCalledWith({
      sandboxId: 'app-0123456789abcdef'
    });
    expect(detailRes.data?.instance?.sourceName).toBe('Data Assistant');
    expect(detailRes.data?.recentEvents).toHaveLength(1);

    // 已回收实例（instance: null, probes: null）跳过 enrichSandboxOpsInstances，正常返回历史异常事件
    mocks.enrichSandboxOpsInstances.mockClear();
    mocks.getAgentSandboxOpsInstanceDetailData.mockResolvedValueOnce({
      instance: null,
      probes: null,
      recentEvents: [sampleRawEvent]
    });
    mocks.enrichSandboxOpsEvents.mockResolvedValueOnce([sampleEnrichedEvent]);
    const recycledDetailRes = await Call(detailHandler, {
      method: 'GET',
      query: { sandboxId: 'app-0123456789abcdef' }
    });
    expect(recycledDetailRes.code).toBe(200);
    expect(recycledDetailRes.data?.instance).toBeNull();
    expect(recycledDetailRes.data?.probes).toBeNull();
    expect(recycledDetailRes.data?.recentEvents).toHaveLength(1);
    expect(mocks.enrichSandboxOpsInstances).not.toHaveBeenCalled();

    mocks.executeAgentSandboxOpsAction.mockResolvedValueOnce({
      sandboxId: 'app-0123456789abcdef',
      action: 'stop',
      outcome: 'completed',
      status: SandboxInstanceStatusEnum.stopped
    });
    expect(
      (
        await Call(actionHandler, {
          method: 'POST',
          body: { sandboxId: '  app-0123456789abcdef  ', action: 'stop' }
        })
      ).code
    ).toBe(200);

    const sampleRun = {
      runId: 'run-123',
      matchedCount: 1,
      succeeded: 0,
      skipped: 0,
      failed: 0,
      finished: false
    };
    mocks.dispatchAgentSandboxOpsArchive
      .mockResolvedValueOnce({ outcome: 'dispatched', run: sampleRun })
      .mockResolvedValueOnce({ outcome: 'busy' });
    expect(
      (
        await Call(archiveHandler, {
          method: 'POST',
          body: { scope: 'instance', sandboxId: '  app-0123456789abcdef  ' }
        })
      ).data
    ).toEqual({ outcome: 'dispatched', run: sampleRun });
    expect(
      (
        await Call(archiveHandler, {
          method: 'POST',
          body: { scope: 'batch', includeRunning: true }
        })
      ).data
    ).toEqual({ outcome: 'busy' });

    mocks.getAgentSandboxOpsArchiveRun
      .mockResolvedValueOnce({ ...sampleRun, failed: 1, reason: 'pack failed', finished: true })
      .mockRejectedValueOnce(new ApiHttpError(404, 'Sandbox archive run not found'));
    expect(
      (await Call(archiveRunHandler, { method: 'GET', query: { runId: '  run-123  ' } })).data
    ).toMatchObject({
      runId: 'run-123',
      failed: 1,
      finished: true
    });
    expect(
      (await Call(archiveRunHandler, { method: 'GET', query: { runId: 'missing' } })).error
    ).toMatchObject({
      statusCode: 404
    });

    // 分页参数透传 >100 页大小并在超过 PaginationPageSizeLimit (500) 时按公共上限归约
    mocks.listAgentSandboxOpsInstancesData
      .mockResolvedValueOnce({ total: 201, list: [] })
      .mockResolvedValueOnce({ total: 201, list: [] })
      .mockResolvedValueOnce({ total: 201, list: [] });
    mocks.enrichSandboxOpsInstances.mockResolvedValue([]);

    await Call(listHandler, { method: 'GET', query: { pageNum: 1, pageSize: 200 } });
    await Call(listHandler, { method: 'GET', query: { pageNum: 2, pageSize: 200 } });
    await Call(listHandler, {
      method: 'GET',
      query: { pageNum: 1, pageSize: PaginationPageSizeLimit + 100 }
    });

    expect(mocks.listAgentSandboxOpsInstancesData).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ offset: 0, pageSize: 200 })
    );
    expect(mocks.listAgentSandboxOpsInstancesData).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({ offset: 200, pageSize: 200 })
    );
    expect(mocks.listAgentSandboxOpsInstancesData).toHaveBeenNthCalledWith(
      4,
      expect.objectContaining({ offset: 0, pageSize: PaginationPageSizeLimit })
    );
  });
});
