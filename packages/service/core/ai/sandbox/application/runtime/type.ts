import type { SandboxInstanceDTO } from '@fastgpt/dal/db/repos/sandboxInstance/repo.type';
import type { OpenSandboxClient } from '../../infrastructure/opensandbox/opensandbox';
import type { ResourceLimits, SandboxCreateSpec } from '../../infrastructure/opensandbox/type';
import type { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';

export type SandboxClientQuery = {
  sandboxId: string;
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  userId: string;
  chatId?: string;
};

export type SandboxRuntimeOptions = {
  resourceLimits?: ResourceLimits;
  createConfig?: SandboxCreateSpec;
  onUpgrade?: () => void;
  onUpgradeComplete?: () => void;
  /** 仅限 Skill Edit 初始化链路显式放行未同步（无 versionId 或丢卷重建/恢复）工作区。 */
  allowUnsyncedSkillEdit?: boolean;
};

/** 已建立团队归属的当前记录；历史原始记录在进入运行操作前完成转换。 */
export type OwnedSandboxResource = SandboxInstanceDTO & { teamId: string };

/** 运行准备的结果同时返回持久化事实和连接，调用方无需再查远端或 volume。 */
export type PreparedSandboxRuntime = {
  resource: OwnedSandboxResource;
  opensandbox: OpenSandboxClient;
};
