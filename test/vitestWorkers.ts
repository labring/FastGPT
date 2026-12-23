import { availableParallelism } from 'node:os';

type ResolveTestMaxWorkersProps = {
  override?: string;
  isCI: boolean;
  cpuCount: number;
};

/** 将测试环境变量解析为布尔开关（显式 `'0'` / `'false'` 与空值视为关闭）。 */
export const isTruthyEnv = (value?: string): boolean =>
  Boolean(value && !['0', 'false'].includes(value.trim().toLowerCase()));

/** 判断当前测试是否运行在 CI 环境下。 */
export const isTestCiEnv = (env: Record<string, string | undefined> = process.env): boolean =>
  isTruthyEnv(env.CI);

/** 判断当前测试是否启用覆盖率采集（CI 默认开启，本地通过 `FASTGPT_TEST_COVERAGE=1` 显式开启）。 */
export const isTestCoverageEnabled = (
  env: Record<string, string | undefined> = process.env
): boolean => isTestCiEnv(env) || isTruthyEnv(env.FASTGPT_TEST_COVERAGE);

/**
 * 计算单个 Vitest workspace 的 worker 数量。
 *
 * 显式配置优先；默认在 CI 使用 CPU - 1，本地使用 CPU / 2，至少保留一个 worker。
 */
export const resolveTestMaxWorkers = ({
  override,
  isCI,
  cpuCount
}: ResolveTestMaxWorkersProps): number | `${number}%` => {
  if (override?.endsWith('%')) return override as `${number}%`;

  const parsedOverride = Number(override);
  if (override && Number.isFinite(parsedOverride) && parsedOverride > 0) return parsedOverride;

  const normalizedCpuCount = Number.isFinite(cpuCount) && cpuCount > 0 ? Math.floor(cpuCount) : 1;
  return Math.max(1, isCI ? normalizedCpuCount - 1 : Math.floor(normalizedCpuCount / 2));
};

/** 获取当前运行环境下的 Vitest worker 数量。 */
export const getTestMaxWorkers = () =>
  resolveTestMaxWorkers({
    override: process.env.FASTGPT_TEST_MAX_WORKERS,
    isCI: isTestCiEnv(),
    cpuCount: availableParallelism()
  });
