import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDefaultInstanceConfig,
  getTestInstanceConfig
} from '@test/utils/instanceConfigSnapshot';
import { GIB_BYTES, MIB_BYTES } from '@fastgpt/global/core/ai/sandbox/constants';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { SandboxNotFoundError } from '@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/errors';

const mocks = vi.hoisted(() => ({ fs: vi.fn(), resize: vi.fn(), inspect: vi.fn() }));
vi.mock('@fastgpt/service/core/ai/sandbox/application/ideAgent', () => ({
  getSandboxFilesystemUsage: mocks.fs
}));
vi.mock('@fastgpt/service/core/ai/sandbox/infrastructure/volume/service', () => ({
  resizeSessionVolume: mocks.resize,
  inspectSessionVolume: mocks.inspect
}));

import {
  computeTargetPvcSizeGi,
  ensureSandboxPvcCapacity as ensureCap,
  resetSandboxPvcResizeStateForTest,
  runWithSandboxPvcMaxCapacityRetry as retryMax,
  waitForFilesystemExpansion,
  type SandboxDiskProbeClient
} from '@fastgpt/service/core/ai/sandbox/application/pvcResize/service';

const fs = (p: { totalMiB?: number; usedMiB?: number; availableMiB?: number } = {}) => ({
  totalBytes: (p.totalMiB ?? 990) * MIB_BYTES,
  usedBytes: (p.usedMiB ?? 820) * MIB_BYTES,
  availableBytes: (p.availableMiB ?? 120) * MIB_BYTES
});
const patch = (p: { claimName: string; resized: boolean; capacityGi?: number }) => ({
  claimName: p.claimName,
  resized: p.resized,
  capacityBytes: (p.capacityGi ?? 1) * GIB_BYTES
});
const inspectStatus = (p: {
  claimName?: string;
  capacityGi?: number;
  fileSystemResizePending?: boolean;
}) => ({
  claimName: p.claimName ?? 'c-0',
  ...(p.capacityGi !== undefined ? { capacityBytes: p.capacityGi * GIB_BYTES } : {}),
  ...(p.fileSystemResizePending !== undefined
    ? { fileSystemResizePending: p.fileSystemResizePending }
    : {})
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
  ...(patchMetadata ? { patchMetadata } : {})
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
  it('computes watermark, incomingBytes overhead, CSI round-up, and integer-GiB max short-circuit', () => {
    const calc = (p: {
      totalMiB: number;
      usedMiB: number;
      availableMiB: number;
      maxGi: number;
      incomingMiB?: number;
    }) =>
      computeTargetPvcSizeGi({
        filesystem: fs(p),
        maxStorageSizeGi: p.maxGi,
        ...(p.incomingMiB ? { incomingBytes: p.incomingMiB * MIB_BYTES } : {})
      });
    const cases: Array<Parameters<typeof calc>[0] & { want?: number }> = [
      { totalMiB: 990, usedMiB: 700, availableMiB: 240, maxGi: 5 },
      { totalMiB: 1998, usedMiB: 1650, availableMiB: 300, maxGi: 5 },
      { totalMiB: 990, usedMiB: 820, availableMiB: 120, maxGi: 5, want: 2 },
      // 整 GiB 满容（1Gi / 3Gi ext4 及 CSI 1Gi->2Gi）本地短路
      { totalMiB: 990, usedMiB: 820, availableMiB: 120, maxGi: 1 },
      { totalMiB: 2988, usedMiB: 2850, availableMiB: 80, maxGi: 3 },
      { totalMiB: 1998, usedMiB: 1850, availableMiB: 100, maxGi: 2, incomingMiB: 256 },
      // 大写入含 ~8% ext4 开销（10GiB->12Gi）、上限封顶与 CSI 1998MiB->3Gi
      { totalMiB: 990, usedMiB: 20, availableMiB: 920, maxGi: 20, incomingMiB: 10240, want: 12 },
      { totalMiB: 990, usedMiB: 300, availableMiB: 640, maxGi: 2, incomingMiB: 1500, want: 2 },
      { totalMiB: 1998, usedMiB: 1850, availableMiB: 100, maxGi: 3, want: 3 }
    ];
    for (const { want, ...input } of cases) {
      expect(calc(input)).toBe(want);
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
    mocks.inspect.mockImplementation(async (claimName: string) =>
      inspectStatus({ claimName, capacityGi: 1, fileSystemResizePending: false })
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    resetSandboxPvcResizeStateForTest();
    global.systemInstanceConfig = createDefaultInstanceConfig();
  });

  it('skips when disabled/docker/below watermark and grows 1Gi->3Gi until availableBytes fits', async () => {
    cfg().opensandbox.enableDynamicPvcResize = false;
    await ensureCap({ sandbox: sbx() });
    Object.assign(cfg().opensandbox, { runtime: 'docker', enableDynamicPvcResize: true });
    await ensureCap({ sandbox: sbx() });
    expect(mocks.fs).not.toHaveBeenCalled();

    cfg().opensandbox.runtime = 'kubernetes';
    mocks.fs.mockResolvedValueOnce(fs({ totalMiB: 990, usedMiB: 500, availableMiB: 440 }));
    await ensureCap({ sandbox: sbx('c-fast') });
    expect(mocks.resize).not.toHaveBeenCalled();

    queueFs([
      fs({ totalMiB: 990, usedMiB: 300, availableMiB: 640 }),
      fs({ totalMiB: 1998, usedMiB: 300, availableMiB: 1600 }),
      fs({ totalMiB: 3000, usedMiB: 300, availableMiB: 2600 })
    ]);
    mocks.resize.mockResolvedValueOnce(patch({ claimName: 'c-grow', resized: true }));
    await flush(ensureCap({ sandbox: sbx('c-grow'), incomingBytes: 1800 * MIB_BYTES }));
    expectGi('c-grow', '3Gi');
    expect(mocks.fs).toHaveBeenCalledTimes(4);
  });

  it('handles concurrent-landed, >=40GiB deficit bump, 50Gi maxed cooldown, and 0-RPC integer max', async () => {
    queueFs([fs(), fs({ totalMiB: 1998, usedMiB: 820, availableMiB: 1120 })]);
    mocks.resize.mockResolvedValueOnce(
      patch({ claimName: 'c-conc', resized: false, capacityGi: 2 })
    );
    await ensureCap({ sandbox: sbx('c-conc') });
    expect(mocks.resize).toHaveBeenCalledTimes(1);

    // >=40GiB ext4 未达上限：单步 50Gi->51Gi 与带 1500MiB 写入 100Gi->102Gi
    for (const c of [
      {
        claim: 'c-50g',
        maxGi: 60,
        totalMiB: 50_000,
        usedMiB: 49_850,
        availableMiB: 50,
        capacityGi: 50,
        incomingMiB: 0,
        want: '51Gi'
      },
      {
        claim: 'c-100g',
        maxGi: 120,
        totalMiB: 99_500,
        usedMiB: 99_300,
        availableMiB: 100,
        capacityGi: 100,
        incomingMiB: 1500,
        want: '102Gi'
      }
    ]) {
      cfg().common.storageSizeGi = c.maxGi;
      const before = fs({ totalMiB: c.totalMiB, usedMiB: c.usedMiB, availableMiB: c.availableMiB });
      queueFs([
        before,
        before,
        fs({ totalMiB: c.totalMiB + 2000, usedMiB: c.usedMiB, availableMiB: 2000 })
      ]);
      mocks.resize
        .mockResolvedValueOnce(
          patch({ claimName: c.claim, resized: false, capacityGi: c.capacityGi })
        )
        .mockResolvedValueOnce(
          patch({ claimName: c.claim, resized: true, capacityGi: c.capacityGi })
        );
      await flush(ensureCap({ sandbox: sbx(c.claim), incomingBytes: c.incomingMiB * MIB_BYTES }));
      expectGi(c.claim, c.want);
    }

    // 50Gi 满容 -> blocked 冷却短路；<40Gi 整 GiB 与 CSI 1Gi->2Gi 满容零 K8s RPC 短路
    cfg().common.storageSizeGi = 50;
    const maxed = sbx('c-max50');
    const maxedFs = fs({ totalMiB: 50_000, usedMiB: 49_850, availableMiB: 50 });
    queueFs([maxedFs, maxedFs]);
    mocks.resize.mockResolvedValueOnce(
      patch({ claimName: 'c-max50', resized: false, capacityGi: 50 })
    );
    await ensureCap({ sandbox: maxed });
    const probes = mocks.fs.mock.calls.length;
    await ensureCap({ sandbox: maxed });
    expect(mocks.fs).toHaveBeenCalledTimes(probes);

    mocks.resize.mockClear();
    for (const c of [
      { claim: '1g', maxGi: 1, totalMiB: 990, usedMiB: 820, availableMiB: 120, incomingMiB: 0 },
      { claim: '3g', maxGi: 3, totalMiB: 2988, usedMiB: 2850, availableMiB: 80, incomingMiB: 0 },
      { claim: 'csi', maxGi: 2, totalMiB: 1998, usedMiB: 1850, availableMiB: 100, incomingMiB: 256 }
    ]) {
      cfg().common.storageSizeGi = c.maxGi;
      mocks.fs.mockResolvedValueOnce(fs(c));
      await ensureCap({ sandbox: sbx(c.claim), incomingBytes: c.incomingMiB * MIB_BYTES });
    }
    expect(mocks.resize).not.toHaveBeenCalled();
  });

  it('triggers targeted Pod nudge only after FileSystemResizePending and re-arms across chained resizes', async () => {
    const patchMetadata = vi.fn().mockResolvedValue({});
    const sandbox = sbx('c-nudge', undefined, patchMetadata);
    const smallFs = fs({ totalMiB: 990, usedMiB: 820, availableMiB: 120 });
    const bigFs = fs({ totalMiB: 1998, usedMiB: 820, availableMiB: 1120 });

    queueFs([smallFs, smallFs, smallFs, bigFs]);
    mocks.resize.mockResolvedValueOnce(patch({ claimName: 'c-nudge', resized: true }));
    mocks.inspect
      .mockResolvedValueOnce(
        inspectStatus({ claimName: 'c-nudge', capacityGi: 1, fileSystemResizePending: false })
      )
      .mockResolvedValueOnce(
        inspectStatus({ claimName: 'c-nudge', capacityGi: 1, fileSystemResizePending: true })
      );

    await flush(ensureCap({ sandbox }));
    expect(patchMetadata).toHaveBeenCalledTimes(1);
    const labelVal = patchMetadata.mock.calls[0][0]['fastgpt.io/pvc-resize-nudge'];
    expect(labelVal).toMatch(/^2gi-\d+-[a-f0-9]{4}$/);
    expect(labelVal.length).toBeLessThanOrEqual(63);

    // 链式两阶段扩容（1Gi -> 2Gi -> 5Gi）：阶段一完成 pending 复位，阶段二重新进入 pending 即时补发 nudge
    patchMetadata.mockClear();
    mocks.inspect.mockReset();
    const chainSbx = sbx('c-chain', undefined, patchMetadata);
    const fs1Gi = fs({ totalMiB: 990, usedMiB: 300, availableMiB: 640 });
    const fs2Gi = fs({ totalMiB: 1998, usedMiB: 300, availableMiB: 1600 });
    const fs5Gi = fs({ totalMiB: 5000, usedMiB: 300, availableMiB: 4500 });
    let fsCalls = 0;
    mocks.fs.mockImplementation(async () => {
      fsCalls += 1;
      if (fsCalls <= 2) return fs1Gi;
      if (fsCalls <= 5) return fs2Gi;
      return fs5Gi;
    });
    mocks.resize.mockResolvedValueOnce(patch({ claimName: 'c-chain', resized: true }));
    mocks.inspect
      .mockResolvedValueOnce(
        inspectStatus({ claimName: 'c-chain', capacityGi: 1, fileSystemResizePending: true })
      )
      .mockResolvedValueOnce(
        inspectStatus({ claimName: 'c-chain', capacityGi: 2, fileSystemResizePending: false })
      )
      .mockResolvedValueOnce(
        inspectStatus({ claimName: 'c-chain', capacityGi: 2, fileSystemResizePending: false })
      )
      .mockResolvedValueOnce(
        inspectStatus({ claimName: 'c-chain', capacityGi: 2, fileSystemResizePending: true })
      );

    await flush(ensureCap({ sandbox: chainSbx, incomingBytes: 3800 * MIB_BYTES }));
    expectGi('c-chain', '5Gi');
    expect(patchMetadata).toHaveBeenCalledTimes(2);
    expect(patchMetadata.mock.calls[0][0]['fastgpt.io/pvc-resize-nudge']).not.toBe(
      patchMetadata.mock.calls[1][0]['fastgpt.io/pvc-resize-nudge']
    );
  });

  it('retries targeted nudge up to 3 times at 3s intervals and never blocks on hung patchMetadata', async () => {
    const retryPatch = vi.fn().mockResolvedValue({});
    mocks.fs.mockResolvedValue(fs());
    mocks.inspect.mockResolvedValue(
      inspectStatus({ claimName: 'c-retry-nudge', capacityGi: 1, fileSystemResizePending: true })
    );
    const retryRes = await flush(
      waitForFilesystemExpansion({
        sandbox: sbx('c-retry-nudge', undefined, retryPatch),
        claimName: 'c-retry-nudge',
        targetGi: 2,
        beforeTotalBytes: 990 * MIB_BYTES,
        waitTimeoutMs: 12_000,
        postNudgeTimeoutMs: 10_000
      })
    );
    expect(retryRes.totalBytes).toBeUndefined();
    expect(retryRes.sawFileSystemResizePending).toBe(true);
    expect(retryRes.nudgeSucceeded).toBe(true);
    expect(retryPatch).toHaveBeenCalledTimes(3);
    const uniqueValues = new Set(
      retryPatch.mock.calls.map((c) => c[0]['fastgpt.io/pvc-resize-nudge'])
    );
    expect(uniqueValues.size).toBe(3);

    // 挂起的 patchMetadata 不阻塞 statvfs 轮询、不叠加并发 PATCH，且立即响应调用方 AbortSignal
    const hungPatch = vi.fn(() => new Promise<never>(() => {}));
    const hungSbx = sbx('c-hung', undefined, hungPatch);
    mocks.inspect.mockResolvedValue(
      inspectStatus({ claimName: 'c-hung', capacityGi: 1, fileSystemResizePending: true })
    );
    queueFs([fs(), fs(), fs({ totalMiB: 1998, usedMiB: 820, availableMiB: 1120 })]);
    const hungOk = await flush(
      waitForFilesystemExpansion({
        sandbox: hungSbx,
        claimName: 'c-hung',
        targetGi: 2,
        beforeTotalBytes: 990 * MIB_BYTES,
        waitTimeoutMs: 10_000
      })
    );
    expect(hungOk.totalBytes).toBe(1998 * MIB_BYTES);
    expect(hungPatch).toHaveBeenCalledTimes(1);

    const ac = new AbortController();
    mocks.fs.mockResolvedValue(fs());
    const abortPromise = waitForFilesystemExpansion({
      sandbox: sbx('c-hung-abort', undefined, hungPatch),
      claimName: 'c-hung-abort',
      targetGi: 2,
      beforeTotalBytes: 990 * MIB_BYTES,
      waitTimeoutMs: 10_000,
      signal: ac.signal
    });
    const abortAssertion = expect(abortPromise).rejects.toThrow('stop now');
    await vi.advanceTimersByTimeAsync(400);
    ac.abort(new Error('stop now'));
    await abortAssertion;
  });

  it('keeps short-wait timeouts in 5s pending so large uploads still wait, and blocks 30s only on blocking timeouts', async () => {
    // 1. 非阻塞 3s 超时（controller 未就绪）-> pending 5s：短写跳过、大写入绕过进入 35s 等待、5s 后过期
    const sandbox = sbx('c-pend');
    const tightFs = fs({ totalMiB: 990, usedMiB: 880, availableMiB: 70 });
    mocks.fs.mockResolvedValue(tightFs);
    mocks.resize.mockResolvedValueOnce(patch({ claimName: 'c-pend', resized: true }));
    await flush(ensureCap({ sandbox, incomingBytes: MIB_BYTES }));

    const [probes, patches] = [mocks.fs.mock.calls.length, mocks.resize.mock.calls.length];
    await ensureCap({ sandbox });
    expect(mocks.fs).toHaveBeenCalledTimes(probes);
    await ensureCap({ sandbox, incomingBytes: MIB_BYTES });
    expect(mocks.resize).toHaveBeenCalledTimes(patches);

    let polls = 0;
    mocks.fs.mockImplementation(async () =>
      ++polls >= 45 ? fs({ totalMiB: 1998, usedMiB: 880, availableMiB: 1050 }) : tightFs
    );
    mocks.resize.mockResolvedValueOnce(patch({ claimName: 'c-pend', resized: false }));
    await flush(ensureCap({ sandbox, incomingBytes: 600 * MIB_BYTES }));
    expect(mocks.resize).toHaveBeenCalledTimes(patches + 1);
    expect(polls).toBe(45);

    const pendExpireSbx = sbx('c-pend-5s');
    mocks.fs.mockResolvedValue(tightFs);
    mocks.resize.mockResolvedValueOnce(patch({ claimName: 'c-pend-5s', resized: true }));
    await flush(ensureCap({ sandbox: pendExpireSbx }));
    const probesBeforeExpire = mocks.fs.mock.calls.length;
    await vi.advanceTimersByTimeAsync(2_000);
    await ensureCap({ sandbox: pendExpireSbx });
    expect(mocks.fs).toHaveBeenCalledTimes(probesBeforeExpire);
    await vi.advanceTimersByTimeAsync(3_500);
    mocks.fs.mockResolvedValueOnce(fs({ totalMiB: 1998, usedMiB: 880, availableMiB: 1050 }));
    await ensureCap({ sandbox: pendExpireSbx });
    expect(mocks.fs).toHaveBeenCalledTimes(probesBeforeExpire + 1);

    // 2. nudge 成功但 3s 短等待超时（文件系统第 5s 才扩好）：仍保留 pending(5s)，不阻断紧随的 600MiB 大上传等待扩容
    const slowFsStart = Date.now();
    const slowFsSbx = sbx('c-nudge-pending', undefined, vi.fn().mockResolvedValue({}));
    mocks.fs.mockImplementation(async () =>
      Date.now() - slowFsStart >= 5_000
        ? fs({ totalMiB: 1998, usedMiB: 880, availableMiB: 1050 })
        : tightFs
    );
    mocks.inspect.mockResolvedValue(
      inspectStatus({ claimName: 'c-nudge-pending', capacityGi: 1, fileSystemResizePending: true })
    );
    mocks.resize.mockResolvedValueOnce(patch({ claimName: 'c-nudge-pending', resized: true }));
    await flush(ensureCap({ sandbox: slowFsSbx, incomingBytes: MIB_BYTES }));
    const afterShortWaitProbes = mocks.fs.mock.calls.length;
    const afterShortWaitPatches = mocks.resize.mock.calls.length;
    // 紧随的无体积小写入命中 pending 短路
    await ensureCap({ sandbox: slowFsSbx });
    expect(mocks.fs).toHaveBeenCalledTimes(afterShortWaitProbes);
    // 紧随的 600MiB 大上传穿透 pending 重新探测并等到第 5s 文件系统扩好
    mocks.resize.mockResolvedValueOnce(patch({ claimName: 'c-nudge-pending', resized: false }));
    await flush(ensureCap({ sandbox: slowFsSbx, incomingBytes: 600 * MIB_BYTES }));
    expect(mocks.resize).toHaveBeenCalledTimes(afterShortWaitPatches + 1);
    expect(mocks.fs.mock.calls.length).toBeGreaterThan(afterShortWaitProbes);
    expect(Date.now() - slowFsStart).toBeGreaterThanOrEqual(5_000);

    // 3. PVC PATCH 已被卷服务接受但回包晚于 3s 预算 -> 视为预算耗尽记 pending(5s)，紧随 600MiB 大上传可重探、幂等 PATCH 并等到扩容
    const slowPatchStart = Date.now();
    const slowPatchSbx = sbx('c-slow-patch', undefined, vi.fn().mockResolvedValue({}));
    mocks.fs.mockImplementation(async () =>
      Date.now() - slowPatchStart >= 5_000
        ? fs({ totalMiB: 1998, usedMiB: 880, availableMiB: 1050 })
        : tightFs
    );
    mocks.inspect.mockResolvedValue(
      inspectStatus({ claimName: 'c-slow-patch', capacityGi: 1, fileSystemResizePending: true })
    );
    mocks.resize.mockImplementationOnce(
      (_claim: string, opts?: { signal?: AbortSignal }) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(
            () => resolve(patch({ claimName: 'c-slow-patch', resized: true })),
            4_000
          );
          opts?.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(opts.signal?.reason ?? new DOMException('Timed out', 'TimeoutError'));
            },
            { once: true }
          );
        })
    );
    await flush(ensureCap({ sandbox: slowPatchSbx, incomingBytes: MIB_BYTES }));
    const afterSlowPatchProbes = mocks.fs.mock.calls.length;
    const afterSlowPatchResizes = mocks.resize.mock.calls.length;
    // 紧随的无体积小写入命中 pending 短路
    await ensureCap({ sandbox: slowPatchSbx });
    expect(mocks.fs).toHaveBeenCalledTimes(afterSlowPatchProbes);
    // 紧随的 600MiB 大上传穿透 pending 重探、幂等 PATCH（卷服务已接受故返回 resized: false）并等到第 5s 扩容成功
    mocks.resize.mockResolvedValueOnce(patch({ claimName: 'c-slow-patch', resized: false }));
    await flush(ensureCap({ sandbox: slowPatchSbx, incomingBytes: 600 * MIB_BYTES }));
    expect(mocks.resize).toHaveBeenCalledTimes(afterSlowPatchResizes + 1);
    expect(mocks.fs.mock.calls.length).toBeGreaterThan(afterSlowPatchProbes);
    expect(Date.now() - slowPatchStart).toBeGreaterThanOrEqual(5_000);

    // 4. 阻塞大写入 35s 等待仍超时 -> 写 blocked(30s) 短路后续请求，30s 后恢复探测
    const blockedSbx = sbx('c-blocking-timeout', undefined, vi.fn().mockResolvedValue({}));
    mocks.fs.mockResolvedValue(tightFs);
    mocks.inspect.mockResolvedValue(
      inspectStatus({
        claimName: 'c-blocking-timeout',
        capacityGi: 1,
        fileSystemResizePending: true
      })
    );
    mocks.resize.mockResolvedValueOnce(patch({ claimName: 'c-blocking-timeout', resized: true }));
    await flush(ensureCap({ sandbox: blockedSbx, incomingBytes: 600 * MIB_BYTES }));
    const blockedProbes = mocks.fs.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    await ensureCap({ sandbox: blockedSbx, incomingBytes: 600 * MIB_BYTES });
    expect(mocks.fs).toHaveBeenCalledTimes(blockedProbes);
    await vi.advanceTimersByTimeAsync(21_000);
    mocks.fs.mockResolvedValueOnce(fs({ totalMiB: 1998, usedMiB: 880, availableMiB: 1050 }));
    await ensureCap({ sandbox: blockedSbx });
    expect(mocks.fs).toHaveBeenCalledTimes(blockedProbes + 1);
  });

  it('cools down on 404/PATCH error and propagates recoverable errors & caller abort', async () => {
    const oldSbx = sbx('c-404');
    mocks.fs.mockResolvedValueOnce(null);
    await ensureCap({ sandbox: oldSbx });
    await ensureCap({ sandbox: oldSbx });
    expect(mocks.fs).toHaveBeenCalledTimes(1);

    mocks.fs.mockRejectedValueOnce(new SandboxNotFoundError('gone'));
    await expect(
      ensureCap({ sandbox: sbx('c-dead'), rethrowRecoverable: true })
    ).rejects.toBeInstanceOf(SandboxNotFoundError);

    const failSbx = sbx('c-fail');
    mocks.fs.mockResolvedValueOnce(fs());
    mocks.resize.mockRejectedValueOnce(new Error('503'));
    await ensureCap({ sandbox: failSbx });
    const probes = mocks.fs.mock.calls.length;
    await ensureCap({ sandbox: failSbx });
    expect(mocks.fs).toHaveBeenCalledTimes(probes);

    const abortSbx = sbx('c-abort');
    const ac = new AbortController();
    mocks.fs.mockResolvedValueOnce(fs()).mockImplementationOnce(async () => {
      ac.abort(new Error('cancelled'));
      throw new Error('aborted during poll');
    });
    mocks.resize.mockResolvedValueOnce(patch({ claimName: 'c-abort', resized: true }));
    const check = expect(ensureCap({ sandbox: abortSbx, signal: ac.signal })).rejects.toThrow(
      'aborted during poll'
    );
    await vi.runAllTimersAsync();
    await check;

    mocks.fs.mockResolvedValueOnce(fs({ totalMiB: 990, usedMiB: 500, availableMiB: 440 }));
    await ensureCap({ sandbox: abortSbx });
    expect(mocks.fs).toHaveBeenCalledTimes(probes + 3);
  });

  it('retries ENOSPC once via runWithSandboxPvcMaxCapacityRetry and short-circuits maxed with 0 RPC', async () => {
    const sandbox = sbx('c-skill', ChatSourceTypeEnum.skillEdit);
    Object.assign(cfg().common, { storageSizeGi: 1, devStorageSizeGi: 2 });
    const enospc = () => new Error('No space left on device (os error 28)');
    const full1Gi = fs({ totalMiB: 990, usedMiB: 940, availableMiB: 0 });
    const expanded2Gi = fs({ totalMiB: 1998, usedMiB: 940, availableMiB: 1000 });

    queueFs([full1Gi, expanded2Gi]);
    mocks.resize.mockResolvedValueOnce(patch({ claimName: 'c-skill', resized: true }));
    const [assertValid, beforeRetry] = [vi.fn(), vi.fn(async () => undefined)];
    const run = vi.fn().mockRejectedValueOnce(enospc()).mockResolvedValueOnce('ok');
    await expect(flush(retryMax({ sandbox, assertValid, beforeRetry, run }))).resolves.toBe('ok');
    expectGi('c-skill', '2Gi');
    expect(assertValid).toHaveBeenCalledTimes(2);
    expect(beforeRetry).toHaveBeenCalledTimes(1);

    // 并发扩容恰好落点在 maxGi（resized=false, cap=2Gi，复探已涨）-> expanded 重试成功
    queueFs([full1Gi, expanded2Gi]);
    mocks.resize.mockResolvedValueOnce(
      patch({ claimName: 'c-skill', resized: false, capacityGi: 2 })
    );
    const run2 = vi.fn().mockRejectedValueOnce(enospc()).mockResolvedValueOnce('ok-2');
    await expect(retryMax({ sandbox, run: run2 })).resolves.toBe('ok-2');

    // 缺 claimName 或已达整 GiB 上限（2Gi/CSI 1998MiB、1Gi 990MiB）零 PATCH 透传原 ENOSPC
    mocks.resize.mockClear();
    const failRun = () => vi.fn().mockRejectedValueOnce(enospc());
    const expectFull = (p: Promise<unknown>) =>
      expect(p).rejects.toThrow('No space left on device');
    await expectFull(
      retryMax({ sandbox: { ...sandbox, workspaceClaimName: undefined }, run: failRun() })
    );
    for (const c of [
      { capGi: 2, totalMiB: 1998, usedMiB: 1950, availableMiB: 0 },
      { capGi: 1, totalMiB: 990, usedMiB: 940, availableMiB: 0 }
    ]) {
      cfg().common.devStorageSizeGi = c.capGi;
      mocks.fs.mockResolvedValueOnce(fs(c));
      await expectFull(retryMax({ sandbox, run: failRun() }));
    }
    expect(mocks.resize).not.toHaveBeenCalled();
  });
});
