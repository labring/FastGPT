import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { setTestProLicense } from '../../../../utils/instanceConfig';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectionMongo } from '@fastgpt/service/common/mongo';
import { mongoSessionRun } from '@fastgpt/service/common/mongo/sessionRun';
import { TrackEnum } from '@fastgpt/global/common/middle/tracks/constants';
import { UserStatusEnum } from '@fastgpt/global/support/user/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { TrackRepoToken } from '@fastgpt/dal/db/repos/track/repo';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import {
  TeamMemberRoleEnum,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { resolveCRMVisitorId } from '@fastgpt/service/support/marketing/attribution';
import { getUserDetail } from '@fastgpt/service/support/user/controller';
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
    const userRepo = injectRepo(UserRepoToken);
    const createdUser = await userRepo.create({
      data: {
        username: 'track-login-user',
        status: UserStatusEnum.active
      }
    });
    const createdTeam = await injectRepo(TeamRepoToken).create({
      data: {
        name: 'Track Login Team',
        ownerId: createdUser._id
      }
    });
    const createdTmb = await injectRepo(TeamMemberRepoToken).create({
      data: {
        teamId: String(createdTeam._id),
        userId: createdUser._id,
        status: TeamMemberStatusEnum.active,
        role: TeamMemberRoleEnum.owner
      }
    });
    await userRepo.updateProfileById({
      id: createdUser._id,
      data: { lastLoginTmbId: String(createdTmb._id) }
    });

    // 复现密码登录场景：getPasswordLoginUser 返回归一化后的 string _id，确保 tracks.uid 为 string
    const loadedUser = await mongoSessionRun((session) =>
      getPasswordLoginUser({
        userId: createdUser._id,
        session
      })
    );
    expect(loadedUser._id).toBe(createdUser._id);

    const expectedUid = loadedUser._id;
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
        const tracksCollection = connectionMongo.connection.db!.collection('tracks');
        const loginDoc = await tracksCollection.findOne({
          event: TrackEnum.login,
          uid: expectedUid
        });
        const activeDoc = await tracksCollection.findOne({
          event: TrackEnum.dailyUserActive,
          uid: expectedUid
        });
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
