import { getSystemCpuInfo } from '../common/system/resource';
import { observeTokenWorker } from '../common/metrics/tokenWorker';
import { getWorkerController, getWorkerResourceLimits, WorkerNameEnum } from './utils';
import type {
  CountGptMessagesTokensWorkerPayload,
  CountGptMessagesTokensWorkerResult
} from './countGptMessagesTokens/protocol';

export const tokenWorkerResourceConstants = {
  maxWorkers: 4,
  // 计数任务短且词表初始化成本高，仅延长计数线程的复用周期，保留周期回收以释放内存。
  maxTasksPerWorker: 10_000,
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

/** 预热与按需创建必须共享完整配置，WorkerPool 仅在首次建池时绑定观察者和回收策略。 */
export const getTokenCountWorkerController = <T extends number | number[] = number | number[]>() =>
  getWorkerController<CountGptMessagesTokensWorkerPayload, CountGptMessagesTokensWorkerResult<T>>({
    name: WorkerNameEnum.countGptMessagesTokens,
    maxReservedThreads: getTokenWorkerCount(),
    maxTasksPerWorker: tokenWorkerResourceConstants.maxTasksPerWorker,
    resourceLimits: getTokenWorkerResourceLimits,
    getTaskType: ({ source }) => source ?? 'other',
    observe: observeTokenWorker
  });
