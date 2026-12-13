import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDefaultInstanceConfig,
  getTestInstanceConfig
} from '@test/utils/instanceConfigSnapshot';
import { GIB_BYTES, MIB_BYTES } from '@fastgpt/global/core/ai/sandbox/constants';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { SandboxNotFoundError } from '@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/errors';

const mocks = vi.hoisted(() => ({
  fs: vi.fn(),
  resize: vi.fn(),
  inspect: vi.fn(),
  recordPvcResizeFailed: vi.fn()
}));

vi.mock('@fastgpt/service/core/ai/sandbox/application/ideAgent', () => ({
  getSandboxFilesystemUsage: mocks.fs
}));
vi.mock('@fastgpt/service/core/ai/sandbox/observability/events', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@fastgpt/service/core/ai/sandbox/observability/events')
  >()),
  recordSandboxPvcResizeFailed: mocks.recordPvcResizeFailed
}));
vi.mock(
  '@fastgpt/service/core/ai/sandbox/infrastructure/volume/service',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@fastgpt/service/core/ai/sandbox/infrastructure/volume/service')
    >()),
    resizeSessionVolume: mocks.resize,
    inspectSessionVolume: mocks.inspect
  })
);

import {
  computeTargetPvcSizeGi,
  expandSandboxPvcOnDiskFull,
  probeAndExpandSandboxPvc,
  resetSandboxPvcResizeStateForTest,
  runWithSandboxPvcDiskFullRetry,
  shouldSkipSandboxPvcClaim,
  waitForFilesystemExpansion,
  type SandboxDiskProbeClient
} from '@fastgpt/service/core/ai/sandbox/application/pvcResize/service';

const fs = (p: { totalMiB?: number; usedMiB?: number; availableMiB?: number } = {}) => ({
  totalBytes: (p.totalMiB ?? 990) * MIB_BYTES,
  usedBytes: (p.usedMiB ?? 820) * MIB_BYTES,
  availableBytes: (p.availableMiB ?? 120) * MIB_BYTES
});
const patch = (claimName: string, resized: boolean, capacityGi = 1) => ({
  claimName,
  resized,
  capacityBytes: capacityGi * GIB_BYTES
});
const inspectStatus = (claimName: string, pending: boolean, capacityGi = 1) => ({
  claimName,
  capacityBytes: capacityGi * GIB_BYTES,
  fileSystemResizePending: pending
});
const sbx = (
  claim = 'c-0',
  sourceType?: ChatSourceTypeEnum,
  patchMetadata: SandboxDiskProbeClient['patchMetadata'] = vi.fn().mockResolvedValue({})
): SandboxDiskProbeClient => ({
  id: `sbx-${claim}`,
  workspaceClaimName: claim,
  ...(sourceType ? { sourceType } : {}),
  getEndpoint: vi.fn(),
  readFiles: vi.fn(),
  patchMetadata
});
const cfg = () => getTestInstanceConfig().subservice.agentSandbox;
const flush = async <T>(p: Promise<T>): Promise<T> => (await vi.runAllTimersAsync(), p);
const queueFs = (vals: Array<ReturnType<typeof fs> | null>) =>
  vals.forEach((v) => mocks.fs.mockResolvedValueOnce(v));
const expectGi = (claim: string, storageSize: string) =>
  expect(mocks.resize).toHaveBeenLastCalledWith(claim, {
    storageSize,
    signal: expect.any(AbortSignal)
  });

