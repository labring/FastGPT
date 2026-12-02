import { beforeEach, describe, expect, it, vi } from 'vitest';

const osMock = vi.hoisted(() => ({
  availableParallelism: vi.fn(),
  totalmem: vi.fn()
}));

vi.mock('node:os', () => osMock);

const { getSystemCpuInfo, getSystemMemoryInfo, getSystemResourceInfo } =
  await import('@fastgpt/service/common/system/resource');
const { getReadableSystemResourceInfo } =
  await import('@fastgpt/service/common/system/readableResource');

describe('common/system/resource', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    getSystemCpuInfo.cache.clear?.();
    osMock.availableParallelism.mockReset();
    osMock.totalmem.mockReset();
    osMock.availableParallelism.mockReturnValue(4);
    osMock.totalmem.mockReturnValue(16 * 1024 ** 3);
    vi.spyOn(process, 'constrainedMemory').mockReturnValue(4 * 1024 ** 3);
    vi.spyOn(process, 'availableMemory').mockReturnValue(3 * 1024 ** 3);
  });

  it('返回容器感知的 CPU 与内存快照', () => {
    expect(getSystemResourceInfo()).toEqual({
      cpu: {
        availableCpuCount: 4,
        logicalCpuCount: 4
      },
      memory: {
        totalMemoryBytes: 16 * 1024 ** 3,
        constrainedMemoryBytes: 4 * 1024 ** 3,
        availableMemoryBytes: 3 * 1024 ** 3
      }
    });
  });

  it('返回适合启动日志展示的可读资源快照', () => {
    expect(getReadableSystemResourceInfo()).toEqual({
      cpu: {
        available: 4
      },
      memory: {
        limit: '4 GB',
        available: '3 GB'
      }
    });
  });

  it('CPU 配额无效时回退并至少保留一个', () => {
    osMock.availableParallelism.mockReturnValue(Number.NaN);

    expect(getSystemCpuInfo()).toEqual({
      availableCpuCount: 1,
      logicalCpuCount: 1
    });
  });

  it('缓存 CPU 信息，避免多次重复调用系统 API', () => {
    expect(getSystemCpuInfo()).toEqual({
      availableCpuCount: 4,
      logicalCpuCount: 4
    });
    expect(osMock.availableParallelism).toHaveBeenCalledTimes(1);

    // 再次调用时命中缓存
    expect(getSystemCpuInfo()).toEqual({
      availableCpuCount: 4,
      logicalCpuCount: 4
    });
    expect(osMock.availableParallelism).toHaveBeenCalledTimes(1);
  });

  it('没有容器内存约束时回退总内存，并截断异常可用内存', () => {
    vi.mocked(process.constrainedMemory).mockReturnValue(0);
    vi.mocked(process.availableMemory).mockReturnValue(32 * 1024 ** 3);

    expect(getSystemMemoryInfo()).toEqual({
      totalMemoryBytes: 16 * 1024 ** 3,
      constrainedMemoryBytes: 16 * 1024 ** 3,
      availableMemoryBytes: 16 * 1024 ** 3
    });
  });

  it('无配额 cgroup 返回 UINT64_MAX 等超出物理内存的读数时回退到系统总内存', () => {
    vi.mocked(process.constrainedMemory).mockReturnValue(18_446_744_073_709_552_000);
    vi.mocked(process.availableMemory).mockReturnValue(10 * 1024 ** 3);

    expect(getSystemMemoryInfo()).toEqual({
      totalMemoryBytes: 16 * 1024 ** 3,
      constrainedMemoryBytes: 16 * 1024 ** 3,
      availableMemoryBytes: 10 * 1024 ** 3
    });
  });
});
