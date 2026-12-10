import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { setTestProLicense } from '../../../../utils/instanceConfig';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Types } from '@fastgpt/service/common/mongo';
import { mongoSessionRun } from '@fastgpt/service/common/mongo/sessionRun';
import { TrackEnum } from '@fastgpt/global/common/middle/tracks/constants';
import { UserStatusEnum } from '@fastgpt/global/support/user/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { TrackRepoToken } from '@fastgpt/dal/db/repos/track/repo';
import {
  TeamMemberRoleEnum,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import { resolveCRMVisitorId } from '@fastgpt/service/support/marketing/attribution';
import { getUserDetail } from '@fastgpt/service/support/user/controller';
import { MongoUser } from '@fastgpt/service/support/user/schema';
import { MongoTeam } from '@fastgpt/service/support/user/team/teamSchema';
import {
  finishPasswordLogin,
  getPasswordLoginUser
} from '@fastgpt/service/support/user/account/login/service';

vi.unmock('@fastgpt/service/common/middle/tracks/utils');
vi.mock('@fastgpt/service/support/user/session', () => ({
  createUserSession: vi.fn(async ({ userId }: { userId: string }) => {
    const now = Date.now();
    const sessionId = `${String(userId)}:track-device`;
    return {
      token: `at.${sessionId}.1.1.${'a'.repeat(43)}`,
      refreshToken: `rt.${sessionId}.1.1.${'b'.repeat(43)}`,
      session: {
        sessionId,
        serverTime: now,
        createdAt: now,
        accessExpiresAt: now + 900_000,
        refreshExpiresAt: now + 604_800_000,
        absoluteExpiresAt: now + 2_592_000_000,
        generation: 1,
        contextVersion: 1
      }
    };
  })
}));
vi.mock('@fastgpt/service/support/permission/auth/common', () => ({
  setCookie: vi.fn()
}));
vi.mock('@fastgpt/service/support/marketing/attribution', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/support/marketing/attribution')>()),
  reportCRMVisitorIdentity: vi.fn(async () => undefined)
}));
vi.mock('@fastgpt/service/support/user/audit/util', () => ({
  addAuditLog: vi.fn(async () => undefined)
}));

describe('finishPasswordLogin track uid persistence', () => {
  beforeEach(() => {
    setTestProLicense(true);
  });

  afterEach(() => {
    setTestProLicense(false);
    vi.clearAllMocks();
  });

  it('persists string uid for login and dailyUserActive tracks when user._id is a Mongoose ObjectId', async () => {
    const createdUser = await MongoUser.create({
      username: 'track-login-user',
      status: UserStatusEnum.active
    });
    const createdTeam = await MongoTeam.create({
      name: 'Track Login Team',
      ownerId: createdUser._id
    });
    const createdTmb = await injectRepo(TeamMemberRepoToken).create({
      data: {
        teamId: String(createdTeam._id),
        userId: String(createdUser._id),
        status: TeamMemberStatusEnum.active,
        role: TeamMemberRoleEnum.owner
      }
    });
    await MongoUser.findByIdAndUpdate(createdUser._id, {
      lastLoginTmbId: createdTmb._id
    });

    // 复现真实密码登录场景：getPasswordLoginUser 返回的 Mongoose 文档 _id 在运行时仍为 BSON ObjectId
    const loadedUser = await mongoSessionRun((session) =>
      getPasswordLoginUser({
        userId: String(createdUser._id),
        session
      })
    );
    expect(loadedUser._id).toBeInstanceOf(Types.ObjectId);

    const expectedUid = String(loadedUser._id);
    const userDetail = await getUserDetail({
      tmbId: String(createdTmb._id),
      userId: expectedUid
    });
    const visitorIdentity = resolveCRMVisitorId({});
    const socket = new Socket();
    const req = new IncomingMessage(socket);
    const res = new ServerResponse(req);

    try {
      await finishPasswordLogin({
        user: loadedUser,
        userDetail,
        visitorIdentity,
        username: loadedUser.username,
        req,
        res
      });

      await vi.waitFor(async () => {
        const loginDoc = await MongoUser.db
          .collection('tracks')
          .findOne({ event: TrackEnum.login, uid: expectedUid });
        const activeDoc = await MongoUser.db
          .collection('tracks')
          .findOne({ event: TrackEnum.dailyUserActive, uid: expectedUid });
        expect(loginDoc).not.toBeNull();
        expect(activeDoc).not.toBeNull();
        expect(typeof loginDoc?.uid).toBe('string');
        expect(typeof activeDoc?.uid).toBe('string');
      });

      const qpm = await injectRepo(TrackRepoToken).listTeamChatQpmCounts({
        startTime: new Date(Date.now() - 60_000)
      });
      expect(qpm).toEqual([]);
    } finally {
      socket.destroy();
    }
  });
});
