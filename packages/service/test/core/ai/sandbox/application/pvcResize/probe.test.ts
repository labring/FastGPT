import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDefaultInstanceConfig,
  getTestInstanceConfig
} from '@test/utils/instanceConfigSnapshot';
import { RedisLeaseUnavailableError } from '@fastgpt/dal/redis/caches';
import { MIB_BYTES } from '@fastgpt/global/core/ai/sandbox/constants';

type LeaseCallback = (lease: { signal: AbortSignal; assertValid: () => void }) => Promise<unknown>;

const mocks = vi.hoisted(() => ({
  withLease: vi.fn(),
  ensureSessionVolume: vi.fn(),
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
vi.mock('@fastgpt/service/core/ai/sandbox/infrastructure/volume/service', () => ({
  buildVolumeConfig: (claimName: string) => ({
    volumes: [{ name: 'workspace', pvc: { claimName }, mountPath: '/home/sandbox' }]
  }),
  ensureSessionVolume: mocks.ensureSessionVolume,
  resizeSessionVolume: mocks.resizeSessionVolume,
  deleteSessionVolume: mocks.deleteSessionVolume
}));
vi.mock('@fastgpt/service/core/ai/sandbox/application/ideAgent', () => ({
  getSandboxFilesystemUsage: mocks.getSandboxFilesystemUsage,
  invalidateIdeAgentPasswordCache: mocks.invalidateIdeAgentPasswordCache
}));

import { testSandboxPvcResize } from '@fastgpt/service/core/ai/sandbox/application/pvcResize/probe';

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
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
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
      delete: vi.fn().mockResolvedValue(undefined)
    };
    mocks.createRuntimeOpenSandboxClient.mockReturnValue(mockClient);
    mocks.disconnectSandbox.mockResolvedValue(undefined);
    mocks.withLease.mockImplementation(async ({ fn }: { fn: LeaseCallback }) =>
      fn({ signal: new AbortController().signal, assertValid: () => undefined })
    );
    mocks.ensureSessionVolume.mockImplementation(async (claimName: string) => claimName);
    mocks.resizeSessionVolume.mockResolvedValue({ claimName: 'probe', resized: true });
    mocks.deleteSessionVolume.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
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

  it('runs 1Gi -> 2Gi probe via OpenSandboxClient and cleans up Pod before PVC', async () => {
    const order: string[] = [];
    mocks.invalidateIdeAgentPasswordCache.mockImplementation(() => order.push('cache'));
    mockClient.delete.mockImplementation(async () => void order.push('pod'));
    mocks.disconnectSandbox.mockImplementation(async () => void order.push('disconnect'));
    mocks.deleteSessionVolume.mockImplementation(async () => void order.push('pvc'));
    mocks.getSandboxFilesystemUsage
      .mockRejectedValueOnce(new Error('connect ECONNREFUSED 127.0.0.1:1319'))
      .mockResolvedValueOnce(fs(990))
      .mockResolvedValueOnce(fs(1998));

    const promise = testSandboxPvcResize();
    await vi.runAllTimersAsync();
    expect(await promise).toEqual({
      supported: true,
      responseTimeMs: expect.any(Number),
      initialBytes: 990 * MIB_BYTES,
      resizedBytes: 1998 * MIB_BYTES
    });
    expect(mocks.ensureSessionVolume).toHaveBeenCalledWith(
      expect.stringMatching(/^fastgpt-session-probe-pvc-[a-f0-9]{12}-0$/),
      expect.objectContaining({ storageSize: '1Gi' })
    );
    expect(mocks.resizeSessionVolume).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ storageSize: '2Gi' })
    );
    expect(order).toEqual(['cache', 'pod', 'disconnect', 'pvc']);
  });

  it('handles concurrent lease, legacy 404 image, oversized initial PVC, timeout, and sanitized errors', async () => {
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

    mocks.getSandboxFilesystemUsage.mockResolvedValue(fs(990));
    const timeoutPromise = testSandboxPvcResize();
    await vi.runAllTimersAsync();
    expect(await timeoutPromise).toMatchObject({
      supported: false,
      initialBytes: 990 * MIB_BYTES,
      error: expect.stringContaining('offline expansion')
    });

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
