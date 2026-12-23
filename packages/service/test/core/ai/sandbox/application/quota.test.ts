import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { SandboxInstanceRepository } from '@fastgpt/dal/db/repos/sandboxInstance/repo.type';
import { asRedisLogicalKey, redisCacheAdapter } from '@fastgpt/dal/redis/adapter';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { SandboxErrEnum } from '@fastgpt/global/common/error/code/sandbox';
import { UserError } from '@fastgpt/global/common/error/utils';
import {
  createDefaultInstanceConfig,
  getTestInstanceConfig
} from '@test/utils/instanceConfigSnapshot';
import {
  getSandboxDiskUsage,
  getSandboxFilesystemUsage,
  invalidateIdeAgentPasswordCache
} from '@fastgpt/service/core/ai/sandbox/application/ideAgent';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';

const sandboxRepoOverrides = vi.hoisted(
  (): Partial<Pick<SandboxInstanceRepository, 'countActive'>> => ({})
);

const mocks = vi.hoisted(() => ({
  countActive: vi.fn<SandboxInstanceRepository['countActive']>(),
  getAgentSandboxCommonConfig: vi.fn<() => { maxEditDebug: number; maxPerTeam: number | null }>()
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
vi.mock('@fastgpt/service/core/ai/sandbox/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/core/ai/sandbox/config')>();
  return {
    ...actual,
    getAgentSandboxCommonConfig: mocks.getAgentSandboxCommonConfig
  };
});

import * as sandboxEventsModule from '@fastgpt/service/core/ai/sandbox/observability/events';
import {
  assertDockerSandboxWorkspaceWritable,
  checkDockerSandboxDiskQuota,
  checkSandboxQuota,
  formatAgentDiskQuotaNotice,
  isDockerSandboxDiskSoftLimitEnabled,
  rethrowSandboxDiskQuotaExceededError,
  syncDockerSandboxDiskQuota,
  type DockerDiskProbeClient
} from '@fastgpt/service/core/ai/sandbox/application/quota';

const identity = {
  sourceType: ChatSourceTypeEnum.app,
  sourceId: 'app-1',
  userId: 'user-1',
  teamId: 'team-1',
  current: null
};

describe('checkSandboxQuota', () => {
  beforeEach(() => {
    resetDalRepoOverrides(sandboxRepoOverrides);
    sandboxRepoOverrides.countActive = mocks.countActive;
    mocks.countActive.mockReset().mockResolvedValue(0);
    mocks.getAgentSandboxCommonConfig.mockReset().mockReturnValue({
      maxEditDebug: 10,
      maxPerTeam: 5
    });
  });

  it('skips quota checks for active instances even when quotas are full', async () => {
    mocks.countActive.mockResolvedValue(100);
    await expect(
      checkSandboxQuota({
        ...identity,
        current: { status: 'running', teamId: identity.teamId } as any
      })
    ).resolves.toBeUndefined();
    expect(mocks.countActive).not.toHaveBeenCalled();
  });

  it('checks system quota then team quota using the prepared team id', async () => {
    await expect(checkSandboxQuota(identity)).resolves.toBeUndefined();
    expect(mocks.countActive.mock.calls).toEqual([[], [{ teamId: 'team-1' }]]);
  });

  it('rejects when system or team limit is reached', async () => {
    mocks.countActive.mockResolvedValueOnce(10);
    await expect(checkSandboxQuota(identity)).rejects.toMatchObject({
      message: SandboxErrEnum.agentSandboxLimitReached
    });
    expect(mocks.countActive).toHaveBeenCalledTimes(1);

    mocks.countActive.mockReset();
    mocks.countActive.mockResolvedValueOnce(1).mockResolvedValueOnce(5);
    await expect(checkSandboxQuota(identity)).rejects.toMatchObject({
      message: SandboxErrEnum.agentSandboxTeamLimitReached
    });
  });

  it('skips team quota query when maxPerTeam is null', async () => {
    mocks.getAgentSandboxCommonConfig.mockReturnValue({
      maxEditDebug: 10,
      maxPerTeam: null
    });
    await checkSandboxQuota(identity);
    expect(mocks.countActive.mock.calls).toEqual([[]]);
  });

  it('applies live snapshot quota changes, including zero and nullable team limits', async () => {
    const actual = await vi.importActual<typeof import('@fastgpt/service/core/ai/sandbox/config')>(
      '@fastgpt/service/core/ai/sandbox/config'
    );
    mocks.getAgentSandboxCommonConfig.mockImplementation(actual.getAgentSandboxCommonConfig);
    const original = global.systemInstanceConfig;
    try {
      global.systemInstanceConfig = createDefaultInstanceConfig();
      const common = getTestInstanceConfig().subservice.agentSandbox.common;
      common.maxEditDebug = 10;
      common.maxPerTeam = 1;
      mocks.countActive.mockResolvedValue(1);
      await expect(checkSandboxQuota(identity)).rejects.toMatchObject({
        message: SandboxErrEnum.agentSandboxTeamLimitReached
      });
      common.maxPerTeam = 2;
      await expect(checkSandboxQuota(identity)).resolves.toBeUndefined();
      common.maxPerTeam = null;
      mocks.countActive.mockClear();
      await expect(checkSandboxQuota(identity)).resolves.toBeUndefined();
      expect(mocks.countActive.mock.calls).toEqual([[]]);
      common.maxEditDebug = 0;
      mocks.countActive.mockResolvedValue(0);
      await expect(checkSandboxQuota(identity)).rejects.toMatchObject({
        message: SandboxErrEnum.agentSandboxLimitReached
      });
    } finally {
      global.systemInstanceConfig = original;
    }
  });
});

describe('docker disk soft-limit quota (background Redis sync + foreground pure read)', () => {
  const originalFetch = globalThis.fetch;
  let fetchMock: MockInstance<typeof fetch>;

  const createMockSandbox = (id = 'sbx-disk-1', claimName = `claim-${id}`) =>
    ({
      id,
      workspaceClaimName: claimName,
      getEndpoint: vi.fn<DockerDiskProbeClient['getEndpoint']>(async () => ({
        url: '127.0.0.1:1319',
        host: '127.0.0.1',
        port: 1319,
        protocol: 'http',
        headers: { 'x-proxy': '1' }
      })),
      readFiles: vi.fn(async () => [
        {
          path: '/var/lib/fastgpt-runtime/.fastgpt-ide-agent-password',
          content: Buffer.from('secret-token-1'),
          error: null
        }
      ])
    }) satisfies DockerDiskProbeClient;

  beforeEach(() => {
    global.systemInstanceConfig = createDefaultInstanceConfig();
    invalidateIdeAgentPasswordCache();
    fetchMock = vi.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    globalThis.fetch = originalFetch;
    invalidateIdeAgentPasswordCache();
    global.systemInstanceConfig = createDefaultInstanceConfig();
  });

  const jsonRes = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

  it('skips K8s, reads Docker quota purely from Redis with 0 WAN RTT, syncs via worker, and fails open on Redis errors', async () => {
    const opensandboxCfg = getTestInstanceConfig().subservice.agentSandbox.opensandbox;
    Object.assign(opensandboxCfg, { runtime: 'kubernetes', enableDynamicPvcResize: true });
    expect(isDockerSandboxDiskSoftLimitEnabled()).toBe(false);
    await expect(
      assertDockerSandboxWorkspaceWritable(createMockSandbox('k8s'))
    ).resolves.toBeUndefined();

    opensandboxCfg.runtime = 'docker';
    getTestInstanceConfig().subservice.agentSandbox.common.storageSizeGi = 1;
    const limitBytes = 1024 * 1024 * 1024;
    const claimName = 'claim-docker-redzone';
    const redKey = asRedisLogicalKey(`agent-sandbox:docker-disk-exceeded:${claimName}`);
    const sandbox = createMockSandbox('sbx-docker-quota', claimName);

    try {
      await redisCacheAdapter.delete(redKey);

      // 1. 绿区：仅读 Redis，0 WAN RTT
      await expect(checkDockerSandboxDiskQuota(sandbox)).resolves.toEqual({
        enabled: true,
        exceeded: false,
        usedBytes: 0,
        limitBytes
      });
      expect(fetchMock).not.toHaveBeenCalled();

      // 2. 后台 Worker 探测超限写入 Redis JSON（60s TTL）-> 前台直接按缓存拦截且 0 WAN RTT（绝不穿透容器）
      const setSpy = vi.spyOn(redisCacheAdapter, 'set');
      const overBytes = limitBytes + 64 * 1024 * 1024;
      fetchMock.mockResolvedValueOnce(jsonRes({ usedBytes: overBytes, limitBytes }));
      await syncDockerSandboxDiskQuota(sandbox);
      expect(fetchMock).toHaveBeenNthCalledWith(
        1,
        'http://127.0.0.1:1319/disk-usage?refresh=1',
        expect.anything()
      );
      expect(setSpy).toHaveBeenCalledWith({
        key: redKey,
        value: JSON.stringify({ usedBytes: overBytes, limitBytes }),
        ttlMs: 60_000
      });
      expect(await redisCacheAdapter.get(redKey)).toBe(
        JSON.stringify({ usedBytes: overBytes, limitBytes })
      );

      await expect(checkDockerSandboxDiskQuota(sandbox)).resolves.toEqual({
        enabled: true,
        exceeded: true,
        usedBytes: overBytes,
        limitBytes
      });
      await expect(assertDockerSandboxWorkspaceWritable(sandbox)).rejects.toThrowError(
        new UserError(SandboxErrEnum.agentSandboxDiskQuotaExceeded)
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // 3. 兼容旧版非 JSON 标记；后台 Worker 同步恢复后删键解锁；Redis 异常 fail-open；Worker 探针异常上抛重试
      await redisCacheAdapter.set({ key: redKey, value: '1', ttlMs: 60_000 });
      await expect(checkDockerSandboxDiskQuota(sandbox)).resolves.toEqual({
        enabled: true,
        exceeded: true,
        usedBytes: limitBytes,
        limitBytes
      });

      fetchMock.mockResolvedValueOnce(jsonRes({ usedBytes: 1024, limitBytes }));
      await syncDockerSandboxDiskQuota(sandbox);
      expect(await redisCacheAdapter.get(redKey)).toBeNull();
      await expect(assertDockerSandboxWorkspaceWritable(sandbox)).resolves.toBeUndefined();
      expect(fetchMock).toHaveBeenCalledTimes(2);

      vi.spyOn(redisCacheAdapter, 'get').mockRejectedValueOnce(new Error('redis timeout'));
      await expect(checkDockerSandboxDiskQuota(sandbox)).resolves.toMatchObject({
        exceeded: false
      });
      fetchMock.mockRejectedValueOnce(new Error('probe timeout'));
      await expect(syncDockerSandboxDiskQuota(sandbox)).rejects.toThrow('probe timeout');

      const notice = formatAgentDiskQuotaNotice({ usedBytes: overBytes, limitBytes }, 'write');
      expect(notice).toContain('RLIMIT_FSIZE=0');
      expect(notice).toContain('Do NOT delete files automatically');
    } finally {
      await redisCacheAdapter.delete(redKey);
    }
  });

  it('uses container effective limitBytes over live instance config when syncing in worker', async () => {
    getTestInstanceConfig().subservice.agentSandbox.opensandbox.runtime = 'docker';
    const gib = 1024 * 1024 * 1024;
    const usedBytes = Math.round(1.2 * gib);
    const claimName = 'claim-docker-reused';
    const key = asRedisLogicalKey(`agent-sandbox:docker-disk-exceeded:${claimName}`);
    const sandbox = createMockSandbox('sbx-docker-reused', claimName);

    try {
      getTestInstanceConfig().subservice.agentSandbox.common.storageSizeGi = 2;
      fetchMock.mockResolvedValueOnce(jsonRes({ usedBytes, limitBytes: gib }));
      await syncDockerSandboxDiskQuota(sandbox);
      expect(await redisCacheAdapter.get(key)).toBe(JSON.stringify({ usedBytes, limitBytes: gib }));

      getTestInstanceConfig().subservice.agentSandbox.common.storageSizeGi = 1;
      fetchMock.mockResolvedValueOnce(jsonRes({ usedBytes, limitBytes: 2 * gib }));
      await syncDockerSandboxDiskQuota(sandbox);
      expect(await redisCacheAdapter.get(key)).toBeNull();

      fetchMock.mockResolvedValueOnce(jsonRes({ usedBytes, limitBytes: null }));
      await syncDockerSandboxDiskQuota(sandbox);
      expect(await redisCacheAdapter.get(key)).toBe(JSON.stringify({ usedBytes, limitBytes: gib }));
    } finally {
      await redisCacheAdapter.delete(key);
    }
  });

  it('refreshes ide-agent password once on 401 and parses GET /filesystem-usage', async () => {
    const sandbox = createMockSandbox('sbx-disk-401');
    const passwordPath = '/var/lib/fastgpt-runtime/.fastgpt-ide-agent-password';
    sandbox.readFiles
      .mockResolvedValueOnce([
        { path: passwordPath, content: Buffer.from('stale-token'), error: null }
      ])
      .mockResolvedValueOnce([
        { path: passwordPath, content: Buffer.from('fresh-token'), error: null }
      ]);
    fetchMock
      .mockResolvedValueOnce(new Response('Unauthorized', { status: 401 }))
      .mockResolvedValueOnce(jsonRes({ usedBytes: 4096, limitBytes: 8192 }));

    await expect(getSandboxDiskUsage({ sandbox, refresh: true })).resolves.toEqual({
      usedBytes: 4096,
      limitBytes: 8192
    });
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'http://127.0.0.1:1319/disk-usage?refresh=1',
      expect.objectContaining({
        headers: expect.objectContaining({ 'x-fastgpt-agent-token': 'fresh-token' })
      })
    );

    const fsSandbox = createMockSandbox('sbx-fs-usage');
    fetchMock
      .mockResolvedValueOnce(
        jsonRes({ totalBytes: 1_000_000_000, availableBytes: 700_000_000, usedBytes: 250_000_000 })
      )
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
      .mockResolvedValueOnce(new Response('statvfs failed', { status: 500 }));
    await expect(getSandboxFilesystemUsage(fsSandbox)).resolves.toEqual({
      totalBytes: 1_000_000_000,
      availableBytes: 700_000_000,
      usedBytes: 250_000_000
    });
    await expect(getSandboxFilesystemUsage(fsSandbox)).resolves.toBeNull();
    await expect(getSandboxFilesystemUsage(fsSandbox)).rejects.toThrow('statvfs failed');
  });
});

describe('rethrowSandboxDiskQuotaExceededError', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('forwards full attribution context to recordSandboxDiskQuotaEvent on disk-full errors and rethrows non-disk errors untouched', () => {
    const recordSpy = vi
      .spyOn(sandboxEventsModule, 'recordSandboxDiskQuotaEvent')
      .mockImplementation(() => undefined);
    const context = {
      sandboxId: 'sbx-enospc-1',
      claimName: 'claim-enospc-1',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1',
      teamId: 'team-1',
      userId: 'user-1'
    };
    const diskFullErr = new Error('write /workspace/out.bin: no space left on device');

    expect(() => rethrowSandboxDiskQuotaExceededError(diskFullErr, context)).toThrowError(
      new UserError(SandboxErrEnum.agentSandboxDiskQuotaExceeded)
    );
    expect(recordSpy).toHaveBeenCalledExactlyOnceWith({
      error: diskFullErr,
      ...context
    });

    recordSpy.mockClear();
    const otherErr = new Error('permission denied');
    expect(() => rethrowSandboxDiskQuotaExceededError(otherErr, context)).toThrow(otherErr);
    expect(recordSpy).not.toHaveBeenCalled();
  });
});
