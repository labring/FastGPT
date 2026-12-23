import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDefaultInstanceConfig,
  getTestInstanceConfig
} from '@test/utils/instanceConfigSnapshot';
import { RedisLeaseUnavailableError } from '@fastgpt/dal/redis/caches';
import { GIB_BYTES, MIB_BYTES } from '@fastgpt/global/core/ai/sandbox/constants';

type LeaseCallback = (lease: { signal: AbortSignal; assertValid: () => void }) => Promise<unknown>;

const mocks = vi.hoisted(() => ({
  withLease: vi.fn(),
  ensureSessionVolume: vi.fn(),
  inspectSessionVolume: vi.fn(),
  resizeSessionVolume: vi.fn(),
  deleteSessionVolume: vi.fn(),
  createRuntimeOpenSandboxClient: vi.fn(),
  disconnectSandbox: vi.fn(),
  getSandboxFilesystemUsage: vi.fn(),
  invalidateIdeAgentPasswordCache: vi.fn()
}));

vi.mock('@fastgpt/dal/redis/caches', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/dal/redis/caches')>()),
  LeaseCache: class {
    withLease = mocks.withLease;
  }
}));
vi.mock('@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/opensandbox', () => ({
  createRuntimeOpenSandboxClient: mocks.createRuntimeOpenSandboxClient,
  disconnectSandbox: mocks.disconnectSandbox
}));
vi.mock(
  '@fastgpt/service/core/ai/sandbox/infrastructure/volume/service',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@fastgpt/service/core/ai/sandbox/infrastructure/volume/service')
    >()),
    buildVolumeConfig: (claimName: string) => ({
      volumes: [{ name: 'workspace', pvc: { claimName }, mountPath: '/home/sandbox' }]
    }),
    ensureSessionVolume: mocks.ensureSessionVolume,
    inspectSessionVolume: mocks.inspectSessionVolume,
    resizeSessionVolume: mocks.resizeSessionVolume,
    deleteSessionVolume: mocks.deleteSessionVolume
  })
);
vi.mock('@fastgpt/service/core/ai/sandbox/application/ideAgent', () => ({
  getSandboxFilesystemUsage: mocks.getSandboxFilesystemUsage,
  invalidateIdeAgentPasswordCache: mocks.invalidateIdeAgentPasswordCache
}));

import { testSandboxPvcResize } from '@fastgpt/service/core/ai/sandbox/application/pvcResize/probe';
import { resetSandboxPvcResizeStateForTest } from '@fastgpt/service/core/ai/sandbox/application/pvcResize/service';

const fs = (totalMiB: number) => ({
  totalBytes: totalMiB * MIB_BYTES,
  availableBytes: Math.max(0, (totalMiB - 38) * MIB_BYTES),
  usedBytes: 10 * MIB_BYTES
});

