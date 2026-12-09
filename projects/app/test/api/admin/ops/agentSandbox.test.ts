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
  getAgentSandboxOpsInstanceDetailData: vi.fn(),
  executeAgentSandboxOpsAction: vi.fn(),
  dispatchAgentSandboxOpsArchive: vi.fn(),
  getAgentSandboxOpsArchiveRun: vi.fn(),
  getTeamNameMap: vi.fn(),
  enrichSandboxOpsInstances: vi.fn()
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
  getAgentSandboxOpsInstanceDetailData: mocks.getAgentSandboxOpsInstanceDetailData,
  executeAgentSandboxOpsAction: mocks.executeAgentSandboxOpsAction,
  dispatchAgentSandboxOpsArchive: mocks.dispatchAgentSandboxOpsArchive,
  getAgentSandboxOpsArchiveRun: mocks.getAgentSandboxOpsArchiveRun
}));
vi.mock('@/service/admin/agentSandboxOps', () => ({
  enrichSandboxOpsInstances: mocks.enrichSandboxOpsInstances
}));

import overviewHandler from '@/pages/api/admin/ops/agentSandbox/overview';
import listHandler from '@/pages/api/admin/ops/agentSandbox/list';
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

const opsRoutes = [
  ['GET /overview', overviewHandler, 'GET', 'POST', () => mocks.getAgentSandboxOpsOverviewData],
  ['GET /list', listHandler, 'GET', 'POST', () => mocks.listAgentSandboxOpsInstancesData],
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

  it.each([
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
    const res = await Call(handler, req);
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
      ]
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
    expect(mocks.listAgentSandboxOpsInstancesData).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'transitional',
        onlyError: true,
        keyword: 'app-0123',
        offset: 10,
        pageSize: 10
      })
    );

    const skipped = { status: 'skipped' as const };
    mocks.getAgentSandboxOpsInstanceDetailData.mockResolvedValueOnce({
      instance: sampleRawItem,
      probes: { remote: skipped, metrics: skipped, diskUsage: skipped, volume: skipped }
    });
    mocks.enrichSandboxOpsInstances.mockResolvedValueOnce([sampleEnrichedItem]);
    const detailRes = await Call(detailHandler, {
      method: 'GET',
      query: { sandboxId: '  app-0123456789abcdef  ' }
    });
    expect(detailRes.code).toBe(200);
    expect(mocks.getAgentSandboxOpsInstanceDetailData).toHaveBeenCalledWith({
      sandboxId: 'app-0123456789abcdef'
    });
    expect(detailRes.data?.instance.sourceName).toBe('Data Assistant');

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
