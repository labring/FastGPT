import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { SessionErrEnum } from '@fastgpt/global/common/error/code/session';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { AuthUserTypeEnum, PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import { TeamAppCreateRoleVal } from '@fastgpt/global/support/permission/user/constant';
import { UserStatusEnum } from '@fastgpt/global/support/user/constant';
import {
  TeamMemberCollectionName,
  TeamMemberRoleEnum,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { injectRepo, resolveRepoInstance } from '@fastgpt/dal/db/container';
import { OpenApiRepoToken } from '@fastgpt/dal/db/repos/openApi/repo';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { insertAppDoc, updateOneAppDoc } from '@test/utils/appFixture';
import { insertResourcePermissionDoc } from '@test/utils/resourcePermissionFixture';
import type { SessionLifecycle } from '@fastgpt/global/support/user/session/type';
import { getWhoamiDetail } from '@fastgpt/service/support/user/account/whoami/service';
import { getFakeUsers } from '@test/datas/users';

describe('getWhoamiDetail', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  const makeLifecycle = (sessionId: string, createdAt: number): SessionLifecycle => ({
    sessionId,
    serverTime: createdAt,
    createdAt,
    accessExpiresAt: createdAt + 900_000,
    refreshExpiresAt: createdAt + 7 * 24 * 60 * 60 * 1000,
    absoluteExpiresAt: createdAt + 30 * 24 * 60 * 60 * 1000,
    generation: 1,
    contextVersion: 1
  });

  it('returns session identity, permissions, and lifecycle bounds from certificate session', async () => {
    const {
      owner,
      members: [member]
    } = await getFakeUsers(1);
    await insertResourcePermissionDoc({
      resourceType: PerResourceTypeEnum.team,
      teamId: member.teamId,
      tmbId: member.tmbId,
      permission: TeamAppCreateRoleVal
    });

    const createdAt = 1_762_752_000_000;
    const ownerLifecycle = makeLifecycle(`${owner.userId}:sess-1`, createdAt);
    const ownerRes = await getWhoamiDetail({
      certificate: {
        userId: owner.userId,
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        authType: AuthUserTypeEnum.token,
        isRoot: false,
        sessionId: ownerLifecycle.sessionId,
        session: ownerLifecycle
      }
    });

    expect(ownerRes).toMatchObject({
      authType: AuthUserTypeEnum.token,
      user: {
        userId: owner.userId
      },
      team: {
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        role: 'owner',
        permission: {
          isOwner: true,
          hasManagePer: true,
          hasWritePer: true,
          hasReadPer: true,
          hasAppCreatePer: true
        }
      },
      isRoot: false,
      session: {
        ...ownerLifecycle,
        expiresAt: ownerLifecycle.refreshExpiresAt
      }
    });

    // 历史遗留非 owner 角色字符串应被规范化为 null，同时保留真实权限位。
    await connectionMongo.connection
      .collection(TeamMemberCollectionName)
      .updateOne({ _id: new Types.ObjectId(member.tmbId) }, { $set: { role: 'legacy-role' } });
    const memberLifecycle = makeLifecycle(`${member.userId}:sess-2`, createdAt);
    const memberRes = await getWhoamiDetail({
      certificate: {
        userId: member.userId,
        teamId: member.teamId,
        tmbId: member.tmbId,
        authType: AuthUserTypeEnum.token,
        isRoot: false,
        sessionId: memberLifecycle.sessionId,
        session: memberLifecycle
      }
    });

    expect(memberRes).toMatchObject({
      authType: AuthUserTypeEnum.token,
      team: {
        teamId: member.teamId,
        tmbId: member.tmbId,
        role: null,
        permission: {
          isOwner: false,
          hasAppCreatePer: true,
          hasManagePer: false
        }
      }
    });
  });

  it('upgrades permission summary to owner for root sessions', async () => {
    const {
      members: [member]
    } = await getFakeUsers(1);
    const createdAt = 1_762_752_111_000;
    const rootLifecycle = makeLifecycle(`${member.userId}:sess-root`, createdAt);

    const result = await getWhoamiDetail({
      certificate: {
        userId: member.userId,
        teamId: member.teamId,
        tmbId: member.tmbId,
        authType: AuthUserTypeEnum.token,
        isRoot: true,
        sessionId: rootLifecycle.sessionId,
        session: rootLifecycle
      }
    });

    expect(result).toMatchObject({
      authType: AuthUserTypeEnum.token,
      isRoot: true,
      team: {
        permission: {
          isOwner: true,
          hasManagePer: true,
          hasModelCreatePer: true
        }
      },
      session: {
        ...rootLifecycle,
        expiresAt: rootLifecycle.refreshExpiresAt
      }
    });
  });

  it('rejects token requests when session is missing, user is forbidden, member left, or team mismatched', async () => {
    const {
      owner,
      members: [member]
    } = await getFakeUsers(1);

    await expect(
      getWhoamiDetail({
        certificate: {
          userId: owner.userId,
          teamId: owner.teamId,
          tmbId: owner.tmbId,
          authType: AuthUserTypeEnum.token,
          isRoot: false
        }
      })
    ).rejects.toBe(SessionErrEnum.accessInvalid);

    await expect(
      getWhoamiDetail({
        certificate: {
          userId: owner.userId,
          teamId: owner.teamId,
          tmbId: owner.tmbId,
          authType: AuthUserTypeEnum.token,
          isRoot: false,
          sessionId: `${owner.userId}:expired`
        }
      })
    ).rejects.toBe(SessionErrEnum.accessInvalid);

    // 即使该用户在另一个团队仍是 active，会话绑定团队的成员离职后也不能静默回退到其他团队。
    const otherTeam = await injectRepo(TeamRepoToken).create({
      data: { name: 'Other Team', ownerId: member.userId }
    });
    await expect(
      getWhoamiDetail({
        certificate: {
          userId: member.userId,
          teamId: otherTeam._id,
          tmbId: member.tmbId,
          authType: AuthUserTypeEnum.token,
          isRoot: false,
          session: makeLifecycle(`${member.userId}:mismatch`, 1000)
        }
      })
    ).rejects.toBe(TeamErrEnum.unAuthTeam);
    const teamMemberRepo = injectRepo(TeamMemberRepoToken);
    await teamMemberRepo.create({
      data: {
        teamId: String(otherTeam._id),
        userId: member.userId,
        status: TeamMemberStatusEnum.active,
        role: TeamMemberRoleEnum.owner
      }
    });
    await teamMemberRepo.updateStatusByIdAndUser({
      id: member.tmbId,
      userId: member.userId,
      status: TeamMemberStatusEnum.leave,
      updateTime: new Date()
    });

    await expect(
      getWhoamiDetail({
        certificate: {
          userId: member.userId,
          teamId: member.teamId,
          tmbId: member.tmbId,
          authType: AuthUserTypeEnum.token,
          isRoot: false,
          session: makeLifecycle(`${member.userId}:left`, 1000)
        }
      })
    ).rejects.toBe(TeamErrEnum.unAuthTeam);

    await injectRepo(UserRepoToken).updateProfileById({
      id: owner.userId,
      data: { status: UserStatusEnum.forbidden }
    });
    await expect(
      getWhoamiDetail({
        certificate: {
          userId: owner.userId,
          teamId: owner.teamId,
          tmbId: owner.tmbId,
          authType: AuthUserTypeEnum.token,
          isRoot: false,
          session: makeLifecycle(`${owner.userId}:forbidden`, 1000)
        }
      })
    ).rejects.toBe(TeamErrEnum.userForbidden);

    // 跨版本未知账号状态（如 future_locked）按 fail-closed 拒绝 token 会话查询。
    await connectionMongo.connection
      .collection('users')
      .updateOne({ _id: new Types.ObjectId(owner.userId) }, { $set: { status: 'future_locked' } });
    await expect(
      getWhoamiDetail({
        certificate: {
          userId: owner.userId,
          teamId: owner.teamId,
          tmbId: owner.tmbId,
          authType: AuthUserTypeEnum.token,
          isRoot: false,
          session: makeLifecycle(`${owner.userId}:unknown-status`, 1000)
        }
      })
    ).rejects.toBe(TeamErrEnum.userForbidden);
  });

  it('returns personal API Key details with masked secret, permissions, and quota calculations', async () => {
    const { owner } = await getFakeUsers(1);
    const expiredAt = new Date('2027-01-01T00:00:00.000Z');
    const openApiRepo = injectRepo(OpenApiRepoToken);
    const keyDoc = await openApiRepo.create({
      data: {
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        type: ApiKeyTypeEnum.personal,
        apiKey: 'fastgpt-personal-secret-1234',
        name: 'Personal CI',
        authProxy: true,
        usagePoints: 300,
        limit: {
          expiredTime: expiredAt,
          maxUsagePoints: 1000
        }
      }
    });

    const result = await getWhoamiDetail({
      certificate: {
        userId: owner.userId,
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        authType: AuthUserTypeEnum.apikey,
        apiKeyId: String(keyDoc._id),
        apiKeyType: ApiKeyTypeEnum.personal,
        apiKeyAuthProxy: true,
        isRoot: false
      }
    });

    expect(result).toMatchObject({
      authType: AuthUserTypeEnum.apikey,
      apiKeyType: ApiKeyTypeEnum.personal,
      user: {
        userId: owner.userId
      },
      team: {
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        role: 'owner',
        permission: {
          isOwner: true,
          hasManagePer: true
        }
      },
      apiKey: {
        id: String(keyDoc._id),
        name: 'Personal CI',
        maskedKey: '******1234',
        authProxy: true,
        limit: {
          expiredTime: expiredAt.toISOString(),
          maxUsagePoints: 1000,
          usagePoints: 300,
          remainingPoints: 700
        }
      }
    });

    // 超额与零上限场景均需正确截断或保留 0，不能回落为 null。
    await openApiRepo.incrementUsagePointsByApiKey({
      apiKey: 'fastgpt-personal-secret-1234',
      delta: 950
    });
    await openApiRepo.updateById({
      id: keyDoc._id,
      teamId: owner.teamId,
      data: {
        limit: { maxUsagePoints: 1000 }
      }
    });
    const overUsed = await getWhoamiDetail({
      certificate: {
        userId: owner.userId,
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        authType: AuthUserTypeEnum.apikey,
        apiKeyId: String(keyDoc._id),
        apiKeyType: ApiKeyTypeEnum.personal,
        isRoot: false
      }
    });
    expect(overUsed).toMatchObject({
      apiKey: {
        limit: {
          expiredTime: null,
          maxUsagePoints: 1000,
          usagePoints: 1250,
          remainingPoints: 0
        }
      }
    });

    // 跨版本未知账号状态同样拒绝个人 API Key 访问。
    await connectionMongo.connection
      .collection('users')
      .updateOne({ _id: new Types.ObjectId(owner.userId) }, { $set: { status: 'future_locked' } });
    await expect(
      getWhoamiDetail({
        certificate: {
          userId: owner.userId,
          teamId: owner.teamId,
          tmbId: owner.tmbId,
          authType: AuthUserTypeEnum.apikey,
          apiKeyId: String(keyDoc._id),
          apiKeyType: ApiKeyTypeEnum.personal,
          isRoot: false
        }
      })
    ).rejects.toBe(ERROR_ENUM.unAuthApiKey);
    await injectRepo(UserRepoToken).updateProfileById({
      id: owner.userId,
      data: { status: UserStatusEnum.active }
    });

    // 个人 API Key 创建者离职后应被拒绝。
    await injectRepo(TeamMemberRepoToken).updateStatusByIdAndUser({
      id: owner.tmbId,
      userId: owner.userId,
      status: TeamMemberStatusEnum.leave,
      updateTime: new Date()
    });
    await expect(
      getWhoamiDetail({
        certificate: {
          userId: owner.userId,
          teamId: owner.teamId,
          tmbId: owner.tmbId,
          authType: AuthUserTypeEnum.apikey,
          apiKeyId: String(keyDoc._id),
          apiKeyType: ApiKeyTypeEnum.personal,
          isRoot: false
        }
      })
    ).rejects.toBe(ERROR_ENUM.unAuthApiKey);
  });

  it('returns app API Key details with boundApp info and null permission even after creator leaves', async () => {
    const {
      owner,
      members: [member]
    } = await getFakeUsers(1);
    const app = await insertAppDoc({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      name: 'Support Bot',
      type: AppTypeEnum.simple
    });
    const appKey = await injectRepo(OpenApiRepoToken).create({
      data: {
        teamId: owner.teamId,
        tmbId: member.tmbId,
        type: ApiKeyTypeEnum.app,
        appId: String(app._id),
        apiKey: 'fastgpt-app-secret-9876',
        name: 'App Public Key',
        authProxy: true
      }
    });

    // 应用 Key 创建者离职后，应用绑定 Key 仍可正常查询且不暴露成员权限。
    await injectRepo(TeamMemberRepoToken).updateStatusByIdAndUser({
      id: member.tmbId,
      userId: member.userId,
      status: TeamMemberStatusEnum.leave,
      updateTime: new Date()
    });

    const result = await getWhoamiDetail({
      certificate: {
        userId: member.userId,
        teamId: member.teamId,
        tmbId: member.tmbId,
        authType: AuthUserTypeEnum.apikey,
        apiKeyId: String(appKey._id),
        apiKeyType: ApiKeyTypeEnum.app,
        boundAppId: String(app._id),
        apiKeyAuthProxy: false,
        isRoot: false
      }
    });

    expect(result).toEqual({
      authType: AuthUserTypeEnum.apikey,
      apiKeyType: ApiKeyTypeEnum.app,
      user: {
        userId: member.userId,
        username: expect.any(String)
      },
      team: {
        teamId: member.teamId,
        teamName: expect.any(String),
        tmbId: member.tmbId,
        role: null,
        permission: null
      },
      apiKey: {
        id: String(appKey._id),
        name: 'App Public Key',
        maskedKey: '******9876',
        boundAppId: String(app._id),
        boundAppName: 'Support Bot',
        authProxy: false,
        limit: {
          expiredTime: null,
          maxUsagePoints: -1,
          usagePoints: 0,
          remainingPoints: null
        }
      }
    });

    // 绑定应用删除后，应用 Key 应被拒绝。
    await updateOneAppDoc({
      filter: { _id: app._id },
      update: { $set: { deleteTime: new Date() } }
    });
    await expect(
      getWhoamiDetail({
        certificate: {
          userId: member.userId,
          teamId: member.teamId,
          tmbId: member.tmbId,
          authType: AuthUserTypeEnum.apikey,
          apiKeyId: String(appKey._id),
          apiKeyType: ApiKeyTypeEnum.app,
          boundAppId: String(app._id),
          isRoot: false
        }
      })
    ).rejects.toBe(AppErrEnum.unExist);
  });

  it('rejects missing API Key records and unsupported auth types', async () => {
    const { owner } = await getFakeUsers(1);

    await expect(
      getWhoamiDetail({
        certificate: {
          userId: owner.userId,
          teamId: owner.teamId,
          tmbId: owner.tmbId,
          authType: AuthUserTypeEnum.apikey,
          isRoot: false
        }
      })
    ).rejects.toBe(ERROR_ENUM.unAuthApiKey);

    await expect(
      getWhoamiDetail({
        certificate: {
          userId: owner.userId,
          teamId: owner.teamId,
          tmbId: owner.tmbId,
          authType: AuthUserTypeEnum.apikey,
          apiKeyId: new Types.ObjectId().toString(),
          isRoot: false
        }
      })
    ).rejects.toBe(ERROR_ENUM.unAuthApiKey);

    await expect(
      getWhoamiDetail({
        certificate: {
          userId: '',
          teamId: '',
          tmbId: '',
          authType: AuthUserTypeEnum.root,
          isRoot: true
        }
      })
    ).rejects.toBe(ERROR_ENUM.unAuthorization);
  });

  it('propagates database errors from team member lookup instead of returning unAuthorization or unAuthApiKey', async () => {
    const { owner } = await getFakeUsers(1);
    const keyDoc = await injectRepo(OpenApiRepoToken).create({
      data: {
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        type: ApiKeyTypeEnum.personal,
        apiKey: 'fastgpt-personal-db-err-5678',
        name: 'Personal DB Error Test'
      }
    });
    const dbError = new Error('MongoServerSelectionError: Server selection timed out');
    vi.spyOn(
      resolveRepoInstance(TeamMemberRepoToken),
      'findActiveOrPendingLeaveSessionById'
    ).mockRejectedValue(dbError);

    await expect(
      getWhoamiDetail({
        certificate: {
          userId: owner.userId,
          teamId: owner.teamId,
          tmbId: owner.tmbId,
          authType: AuthUserTypeEnum.token,
          isRoot: false,
          sessionId: `${owner.userId}:db-error`,
          session: makeLifecycle(`${owner.userId}:db-error`, 1000)
        }
      })
    ).rejects.toBe(dbError);

    await expect(
      getWhoamiDetail({
        certificate: {
          userId: owner.userId,
          teamId: owner.teamId,
          tmbId: owner.tmbId,
          authType: AuthUserTypeEnum.apikey,
          apiKeyId: String(keyDoc._id),
          apiKeyType: ApiKeyTypeEnum.personal,
          isRoot: false
        }
      })
    ).rejects.toBe(dbError);
  });
});
