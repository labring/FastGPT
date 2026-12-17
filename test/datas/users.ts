import { isDbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { injectRepo } from '@fastgpt/dal/db/container';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { AuthUserTypeEnum, PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import type { MemberGroupSchemaType } from '@fastgpt/global/support/permission/memberGroup/type';
import { TeamManagePermissionVal } from '@fastgpt/global/support/permission/user/constant';
import {
  TeamMemberRoleEnum,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import { DefaultGroupName } from '@fastgpt/global/support/user/team/group/constant';
import type { OrgSchemaType } from '@fastgpt/global/support/user/team/org/type';
import { OrgType } from '@fastgpt/global/support/user/team/org/type';
import { MemberGroupRepoToken } from '@fastgpt/dal/db/repos/memberGroup/repo';
import { OrgRepoToken } from '@fastgpt/dal/db/repos/org/repo';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { buildTeamMemberNameSortKey } from '@fastgpt/service/support/user/team/sortKey';
import { initTeamFreePlan } from '@fastgpt/service/support/wallet/sub/utils';
import type { parseHeaderCertRet } from '@test/mocks/request';
import { clearFakeUserCache, getFakeUserCache } from './userCache';

/**
 * Create an authenticated system root user fixture.
 *
 * `authSystemAdmin` checks for the literal username `root`, so the fixture must
 * keep that stable. Some tests call this helper multiple times before per-test
 * Mongo cleanup runs; reuse the existing root document to preserve unique
 * indexes while still creating an isolated team/member for each caller.
 */
export async function getRootUser(): Promise<parseHeaderCertRet> {
  const userRepo = injectRepo(UserRepoToken);
  const rootUserId = await (async () => {
    const existingRootId = await userRepo.findIdByUsername({ username: 'root' });
    if (existingRootId) return existingRootId;

    try {
      return (
        await userRepo.create({
          data: {
            username: 'root',
            password: '123456'
          }
        })
      )._id;
    } catch (error) {
      if (isDbUniqueConflictError(error)) {
        const concurrentRootId = await userRepo.findIdByUsername({ username: 'root' });
        if (concurrentRootId) return concurrentRootId;
      }

      throw error;
    }
  })();

  const team = await injectRepo(TeamRepoToken).create({
    data: {
      name: 'test team',
      ownerId: rootUserId
    }
  });

  // Initialize free subscription plan for the team
  await initTeamFreePlan({
    teamId: String(team._id)
  });

  const tmb = await injectRepo(TeamMemberRepoToken).create({
    data: {
      teamId: String(team._id),
      userId: String(rootUserId),
      status: TeamMemberStatusEnum.active
    }
  });

  return {
    userId: String(rootUserId),
    apikey: '',
    appId: '',
    authType: AuthUserTypeEnum.token,
    isRoot: true,
    sourceName: undefined,
    teamId: String(tmb.teamId),
    tmbId: String(tmb._id),
    sessionId: ''
  };
}

export async function getUser(username: string, teamId?: string): Promise<parseHeaderCertRet> {
  const user = await injectRepo(UserRepoToken).create({
    data: {
      username,
      password: '123456'
    }
  });

  const tmb = await (async () => {
    if (!teamId) {
      const team = await injectRepo(TeamRepoToken).create({
        data: {
          name: username,
          ownerId: user._id
        }
      });

      // Initialize free subscription plan for the team
      await initTeamFreePlan({
        teamId: String(team._id)
      });

      const tmb = await injectRepo(TeamMemberRepoToken).create({
        data: {
          name: username,
          nameSortKey: buildTeamMemberNameSortKey(username),
          teamId: String(team._id),
          userId: String(user._id),
          status: TeamMemberStatusEnum.active,
          role: TeamMemberRoleEnum.owner
        }
      });

      await injectRepo(MemberGroupRepoToken).create({
        data: {
          teamId: String(team._id),
          name: DefaultGroupName,
          ...(team.avatar !== undefined ? { avatar: team.avatar } : {})
        }
      });

      return tmb;
    }
    return injectRepo(TeamMemberRepoToken).create({
      data: {
        teamId: String(teamId),
        userId: String(user._id),
        status: TeamMemberStatusEnum.active
      }
    });
  })();

  return {
    userId: String(user._id),
    apikey: '',
    appId: '',
    authType: AuthUserTypeEnum.token,
    isRoot: false,
    sourceName: undefined,
    teamId: String(tmb?.teamId),
    tmbId: String(tmb?._id),
    sessionId: ''
  };
}

async function getFakeUser(username: string) {
  const fakeUsers = getFakeUserCache();
  if (username === 'Owner') {
    if (!fakeUsers[username]) {
      fakeUsers[username] = await getUser(username);
    }
    return fakeUsers[username];
  }

  const owner = await getFakeUser('Owner');
  const ownerTeamId = owner.teamId;
  if (!fakeUsers[username]) {
    fakeUsers[username] = await getUser(username, ownerTeamId);
  }
  return fakeUsers[username];
}

export async function getFakeUsers(num: number = 10) {
  const owner = await getFakeUser('Owner');
  const manager = await getFakeUser('Manager');
  await injectRepo(ResourcePermissionRepoToken).upsertCollaborator({
    resourceType: PerResourceTypeEnum.team,
    teamId: owner.teamId,
    collaborator: { tmbId: manager.tmbId },
    permission: TeamManagePermissionVal
  });
  const members = (await Promise.all(
    Array.from({ length: num }, (_, i) => `member${i + 1}`) // 团队 member1, member2, ..., member10
      .map((username) => getFakeUser(username))
  )) as parseHeaderCertRet[];
  return {
    owner,
    manager,
    members
  };
}

export async function getFakeGroups(num: number = 5) {
  // create 5 groups
  const teamId = (await getFakeUser('Owner')).teamId;
  const memberGroupRepo = injectRepo(MemberGroupRepoToken);
  return Promise.all(
    [...Array(num).keys()].map((i) =>
      memberGroupRepo.create({
        data: {
          name: `group${i + 1}`,
          teamId
        }
      })
    )
  ) as Promise<MemberGroupSchemaType[]>;
}

export async function getFakeOrgs() {
  // create 5 orgs
  const pathIds = ['root', 'org1', 'org2', 'org3', 'org4', 'org5'];
  const paths = ['', '/root', '/root', '/root', '/root/org1', '/root/org1/org4'];
  const teamId = (await getFakeUser('Owner')).teamId;
  return injectRepo(OrgRepoToken).createMany({
    items: pathIds.map((pathId, i) => ({
      pathId,
      name: pathId,
      path: paths[i],
      teamId
    }))
  }) as Promise<OrgSchemaType[]>;
}

export async function clean() {
  clearFakeUserCache();
}
