/**
 * Sandbox 领域共享配置派生。
 *
 * 这里只派生已在入口校验的系统配置，不依赖 interface、application
 * 或 infrastructure，供各层单向引用。
 *
 * 所有字段以实例配置快照为唯一运行时来源；ENV 只在启动迁移时一次性 seed 进 DB。
 */
import { storageSizeGiToBytes } from '@fastgpt/global/core/ai/sandbox/constants';
import {
  DEFAULT_SANDBOX_LIFECYCLE_CONCURRENCY,
  SANDBOX_LIFECYCLE_CONCURRENCY_MAX,
  SANDBOX_LIFECYCLE_CONCURRENCY_MIN
} from '@fastgpt/global/common/system/config/schemas/subservice';
import { isDevSandboxSourceType } from '@fastgpt/global/common/chat/source';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { getSystemInstanceConfig } from '../../../common/system/systemInstanceConfig/runtime';
import {
  SANDBOX_PERIODIC_BACKUP_MIN_INTERVAL_MINUTES,
  SANDBOX_PVC_RESIZE_INITIAL_GI
} from './constants';

type AgentSandboxInstanceConfig = ReturnType<
  typeof getSystemInstanceConfig
>['subservice']['agentSandbox'];

/** 实例配置中的 Agent Sandbox 域；运行期以该快照为唯一权威。 */
const getInstanceAgentSandboxConfig = (): AgentSandboxInstanceConfig =>
  getSystemInstanceConfig().subservice.agentSandbox;

/** 当前实例配置是否已启用 Agent Sandbox。 */
export const isAgentSandboxEnabled = (): boolean => getInstanceAgentSandboxConfig().enabled;

/** 票据签发、Proxy 反向鉴权和文件预览统一读取同一份实例代理配置。 */
export const getAgentSandboxProxyConfig = () => getInstanceAgentSandboxConfig().proxy;

/** 实例配置的公共资源与生命周期参数。 */
export const getAgentSandboxCommonConfig = () => getInstanceAgentSandboxConfig().common;

/** 获取 Agent Sandbox 后台任务与批量操作并发上限（非法值归一化至合法闭区间）。 */
export const getAgentSandboxLifecycleConcurrency = (): number => {
  const raw = getAgentSandboxCommonConfig().lifecycleConcurrency;
  if (!Number.isFinite(raw)) return DEFAULT_SANDBOX_LIFECYCLE_CONCURRENCY;
  return Math.min(
    SANDBOX_LIFECYCLE_CONCURRENCY_MAX,
    Math.max(SANDBOX_LIFECYCLE_CONCURRENCY_MIN, Math.trunc(raw))
  );
};

/** 运行期定时 S3 备份周期（分钟）：按无操作自动挂起时间的一半计算且最低 30 分钟，随 `suspendMinutes` 热生效。 */
export const getAgentSandboxPeriodicBackupIntervalMinutes = (): number => {
  const raw = getAgentSandboxCommonConfig().suspendMinutes;
  return Number.isFinite(raw)
    ? Math.max(SANDBOX_PERIODIC_BACKUP_MIN_INTERVAL_MINUTES, raw / 2)
    : SANDBOX_PERIODIC_BACKUP_MIN_INTERVAL_MINUTES;
};

/** OpenSandbox 连接配置。 */
export const getAgentSandboxOpenSandboxConfig = () => getInstanceAgentSandboxConfig().opensandbox;

/** 汇总需在运维日志与错误文案中脱敏的沙盒域凭据列表。 */
export const getAgentSandboxSecrets = (): ReadonlyArray<string | undefined> => {
  const opensandbox = getAgentSandboxOpenSandboxConfig();
  const proxy = getAgentSandboxProxyConfig();
  return [opensandbox.apiKey, opensandbox.volumeManagerToken, proxy.secret];
};

/** 安全读取沙盒敏感配置凭据（配置未初始化时降级返回空列表），供错误脱敏与事件模块复用。 */
export const safeGetAgentSandboxSecrets = (): ReadonlyArray<string | undefined> => {
  try {
    return getAgentSandboxSecrets();
  } catch {
    return [];
  }
};

/** 判断当前实例配置是否已启用 Agent Sandbox 且 OpenSandbox 控制面连接信息完整。 */
export const isAgentSandboxOpenSandboxConfigured = (): boolean => {
  if (!isAgentSandboxEnabled()) return false;
  const { baseUrl, apiKey } = getAgentSandboxOpenSandboxConfig();
  return Boolean(baseUrl && apiKey);
};

/**
 * 按沙盒来源类型派生存储容量上限（正整数 GiB，防御性向上取整且最低 `1Gi`）：
 * - `app`（或缺省）：应用对话存储上限 `storageSizeGi`；
 * - `skillEdit` / `workflowBuilder`：开发调试存储上限 `devStorageSizeGi`。
 */
export const getAgentSandboxStorageSizeGi = (sourceType?: ChatSourceTypeEnum): number => {
  const { storageSizeGi, devStorageSizeGi } = getAgentSandboxCommonConfig();
  const raw = isDevSandboxSourceType(sourceType) ? devStorageSizeGi : storageSizeGi;
  return Number.isFinite(raw)
    ? Math.max(SANDBOX_PVC_RESIZE_INITIAL_GI, Math.ceil(raw))
    : SANDBOX_PVC_RESIZE_INITIAL_GI;
};

/** 获取 Agent sandbox 磁盘基准字节数，按来源类型换算对应存储上限（归档、恢复与 Skill 注入均流式传输，容器 `/tmp` 零暂存）。 */
export const getAgentSandboxDiskBytes = (sourceType?: ChatSourceTypeEnum): number =>
  storageSizeGiToBytes(getAgentSandboxStorageSizeGi(sourceType));

/** 获取 Skill 包上传、下载、打包与导出的统一字节上限（跟随开发调试存储上限 `devStorageSizeGi`）。 */
export const getSkillPackageMaxBytes = (): number =>
  getAgentSandboxDiskBytes(ChatSourceTypeEnum.skillEdit);

/** 当前是否已启用 Kubernetes 动态 PVC 在线扩容（仅 kubernetes 运行时生效）。 */
export const isAgentSandboxDynamicPvcResizeEnabled = (): boolean => {
  const opensandbox = getAgentSandboxOpenSandboxConfig();
  return opensandbox.runtime === 'kubernetes' && opensandbox.enableDynamicPvcResize;
};

/** 派生新会话初始化 PVC 容量：开启动态扩容时以 `1Gi` 起步，否则直接分配对应来源上限。 */
export const getInitialSandboxVolumeStorageSize = (sourceType?: ChatSourceTypeEnum): string =>
  isAgentSandboxDynamicPvcResizeEnabled()
    ? `${SANDBOX_PVC_RESIZE_INITIAL_GI}Gi`
    : `${getAgentSandboxStorageSizeGi(sourceType)}Gi`;
