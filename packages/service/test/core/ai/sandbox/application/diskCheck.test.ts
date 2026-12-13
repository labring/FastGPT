import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  SandboxInstanceDTO,
  SandboxInstanceRepository
} from '@fastgpt/dal/db/repos/sandboxInstance/repo.type';
import {
  createDefaultInstanceConfig,
  getTestInstanceConfig
} from '@test/utils/instanceConfigSnapshot';
import { SandboxInstanceStatusEnum } from '@fastgpt/global/core/ai/sandbox/constants';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { SandboxNotFoundError } from '@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/errors';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';

const sandboxRepoOverrides = vi.hoisted(
  (): Partial<Pick<SandboxInstanceRepository, 'findBySandboxId'>> => ({})
);

const mocks = vi.hoisted(() => ({
  addJob: vi.fn<(data: unknown) => Promise<{ id: string }>>(),
  getWorker: vi.fn(),
  findBySandboxId: vi.fn<SandboxInstanceRepository['findBySandboxId']>(),
  connectToOpenSandbox: vi.fn<() => Promise<{ id: string }>>(),
  disconnectSandbox: vi.fn<() => Promise<void>>(),
  syncDockerSandboxDiskQuota: vi.fn<() => Promise<void>>(),
  probeAndExpandSandboxPvc: vi.fn<() => Promise<boolean>>(),
  shouldSkipSandboxPvcClaim: vi.fn<(claim: string) => boolean>()
}));

