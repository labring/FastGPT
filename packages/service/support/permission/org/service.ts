import { injectRepo } from '@fastgpt/dal/db/container';
import { OrgRepoToken } from '@fastgpt/dal/db/repos/org/repo';
import type { OrgDTO, OrgRepository } from '@fastgpt/dal/db/repos/org/repo.type';
import { OrgMemberRepoToken } from '@fastgpt/dal/db/repos/orgMember/repo';
import type { OrgMemberRepository } from '@fastgpt/dal/db/repos/orgMember/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';

export type OrgServiceDeps = {
  orgRepo?: OrgRepository;
  orgMemberRepo?: OrgMemberRepository;
};

/**
 * 团队组织（部门）领域服务（纯 DAL 依赖，零驱动与环境变量导入副作用）：
 * 收口成员所属组织及祖先组织 ID 合并解析与团队根组织初始化编排。
 */
export class OrgService {
  private readonly orgRepo: OrgRepository;
  private readonly orgMemberRepo: OrgMemberRepository;

  constructor(deps: OrgServiceDeps = {}) {
    this.orgRepo = deps.orgRepo ?? injectRepo(OrgRepoToken);
    this.orgMemberRepo = deps.orgMemberRepo ?? injectRepo(OrgMemberRepoToken);
  }

  /** 读取成员所属直属组织及全部祖先组织 ID 集合（仅投影 `orgId`/`path`/`_id`，隔离无关脏字段）。 */
  async getOrgIdSetWithParentByTmbId({
    teamId,
    tmbId,
    tx
  }: {
    teamId: string;
    tmbId: string;
    tx?: DbSession;
  }): Promise<Set<string>> {
    const orgMembers = await this.orgMemberRepo.listOrgIdsByTeamAndTmb({
      teamId,
      tmbId,
      tx
    });
    const orgIds = Array.from(new Set(orgMembers.map((item) => item.orgId)));
    if (orgIds.length === 0) {
      return new Set();
    }

    const orgs = await this.orgRepo.listPathsByIds({
      ids: orgIds,
      tx
    });
    const pathIdList = Array.from(
      new Set(orgs.flatMap((org) => org.path.split('/').filter(Boolean)))
    );
    const parentOrgIds =
      pathIdList.length > 0
        ? await this.orgRepo.listIdsByTeamAndPathIds({
            teamId,
            pathIds: pathIdList,
            tx
          })
        : [];

    return new Set([...orgIds, ...parentOrgIds]);
  }

  /** 创建团队根组织（固定名称 `ROOT`、根路径 `''`）。 */
  async createRootOrg({ teamId, tx }: { teamId: string; tx?: DbSession }): Promise<OrgDTO> {
    return this.orgRepo.create({
      data: {
        teamId,
        name: 'ROOT',
        path: ''
      },
      tx
    });
  }
}

export const orgService = new OrgService();
