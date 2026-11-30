import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDefaultInstanceConfig,
  getTestInstanceConfig
} from '@test/utils/instanceConfigSnapshot';
import { GIB_BYTES, MIB_BYTES } from '@fastgpt/global/core/ai/sandbox/constants';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { SandboxNotFoundError } from '@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/errors';

const mocks = vi.hoisted(() => ({ fs: vi.fn(), resize: vi.fn() }));
vi.mock('@fastgpt/service/core/ai/sandbox/application/ideAgent', () => ({
  getSandboxFilesystemUsage: mocks.fs
}));
vi.mock('@fastgpt/service/core/ai/sandbox/infrastructure/volume/service', () => ({
  resizeSessionVolume: mocks.resize
}));

import {
  computeTargetPvcSizeGi,
  ensureSandboxPvcCapacity as ensureCap,
  resetSandboxPvcResizeStateForTest,
  runWithSandboxPvcMaxCapacityRetry as retryMax,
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

const sbx = (claim = 'c-0', sourceType?: ChatSourceTypeEnum): SandboxDiskProbeClient => ({
  id: 'sbx-1',
  workspaceClaimName: claim,
  ...(sourceType ? { sourceType } : {}),
  getEndpoint: vi.fn(),
  readFiles: vi.fn()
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

  it('distinguishes pending vs blocked cooldown so 600MiB upload waits 90s after 1MiB 10s timeout', async () => {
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
      ++polls >= 60 ? fs({ totalMiB: 1998, usedMiB: 880, availableMiB: 1050 }) : tightFs
    );
    mocks.resize.mockResolvedValueOnce(patch({ claimName: 'c-pend', resized: false }));
    await flush(ensureCap({ sandbox, incomingBytes: 600 * MIB_BYTES }));
    expect(mocks.resize).toHaveBeenCalledTimes(patches + 1);
    expect(polls).toBe(60);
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