vi.mock('@fastgpt/dal/redis/bullmq/services/sandboxDiskCheck', () => ({
  sandboxDiskCheckMQService: { addJob: mocks.addJob, getWorker: mocks.getWorker }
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
vi.mock('@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/opensandbox', () => ({
  connectToOpenSandbox: mocks.connectToOpenSandbox,
  disconnectSandbox: mocks.disconnectSandbox
}));
vi.mock('@fastgpt/service/core/ai/sandbox/application/quota', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/ai/sandbox/application/quota')>()),
  syncDockerSandboxDiskQuota: mocks.syncDockerSandboxDiskQuota
}));
vi.mock('@fastgpt/service/core/ai/sandbox/application/pvcResize/service', () => ({
  probeAndExpandSandboxPvc: mocks.probeAndExpandSandboxPvc,
  shouldSkipSandboxPvcClaim: mocks.shouldSkipSandboxPvcClaim
}));

import {
  enqueueSandboxDiskCheck,
  initSandboxDiskCheckWorker,
  processSandboxDiskCheckJob
} from '@fastgpt/service/core/ai/sandbox/application/diskCheck';

const cfg = () => getTestInstanceConfig().subservice.agentSandbox.opensandbox;
const makeDoc = (overrides: Partial<SandboxInstanceDTO> = {}): SandboxInstanceDTO => ({
  _id: '68ad85a7463006c963799a01',
  provider: 'opensandbox',
  sandboxId: 'sbx-1',
  status: SandboxInstanceStatusEnum.running,
  instanceId: 'inst-1',
  sourceType: ChatSourceTypeEnum.app,
  sourceId: 'app-1',
  userId: 'user-1',
  lastActiveAt: new Date('2026-01-01T00:00:00.000Z'),
  storage: { volumes: [{ name: 'workspace', claimName: 'claim-1', mountPath: '/home/sandbox' }] },
  ...overrides
});

describe('sandbox unified async diskCheck', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    resetDalRepoOverrides(sandboxRepoOverrides);
    sandboxRepoOverrides.findBySandboxId = mocks.findBySandboxId;
    global.systemInstanceConfig = createDefaultInstanceConfig();
    mocks.addJob.mockResolvedValue({ id: 'job-1' });
    mocks.disconnectSandbox.mockResolvedValue(undefined);
    mocks.shouldSkipSandboxPvcClaim.mockReturnValue(false);
    mocks.syncDockerSandboxDiskQuota.mockResolvedValue(undefined);
    mocks.probeAndExpandSandboxPvc.mockResolvedValue(false);
  });

  afterEach(() => {
    global.systemInstanceConfig = createDefaultInstanceConfig();
  });

  it('enqueues fire-and-forget fail-open while gating on runtime flags, required fields, and K8s skip cache', async () => {
    Object.assign(cfg(), { runtime: 'kubernetes', enableDynamicPvcResize: false });
    enqueueSandboxDiskCheck({ sandboxId: 'sbx-1', workspaceClaimName: 'claim-1' });
    expect(mocks.addJob).not.toHaveBeenCalled();

    cfg().enableDynamicPvcResize = true;
    mocks.shouldSkipSandboxPvcClaim.mockImplementation((claim: string) => claim === 'claim-maxed');
    for (const skipped of [
      { sandboxId: '  ', workspaceClaimName: 'claim-1' },
      { sandboxId: 'sbx-1', workspaceClaimName: '' },
      {
        sandboxId: 'sbx-1',
        workspaceClaimName: 'claim-maxed',
        sourceType: ChatSourceTypeEnum.app
      }
    ]) {
      enqueueSandboxDiskCheck(skipped);
    }
    expect(mocks.addJob).not.toHaveBeenCalled();

    // 正常入队（含 trim）+ 异步拒绝与同步抛出均 fail-open 不外泄
    enqueueSandboxDiskCheck({
      sandboxId: ' sbx-1 ',
      workspaceClaimName: ' claim-1 ',
      sourceType: ChatSourceTypeEnum.app
    });
    expect(mocks.addJob).toHaveBeenLastCalledWith({
      sandboxId: 'sbx-1',
      claimName: 'claim-1',
      sourceType: ChatSourceTypeEnum.app
    });

    Object.assign(cfg(), { runtime: 'docker', enableDynamicPvcResize: false });
    mocks.addJob.mockRejectedValueOnce(new Error('redis down')).mockImplementationOnce(() => {
      throw new Error('queue init failed');
    });
    expect(() =>
      enqueueSandboxDiskCheck({ sandboxId: 'sbx-2', workspaceClaimName: 'claim-maxed' })
    ).not.toThrow();
    expect(() =>
      enqueueSandboxDiskCheck({ sandboxId: 'sbx-3', workspaceClaimName: 'claim-3' })
    ).not.toThrow();
    await Promise.resolve();
    expect(mocks.addJob).toHaveBeenCalledTimes(3);
  });

  it('processes only running idle matching-claim sandboxes, dispatches Docker/K8s, skips unavailable, and rethrows transient failures', async () => {
    Object.assign(cfg(), { runtime: 'docker', enableDynamicPvcResize: false });
    for (const skipped of [
      null,
      makeDoc({ status: SandboxInstanceStatusEnum.stopped }),
      makeDoc({ status: SandboxInstanceStatusEnum.archived }),
      makeDoc({
        operation: {
          id: 'op-1',
          type: 'stop',
          phase: 'claimed',
          startedAt: new Date('2026-01-01T00:00:00.000Z'),
          heartbeatAt: new Date('2026-01-01T00:00:00.000Z')
        }
      }),
      makeDoc({
        storage: {
          volumes: [{ name: 'workspace', claimName: 'claim-new-gen', mountPath: '/home/sandbox' }]
        }
      })
    ]) {
      mocks.findBySandboxId.mockResolvedValueOnce(skipped);
      await processSandboxDiskCheckJob({ sandboxId: 'sbx-1', claimName: 'claim-1' });
    }
    expect(mocks.connectToOpenSandbox).not.toHaveBeenCalled();

    // Docker 分支：verifyHealth:false -> syncDockerSandboxDiskQuota -> disconnect
    const dockerClient = { id: 'inst-1' };
    mocks.findBySandboxId.mockResolvedValueOnce(makeDoc());
    mocks.connectToOpenSandbox.mockResolvedValueOnce(dockerClient);
    await processSandboxDiskCheckJob({ sandboxId: 'sbx-1', claimName: 'claim-1' });
    expect(mocks.connectToOpenSandbox).toHaveBeenLastCalledWith({
      sandboxId: 'sbx-1',
      remoteSandboxId: 'inst-1',
      verifyHealth: false,
      signal: expect.any(AbortSignal)
    });
    expect(mocks.syncDockerSandboxDiskQuota).toHaveBeenCalledWith(dockerClient, {
      claimName: 'claim-1',
      sourceType: ChatSourceTypeEnum.app
    });
    expect(mocks.probeAndExpandSandboxPvc).not.toHaveBeenCalled();
    expect(mocks.disconnectSandbox).toHaveBeenCalledWith(dockerClient);

    // K8s 动态扩容分支：probeAndExpandSandboxPvc(context='worker') -> disconnect
    mocks.disconnectSandbox.mockClear();
    Object.assign(cfg(), { runtime: 'kubernetes', enableDynamicPvcResize: true });
    const k8sClient = { id: 'inst-k8s' };
    mocks.findBySandboxId.mockResolvedValueOnce(makeDoc({ instanceId: 'inst-k8s' }));
    mocks.connectToOpenSandbox.mockResolvedValueOnce(k8sClient);
    await processSandboxDiskCheckJob({ sandboxId: 'sbx-1', claimName: 'claim-1' });
    expect(mocks.probeAndExpandSandboxPvc).toHaveBeenCalledWith({
      sandbox: k8sClient,
      claimName: 'claim-1',
      sourceType: ChatSourceTypeEnum.app,
      context: 'worker'
    });
    expect(mocks.disconnectSandbox).toHaveBeenCalledWith(k8sClient);

    // 容器确认失效跳过不重试；瞬时错误（Docker/K8s）交回 BullMQ 重试且始终断开句柄
    mocks.disconnectSandbox.mockClear();
    Object.assign(cfg(), { runtime: 'docker', enableDynamicPvcResize: false });
    mocks.findBySandboxId.mockResolvedValueOnce(makeDoc());
    mocks.connectToOpenSandbox.mockResolvedValueOnce(dockerClient);
    mocks.syncDockerSandboxDiskQuota.mockRejectedValueOnce(new SandboxNotFoundError('gone'));
    await expect(
      processSandboxDiskCheckJob({ sandboxId: 'sbx-1', claimName: 'claim-1' })
    ).resolves.toBeUndefined();
    expect(mocks.disconnectSandbox).toHaveBeenCalledTimes(1);

    mocks.findBySandboxId.mockResolvedValueOnce(makeDoc());
    mocks.connectToOpenSandbox.mockResolvedValueOnce(dockerClient);
    mocks.syncDockerSandboxDiskQuota.mockRejectedValueOnce(new Error('network blip'));
    await expect(
      processSandboxDiskCheckJob({ sandboxId: 'sbx-1', claimName: 'claim-1' })
    ).rejects.toThrow('network blip');
    expect(mocks.disconnectSandbox).toHaveBeenCalledTimes(2);

    Object.assign(cfg(), { runtime: 'kubernetes', enableDynamicPvcResize: true });
    mocks.findBySandboxId.mockResolvedValueOnce(makeDoc({ instanceId: 'inst-k8s' }));
    mocks.connectToOpenSandbox.mockResolvedValueOnce(k8sClient);
    mocks.probeAndExpandSandboxPvc.mockRejectedValueOnce(new Error('k8s api 503'));
    await expect(
      processSandboxDiskCheckJob({ sandboxId: 'sbx-1', claimName: 'claim-1' })
    ).rejects.toThrow('k8s api 503');
    expect(mocks.disconnectSandbox).toHaveBeenLastCalledWith(k8sClient);
  });

  it('passes isFinalAttempt from BullMQ worker attemptsMade to probeAndExpandSandboxPvc', async () => {
    Object.assign(cfg(), { runtime: 'kubernetes', enableDynamicPvcResize: true });
    const k8sClient = { id: 'inst-k8s' };

    initSandboxDiskCheckWorker();
    expect(mocks.getWorker).toHaveBeenCalledTimes(1);
    const handler = mocks.getWorker.mock.calls[0][0] as (job: {
      data: { sandboxId: string; claimName: string };
      attemptsMade: number;
      opts: { attempts?: number };
    }) => Promise<void>;

    // 第 1 次（attemptsMade=0, attempts=3）→ isFinalAttempt: false
    mocks.findBySandboxId.mockResolvedValueOnce(makeDoc({ instanceId: 'inst-k8s' }));
    mocks.connectToOpenSandbox.mockResolvedValueOnce(k8sClient);
    await handler({
      data: { sandboxId: 'sbx-1', claimName: 'claim-1' },
      attemptsMade: 0,
      opts: { attempts: 3 }
    });
    expect(mocks.probeAndExpandSandboxPvc).toHaveBeenLastCalledWith({
      sandbox: k8sClient,
      claimName: 'claim-1',
      sourceType: ChatSourceTypeEnum.app,
      context: 'worker',
      isFinalAttempt: false
    });

    // 第 3 次（attemptsMade=2, attempts=3）→ isFinalAttempt: true
    mocks.findBySandboxId.mockResolvedValueOnce(makeDoc({ instanceId: 'inst-k8s' }));
    mocks.connectToOpenSandbox.mockResolvedValueOnce(k8sClient);
    await handler({
      data: { sandboxId: 'sbx-1', claimName: 'claim-1' },
      attemptsMade: 2,
      opts: { attempts: 3 }
    });
    expect(mocks.probeAndExpandSandboxPvc).toHaveBeenLastCalledWith({
      sandbox: k8sClient,
      claimName: 'claim-1',
      sourceType: ChatSourceTypeEnum.app,
      context: 'worker',
      isFinalAttempt: true
    });
  });
});
