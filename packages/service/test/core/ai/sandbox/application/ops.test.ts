import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  SandboxInstanceDTO,
  SandboxInstanceRepository
} from '@fastgpt/dal/db/repos/sandboxInstance/repo.type';
import { SandboxInstanceStatusEnum } from '@fastgpt/global/core/ai/sandbox/constants';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { GetAgentSandboxOpsListResponseSchema } from '@fastgpt/global/openapi/admin/ops/agentSandbox';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import { SandboxLifecycleStateError } from '@fastgpt/service/core/ai/sandbox/application/lifecycle/error';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';

const sandboxRepoOverrides = vi.hoisted(
  (): Partial<
    Pick<
      SandboxInstanceRepository,
      'getOpsOverviewStats' | 'findOpsInstancesPage' | 'findBySandboxId'
    >
  > => ({})
);

const mocks = vi.hoisted(() => ({
  isAgentSandboxEnabled: vi.fn(),
  isAgentSandboxOpenSandboxConfigured: vi.fn(),
  getAgentSandboxCommonConfig: vi.fn(),
  getAgentSandboxOpenSandboxConfig: vi.fn(),
  getAgentSandboxSecrets: vi.fn(),
  getSandboxOpsOverviewStats: vi.fn<SandboxInstanceRepository['getOpsOverviewStats']>(),
  findSandboxOpsInstancesPage: vi.fn<SandboxInstanceRepository['findOpsInstancesPage']>(),
  findSandboxInstanceBySandboxId: vi.fn<SandboxInstanceRepository['findBySandboxId']>(),
  createOpenSandboxResourceClient: vi.fn(),
  connectToOpenSandbox: vi.fn(),
  disconnectSandbox: vi.fn(),
  getSandboxDiskUsage: vi.fn(),
  getSandboxFilesystemUsage: vi.fn(),
  checkSessionVolumeExists: vi.fn(),
  stopSandboxResource: vi.fn(),
  deleteSandboxResource: vi.fn(),
  dispatchSandboxArchive: vi.fn(),
  getArchiveRun: vi.fn()
}));

vi.mock('@fastgpt/dal/redis/caches/sandboxArchiveRun', () => ({
  sandboxArchiveRunCache: { get: mocks.getArchiveRun, save: vi.fn() }
}));
vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'SandboxInstanceRepository',
    overrides: sandboxRepoOverrides
  });
});
vi.mock('@fastgpt/service/core/ai/sandbox/config', () => ({
  isAgentSandboxEnabled: mocks.isAgentSandboxEnabled,
  isAgentSandboxOpenSandboxConfigured: mocks.isAgentSandboxOpenSandboxConfigured,
  getAgentSandboxCommonConfig: mocks.getAgentSandboxCommonConfig,
  getAgentSandboxOpenSandboxConfig: mocks.getAgentSandboxOpenSandboxConfig,
  getAgentSandboxSecrets: mocks.getAgentSandboxSecrets
}));
vi.mock('@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/opensandbox', () => ({
  createOpenSandboxResourceClient: mocks.createOpenSandboxResourceClient,
  connectToOpenSandbox: mocks.connectToOpenSandbox,
  disconnectSandbox: mocks.disconnectSandbox
}));
vi.mock('@fastgpt/service/core/ai/sandbox/application/ideAgent', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@fastgpt/service/core/ai/sandbox/application/ideAgent')>();
  mocks.getSandboxDiskUsage.mockImplementation(actual.getSandboxDiskUsage);
  mocks.getSandboxFilesystemUsage.mockImplementation(actual.getSandboxFilesystemUsage);
  return {
    ...actual,
    getSandboxDiskUsage: mocks.getSandboxDiskUsage,
    getSandboxFilesystemUsage: mocks.getSandboxFilesystemUsage
  };
});
vi.mock(
  '@fastgpt/service/core/ai/sandbox/infrastructure/volume/service',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@fastgpt/service/core/ai/sandbox/infrastructure/volume/service')
      >();
    return { ...actual, checkSessionVolumeExists: mocks.checkSessionVolumeExists };
  }
);
vi.mock('@fastgpt/service/core/ai/sandbox/application/resource', () => ({
  stopSandboxResource: mocks.stopSandboxResource,
  deleteSandboxResource: mocks.deleteSandboxResource
}));
vi.mock('@fastgpt/service/core/ai/sandbox/application/archive', () => ({
  dispatchSandboxArchive: mocks.dispatchSandboxArchive
}));

