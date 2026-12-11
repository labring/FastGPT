import z from 'zod';
import { describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { OrgRepoToken } from '@fastgpt/dal/db/repos/org/repo';
import { OrgMemberRepoToken } from '@fastgpt/dal/db/repos/orgMember/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import { Types } from '@fastgpt/service/common/mongo';
import { mongoSessionRun } from '@fastgpt/service/common/mongo/sessionRun';
import {
  createRootOrg,
  getOrgIdSetWithParentByTmbId,
  getOrgsByTmbId
} from '@fastgpt/service/support/permission/org/controllers';
import { buildTeamMemberNameSortKey } from '@fastgpt/service/support/user/team/sortKey';

// `test/mocks/common/mongo.ts` 默认将 mongoSessionRun 降级为无事务执行；此处解除 mock 以实测真实副本集事务回滚。
vi.unmock(import('@fastgpt/service/common/mongo/sessionRun'));

describe('org controllers compatibility (live Mongo)', () => {
  it('supports runtime ObjectId inputs, ancestor resolution, and session rollback', async () => {
    const teamObjectId = new Types.ObjectId();
    const member = await injectRepo(TeamMemberRepoToken).create({
      data: {
        teamId: teamObjectId.toHexString(),
        userId: createEntityId(),
        name: 'Legacy ObjectId Org Member',
        nameSortKey: buildTeamMemberNameSortKey('Legacy ObjectId Org Member'),
        status: TeamMemberStatusEnum.active
      }
    });

    const teamId = teamObjectId.toHexString();
    const tmbId = member._id;
    const runtimeOidAsString = z.custom<string>((val) => val instanceof Types.ObjectId);
    const runtimeTeamId = runtimeOidAsString.parse(teamObjectId);
    const runtimeTmbId = runtimeOidAsString.parse(new Types.ObjectId(tmbId));

    const [root] = await createRootOrg({ teamId: runtimeTeamId });
    expect(root.teamId).toBe(teamId);
    expect(root.name).toBe('ROOT');
    expect(root.path).toBe('');

    const [parent, leaf] = await injectRepo(OrgRepoToken).createMany({
      items: [
        { teamId, pathId: 'eng', path: `/${root.pathId}`, name: 'Engineering' },
        { teamId, pathId: 'be', path: `/${root.pathId}/eng`, name: 'Backend' }
      ]
    });
    await injectRepo(OrgMemberRepoToken).createMany({
      items: [{ teamId, orgId: leaf._id, tmbId }]
    });

    const direct = await getOrgsByTmbId({
      teamId: runtimeTeamId,
      tmbId: runtimeTmbId
    });
    expect(direct.map((item) => item.orgId)).toEqual([leaf._id]);

    const withParents = await getOrgIdSetWithParentByTmbId({
      teamId: runtimeTeamId,
      tmbId: runtimeTmbId
    });
    expect(withParents).toEqual(new Set([root._id, parent._id, leaf._id]));

    // 事务回滚时，经 session 创建的根组织必须一并回滚
    const rollbackTeamId = createEntityId();
    await expect(
      mongoSessionRun(async (session) => {
        const [created] = await createRootOrg({ teamId: rollbackTeamId, session });
        expect(created.teamId).toBe(rollbackTeamId);
        throw new Error('rollback root org');
      })
    ).rejects.toThrow('rollback root org');
    expect(await injectRepo(OrgRepoToken).findRootByTeam({ teamId: rollbackTeamId })).toBeNull();
  });
});