describe('computeTargetPvcSizeGi', () => {
  it('applies 80%/200MiB threshold, +1Gi step, force ENOSPC bypass with incomingBytes, and maxGi cap', () => {
    const cases: Array<{
      totalMiB: number;
      usedMiB: number;
      availableMiB: number;
      maxGi: number;
      incomingMiB?: number;
      force?: boolean;
      want?: number;
    }> = [
      // 未达水位（即使传 incomingMiB 在 !force 下也不触发）
      { totalMiB: 990, usedMiB: 700, availableMiB: 240, maxGi: 10 },
      { totalMiB: 1998, usedMiB: 1650, availableMiB: 300, maxGi: 10 },
      { totalMiB: 990, usedMiB: 300, availableMiB: 640, maxGi: 5, incomingMiB: 1800 },
      // 达到 80% 且可用 < 200MiB：+1Gi 阶梯并封顶 maxGi
      { totalMiB: 990, usedMiB: 820, availableMiB: 120, maxGi: 10, want: 2 },
      { totalMiB: 8990, usedMiB: 8850, availableMiB: 100, maxGi: 10, want: 10 },
      { totalMiB: 2988, usedMiB: 2850, availableMiB: 80, maxGi: 3 },
      // force=true（撞 ENOSPC 兜底）：跳过水位门禁，并按 incomingBytes 一步扩到位且封顶 maxGi
      { totalMiB: 990, usedMiB: 400, availableMiB: 540, maxGi: 5, force: true, want: 2 },
      {
        totalMiB: 990,
        usedMiB: 300,
        availableMiB: 640,
        maxGi: 5,
        incomingMiB: 1800,
        force: true,
        want: 3
      },
      {
        totalMiB: 990,
        usedMiB: 300,
        availableMiB: 640,
        maxGi: 2,
        incomingMiB: 1800,
        force: true,
        want: 2
      },
      { totalMiB: 1998, usedMiB: 400, availableMiB: 1500, maxGi: 2, force: true }
    ];
    for (const { want, incomingMiB, force, maxGi, ...f } of cases) {
      expect(
        computeTargetPvcSizeGi({
          filesystem: fs(f),
          maxStorageSizeGi: maxGi,
          ...(incomingMiB ? { incomingBytes: incomingMiB * MIB_BYTES } : {}),
          ...(force ? { force: true } : {})
        })
      ).toBe(want);
    }
  });
});

