import { IncomingMessage } from 'http';
import { Socket } from 'net';
import { describe, expect, it, onTestFinished } from 'vitest';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import {
  AuthUserTypeEnum,
  ManagePermissionVal,
  ReadPermissionVal
} from '@fastgpt/global/support/permission/constant';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import {
  TeamMemberRoleEnum,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import { EvaluationRepoToken } from '@fastgpt/dal/db/repos/evaluation/repo';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { Types } from '@fastgpt/service/common/mongo';
import { authEval } from '@fastgpt/service/support/permission/evaluation/auth';
import type { NodeHttpRequest } from '@fastgpt/service/types/http';
import { buildTeamMemberNameSortKey } from '@fastgpt/service/support/user/team/sortKey';

describe('authEval', () => {
  const createReq = ({
    teamId,
    tmbId,
    authType
  }: {
    teamId: string;
    tmbId: string;
    authType: AuthUserTypeEnum;
  }): NodeHttpRequest => {
    const socket = new Socket();
    onTestFinished(() => {
      socket.destroy();
    });
    return Object.assign(new IncomingMessage(socket), {
      auth: {
        userId: new Types.ObjectId().toHexString(),
        teamId,
        tmbId,
        appId: '',
        authType,
        apiKeyType: authType === AuthUserTypeEnum.apikey ? ApiKeyTypeEnum.personal : undefined,
        isRoot: false
      }
    });
  };

  it('enforces member status on creator and deleted-app paths for Web sessions while allowing personal API key unless forbidden before pendingLeave', async () => {
    const suffix = new Types.ObjectId().toHexString();
    const [ownerUser, creatorUser, colleagueUser] = await injectRepo(UserRepoToken).createMany({
      items: [
        { username: `eval-owner-${suffix}`, password: 'pwd' },
        { username: `eval-creator-${suffix}`, password: 'pwd' },
        { username: `eval-colleague-${suffix}`, password: 'pwd' }
      ]
    });
    const team = await injectRepo(TeamRepoToken).create({
      data: { name: 'Eval Auth Team', ownerId: ownerUser._id }
    });
    const teamMemberRepo = injectRepo(TeamMemberRepoToken);
    const [creatorTmb, colleagueTmb] = await teamMemberRepo.createMany({
      items: [
        {
          teamId: String(team._id),
          userId: String(creatorUser._id),
          name: 'Creator',
          nameSortKey: buildTeamMemberNameSortKey('Creator'),
          role: TeamMemberRoleEnum.owner,
          status: TeamMemberStatusEnum.active
        },
        {
          teamId: String(team._id),
          userId: String(colleagueUser._id),
          name: 'Colleague',
          nameSortKey: buildTeamMemberNameSortKey('Colleague'),
          status: TeamMemberStatusEnum.active
        }
      ]
    });
    const evaluation = await injectRepo(EvaluationRepoToken).create({
      teamId: String(team._id),
      tmbId: String(creatorTmb._id),
      appId: new Types.ObjectId().toHexString(),
      usageId: new Types.ObjectId().toHexString(),
      name: 'PendingLeave Eval'
    });
    const teamId = String(team._id);
    const creatorTmbId = String(creatorTmb._id);
    const colleagueTmbId = String(colleagueTmb._id);
    const evalId = evaluation._id;

    const run = (tmbId: string, authType: AuthUserTypeEnum) =>
      authEval({
        req: createReq({ teamId, tmbId, authType }),
        evalId,
        per: authType === AuthUserTypeEnum.token ? ReadPermissionVal : ManagePermissionVal,
        authToken: authType === AuthUserTypeEnum.token,
        authApiKey: authType === AuthUserTypeEnum.apikey
      });

    // 活跃创建者与活跃同事（已删应用清理）均放行 Web 会话。
    await expect(run(creatorTmbId, AuthUserTypeEnum.token)).resolves.toMatchObject({
      tmbId: creatorTmbId
    });
    await expect(run(colleagueTmbId, AuthUserTypeEnum.token)).resolves.toMatchObject({
      tmbId: colleagueTmbId,
      app: undefined
    });

    // 进入 pendingLeave 后：Web 会话在创建者快路径与已删应用分支均被拦截；个人 API Key 仍可用。
    await teamMemberRepo.batchUpdateStatusByIds({
      teamId,
      ids: [creatorTmbId, colleagueTmbId],
      status: TeamMemberStatusEnum.pendingLeave,
      updateTime: new Date()
    });
    await expect(run(creatorTmbId, AuthUserTypeEnum.token)).rejects.toBe(TeamErrEnum.unAuthTeam);
    await expect(run(colleagueTmbId, AuthUserTypeEnum.token)).rejects.toBe(TeamErrEnum.unAuthTeam);
    await expect(run(creatorTmbId, AuthUserTypeEnum.apikey)).resolves.toMatchObject({
      tmbId: creatorTmbId
    });
    await expect(run(colleagueTmbId, AuthUserTypeEnum.apikey)).resolves.toMatchObject({
      tmbId: colleagueTmbId,
      app: undefined
    });

    // 进入 pendingLeave 前已被手动停用的成员，个人 API Key 亦保持拦截。
    await teamMemberRepo.batchUpdateStatusByIds({
      teamId,
      ids: [creatorTmbId],
      expectedStatus: TeamMemberStatusEnum.pendingLeave,
      status: TeamMemberStatusEnum.pendingLeave,
      setForbiddenBeforePendingLeave: true,
      updateTime: new Date()
    });
    await expect(run(creatorTmbId, AuthUserTypeEnum.apikey)).rejects.toBe(TeamErrEnum.unAuthTeam);
  });
});
