import { getSystemCpuInfo } from '../common/system/resource';
import { getWorkerResourceLimits } from './utils';

export const tokenWorkerResourceConstants = {
  maxWorkers: 4,
  maxOldGenerationSizeMb: 1024
} as const;

/**
 * Token 计算 worker 数量跟随当前运行环境可用 CPU 数，最多保留 4 个。
 *
 * tokenizer 会在每个 worker 内各自加载一份编码表，worker 过多会放大常驻内存；
 * 这里固定为 min(cpu, 4)，不再暴露配置项，避免部署环境误配过多 worker。
 * 通用资源探测会优先考虑容器 CPU 配额，拿不到时再回退到系统逻辑 CPU 数。
 */
export const getTokenWorkerCount = () => {
  const { availableCpuCount } = getSystemCpuInfo();
  return Math.max(1, Math.min(availableCpuCount, tokenWorkerResourceConstants.maxWorkers));
};

/** 返回 Token 计数 worker 的 Node 原生内存上限（固定封顶 1024 MB，小容器自动退让至一半内存）。 */
export const getTokenWorkerResourceLimits = () =>
  getWorkerResourceLimits({
    maxOldGenerationSizeMbCap: tokenWorkerResourceConstants.maxOldGenerationSizeMb
  });
