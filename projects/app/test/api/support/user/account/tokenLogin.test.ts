import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { getSystemInstanceConfig } from '@fastgpt/service/common/system/systemInstanceConfig/runtime';
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import * as tokenLoginApi from '@/pages/api/support/user/account/tokenLogin';
import { injectRepo, resolveRepoInstance } from '@fastgpt/dal/db/container';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import {
  TeamMemberCollectionName,
  TeamMemberRoleEnum,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { processError } from '@fastgpt/service/common/response';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import { UserStatusEnum } from '@fastgpt/global/support/user/constant';
import { pushTrack } from '@fastgpt/service/common/middle/tracks/utils';
import { initTeamFreePlan } from '@fastgpt/service/support/wallet/sub/utils';
import type { parseHeaderCertRet } from '@test/mocks/request';
import { Call } from '@test/utils/request';

describe('tokenLogin API', () => {
  let testUser: any;
  let testTeam: any;
  let testTmb: any;

  beforeEach(async () => {
    const userRepo = injectRepo(UserRepoToken);
    testUser = await userRepo.create({
      data: {
        username: 'testuser',
        password: 'testpassword',
        status: UserStatusEnum.active
      }
    });
    testTeam = await injectRepo(TeamRepoToken).create({
      data: {
        name: 'Test Team',
        ownerId: testUser._id
      }
    });
    await initTeamFreePlan({ teamId: String(testTeam._id) });
    testTmb = await injectRepo(TeamMemberRepoToken).create({
      data: {
        teamId: String(testTeam._id),
        userId: String(testUser._id),
        status: TeamMemberStatusEnum.active,
        role: TeamMemberRoleEnum.owner
      }
    });
    await userRepo.updateProfileById({
      id: testUser._id,
      data: { lastLoginTmbId: String(testTmb._id) }
    });
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should return user detail on valid token', async () => {
    const res = await Call(tokenLoginApi.default, {
      auth: {
        userId: String(testUser._id),
        teamId: String(testTeam._id),
        tmbId: String(testTmb._id),
        isRoot: false,
        sessionId: 'session123'
      } as any
    });

    expect(res.code).toBe(200);
    expect(res.data).toBeDefined();
    expect(res.data.team).toBeDefined();
    expect(res.data.team.teamId).toBe(String(testTeam._id));
    expect(res.data.team.tmbId).toBe(String(testTmb._id));
  });

  it('reports password availability from Pro rather than the legacy URL', async () => {
    const oldFeConfigs = global.feConfigs;
    const oldSystemEnv = getSystemInstanceConfig().proEnv.ssoUrl;
    const oldHandler = global.getSsoConfiguredHandler;
    try {
      await injectRepo(UserRepoToken).updateProfileById({
        id: testUser._id,
        data: { username: 'tenant-user' }
      });
      getTestInstanceConfig().auth.sso.disablePasswordForSsoUsers = true;
      getSystemInstanceConfig().proEnv.ssoUrl = '';
      global.getSsoConfiguredHandler = () => true;
      const auth = {
        userId: String(testUser._id),
        teamId: String(testTeam._id),
        tmbId: String(testTmb._id),
        isRoot: false,
        sessionId: 'session123'
      } as any;

      const restricted = await Call(tokenLoginApi.default, { auth });
      expect(restricted.code).toBe(200);
      expect(restricted.data.passwordAvailable).toBe(false);

      getSystemInstanceConfig().proEnv.ssoUrl = 'http://legacy.invalid';
      global.getSsoConfiguredHandler = () => false;
      const unrestricted = await Call(tokenLoginApi.default, { auth });
      expect(unrestricted.code).toBe(200);
      expect(unrestricted.data.passwordAvailable).toBe(true);

      global.getSsoConfiguredHandler = () => {
        throw new Error('synthetic-private-token');
      };
      const unavailable = await Call(tokenLoginApi.default, { auth });
      expect(unavailable.code).toBe(200);
      expect(unavailable.data.passwordAvailable).toBe(false);
      expect(JSON.stringify(unavailable.data)).not.toContain('synthetic-private-token');
    } finally {
      global.feConfigs = oldFeConfigs;
      getSystemInstanceConfig().proEnv.ssoUrl = oldSystemEnv;
      global.getSsoConfiguredHandler = oldHandler;
    }
  });

  it('should return user detail when user and team notification contacts are null', async () => {
    await Promise.all([
      injectRepo(UserRepoToken).updateProfileById({
        id: testUser._id,
        data: { contact: null }
      }),
      connectionMongo.connection
        .collection('teams')
        .updateOne(
          { _id: new Types.ObjectId(testTeam._id) },
          { $set: { notificationAccount: null } }
        )
    ]);

    const res = await Call(tokenLoginApi.default, {
      auth: {
        userId: String(testUser._id),
        teamId: String(testTeam._id),
        tmbId: String(testTmb._id),
        isRoot: false,
        sessionId: 'session123'
      } as any
    });

    expect(res.code).toBe(200);
    expect(res.data.contact).toBeNull();
    expect(res.data.team.notificationAccount).toBeNull();
  });

  it('falls back to en when stored user language is unrecognized', async () => {
    await connectionMongo.connection
      .collection('users')
      .updateOne({ _id: new Types.ObjectId(testUser._id) }, { $set: { language: 'ja-JP' } });

    const res = await Call(tokenLoginApi.default, {
      auth: {
        userId: String(testUser._id),
        teamId: String(testTeam._id),
        tmbId: String(testTmb._id),
        appId: '',
        authType: AuthUserTypeEnum.token,
        sourceName: undefined,
        apikey: '',
        isRoot: false,
        sessionId: 'session123'
      }
    });

    expect(res.code).toBe(200);
    expect(res.data.language).toBe('en');
  });

  it('should return owner permissions for root session', async () => {
    const res = await Call(tokenLoginApi.default, {
      auth: {
        userId: String(testUser._id),
        teamId: String(testTeam._id),
        tmbId: String(testTmb._id),
        isRoot: true,
        sessionId: 'session123'
      } as any
    });

    expect(res.code).toBe(200);
    expect(res.data.permission.isOwner).toBe(true);
    expect(res.data.permission.hasAppCreatePer).toBe(true);
    expect(res.data.permission.hasSkillCreatePer).toBe(true);
    expect(res.data.team.permission.isOwner).toBe(true);
    expect(res.data.team.permission.hasAppCreatePer).toBe(true);
    expect(res.data.team.permission.hasSkillCreatePer).toBe(true);
  });

  it('should call pushTrack.dailyUserActive', async () => {
    await Call(tokenLoginApi.default, {
      auth: {
        userId: String(testUser._id),
        teamId: String(testTeam._id),
        tmbId: String(testTmb._id),
        isRoot: false,
        sessionId: 'session123'
      } as any
    });

    expect(pushTrack.dailyUserActive).toHaveBeenCalledWith({
      uid: String(testUser._id)
    });
  });

  it('should mask openaiAccount key but keep baseUrl', async () => {
    await connectionMongo.connection
      .collection(TeamMemberCollectionName)
      .updateOne(
        { _id: new Types.ObjectId(testTmb._id) },
        { $set: { openaiAccount: { key: 'sk-secret-key', baseUrl: 'https://api.openai.com' } } }
      );

    const res = await Call(tokenLoginApi.default, {
      auth: {
        userId: String(testUser._id),
        teamId: String(testTeam._id),
        tmbId: String(testTmb._id),
        isRoot: false,
        sessionId: 'session123'
      } as any
    });

    expect(res.code).toBe(200);
    if (res.data.team.openaiAccount) {
      expect(res.data.team.openaiAccount.key).toBe('');
      expect(res.data.team.openaiAccount.baseUrl).toBe('https://api.openai.com');
    }
  });

  it('should mask all values in externalWorkflowVariables', async () => {
    await connectionMongo.connection
      .collection(TeamMemberCollectionName)
      .updateOne(
        { _id: new Types.ObjectId(testTmb._id) },
        { $set: { externalWorkflowVariables: { SECRET: 'top-secret', API_KEY: 'sk-123' } } }
      );

    const res = await Call(tokenLoginApi.default, {
      auth: {
        userId: String(testUser._id),
        teamId: String(testTeam._id),
        tmbId: String(testTmb._id),
        isRoot: false,
        sessionId: 'session123'
      } as any
    });

    expect(res.code).toBe(200);
    if (res.data.team.externalWorkflowVariables) {
      Object.values(res.data.team.externalWorkflowVariables).forEach((val) => {
        expect(val).toBe('');
      });
    }
  });

  it('should reject request without authentication', async () => {
    const res = await Call(tokenLoginApi.default, {});

    expect(res.code).toBe(500);
  });

  it('returns 500 on database failure instead of 401 unAuthorization, while keeping 401 for inactive members', async () => {
    const auth = {
      userId: String(testUser._id),
      teamId: String(testTeam._id),
      tmbId: String(testTmb._id),
      appId: '',
      authType: AuthUserTypeEnum.token,
      sourceName: undefined,
      apikey: '',
      isRoot: false,
      sessionId: 'session123'
    } satisfies parseHeaderCertRet;
    const dbError = new Error('MongoServerSelectionError: connect ECONNREFUSED');

    vi.spyOn(
      resolveRepoInstance(TeamMemberRepoToken),
      'findActiveOrPendingLeaveSessionById'
    ).mockRejectedValueOnce(dbError);

    const dbFailureRes = await Call(tokenLoginApi.default, { auth });
    expect(dbFailureRes.error).toBe(dbError);
    expect(processError({ error: dbFailureRes.error })).toMatchObject({
      code: 500,
      httpStatus: 500
    });

    await injectRepo(TeamMemberRepoToken).updateStatusByIdAndUser({
      id: String(testTmb._id),
      userId: String(testUser._id),
      status: TeamMemberStatusEnum.leave,
      updateTime: new Date()
    });

    const inactiveRes = await Call(tokenLoginApi.default, { auth });
    expect(inactiveRes.error).toBe(ERROR_ENUM.unAuthorization);
    expect(processError({ error: inactiveRes.error })).toMatchObject({
      code: 401,
      httpStatus: 401,
      statusText: ERROR_ENUM.unAuthorization
    });
  });
});