describe('testSandboxPvcResize', () => {
  let mockClient: {
    id: string;
    create: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
    patchMetadata: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const c = new AbortController();
      setTimeout(() => c.abort(new DOMException('Timeout', 'TimeoutError')), ms);
      return c.signal;
    });
    resetSandboxPvcResizeStateForTest();
    global.systemInstanceConfig = createDefaultInstanceConfig();
    const sandboxCfg = getTestInstanceConfig().subservice.agentSandbox;
    sandboxCfg.enabled = true;
    Object.assign(sandboxCfg.opensandbox, {
      runtime: 'kubernetes',
      baseUrl: 'http://opensandbox.local:8080',
      apiKey: 'osb-secret-key-9999',
      image: 'registry.local/fastgpt-agent-sandbox:v0.5.0',
      volumeManagerUrl: 'http://volume-manager.local:3005',
      volumeManagerToken: 'vm-secret-token-8888',
      volumeNamePrefix: 'fastgpt-session'
    });
    mockClient = {
      id: 'remote-probe-1',
      create: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(undefined),
      patchMetadata: vi.fn().mockResolvedValue({})
    };
    mocks.createRuntimeOpenSandboxClient.mockReturnValue(mockClient);
    mocks.disconnectSandbox.mockResolvedValue(undefined);
    mocks.withLease.mockImplementation(async ({ fn }: { fn: LeaseCallback }) =>
      fn({ signal: new AbortController().signal, assertValid: () => undefined })
    );
    mocks.ensureSessionVolume.mockImplementation(async (claimName: string) => claimName);
    mocks.inspectSessionVolume.mockImplementation(async (claimName: string) => ({
      claimName,
      capacityBytes: GIB_BYTES,
      fileSystemResizePending: false
    }));
    mocks.resizeSessionVolume.mockResolvedValue({ claimName: 'probe', resized: true });
    mocks.deleteSessionVolume.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    resetSandboxPvcResizeStateForTest();
    global.systemInstanceConfig = createDefaultInstanceConfig();
  });

  it('rejects incomplete or non-kubernetes saved config before acquiring lease', async () => {
    getTestInstanceConfig().subservice.agentSandbox.opensandbox.runtime = 'docker';
    expect(await testSandboxPvcResize()).toMatchObject({
      supported: false,
      error: expect.stringContaining('Kubernetes runtime')
    });
    expect(mocks.withLease).not.toHaveBeenCalled();
  });

  it('runs 1Gi -> 2Gi probe with condition-guided Pod nudge and cleans up Pod before PVC', async () => {
    const order: string[] = [];
    mocks.invalidateIdeAgentPasswordCache.mockImplementation(() => order.push('cache'));
    mockClient.delete.mockImplementation(async () => void order.push('pod'));
    mocks.disconnectSandbox.mockImplementation(async () => void order.push('disconnect'));
    mocks.deleteSessionVolume.mockImplementation(async () => void order.push('pvc'));
    mocks.getSandboxFilesystemUsage
      .mockRejectedValueOnce(new Error('connect ECONNREFUSED 127.0.0.1:1319'))
      .mockResolvedValueOnce(fs(990))
      .mockResolvedValueOnce(fs(990))
      .mockResolvedValueOnce(fs(1998));
    mocks.inspectSessionVolume.mockResolvedValueOnce({
      claimName: 'probe',
      capacityBytes: GIB_BYTES,
      fileSystemResizePending: true
    });

    const promise = testSandboxPvcResize();
    await vi.runAllTimersAsync();
    expect(await promise).toEqual({
      supported: true,
      responseTimeMs: expect.any(Number),
      initialBytes: 990 * MIB_BYTES,
      resizedBytes: 1998 * MIB_BYTES
    });
    expect(mocks.createRuntimeOpenSandboxClient).toHaveBeenCalledWith(
      expect.objectContaining({
        createConfig: expect.objectContaining({ readyTimeoutSeconds: 60 })
      })
    );
    expect(mocks.ensureSessionVolume).toHaveBeenCalledWith(
      expect.stringMatching(/^fastgpt-session-probe-pvc-[a-f0-9]{12}-0$/),
      expect.objectContaining({ storageSize: '1Gi' })
    );
    expect(mocks.resizeSessionVolume).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ storageSize: '2Gi' })
    );
    expect(mockClient.patchMetadata).toHaveBeenCalledWith({
      'fastgpt.io/pvc-resize-nudge': expect.stringMatching(/^2gi-/)
    });
    expect(order).toEqual(['cache', 'pod', 'disconnect', 'pvc']);
  });

  it('reports all 4 stage-specific resize timeout diagnostics accurately', async () => {
    mocks.getSandboxFilesystemUsage.mockResolvedValue(fs(990));

    // 1. NodeExpansionRequired=false（PVC status.capacity 已达 2Gi，无 FileSystemResizePending，但 statvfs 未增长）
    mocks.inspectSessionVolume.mockResolvedValue({
      claimName: 'probe',
      capacityBytes: 2 * GIB_BYTES,
      fileSystemResizePending: false
    });
    const capReachedPromise = testSandboxPvcResize();
    await vi.runAllTimersAsync();
    const capReachedRes = await capReachedPromise;
    expect(capReachedRes).toMatchObject({
      supported: false,
      initialBytes: 990 * MIB_BYTES,
      error: expect.stringContaining('status.capacity reached 2Gi')
    });
    expect(capReachedRes.error).not.toContain('allowVolumeExpansion');

    // 2. 控制器阶段超时（无 FileSystemResizePending 且未达目标容量）：同时提示 allowVolumeExpansion / external-resizer / offline expansion
    mocks.inspectSessionVolume.mockResolvedValue({
      claimName: 'probe',
      capacityBytes: GIB_BYTES,
      fileSystemResizePending: false
    });
    const ctrlTimeoutPromise = testSandboxPvcResize();
    await vi.runAllTimersAsync();
    const ctrlTimeoutRes = await ctrlTimeoutPromise;
    expect(ctrlTimeoutRes).toMatchObject({
      supported: false,
      initialBytes: 990 * MIB_BYTES
    });
    expect(ctrlTimeoutRes.error).toContain('allowVolumeExpansion: true');
    expect(ctrlTimeoutRes.error).toContain('external-resizer');
    expect(ctrlTimeoutRes.error).toContain('offline expansion');

    // 3. 控制器已成功（FileSystemResizePending=True），但 patchMetadata 失败（脱敏密钥并提示升级 OpenSandbox >= 1.3.0）
    mocks.inspectSessionVolume.mockResolvedValue({
      claimName: 'probe',
      capacityBytes: GIB_BYTES,
      fileSystemResizePending: true
    });
    mockClient.patchMetadata.mockRejectedValue(
      new Error('405 Not Allowed Bearer leak-tok osb-secret-key-9999')
    );
    const nudgeFailPromise = testSandboxPvcResize();
    await vi.runAllTimersAsync();
    const nudgeFailRes = await nudgeFailPromise;
    expect(nudgeFailRes).toMatchObject({
      supported: false,
      initialBytes: 990 * MIB_BYTES
    });
    expect(nudgeFailRes.error).toContain('metadata patch failed');
    expect(nudgeFailRes.error).toContain('OpenSandbox >= 1.3.0');
    expect(nudgeFailRes.error).not.toContain('osb-secret-key-9999');
    expect(nudgeFailRes.error).not.toContain('leak-tok');

    // 4. 控制器已成功且 patchMetadata 返回 200，但 12s 内未扩容（快速失败并提示检查 metadata_sync_pods = true）
    mockClient.patchMetadata.mockResolvedValue({});
    const postNudgeStart = Date.now();
    const postNudgePromise = testSandboxPvcResize();
    await vi.runAllTimersAsync();
    const postNudgeRes = await postNudgePromise;
    expect(postNudgeRes).toMatchObject({
      supported: false,
      initialBytes: 990 * MIB_BYTES
    });
    expect(postNudgeRes.error).toContain('metadata_sync_pods = true');
    expect(postNudgeRes.error).toContain('12s');
    // 确认走 12s post-nudge 快速失败，而非等满 45s
    expect(postNudgeRes.responseTimeMs).toBeLessThan(20_000);
    expect(Date.now() - postNudgeStart).toBeGreaterThanOrEqual(12_000);
  });

  it('handles concurrent lease, legacy 404 image, oversized initial PVC, and sanitized errors', async () => {
    mocks.withLease.mockRejectedValueOnce(new RedisLeaseUnavailableError({ key: 'p', label: 'p' }));
    expect(await testSandboxPvcResize()).toMatchObject({
      supported: false,
      error: expect.stringContaining('already running')
    });

    mocks.getSandboxFilesystemUsage.mockResolvedValueOnce(null);
    mockClient.delete.mockRejectedValueOnce(new Error('delete timed out'));
    expect(await testSandboxPvcResize()).toMatchObject({
      supported: false,
      error: expect.stringContaining('upgrade the agent sandbox image')
    });
    expect(mocks.getSandboxFilesystemUsage).toHaveBeenCalledTimes(1);
    expect(mocks.disconnectSandbox).toHaveBeenCalledWith(mockClient);

    mocks.getSandboxFilesystemUsage.mockResolvedValueOnce(fs(20 * 1024));
    expect(await testSandboxPvcResize()).toMatchObject({
      supported: false,
      initialBytes: 20 * 1024 * MIB_BYTES,
      error: expect.stringContaining('minimum volume size')
    });
    expect(mocks.resizeSessionVolume).not.toHaveBeenCalled();

    mocks.ensureSessionVolume.mockRejectedValueOnce(
      new Error(
        'failed Bearer tok-123 osb-secret-key-9999 vm-secret-token-8888 https://internal.ns-prod.svc:6443'
      )
    );
    const errRes = await testSandboxPvcResize();
    expect(errRes.supported).toBe(false);
    for (const s of [
      'tok-123',
      'osb-secret-key-9999',
      'vm-secret-token-8888',
      'internal.ns-prod.svc'
    ]) {
      expect(errRes.error).not.toContain(s);
    }
    expect(mocks.deleteSessionVolume).toHaveBeenCalled();
  });
});