import {
  dispatchAgentSandboxOpsArchive,
  executeAgentSandboxOpsAction,
  getAgentSandboxOpsArchiveRun,
  getAgentSandboxOpsInstanceDetailData,
  getAgentSandboxOpsOverviewData,
  listAgentSandboxOpsInstancesData
} from '@fastgpt/service/core/ai/sandbox/application/ops';

const makeOpenSandboxConfig = (overrides: Record<string, unknown> = {}) => ({
  baseUrl: 'http://opensandbox:8080',
  apiKey: 'super-secret-api-key',
  runtime: 'kubernetes',
  image: 'registry.local/fastgpt-agent-sandbox:v0.5.0',
  volumeManagerUrl: 'http://volume-manager:3005',
  volumeManagerToken: 'super-secret-vm-token',
  volumeNamePrefix: 'fastgpt-session',
  useServerProxy: true,
  enableDynamicPvcResize: true,
  ...overrides
});

const makeDoc = (overrides: Partial<SandboxInstanceDTO> = {}): SandboxInstanceDTO => ({
  _id: '68ad85a7463006c963799a01',
  provider: 'opensandbox',
  sandboxId: 'app-0123456789abcdef',
  instanceId: 'sbx-remote-1',
  sourceType: ChatSourceTypeEnum.app,
  sourceId: '68ad85a7463006c963799a05',
  userId: '68ad85a7463006c963799a02',
  teamId: '68ad85a7463006c963799a01',
  status: SandboxInstanceStatusEnum.running,
  lastActiveAt: new Date('2026-11-30T01:00:00.000Z'),
  createdAt: new Date('2026-11-29T01:00:00.000Z'),
  limit: { cpuCount: 1, memoryMiB: 2048 },
  image: 'registry.local/fastgpt-agent-sandbox:v0.5.0',
  storage: {
    mountPath: '/home/sandbox',
    volumes: [
      {
        name: 'workspace',
        claimName: 'fastgpt-session-app-0123456789abcdef-0',
        mountPath: '/home/sandbox'
      }
    ]
  },
  ...overrides
});