describe('pvcResize service', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const c = new AbortController();
      setTimeout(() => c.abort(new DOMException('Timeout', 'TimeoutError')), ms);
      return c.signal;
    });
    resetSandboxPvcResizeStateForTest();
    global.systemInstanceConfig = createDefaultInstanceConfig();
    Object.assign(cfg().opensandbox, { runtime: 'kubernetes', enableDynamicPvcResize: true });
    Object.assign(cfg().common, { storageSizeGi: 5, devStorageSizeGi: 5 });
    mocks.inspect.mockImplementation(async (claimName: string) => inspectStatus(claimName, false));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    resetSandboxPvcResizeStateForTest();
    global.systemInstanceConfig = createDefaultInstanceConfig();
  });

  it('triggers Pod nudge only after FileSystemResizePending, retries up to 3x, and never blocks on hung patchMetadata', async () => {
    const wait = (
      claim: string,
      patchMetadata: SandboxDiskProbeClient['patchMetadata'],
      extra: Partial<Parameters<typeof waitForFilesystemExpansion>[0]> = {}
    ) =>
      waitForFilesystemExpansion({
        sandbox: sbx(claim, undefined, patchMetadata),
        claimName: claim,
        targetGi: 2,
        beforeTotalBytes: 990 * MIB_BYTES,
        waitTimeoutMs: 10_000,
        ...extra
      });

    // 1. 仅在观测到 FileSystemResizePending=true 后发 1 次合法标签 nudge
    const patchMetadata = vi.fn().mockResolvedValue({});
    queueFs([fs(), fs(), fs({ totalMiB: 1998, availableMiB: 1120 })]);
    mocks.inspect
      .mockResolvedValueOnce(inspectStatus('c-nudge', false))
      .mockResolvedValueOnce(inspectStatus('c-nudge', true));
    const waitOk = await flush(wait('c-nudge', patchMetadata));
    expect(waitOk.totalBytes).toBe(1998 * MIB_BYTES);
    expect(patchMetadata).toHaveBeenCalledTimes(1);
    const labelVal = patchMetadata.mock.calls[0][0]['fastgpt.io/pvc-resize-nudge'];
    expect(labelVal).toMatch(/^2gi-\d+-[a-f0-9]{4}$/);
    expect(labelVal.length).toBeLessThanOrEqual(63);

    // 2. 持续 pending 最多补推 3 次不同标签值并遵守 postNudgeTimeoutMs
    const retryPatch = vi.fn().mockResolvedValue({});
    mocks.fs.mockResolvedValue(fs());
    mocks.inspect.mockResolvedValue(inspectStatus('c-retry', true));
    const retryRes = await flush(
      wait('c-retry', retryPatch, { waitTimeoutMs: 12_000, postNudgeTimeoutMs: 10_000 })
    );
    expect(retryRes).toEqual({
      sawFileSystemResizePending: true,
      sawCapacityReached: false,
      nudgeSucceeded: true
    });
    expect(retryPatch).toHaveBeenCalledTimes(3);
    expect(
      new Set(retryPatch.mock.calls.map((c) => c[0]['fastgpt.io/pvc-resize-nudge'])).size
    ).toBe(3);

    // 3. 卡死的 patchMetadata 不阻塞 statvfs 完成，也不阻塞调用方 AbortSignal
    const hungPatch = vi.fn(() => new Promise<never>(() => {}));
    queueFs([fs(), fs(), fs({ totalMiB: 1998, availableMiB: 1120 })]);
    expect((await flush(wait('c-hung', hungPatch))).totalBytes).toBe(1998 * MIB_BYTES);
    expect(hungPatch).toHaveBeenCalledTimes(1);

    const ac = new AbortController();
    mocks.fs.mockResolvedValue(fs());
    const abortPromise = wait('c-hung-abort', hungPatch, { signal: ac.signal });
    const abortAssertion = expect(abortPromise).rejects.toThrow('stop now');
    await vi.advanceTimersByTimeAsync(400);
    ac.abort(new Error('stop now'));
    await abortAssertion;
  });

  it('expands on ENOSPC/worker, handles >=40GiB ext4 gap, and honors claimSkipCache cooldown & maxGi unlock', async () => {
    const sandbox = sbx('c-skill', ChatSourceTypeEnum.skillEdit);
    Object.assign(cfg().common, { storageSizeGi: 5, devStorageSizeGi: 4 });

    // 1. 幂等 strategy='max' 直拉上限并重试 1 次（校验 assertValid 与 beforeRetry）
    queueFs([
      fs({ usedMiB: 940, availableMiB: 0 }),
      fs({ totalMiB: 3996, usedMiB: 940, availableMiB: 3000 })
    ]);
    mocks.resize.mockResolvedValueOnce(patch('c-skill', true));
    const [assertValid, beforeRetry] = [vi.fn(), vi.fn(async () => undefined)];
    const run = vi
      .fn()
      .mockRejectedValueOnce(new Error('No space left on device (os error 28)'))
      .mockResolvedValueOnce('ok');
    await expect(
      flush(
        runWithSandboxPvcDiskFullRetry({ sandbox, strategy: 'max', assertValid, beforeRetry, run })
      )
    ).resolves.toBe('ok');
    expectGi('c-skill', '4Gi');
    expect(assertValid).toHaveBeenCalledTimes(2);
    expect(beforeRetry).toHaveBeenCalledTimes(1);

    // 2. 幂等 strategy='auto' + isResultDiskFull 跳过水位按 +1Gi 重试 1 次
    queueFs([
      fs({ usedMiB: 400, availableMiB: 540 }),
      fs({ totalMiB: 1998, usedMiB: 400, availableMiB: 1500 })
    ]);
    mocks.resize.mockResolvedValueOnce(patch('c-zip', true));
    const unzipRun = vi
      .fn<() => Promise<{ exitCode: number }>>()
      .mockResolvedValueOnce({ exitCode: 50 })
      .mockResolvedValueOnce({ exitCode: 0 });
    await expect(
      flush(
        runWithSandboxPvcDiskFullRetry({
          sandbox: sbx('c-zip'),
          isResultDiskFull: (r) => r.exitCode === 50,
          run: unzipRun
        })
      )
    ).resolves.toEqual({ exitCode: 0 });
    expectGi('c-zip', '2Gi');
    expect(unzipRun).toHaveBeenCalledTimes(2);

    // 3. 后台 worker 达水位扩 +1Gi；>=40GiB ext4 缺口导致首轮 resized=false 时补扩 +1Gi
    cfg().common.storageSizeGi = 50;
    queueFs([
      fs({ totalMiB: 39_900, usedMiB: 39_800, availableMiB: 50 }),
      fs({ totalMiB: 39_900, usedMiB: 39_800, availableMiB: 50 }),
      fs({ totalMiB: 40_950, usedMiB: 39_800, availableMiB: 1_100 })
    ]);
    mocks.resize
      .mockResolvedValueOnce(patch('c-40g', false, 40))
      .mockResolvedValueOnce(patch('c-40g', true, 41));
    expect(
      await flush(
        probeAndExpandSandboxPvc({
          sandbox: sbx('c-40g'),
          claimName: 'c-40g',
          context: 'worker'
        })
      )
    ).toBe(true);
    expectGi('c-40g', '41Gi');

    // 4. 满容进入 10min claimSkipCache（0-RPC 短路），上调 maxGi 立即解锁；旧镜像 404 同样短路
    mocks.resize.mockClear();
    const maxSbx = sbx('c-maxed');
    cfg().common.storageSizeGi = 2;
    mocks.fs.mockResolvedValueOnce(fs({ totalMiB: 1998, usedMiB: 1950, availableMiB: 0 }));
    expect(await expandSandboxPvcOnDiskFull({ sandbox: maxSbx })).toBe(false);
    expect(mocks.resize).not.toHaveBeenCalled();
    expect(shouldSkipSandboxPvcClaim('c-maxed')).toBe(true);
    const callsAtMax = mocks.fs.mock.calls.length;
    expect(await expandSandboxPvcOnDiskFull({ sandbox: maxSbx })).toBe(false);
    expect(mocks.fs).toHaveBeenCalledTimes(callsAtMax);

    cfg().common.storageSizeGi = 5;
    expect(shouldSkipSandboxPvcClaim('c-maxed')).toBe(false);
    queueFs([
      fs({ totalMiB: 1998, usedMiB: 1950, availableMiB: 0 }),
      fs({ totalMiB: 2988, usedMiB: 1950, availableMiB: 1000 })
    ]);
    mocks.resize.mockResolvedValueOnce(patch('c-maxed', true));
    expect(await flush(expandSandboxPvcOnDiskFull({ sandbox: maxSbx }))).toBe(true);
    expectGi('c-maxed', '3Gi');

    const legacySbx = sbx('c-legacy');
    mocks.fs.mockResolvedValueOnce(null);
    expect(await expandSandboxPvcOnDiskFull({ sandbox: legacySbx })).toBe(false);
    const callsAt404 = mocks.fs.mock.calls.length;
    expect(shouldSkipSandboxPvcClaim('c-legacy')).toBe(true);
    expect(await expandSandboxPvcOnDiskFull({ sandbox: legacySbx })).toBe(false);
    expect(mocks.fs).toHaveBeenCalledTimes(callsAt404);

    // 5. worker 瞬时探盘错误抛出交回 BullMQ 重试且不误记 pvc_resize 失败；确认失效返回 false；enospc 同步兜底保持 fail-open 且不误记 pvc_resize 失败
    const errSbx = sbx('c-err');
    mocks.recordPvcResizeFailed.mockClear();
    mocks.fs.mockRejectedValueOnce(new Error('probe timeout'));
    await expect(
      probeAndExpandSandboxPvc({
        sandbox: errSbx,
        claimName: 'c-err',
        context: 'worker',
        isFinalAttempt: true
      })
    ).rejects.toThrow('probe timeout');
    expect(mocks.recordPvcResizeFailed).not.toHaveBeenCalled();

    mocks.fs.mockRejectedValueOnce(new SandboxNotFoundError('gone'));
    expect(
      await probeAndExpandSandboxPvc({ sandbox: errSbx, claimName: 'c-err', context: 'worker' })
    ).toBe(false);
    expect(mocks.recordPvcResizeFailed).not.toHaveBeenCalled();

    mocks.fs.mockRejectedValueOnce(new Error('probe timeout'));
    expect(await expandSandboxPvcOnDiskFull({ sandbox: errSbx })).toBe(false);
    expect(mocks.recordPvcResizeFailed).not.toHaveBeenCalled();
  });

  it('records worker PVC resize failure only on final attempt and suppresses pre-resize probe errors', async () => {
    const claimName = 'fastgpt-session-app-worker-retry-0';
    const workerSandbox: SandboxDiskProbeClient = {
      ...sbx(claimName),
      sandboxId: 'app-worker-retry'
    };

    // 非最终尝试的 resize 失败：抛出给 BullMQ 重试，不记录失败事件避免刷屏
    mocks.fs.mockResolvedValueOnce(fs({ usedMiB: 900, availableMiB: 40 }));
    mocks.resize.mockRejectedValueOnce(new Error('volume-manager resize error: 503 busy'));
    await expect(
      probeAndExpandSandboxPvc({
        sandbox: workerSandbox,
        claimName,
        context: 'worker',
        isFinalAttempt: false
      })
    ).rejects.toThrow('volume-manager resize error: 503 busy');
    expect(mocks.recordPvcResizeFailed).not.toHaveBeenCalled();

    // 最终尝试的 resize 失败：记录 pvc_resize 失败事件并继续抛出
    mocks.fs.mockResolvedValueOnce(fs({ usedMiB: 900, availableMiB: 40 }));
    mocks.resize.mockRejectedValueOnce(new Error('volume-manager resize error: 503 busy'));
    await expect(
      probeAndExpandSandboxPvc({
        sandbox: workerSandbox,
        claimName,
        context: 'worker',
        isFinalAttempt: true
      })
    ).rejects.toThrow('volume-manager resize error: 503 busy');
    expect(mocks.recordPvcResizeFailed).toHaveBeenCalledTimes(1);
    expect(mocks.recordPvcResizeFailed).toHaveBeenCalledWith(
      expect.objectContaining({
        sandboxId: 'app-worker-retry',
        instanceId: `sbx-${claimName}`,
        claimName
      })
    );
  });

  it('resolves logical sandboxId from claimName fallback and records PVC resize failure on timeout and error', async () => {
    const claimName = 'fastgpt-session-app-logical123-0';
    const sandboxWithoutLogicalId = sbx(claimName);
    mocks.fs.mockResolvedValueOnce(fs({ usedMiB: 900, availableMiB: 40 }));
    mocks.resize.mockRejectedValueOnce(new Error('volume-manager resize error: 503 busy'));

    expect(
      await probeAndExpandSandboxPvc({
        sandbox: sandboxWithoutLogicalId,
        claimName,
        context: 'enospc',
        mode: 'auto'
      })
    ).toBe(false);
    expect(mocks.recordPvcResizeFailed).toHaveBeenCalledWith(
      expect.objectContaining({
        sandboxId: 'app-logical123',
        instanceId: `sbx-${claimName}`,
        claimName
      })
    );

    mocks.recordPvcResizeFailed.mockClear();
    const explicitSandbox: SandboxDiskProbeClient = {
      ...sbx('custom-claim'),
      sandboxId: 'explicit-logical-sbx'
    };
    mocks.fs.mockResolvedValue(fs({ usedMiB: 900, availableMiB: 40 }));
    mocks.resize.mockResolvedValueOnce(patch('custom-claim', true));
    expect(
      await flush(
        probeAndExpandSandboxPvc({
          sandbox: explicitSandbox,
          claimName: 'custom-claim',
          context: 'enospc',
          mode: 'auto'
        })
      )
    ).toBe(false);
    expect(mocks.recordPvcResizeFailed).toHaveBeenCalledWith(
      expect.objectContaining({
        sandboxId: 'explicit-logical-sbx',
        instanceId: 'sbx-custom-claim',
        claimName: 'custom-claim',
        message: expect.stringContaining('Timed out waiting for PVC expansion')
      })
    );
  });
});
