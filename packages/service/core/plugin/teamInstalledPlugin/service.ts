import { injectRepo } from '@fastgpt/dal/db/container';
import { TeamInstalledPluginRepoToken } from '@fastgpt/dal/db/repos/teamInstalledPlugin/repo';
import type {
  TeamInstalledPluginDomainDTO,
  TeamInstalledPluginPackageSourceInput,
  TeamInstalledPluginRepository
} from '@fastgpt/dal/db/repos/teamInstalledPlugin/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';
import type { TeamPluginInstallSourceEnum } from '@fastgpt/global/core/plugin/schema/type';

export type TeamInstalledPluginServiceDeps = {
  teamInstalledPluginRepo?: TeamInstalledPluginRepository;
  now?: () => Date;
};

/** 团队已安装插件策略领域服务，封装插件授权读写、安装/重装 upsert 与软删除并通过构造函数注入仓储。 */
export class TeamInstalledPluginService {
  private readonly teamInstalledPluginRepo: TeamInstalledPluginRepository;
  private readonly now: () => Date;

  constructor(deps: TeamInstalledPluginServiceDeps = {}) {
    this.teamInstalledPluginRepo =
      deps.teamInstalledPluginRepo ?? injectRepo(TeamInstalledPluginRepoToken);
    this.now = deps.now ?? (() => new Date());
  }

  /** 按团队查询已安装插件策略列表（包含历史记录，由业务侧兼容解释状态）。 */
  async listByTeam({
    teamId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<TeamInstalledPluginDomainDTO[]> {
    return this.teamInstalledPluginRepo.listByTeam({
      teamId,
      tx,
      useReadReplica
    });
  }

  /** 汇总全站处于安装态的团队插件记录，供系统管理员版本升级检查统计。 */
  async listAllInstalled(options?: {
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<TeamInstalledPluginDomainDTO[]> {
    return this.teamInstalledPluginRepo.listAllInstalled(options);
  }

  /** 按团队查询插件策略并构建 `pluginId -> policy` 映射表。 */
  async getPolicyMap({
    teamId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<Map<string, TeamInstalledPluginDomainDTO>> {
    const policies = await this.listByTeam({
      teamId,
      tx,
      useReadReplica
    });
    return new Map(policies.map((policy) => [policy.pluginId, policy]));
  }

  /** 按 `(teamId, pluginId)` 精确查询单条团队插件安装策略。 */
  async getPolicy({
    teamId,
    pluginId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    pluginId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<TeamInstalledPluginDomainDTO | null> {
    return this.teamInstalledPluginRepo.findByTeamAndPlugin({
      teamId,
      pluginId,
      tx,
      useReadReplica
    });
  }

  /** 创建或覆盖更新团队插件安装策略（重装时自动清理历史删除状态与过期来源元数据）。 */
  async upsertInstalledPolicy({
    teamId,
    tmbId,
    pluginId,
    version,
    etag,
    installSource,
    confirmedPermissions,
    packageSource,
    now,
    tx
  }: {
    teamId: string;
    tmbId: string;
    pluginId: string;
    version?: string;
    etag?: string;
    installSource: TeamPluginInstallSourceEnum;
    confirmedPermissions?: string[];
    packageSource?: TeamInstalledPluginPackageSourceInput;
    now?: Date;
    tx?: DbSession;
  }): Promise<TeamInstalledPluginDomainDTO> {
    return this.teamInstalledPluginRepo.upsertInstalled({
      data: {
        teamId,
        tmbId,
        pluginId,
        version,
        etag,
        installSource,
        confirmedPermissions: confirmedPermissions ?? [],
        packageSource,
        now: now ?? this.now()
      },
      tx
    });
  }

  /** 标记指定团队插件为已删除（保留历史版本与来源元数据用于占位展示）。 */
  async markPluginDeleted({
    teamId,
    tmbId,
    pluginId,
    now,
    tx
  }: {
    teamId: string;
    tmbId: string;
    pluginId: string;
    now?: Date;
    tx?: DbSession;
  }): Promise<TeamInstalledPluginDomainDTO | null> {
    return this.teamInstalledPluginRepo.markDeleted({
      data: {
        teamId,
        pluginId,
        deletedByTmbId: tmbId,
        now: now ?? this.now()
      },
      tx
    });
  }
}

export const teamInstalledPluginService = new TeamInstalledPluginService();