describe('sandbox ops application service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetDalRepoOverrides(sandboxRepoOverrides);
    sandboxRepoOverrides.getOpsOverviewStats = mocks.getSandboxOpsOverviewStats;
    sandboxRepoOverrides.findOpsInstancesPage = mocks.findSandboxOpsInstancesPage;
    sandboxRepoOverrides.findBySandboxId = mocks.findSandboxInstanceBySandboxId;
    mocks.isAgentSandboxEnabled.mockReturnValue(true);
    mocks.isAgentSandboxOpenSandboxConfigured.mockReturnValue(true);
    mocks.getAgentSandboxCommonConfig.mockReturnValue({
      maxEditDebug: 100,
      maxPerTeam: 10,
      suspendMinutes: 30,
      archiveInactiveDays: 7
    });
    mocks.getAgentSandboxOpenSandboxConfig.mockReturnValue(makeOpenSandboxConfig());
    mocks.getAgentSandboxSecrets.mockReturnValue(['super-secret-api-key', 'super-secret-vm-token']);
    mocks.disconnectSandbox.mockResolvedValue(undefined);
  });

  it('passes currentImageForms, tolerates dirty Mixed storage/limit fields, and sanitizes errors', async () => {
    const now = new Date('2026-11-30T02:00:00.000Z');
    mocks.getSandboxOpsOverviewStats.mockResolvedValueOnce({
      total: 1,
      activeCount: 1,
      running: 1,
      stopped: 0,
      archived: 0,
      transitional: 0,
      errorCount: 0,
      totalArchiveSizeBytes: 0,
      warmVolumeCount: 1,
      outdatedImageCount: 0,
      teamsAtLimitCount: 0,
      topTeams: []
    });
    const overview = await getAgentSandboxOpsOverviewData(now);
    expect('backlog' in overview).toBe(false);
    expect(mocks.getSandboxOpsOverviewStats).toHaveBeenCalledWith({
      now,
      staleErrorPolicy: expect.objectContaining({
        staleOperationTimeoutMs: expect.any(Number),
        createUncertainTimeoutMs: expect.any(Number),
        inFlightCreatePhases: expect.any(Array)
      }),
      currentImageForms: expect.arrayContaining([
        'registry.local/fastgpt-agent-sandbox:v0.5.0',
        { repository: 'registry.local/fastgpt-agent-sandbox', tag: 'v0.5.0' }
      ]),
      maxPerTeam: 10,
      topTeamsLimit: 10
    });

    const oldImgDoc = makeDoc({
      sandboxId: 'app-old-img',
      image: 'registry.local/fastgpt-agent-sandbox:v0.4.0',
      storage: {
        archive: {
          objectKey: 'k1',
          generation: 'g1',
          format: 'tar.zst',
          sizeBytes: Number.NaN,
          archivedAt: new Date('2026-11-29T00:00:00.000Z')
        }
      }
    });
    Reflect.set(oldImgDoc, 'limit', { cpuCount: null, memoryMiB: 2048 });

    const badDateDoc = makeDoc({
      sandboxId: 'app-bad-date',
      status: SandboxInstanceStatusEnum.archived,
      storage: {
        archive: {
          objectKey: 'k2',
          generation: 'g2',
          format: 'tar.zst',
          sizeBytes: 123,
          archivedAt: new Date('2026-11-29T00:00:00.000Z')
        }
      }
    });
    Reflect.set(badDateDoc.storage!.archive!, 'archivedAt', 'not-a-date');

    const staleOpDoc = makeDoc({
      sandboxId: 'app-stale-op',
      status: SandboxInstanceStatusEnum.stopping,
      operation: {
        id: 'op-1',
        type: 'stop',
        phase: 'claimed',
        previousStatus: 'running',
        startedAt: new Date('2026-11-30T01:50:00.000Z'),
        heartbeatAt: new Date('2026-11-30T01:55:00.000Z'),
        error: 'Failed key super-secret-api-key x-fastgpt-agent-token: top-secret'
      }
    });
    Reflect.set(staleOpDoc, 'limit', { cpuCount: null, memoryMiB: null });

    mocks.findSandboxOpsInstancesPage.mockResolvedValueOnce({
      total: 3,
      list: [oldImgDoc, badDateDoc, staleOpDoc]
    });

    const res = await listAgentSandboxOpsInstancesData({ offset: 0, pageSize: 20, now });
    expect(res.list[0]).toMatchObject({
      isOutdatedImage: true,
      limit: { memoryMiB: 2048 },
      archive: { sizeBytes: 0 }
    });
    expect(res.list[1].archive).toBeUndefined();
    expect(res.list[2]).toMatchObject({
      isOutdatedImage: false,
      operation: { isStale: true }
    });
    expect(res.list[2].limit).toBeUndefined();
    expect(res.list[2].operation?.error).not.toContain('super-secret-api-key');
    expect(res.list[2].operation?.error).not.toContain('top-secret');
    expect(() =>
      GetAgentSandboxOpsListResponseSchema.parse({
        total: res.total,
        list: res.list.map((item) => ({
          ...item,
          sourceName: null,
          sourceDeleted: false,
          teamName: null,
          userName: null
        }))
      })
    ).not.toThrow();
  });

  it('propagates deadline signals into 4 detail probes, detects drift, skips archived probes, and disconnects clients', async () => {
    const runningDoc = makeDoc();
    mocks.findSandboxInstanceBySandboxId.mockResolvedValueOnce(runningDoc);
    const remoteClient = {
      getInfo: vi.fn().mockResolvedValue({
        id: 'sbx-remote-1',
        status: { state: 'Stopped', reason: 'Evicted' },
        createdAt: new Date('2026-11-30T00:00:00.000Z'),
        entrypoint: ['/usr/local/bin/entrypoint.sh']
      })
    };
    const runningClient = {
      id: 'sbx-remote-1',
      getMetrics: vi.fn().mockRejectedValue(new Error('execd super-secret-api-key failed'))
    };
    mocks.createOpenSandboxResourceClient.mockReturnValueOnce(remoteClient);
    mocks.connectToOpenSandbox.mockResolvedValueOnce(runningClient);
    mocks.getSandboxFilesystemUsage.mockResolvedValueOnce({
      totalBytes: 536_870_912,
      availableBytes: 400_000_000,
      usedBytes: 136_870_912
    });
    mocks.checkSessionVolumeExists.mockResolvedValueOnce(true);

    const detail = await getAgentSandboxOpsInstanceDetailData({ sandboxId: runningDoc.sandboxId });
    expect(remoteClient.getInfo).toHaveBeenCalledWith({ signal: expect.any(AbortSignal) });
    expect(runningClient.getMetrics).toHaveBeenCalledWith({ signal: expect.any(AbortSignal) });
    expect(mocks.getSandboxFilesystemUsage).toHaveBeenCalledWith(runningClient, {
      signal: expect.any(AbortSignal)
    });
    expect(mocks.checkSessionVolumeExists).toHaveBeenCalledWith(
      'fastgpt-session-app-0123456789abcdef-0',
      { signal: expect.any(AbortSignal) }
    );
    expect(detail.probes.remote).toMatchObject({ status: 'ok', data: { drifted: true } });
    expect(detail.probes.metrics.status).toBe('error');
    expect(detail.probes.metrics.error).not.toContain('super-secret-api-key');
    expect(detail.probes.diskUsage).toMatchObject({
      status: 'ok',
      data: { usedBytes: 136_870_912 }
    });
    expect(detail.probes.volume).toMatchObject({ status: 'ok', data: { exists: true } });
    expect(mocks.disconnectSandbox).toHaveBeenCalledTimes(2);

    // Archived skips all probes; stopped reports missing volume cleanly.
    mocks.findSandboxInstanceBySandboxId.mockResolvedValueOnce(
      makeDoc({
        status: SandboxInstanceStatusEnum.archived,
        instanceId: undefined,
        storage: {
          archive: {
            objectKey: 'sandbox/archive-v2/app-1/abc.tar.zst',
            generation: 'abc',
            format: 'tar.zst',
            sizeBytes: 2048,
            archivedAt: new Date('2026-11-29T00:00:00.000Z')
          }
        }
      })
    );
    const archivedDetail = await getAgentSandboxOpsInstanceDetailData({
      sandboxId: runningDoc.sandboxId
    });
    expect(Object.values(archivedDetail.probes).every((p) => p.status === 'skipped')).toBe(true);
    expect(archivedDetail.instance.archive?.objectKey).toBe('sandbox/archive-v2/app-1/abc.tar.zst');

    mocks.findSandboxInstanceBySandboxId.mockResolvedValueOnce(
      makeDoc({ status: SandboxInstanceStatusEnum.stopped, instanceId: undefined })
    );
    mocks.createOpenSandboxResourceClient.mockReturnValueOnce({
      getInfo: vi.fn().mockResolvedValue(null)
    });
    mocks.checkSessionVolumeExists.mockResolvedValueOnce(false);
    const stoppedDetail = await getAgentSandboxOpsInstanceDetailData({
      sandboxId: runningDoc.sandboxId
    });
    expect(stoppedDetail.probes.volume).toMatchObject({ status: 'ok', data: { exists: false } });
    expect(stoppedDetail.probes.remote.data?.drifted).toBe(false);
  });

  it('enforces state checks, provider pre-checks (409), authoritative re-reads, and archive run lookup', async () => {
    mocks.findSandboxInstanceBySandboxId.mockResolvedValueOnce(null);
    await expect(
      executeAgentSandboxOpsAction({ sandboxId: 'missing', action: 'stop' })
    ).rejects.toMatchObject({ statusCode: 404 });

    // Running -> stopped completed, busy -> skipped, archived -> 409, error redaction
    mocks.findSandboxInstanceBySandboxId
      .mockResolvedValueOnce(makeDoc({ status: SandboxInstanceStatusEnum.running }))
      .mockResolvedValueOnce(makeDoc({ status: SandboxInstanceStatusEnum.stopped }));
    mocks.stopSandboxResource.mockResolvedValueOnce(undefined);
    await expect(
      executeAgentSandboxOpsAction({ sandboxId: 'app-0123456789abcdef', action: 'stop' })
    ).resolves.toMatchObject({ outcome: 'completed', status: 'stopped' });

    mocks.findSandboxInstanceBySandboxId
      .mockResolvedValueOnce(makeDoc({ status: SandboxInstanceStatusEnum.running }))
      .mockResolvedValueOnce(makeDoc({ status: SandboxInstanceStatusEnum.running }));
    mocks.stopSandboxResource.mockResolvedValueOnce(undefined);
    await expect(
      executeAgentSandboxOpsAction({ sandboxId: 'app-0123456789abcdef', action: 'stop' })
    ).resolves.toMatchObject({ outcome: 'skipped', status: 'running' });

    mocks.findSandboxInstanceBySandboxId.mockResolvedValueOnce(
      makeDoc({ status: SandboxInstanceStatusEnum.running })
    );
    mocks.stopSandboxResource.mockRejectedValueOnce(
      new SandboxLifecycleStateError('stopping', 'conflict super-secret-api-key')
    );
    await expect(
      executeAgentSandboxOpsAction({ sandboxId: 'app-0123456789abcdef', action: 'stop' })
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ApiHttpError &&
        err.statusCode === 409 &&
        !err.message.includes('super-secret-api-key')
    );

    // Unconfigured providers reject stop/delete(warm)/archive with 409, while allowing pure-archived delete and disabled-mode stop.
    mocks.getAgentSandboxOpenSandboxConfig.mockReturnValue(
      makeOpenSandboxConfig({ baseUrl: '', apiKey: '', volumeManagerUrl: '' })
    );
    mocks.findSandboxInstanceBySandboxId.mockResolvedValueOnce(makeDoc());
    await expect(
      executeAgentSandboxOpsAction({ sandboxId: 'app-0123456789abcdef', action: 'stop' })
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      dispatchAgentSandboxOpsArchive({ scope: 'batch', includeRunning: false })
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(mocks.dispatchSandboxArchive).not.toHaveBeenCalled();

    mocks.findSandboxInstanceBySandboxId
      .mockResolvedValueOnce(
        makeDoc({
          status: SandboxInstanceStatusEnum.archived,
          instanceId: undefined,
          storage: undefined
        })
      )
      .mockResolvedValueOnce(null);
    mocks.deleteSandboxResource.mockResolvedValueOnce(undefined);
    await expect(
      executeAgentSandboxOpsAction({ sandboxId: 'app-0123456789abcdef', action: 'delete' })
    ).resolves.toMatchObject({ outcome: 'completed' });

    mocks.isAgentSandboxEnabled.mockReturnValue(false);
    mocks.getAgentSandboxOpenSandboxConfig.mockReturnValue(
      makeOpenSandboxConfig({ volumeManagerUrl: '' })
    );
    mocks.findSandboxInstanceBySandboxId.mockResolvedValueOnce(
      makeDoc({ status: SandboxInstanceStatusEnum.stopped })
    );
    await expect(
      executeAgentSandboxOpsAction({ sandboxId: 'app-0123456789abcdef', action: 'delete' })
    ).rejects.toMatchObject({ statusCode: 409 });

    // Archive eligibility & run lookup
    mocks.getAgentSandboxOpenSandboxConfig.mockReturnValue(makeOpenSandboxConfig());
    mocks.findSandboxInstanceBySandboxId.mockResolvedValueOnce(
      makeDoc({ status: SandboxInstanceStatusEnum.archived })
    );
    await expect(
      dispatchAgentSandboxOpsArchive({ scope: 'instance', sandboxId: 'app-0123456789abcdef' })
    ).rejects.toMatchObject({ statusCode: 409 });

    const run = {
      runId: 'run-ok',
      matchedCount: 1,
      succeeded: 1,
      skipped: 0,
      failed: 0,
      finished: true
    };
    mocks.getArchiveRun.mockResolvedValueOnce(run).mockResolvedValueOnce(null);
    await expect(getAgentSandboxOpsArchiveRun('run-ok')).resolves.toEqual(run);
    await expect(getAgentSandboxOpsArchiveRun('missing')).rejects.toMatchObject({
      statusCode: 404
    });
  });

  it('bounds disk probe auth steps (getEndpoint & readFiles) by deadline, preserves metrics, releases handle, and skips fetch after timeout', async () => {
    const actualIdeAgent = await vi.importActual<
      typeof import('@fastgpt/service/core/ai/sandbox/application/ideAgent')
    >('@fastgpt/service/core/ai/sandbox/application/ideAgent');
    const originalFetch = globalThis.fetch;
    const fetchSpy = vi.fn<typeof fetch>();
    globalThis.fetch = fetchSpy;
    vi.useFakeTimers();

    try {
      for (const hangStep of ['getEndpoint', 'readFiles'] as const) {
        actualIdeAgent.invalidateIdeAgentPasswordCache();
        fetchSpy.mockClear();
        mocks.disconnectSandbox.mockClear();
        mocks.getSandboxFilesystemUsage.mockImplementationOnce(
          actualIdeAgent.getSandboxFilesystemUsage
        );

        const runningDoc = makeDoc({ instanceId: `sbx-hang-${hangStep}` });
        mocks.findSandboxInstanceBySandboxId.mockResolvedValueOnce(runningDoc);
        mocks.createOpenSandboxResourceClient.mockReturnValueOnce({
          getInfo: vi.fn().mockResolvedValue({
            id: runningDoc.instanceId,
            status: { state: 'Running' },
            createdAt: new Date('2026-11-30T00:00:00.000Z'),
            entrypoint: ['/usr/local/bin/entrypoint.sh']
          })
        });
        mocks.checkSessionVolumeExists.mockResolvedValueOnce(true);

        let resolveHungStep!: (value: any) => void;
        const metricsData = {
          cpuCount: 2,
          cpuUsedPercentage: 18.5,
          memTotalMiB: 2048,
          memUsedMiB: 512,
          timestamp: 1700000000
        };
        const runningClient = {
          id: runningDoc.instanceId,
          getMetrics: vi.fn().mockResolvedValue(metricsData),
          getEndpoint:
            hangStep === 'getEndpoint'
              ? vi.fn(
                  () =>
                    new Promise((r) => {
                      resolveHungStep = r;
                    })
                )
              : vi.fn().mockResolvedValue({
                  host: '127.0.0.1',
                  port: 1319,
                  protocol: 'http' as const,
                  url: 'http://127.0.0.1:1319'
                }),
          readFiles:
            hangStep === 'readFiles'
              ? vi.fn(
                  () =>
                    new Promise((r) => {
                      resolveHungStep = r;
                    })
                )
              : vi.fn().mockResolvedValue([
                  {
                    path: '/var/lib/fastgpt-runtime/.fastgpt-ide-agent-password',
                    content: Uint8Array.from(Buffer.from('secret\n')),
                    error: null
                  }
                ])
        };
        mocks.connectToOpenSandbox.mockResolvedValueOnce(runningClient);

        const detailPromise = getAgentSandboxOpsInstanceDetailData({
          sandboxId: runningDoc.sandboxId
        });
        await vi.advanceTimersByTimeAsync(5_000);
        const detail = await detailPromise;

        expect(detail.probes.metrics).toEqual({ status: 'ok', data: metricsData });
        expect(detail.probes.diskUsage.status).toBe('error');
        expect(mocks.disconnectSandbox).toHaveBeenCalledWith(runningClient);
        expect(fetchSpy).not.toHaveBeenCalled();

        resolveHungStep(
          hangStep === 'getEndpoint'
            ? { host: '127.0.0.1', port: 1319, protocol: 'http', url: 'http://127.0.0.1:1319' }
            : [
                {
                  path: '/var/lib/fastgpt-runtime/.fastgpt-ide-agent-password',
                  content: Uint8Array.from(Buffer.from('late\n')),
                  error: null
                }
              ]
        );
        await Promise.resolve();
        expect(fetchSpy).not.toHaveBeenCalled();
      }
    } finally {
      vi.useRealTimers();
      globalThis.fetch = originalFetch;
      actualIdeAgent.invalidateIdeAgentPasswordCache();
    }
  });
});
