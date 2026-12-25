import { hashStr } from '../../../common/string/tools';
import { ChatSourceTypeEnum } from '../../chat/constants';

// ---- 沙盒运行期路径与端口约定 ----
export const OPEN_SANDBOX_DEFAULT_HOME_PATH = '/home/sandbox';
export const OPEN_SANDBOX_DEFAULT_ROOT_PATH = '/home/sandbox/workspace';
/** 容器镜像引用格式校验：允许可选 `host[:port]/` 与多段仓库名，拒绝缺少仓库名、空白或残缺 `:tag`/`@digest`。 */
export const SANDBOX_IMAGE_REFERENCE_RE =
  /^(?:[^\s:@/][^\s/@]*\/)?(?:[^\s:@/]+\/)*[^\s:@/]+(?::[^\s:@/]+)?(?:@[^\s:@]+:[^\s:@]+)?$/;
/** 容器临时层内部运行态目录（存放口令、容器级 state.json、apt mirrors 标记与内置 skills，容器销毁即清空）。 */
export const OPEN_SANDBOX_CONTAINER_RUNTIME_DIR = '/var/lib/fastgpt-runtime';
export const SANDBOX_INTERNAL_RUNTIME_DIR_NAME = '.fastgpt';
export const SANDBOX_IDE_AGENT_WS_PORT = 1318;
export const SANDBOX_IDE_AGENT_HTTP_PORT = 1319;

export const MIB_BYTES = 1024 * 1024;
export const GIB_BYTES = 1024 * MIB_BYTES;
/** 将 GiB 配额统一按字节精度四舍五入换算，避免前后端/工具侧出现 MiB 与 byte 舍入偏差。 */
export const storageSizeGiToBytes = (storageSizeGi: number): number =>
  Math.round(storageSizeGi * GIB_BYTES);

// ---- 沙盒状态 ----
export const SANDBOX_PROVIDER = 'opensandbox' as const;

export const SandboxStatusEnum = {
  running: 'running',
  stopped: 'stopped'
} as const;

export const sandboxInstanceStatusList = [
  'provisioning',
  'running',
  'stopping',
  'stopped',
  'archiving',
  'archived',
  'restoring',
  'deleting'
] as const;

export const SandboxInstanceStatusEnum = {
  provisioning: 'provisioning',
  running: 'running',
  stopping: 'stopping',
  stopped: 'stopped',
  archiving: 'archiving',
  archived: 'archived',
  restoring: 'restoring',
  deleting: 'deleting'
} as const satisfies Record<(typeof sandboxInstanceStatusList)[number], string>;

export const sandboxStableStatusList = ['running', 'stopped', 'archived'] as const;

/**
 * 计入沙箱 Quota 的实例状态：占用或正在激活/释放计算容器，不含 stopped/archived/deleting 以及正在冷归档回收的 archiving。
 * 系统总上限与团队配额共用同一个计数池（忽略 provider 与 sourceType）。
 * archiving 与 deleting 同样处于资源下线释放路径，不得被 Quota 阻塞。
 */
export const sandboxActiveStatusList = [
  'provisioning',
  'running',
  'stopping',
  'restoring'
] as const satisfies readonly (typeof sandboxInstanceStatusList)[number][];

export const sandboxTransitionalStatusList = [
  'provisioning',
  'stopping',
  'archiving',
  'restoring',
  'deleting'
] as const satisfies readonly (typeof sandboxInstanceStatusList)[number][];

export const sandboxOperationTypeList = [
  'provision',
  'stop',
  'archive',
  'restore',
  'delete'
] as const;

export const SandboxOperationTypeEnum = {
  provision: 'provision',
  stop: 'stop',
  archive: 'archive',
  restore: 'restore',
  delete: 'delete'
} as const satisfies Record<(typeof sandboxOperationTypeList)[number], string>;

export const expectedOperationByStatus = {
  running: undefined,
  stopped: undefined,
  archived: undefined,
  provisioning: 'provision',
  stopping: 'stop',
  archiving: 'archive',
  restoring: 'restore',
  deleting: 'delete'
} as const satisfies Record<
  (typeof sandboxInstanceStatusList)[number],
  (typeof sandboxOperationTypeList)[number] | undefined
>;

/** 判断实例是否处于计入 Quota 的活跃状态（跨版本未知状态保守返回 false）。 */
export const isSandboxActiveStatus = (status: string) =>
  sandboxActiveStatusList.some((activeStatus) => activeStatus === status);

export const sandboxSourceTypeList = [
  ChatSourceTypeEnum.app,
  ChatSourceTypeEnum.workflowBuilder,
  ChatSourceTypeEnum.skillEdit
] as const;

export type SandboxLifecycleControllabilityIssue =
  | 'status'
  | 'sourceType'
  | 'operationType'
  | 'previousStatus';

