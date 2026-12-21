import { setTestProLicense } from '../../utils/instanceConfig';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AccountCancellationRepoToken } from '@fastgpt/dal/db/repos/accountCancellation/repo';
import { OpenApiRepoToken } from '@fastgpt/dal/db/repos/openApi/repo';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { UserErrEnum } from '@fastgpt/global/common/error/code/user';
import { AccountCancellationStatus } from '@fastgpt/global/support/user/account/cancellation/constants';
import { Types } from 'mongoose';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { connectionMongo } from '@fastgpt/service/common/mongo';
import {
  TeamMemberCollectionName,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import type { OpenApiSchema } from '@fastgpt/global/support/openapi/type';
import {
  clearOpenApiCollection,
  createOpenApiKey,
  createOpenApiKeys,
  insertRawOpenApiDoc,
  OPEN_API_COLLECTION_NAME
} from '@test/utils/openApiFixture';

import {
  assertOpenApiLimit,
  authOpenApiKey,
  resolveOpenApiCredential
} from '@fastgpt/service/support/openapi/auth';

const { parseHeaderCert } = await vi.importActual<
  typeof import('@fastgpt/service/support/permission/auth/common')
>('@fastgpt/service/support/permission/auth/common');

const teamId = new Types.ObjectId().toString();
const tmbId = new Types.ObjectId().toString();
const appId = new Types.ObjectId().toString();
const parsedAppId = new Types.ObjectId().toString();

const teamApiKey = {
  type: ApiKeyTypeEnum.personal,
  teamId,
  tmbId,
  apiKey: 'fastgpt-team',
  name: 'team key'
};

const legacyAppApiKey = {
  teamId,
  tmbId,
  apiKey: 'fastgpt-app',
  appId,
  name: 'legacy app key'
};

const originalInstanceConfig = global.systemInstanceConfig;

describe('assertOpenApiLimit', () => {
  it.each([
    { maxUsagePoints: undefined, usagePoints: 100, overLimit: false },
    { maxUsagePoints: -1, usagePoints: 100, overLimit: false },
    { maxUsagePoints: 0, usagePoints: 0, overLimit: true },
    { maxUsagePoints: 0, usagePoints: 0.001, overLimit: true },
    { maxUsagePoints: 1, usagePoints: 0.5, overLimit: false },
    { maxUsagePoints: 1, usagePoints: 1, overLimit: true },
    { maxUsagePoints: 1, usagePoints: 1.001, overLimit: true }
  ])('enforces quota boundaries: %j', ({ maxUsagePoints, usagePoints, overLimit }) => {
    const openApi: OpenApiSchema = {
      ...teamApiKey,
      _id: '68ad85a7463006c963799a00',
      createTime: new Date(),
      usagePoints,
      limit: maxUsagePoints === undefined ? undefined : { maxUsagePoints }
    };

    if (overLimit) {
      expect(() => assertOpenApiLimit(openApi)).toThrow('API Key is over usage');
    } else {
      expect(() => assertOpenApiLimit(openApi)).not.toThrow();
    }
  });
});

describe('openapi auth', () => {
  let updateApiKeyUsedTimeSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    setTestProLicense(true);
    await clearOpenApiCollection();
    await injectRepo(OpenApiRepoToken).findByApiKey({ apiKey: '' });
    const openApiModel = connectionMongo.connection.models[OPEN_API_COLLECTION_NAME];
    updateApiKeyUsedTimeSpy = vi.spyOn(openApiModel, 'updateOne');
    const userRepo = injectRepo(UserRepoToken);
    const ownerId =
      (await userRepo.findIdByUsername({ username: 'openapi-auth-default-owner' })) ??
      (
        await userRepo.create({
          data: { username: 'openapi-auth-default-owner', password: 'password' }
        })
      )._id;
    await connectionMongo.connection.collection('teams').updateOne(
      { _id: new Types.ObjectId(teamId) },
      {
        $set: {
          ownerId: new Types.ObjectId(ownerId),
          name: 'openapi default team',
          deleteTime: null
        }
      },
      { upsert: true }
    );
    await connectionMongo.connection.collection(TeamMemberCollectionName).updateOne(
      { _id: new Types.ObjectId(tmbId) },
      {
        $set: {
          teamId: new Types.ObjectId(teamId),
          userId: new Types.ObjectId(ownerId),
          status: TeamMemberStatusEnum.active
        }
      },
      { upsert: true }
    );
  });

  afterAll(() => {
    global.systemInstanceConfig = originalInstanceConfig;
  });

  it('解析 APIKey 兼容凭证时只把 ObjectId 后缀识别为 appId', () => {
    expect(resolveOpenApiCredential(`fastgpt-team-${parsedAppId}`)).toEqual({
      apikey: 'fastgpt-team',
      parsedAppId
    });

    expect(resolveOpenApiCredential(`fastgpt-team-${parsedAppId.toUpperCase()}`)).toEqual({
      apikey: 'fastgpt-team',
      parsedAppId
    });

    expect(resolveOpenApiCredential('fastgpt-team-app1')).toEqual({
      apikey: 'fastgpt-team-app1',
      parsedAppId: ''
    });
  });

  it('系统 APIKey 鉴权返回真实 key 和空兼容 appId', async () => {
    const openApi = await createOpenApiKey(teamApiKey);

    const result = await authOpenApiKey({
      apikey: 'fastgpt-team'
    });

    expect(result).toEqual({
      apikey: 'fastgpt-team',
      apiKeyId: String(openApi._id),
      teamId,
      tmbId,
      apiKeyType: ApiKeyTypeEnum.personal,
      boundAppId: undefined,
      legacyAppId: '',
      parsedAppId: '',
      authProxy: false,
      sourceName: 'team key'
    });
    expect(updateApiKeyUsedTimeSpy).toHaveBeenCalledTimes(1);
    expect(updateApiKeyUsedTimeSpy.mock.calls[0]?.[0]).toEqual({
      _id: new Types.ObjectId(openApi._id)
    });
  });

  it('历史带默认应用的 Key 仍按个人凭证鉴权，不获得强绑定授权', async () => {
    // 用原始集合模拟旧版缺少 type 的记录，保留历史数据兼容验证。
    const openApi = await insertRawOpenApiDoc(legacyAppApiKey);

    await expect(
      authOpenApiKey({ apikey: 'fastgpt-app', authApiKey: false, authAppApiKey: true })
    ).rejects.toBe(ERROR_ENUM.unAuthApiKey);
    const result = await authOpenApiKey({ apikey: 'fastgpt-app' });

    expect(result).toEqual({
      apikey: 'fastgpt-app',
      apiKeyId: String(openApi._id),
      teamId,
      tmbId,
      apiKeyType: ApiKeyTypeEnum.personal,
      boundAppId: undefined,
      legacyAppId: appId,
      parsedAppId: '',
      authProxy: false,
      sourceName: 'legacy app key'
    });
  });

  it('Bearer apiKey-appId 用真实 key 查库并返回 parsedAppId', async () => {
    const user = await injectRepo(UserRepoToken).create({
      data: { username: 'api-key-user', password: 'password' }
    });
    const team = await injectRepo(TeamRepoToken).create({
      data: { name: 'API Key team', ownerId: user._id }
    });
    const member = await injectRepo(TeamMemberRepoToken).create({
      data: {
        teamId: String(team._id),
        userId: String(user._id),
        status: TeamMemberStatusEnum.active
      }
    });
    await createOpenApiKey({
      ...teamApiKey,
      teamId: String(team._id),
      tmbId: String(member._id)
    });

    const result = await parseHeaderCert({
      req: {
        headers: {
          authorization: `Bearer fastgpt-team-${parsedAppId}`
        }
      } as any,
      authApiKey: true
    });

    expect(result).toMatchObject({
      teamId: String(team._id),
      tmbId: String(member._id),
      appId: '',
      legacyAppId: '',
      parsedAppId,
      apikey: 'fastgpt-team',
      authType: AuthUserTypeEnum.apikey
    });
  });

  it.each([AccountCancellationStatus.pending, AccountCancellationStatus.finalizing])(
    'API Key 会拦截成员本人处于 %s 的请求',
    async (status) => {
      const userRepo = injectRepo(UserRepoToken);
      const owner = await userRepo.create({
        data: {
          username: `api-key-member-cancellation-owner-${new Types.ObjectId()}`,
          password: 'password'
        }
      });
      const user = await userRepo.create({
        data: {
          username: `api-key-member-cancellation-user-${new Types.ObjectId()}`,
          password: 'password'
        }
      });
      const team = await injectRepo(TeamRepoToken).create({
        data: {
          name: `API Key member cancellation ${status}`,
          ownerId: owner._id
        }
      });
      const member = await injectRepo(TeamMemberRepoToken).create({
        data: {
          teamId: String(team._id),
          userId: String(user._id),
          status: TeamMemberStatusEnum.active
        }
      });
      const apiKey = `fastgpt-member-cancellation-${status}`;
      await createOpenApiKey({
        ...teamApiKey,
        apiKey,
        teamId: String(team._id),
        tmbId: String(member._id)
      });
      await injectRepo(AccountCancellationRepoToken).create({
        data: { userId: String(user._id), status, requestedAt: new Date() }
      });

      await expect(
        parseHeaderCert({
          req: { headers: { authorization: `Bearer ${apiKey}` } } as any,
          authApiKey: true
        })
      ).rejects.toThrow(UserErrEnum.accountCancellationPending);
    }
  );

  it.each([AccountCancellationStatus.pending, AccountCancellationStatus.finalizing])(
    'API Key 会拦截团队 owner 处于 %s 的请求',
    async (status) => {
      const userRepo = injectRepo(UserRepoToken);
      const owner = await userRepo.create({
        data: {
          username: `api-key-owner-cancellation-${new Types.ObjectId()}`,
          password: 'password'
        }
      });
      const user = await userRepo.create({
        data: {
          username: `api-key-owner-cancellation-member-${new Types.ObjectId()}`,
          password: 'password'
        }
      });
      const team = await injectRepo(TeamRepoToken).create({
        data: {
          name: `API Key owner cancellation ${status}`,
          ownerId: owner._id
        }
      });
      const member = await injectRepo(TeamMemberRepoToken).create({
        data: {
          teamId: String(team._id),
          userId: String(user._id),
          status: TeamMemberStatusEnum.active
        }
      });
      const apiKey = `fastgpt-owner-cancellation-${status}`;
      await createOpenApiKey({
        ...teamApiKey,
        apiKey,
        teamId: String(team._id),
        tmbId: String(member._id)
      });
      await injectRepo(AccountCancellationRepoToken).create({
        data: { userId: String(owner._id), status, requestedAt: new Date() }
      });

      await expect(
        parseHeaderCert({
          req: { headers: { authorization: `Bearer ${apiKey}` } } as any,
          authApiKey: true
        })
      ).rejects.toThrow(TeamErrEnum.accountCancellationPending);
    }
  );

  it('Bearer apiKey-appId 仍把限额和 lastUsedTime 更新到真实 key', async () => {
    const openApi = await createOpenApiKey(teamApiKey);

    await authOpenApiKey({
      apikey: `fastgpt-team-${parsedAppId}`
    });

    expect(updateApiKeyUsedTimeSpy.mock.calls[0]?.[0]).toEqual({
      _id: new Types.ObjectId(openApi._id)
    });
  });

  it('authApiKey=false 时拒绝且不消耗额度', async () => {
    await createOpenApiKey(teamApiKey);

    await expect(
      authOpenApiKey({
        apikey: 'fastgpt-team',
        authApiKey: false
      })
    ).rejects.toBe(ERROR_ENUM.unAuthApiKey);

    expect(updateApiKeyUsedTimeSpy).not.toHaveBeenCalled();
  });

  it('完整 key 不存在时拒绝且不消耗额度', async () => {
    await createOpenApiKey(teamApiKey);

    await expect(
      parseHeaderCert({
        req: {
          headers: {
            authorization: 'Bearer fastgpt-missing'
          }
        } as any,
        authApiKey: true
      })
    ).rejects.toBe(ERROR_ENUM.unAuthApiKey);

    expect(updateApiKeyUsedTimeSpy).not.toHaveBeenCalled();
  });

  it('商业版拒绝已过期的 API Key', async () => {
    await createOpenApiKey({
      ...teamApiKey,
      apiKey: 'fastgpt-expired',
      limit: {
        expiredTime: new Date(Date.now() - 1000),
        maxUsagePoints: -1
      }
    });

    await expect(authOpenApiKey({ apikey: 'fastgpt-expired' })).rejects.toMatchObject({
      name: 'UserError',
      message: expect.stringContaining('is expired')
    });
    expect(updateApiKeyUsedTimeSpy).not.toHaveBeenCalled();
  });

  it('商业版拒绝超过用量额度的 API Key', async () => {
    await createOpenApiKey({
      ...teamApiKey,
      apiKey: 'fastgpt-over-usage',
      usagePoints: 2,
      limit: {
        maxUsagePoints: 1
      }
    });

    await expect(authOpenApiKey({ apikey: 'fastgpt-over-usage' })).rejects.toMatchObject({
      name: 'UserError',
      message: expect.stringContaining('is over usage')
    });
    expect(updateApiKeyUsedTimeSpy).not.toHaveBeenCalled();
  });

  it('社区版保持历史行为，不执行商业版 API Key 限额校验', async () => {
    setTestProLicense(false);
    await createOpenApiKey({
      ...teamApiKey,
      apiKey: 'fastgpt-community-expired',
      limit: {
        expiredTime: new Date(Date.now() - 1000),
        maxUsagePoints: -1
      }
    });

    await expect(authOpenApiKey({ apikey: 'fastgpt-community-expired' })).resolves.toMatchObject({
      apikey: 'fastgpt-community-expired'
    });
    expect(updateApiKeyUsedTimeSpy).toHaveBeenCalledTimes(1);
  });

  const createMemberWithKeys = async (status: TeamMemberStatusEnum) => {
    const suffix = `${status}-${new Types.ObjectId()}`;
    const user = await injectRepo(UserRepoToken).create({
      data: { username: `api-key-${suffix}`, password: 'password' }
    });
    const team = await injectRepo(TeamRepoToken).create({
      data: { name: `Team ${suffix}`, ownerId: user._id }
    });
    const member = await injectRepo(TeamMemberRepoToken).create({
      data: { teamId: String(team._id), userId: String(user._id), status }
    });
    const personalKey = `fastgpt-personal-${status}`;
    const appKey = `fastgpt-app-${status}`;
    await createOpenApiKeys([
      {
        ...teamApiKey,
        apiKey: personalKey,
        teamId: String(team._id),
        tmbId: String(member._id),
        authProxy: true
      },
      {
        type: ApiKeyTypeEnum.app,
        appId,
        apiKey: appKey,
        name: 'app key',
        teamId: String(team._id),
        tmbId: String(member._id)
      }
    ]);
    return { team, member, personalKey, appKey };
  };

  const authBearer = (key: string) =>
    parseHeaderCert({
      req: { headers: { authorization: `Bearer ${key}` } } as any,
      authApiKey: true
    });

  it.each([TeamMemberStatusEnum.forbidden, TeamMemberStatusEnum.leave])(
    '归属成员处于 %s 时统一拒绝个人 Key（含 authProxy），应用 Key 独立可用，恢复 active 后个人 Key 重新可用',
    async (inactiveStatus) => {
      const { team, member, personalKey, appKey } = await createMemberWithKeys(inactiveStatus);

      await expect(authOpenApiKey({ apikey: personalKey })).rejects.toBe(ERROR_ENUM.unAuthApiKey);
      await expect(authBearer(personalKey)).rejects.toBe(ERROR_ENUM.unAuthApiKey);
      expect(updateApiKeyUsedTimeSpy).not.toHaveBeenCalled();

      await expect(
        authOpenApiKey({ apikey: appKey, authApiKey: false, authAppApiKey: true })
      ).resolves.toMatchObject({ apiKeyType: ApiKeyTypeEnum.app, boundAppId: appId });

      await injectRepo(TeamMemberRepoToken).updateStatusByIdAndUser({
        id: member._id,
        userId: member.userId,
        status: TeamMemberStatusEnum.active,
        updateTime: new Date()
      });
      await expect(authBearer(personalKey)).resolves.toMatchObject({
        teamId: String(team._id),
        tmbId: String(member._id),
        apiKeyAuthProxy: true,
        authType: AuthUserTypeEnum.apikey
      });
    }
  );

  it('返回 APIKey 是否开启 authProxy', async () => {
    await createOpenApiKey({
      ...teamApiKey,
      apiKey: 'fastgpt-team-auth-proxy',
      authProxy: true
    });
    expect((await authOpenApiKey({ apikey: 'fastgpt-team-auth-proxy' })).authProxy).toBe(true);
  });

  it.each([true, false])(
    '已停用的 API Key 在商业版/社区版（isPlus=%s）均被拒绝且不更新最后使用时间',
    async (isPlus) => {
      setTestProLicense(isPlus);
      const apikey = `fastgpt-disabled-${isPlus}`;
      await createOpenApiKey({ ...teamApiKey, apiKey: apikey, disabled: true });

      await expect(authOpenApiKey({ apikey })).rejects.toBe(ERROR_ENUM.unAuthApiKey);
      await expect(authBearer(apikey)).rejects.toBe(ERROR_ENUM.unAuthApiKey);
      expect(updateApiKeyUsedTimeSpy).not.toHaveBeenCalled();
    }
  );

  it('pendingLeave 暂存态放行个人 Key 而拦截默认 Web 查询；禁前已停用时全链路拒绝', async () => {
    const { getTmbInfoByTmbId } = await import('@fastgpt/service/support/user/team/controller');
    const { team, member, personalKey } = await createMemberWithKeys(
      TeamMemberStatusEnum.pendingLeave
    );

    await expect(authOpenApiKey({ apikey: personalKey })).resolves.toMatchObject({
      teamId: String(team._id),
      tmbId: String(member._id),
      apiKeyType: ApiKeyTypeEnum.personal,
      authProxy: true
    });
    await expect(authBearer(personalKey)).resolves.toMatchObject({
      tmbId: String(member._id),
      authType: AuthUserTypeEnum.apikey
    });
    await expect(getTmbInfoByTmbId({ tmbId: String(member._id) })).rejects.toBe(
      TeamErrEnum.unAuthTeam
    );
    await expect(
      getTmbInfoByTmbId({ tmbId: String(member._id), allowPendingLeave: true })
    ).resolves.toMatchObject({ status: TeamMemberStatusEnum.pendingLeave });

    // 进入 pendingLeave 前已被管理员停用时，个人 Key 与下游放行链均持续拒绝。
    await injectRepo(TeamMemberRepoToken).batchUpdateStatusByIds({
      teamId: String(team._id),
      ids: [member._id],
      expectedStatus: TeamMemberStatusEnum.pendingLeave,
      status: TeamMemberStatusEnum.pendingLeave,
      setForbiddenBeforePendingLeave: true,
      updateTime: new Date()
    });
    await expect(authOpenApiKey({ apikey: personalKey })).rejects.toBe(ERROR_ENUM.unAuthApiKey);
    await expect(authBearer(personalKey)).rejects.toBe(ERROR_ENUM.unAuthApiKey);
    await expect(
      getTmbInfoByTmbId({ tmbId: String(member._id), allowPendingLeave: true })
    ).rejects.toBe(TeamErrEnum.unAuthTeam);
  });
});
