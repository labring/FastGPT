import {
  MAX_OPS_EVENT_KEYWORD_LENGTH,
  OPS_EVENT_RETENTION_DAYS,
  OPS_EVENT_TIME_RANGE_MS_MAP,
  OpsEventLevelValues,
  OpsEventTimeRangeValues
} from '../../../common/opsEvent/constants';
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

/** 判断实例是否处于计入 Quota 的活跃状态。 */
export const isSandboxActiveStatus = (status: (typeof sandboxInstanceStatusList)[number]) =>
  sandboxActiveStatusList.some((activeStatus) => activeStatus === status);

export const sandboxSourceTypeList = [
  ChatSourceTypeEnum.app,
  ChatSourceTypeEnum.workflowBuilder,
  ChatSourceTypeEnum.skillEdit
] as const;

export const sandboxRemoteStateList = [
  'UnExist',
  'Running',
  'Starting',
  'Stopped',
  'Deleting',
  'Error'
] as const;

/** 普通 App Chat 中 Sandbox 不可用的产品态原因。 */
export enum SandboxUnavailableReasonEnum {
  appDisabled = 'appDisabled',
  teamPlanUnavailable = 'teamPlanUnavailable',
  systemDisabled = 'systemDisabled'
}

/** Chat Test 保存本轮实际 Sandbox 开关的 metadata key。 */
export const APP_SANDBOX_ENABLED_CHAT_METADATA_KEY = 'appSandboxEnabled';

// ---- 沙盒异常事件观测（对齐通用 ops_events 7 天默认保留与枚举定义） ----
export const SANDBOX_EVENT_RETENTION_DAYS = OPS_EVENT_RETENTION_DAYS;
/** 沙盒运维看板（实例列表 / 异常事件）关键词搜索统一长度上限。 */
export const MAX_SANDBOX_OPS_KEYWORD_LENGTH = MAX_OPS_EVENT_KEYWORD_LENGTH;

export const SandboxEventLevelValues = OpsEventLevelValues;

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

export const SandboxEventTimeRangeValues = OpsEventTimeRangeValues;

export const SANDBOX_EVENT_TIME_RANGE_MS_MAP = OPS_EVENT_TIME_RANGE_MS_MAP;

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
