import { getSystemInstanceConfig } from '../../common/system/systemInstanceConfig/runtime';

/**
 * 工作流最大运行次数。
 * 实例配置是唯一运行时来源；ENV 只在启动迁移时一次性 seed 进 DB，运行期不再兜底。
 */
export const getWorkflowMaxRunTimes = (): number => {
  const value = getSystemInstanceConfig().performance.workflow.maxRunTimes;
  return value;
};

/** 循环/并行节点单轮最大执行次数，来源 performance.workflow.maxLoopTimes。 */
export const getWorkflowMaxLoopTimes = (): number => {
  const value = getSystemInstanceConfig().performance.workflow.maxLoopTimes;
  return value;
};

/** 并行分支最大并发数，来源 performance.workflow.parallelMaxConcurrency。 */
export const getWorkflowParallelMaxConcurrency = (): number => {
  const value = getSystemInstanceConfig().performance.workflow.parallelMaxConcurrency;
  return value;
};