/**
 * 校验沙盒实例的关键生命周期枚举是否全部属于当前版本已知集合（保留缺省 `operation` 与缺省 `operation.previousStatus` 的合法语义）：
 * - 返回 `null` 表示所有存在字段均已知，可进入生命周期管控与运维操作；
 * - 否则返回首个未知/非法字段标识，供服务端 fail-closed 抛错与前端隐藏运维操作按钮共享单一事实源。
 */
export const getSandboxLifecycleUncontrollableField = (resource: {
  status: string;
  sourceType: string;
  operation?: {
    type: string;
    previousStatus?: string;
  };
}): SandboxLifecycleControllabilityIssue | null => {
  if (!sandboxInstanceStatusList.some((value) => value === resource.status)) {
    return 'status';
  }
  if (!sandboxSourceTypeList.some((value) => value === resource.sourceType)) {
    return 'sourceType';
  }
  if (
    resource.operation !== undefined &&
    !sandboxOperationTypeList.some((value) => value === resource.operation?.type)
  ) {
    return 'operationType';
  }
  if (
    resource.operation?.previousStatus !== undefined &&
    !sandboxStableStatusList.some((value) => value === resource.operation?.previousStatus)
  ) {
    return 'previousStatus';
  }
  return null;
};

/** 判断沙盒实例是否允许执行暂停、归档、删除或恢复等生命周期管控动作（前后端共用）。 */
export const isSandboxLifecycleControllable = (resource: {
  status: string;
  sourceType: string;
  operation?: {
    type: string;
    previousStatus?: string;
  };
}): boolean => getSandboxLifecycleUncontrollableField(resource) === null;

export const sandboxRemoteStateList = [
  'UnExist',
  'Running',
  'Starting',
  'Stopped',
  'Deleting',
  'Error'
] as const;

export const openSandboxRuntimeList = ['docker', 'kubernetes'] as const;

/** 普通 App Chat 中 Sandbox 不可用的产品态原因。 */
export enum SandboxUnavailableReasonEnum {
  appDisabled = 'appDisabled',
  teamPlanUnavailable = 'teamPlanUnavailable',
  systemDisabled = 'systemDisabled'
}

/** Chat Test 保存本轮实际 Sandbox 开关的 metadata key。 */
export const APP_SANDBOX_ENABLED_CHAT_METADATA_KEY = 'appSandboxEnabled';
/** 单应用 MCP 发布启用 authProxy 代理成员运行时的服务端 metadata 标记（禁止客户端写入）。 */
export const MCP_PUBLISH_AUTH_PROXY_CHAT_METADATA_KEY = 'mcpPublishAuthProxy';

// ---- 沙盒异常事件域枚举（级别、时间范围、保留天数与关键词上限统一复用 common/opsEvent） ----
export const SandboxEventOperationValues = [
  'provision',
  'restore',
  'archive',
  'stop',
  'delete',
  'recover',
  'reconcile',
  'runtime',
  'self_heal',
  'pvc_resize',
  'admission'
] as const;

export const SandboxErrorCategoryValues = [
  'pod_ready_timeout',
  'volume_error',
  'provider_5xx',
  'provider_4xx',
  'provider_transport',
  'container_unavailable',
  'archive_error',
  'quota_exceeded',
  'lease_conflict',
  'disk_full',
  'orphan_reconciled',
  'unknown'
] as const;

// ---- sandboxId 生成 ----
/** 为 v2 Sandbox 生成带 sourceType 前缀的稳定物理资源 ID。 */
export const generateSandboxId = ({
  sourceType,
  sourceId,
  userId
}: {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  userId: string;
}): string => `${sourceType.toLowerCase()}-${hashStr(`${sourceId}-${userId}`).slice(0, 16)}`;

// Prompt
export const SANDBOX_USER_FILES_PATH = 'user_files/';
export const SANDBOX_ENTRYPOINT_MAX_LENGTH = 16 * 1024;
export const SANDBOX_SYSTEM_PROMPT = `<sandbox_capability>
你拥有一个独立的 Linux 沙盒环境（Debian 13 (trixie)），可通过 sandbox 工具操作文件和执行命令。
- 系统预装：bash / python3 / node / bun / git / curl
- 用户对话上传的文件存储在 ${SANDBOX_USER_FILES_PATH} 目录下
- 文件操作优先使用对应的专用工具，具体用途、参数和限制见各工具 description
- 默认将生成文件保存在当前 sandbox 工作目录；若本轮 system-reminder 指定了更具体的产物目录或禁止目录，必须优先遵守
- HTML 等多文件预览产物必须使用相对资源路径（例如 ./assets/app.js），不要使用 /assets/app.js 这类根路径
</sandbox_capability>`;
