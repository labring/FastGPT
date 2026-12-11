import { injectRepo } from '@fastgpt/dal/db/container';
import { OpenApiRepoToken } from '@fastgpt/dal/db/repos/openApi/repo';
import { OpenApiTagRepoToken } from '@fastgpt/dal/db/repos/openApiTag/repo';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import type { GetApiKeyListResponseType } from '@fastgpt/global/openapi/support/openapi/api';
import {
  TeamMemberCollectionName,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import { describe, expect, it } from 'vitest';
import handler from '@/pages/api/support/openapi/list';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { getFakeUsers, getRootUser } from '@test/datas/users';
import {
  createOpenApiKey,
  createOpenApiKeys,
  insertRawOpenApiDoc,
  insertRawOpenApiDocs
} from '@test/utils/openApiFixture';
import type { MockReqType } from '@test/mocks/request';
import { Call } from '@test/utils/request';

const openApiTagRepo = injectRepo(OpenApiTagRepoToken);
const openApiRepo = injectRepo(OpenApiRepoToken);
const callList = (props?: MockReqType<Record<string, never>, Record<string, unknown>>) =>
  Call<Record<string, never>, Record<string, unknown>, GetApiKeyListResponseType>(handler, props);

describe('support/openapi/list', () => {
  it('团队级 APIKey 列表对有复制权限的记录返回脱敏值和复制权限', async () => {
    const user = await getRootUser();
    await connectionMongo.connection
      .collection(TeamMemberCollectionName)
      .updateOne(
        { _id: new Types.ObjectId(user.tmbId) },
        { $set: { name: '当前成员', avatar: '/imgs/member.png' } }
      );
    await createOpenApiKey({
      type: ApiKeyTypeEnum.personal,
      teamId: user.teamId,
      tmbId: user.tmbId,
      apiKey: 'fastgpt-team-secret',
      name: 'team key'
    });

    const result = await callList({
      auth: user
    });

    expect(result.code).toBe(200);
    expect(result.data).toHaveLength(1);
    expect(result.data[0].apiKey).toBe('******cret');
    expect(result.data[0].canCopy).toBe(true);
    expect(result.data[0].authProxy).toBe(false);
    expect(result.data[0].sourceMember).toEqual({
      name: '当前成员',
      avatar: '/imgs/member.png',
      status: 'active'
    });
    expect(result.data[0]).not.toHaveProperty('tmbName');
  });

  it('团队级 APIKey 列表只返回当前登录成员自己的记录', async () => {
    const { manager, members } = await getFakeUsers(1);
    const [member] = members;

    await createOpenApiKeys([
      {
        type: ApiKeyTypeEnum.personal,
        teamId: manager.teamId,
        tmbId: manager.tmbId,
        apiKey: 'fastgpt-manager-secret',
        name: 'manager key'
      },
      {
        type: ApiKeyTypeEnum.personal,
        teamId: member.teamId,
        tmbId: member.tmbId,
        apiKey: 'fastgpt-member-secret',
        name: 'member key'
      }
    ]);

    const result = await callList({
      auth: manager
    });

    expect(result.code).toBe(200);
    expect(result.data).toHaveLength(1);
    expect(result.data[0].name).toBe('manager key');
    expect(result.data[0].apiKey).toBe('******cret');
    expect(result.data[0].canCopy).toBe(true);
  });

  it('应用列表包括其他成员的绑定 Key，个人列表不包括应用 Key', async () => {
    const { owner, members } = await getFakeUsers(1);
    const [member] = members;
    await connectionMongo.connection.collection(TeamMemberCollectionName).updateOne(
      { _id: new Types.ObjectId(member.tmbId) },
      {
        $set: { name: '归属成员', avatar: '/imgs/owner.png', status: TeamMemberStatusEnum.leave }
      }
    );
    const app = await MongoApp.create({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      name: 'test app',
      type: AppTypeEnum.simple
    });

    await insertRawOpenApiDocs([
      {
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        createTime: new Date('2024-01-01T00:00:00.000Z'),
        appId: new Types.ObjectId(String(app._id)),
        apiKey: 'fastgpt-app-secret',
        name: 'legacy app key',
        type: 'app'
      },
      {
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        createTime: new Date('2025-01-01T00:00:00.000Z'),
        apiKey: 'fastgpt-new-global-secret',
        name: 'new global key',
        type: 'personal'
      },
      {
        teamId: member.teamId,
        tmbId: member.tmbId,
        appId: new Types.ObjectId(String(app._id)),
        apiKey: 'fastgpt-member-app-secret',
        name: 'member legacy app key',
        type: 'app'
      }
    ]);

    const result = await callList({
      auth: owner,
      query: {
        type: 'app',
        appId: String(app._id)
      }
    });

    expect(result.code).toBe(200);
    expect(result.data).toHaveLength(2);
    expect(result.data.map((item) => item.name).sort()).toEqual([
      'legacy app key',
      'member legacy app key'
    ]);
    expect(result.data[0].apiKey).toBe('******cret');
    expect(result.data[0].canCopy).toBe(true);
    expect(result.data[0].authProxy).toBe(false);
    expect(result.data.find((item) => item.tmbId === member.tmbId)?.sourceMember).toEqual({
      name: '归属成员',
      avatar: '/imgs/owner.png',
      status: 'leave'
    });
    const personal = await callList({ auth: owner, query: { appId: String(app._id) } });
    expect(personal.data.map((item) => item.name)).toEqual(['new global key']);
  });

  it('团队级 APIKey 列表返回 authProxy 状态', async () => {
    const user = await getRootUser();
    await createOpenApiKey({
      type: ApiKeyTypeEnum.personal,
      teamId: user.teamId,
      tmbId: user.tmbId,
      apiKey: 'fastgpt-auth-proxy-secret',
      authProxy: true,
      name: 'team auth proxy key'
    });

    const result = await callList({
      auth: user
    });

    expect(result.code).toBe(200);
    expect(result.data).toHaveLength(1);
    expect(result.data[0].authProxy).toBe(true);
  });

  it('归属成员缺失时仍可管理应用 Key，且不返回伪造的成员信息', async () => {
    const {
      owner,
      members: [member]
    } = await getFakeUsers(1);
    const app = await MongoApp.create({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      name: 'app',
      type: AppTypeEnum.simple
    });
    await createOpenApiKey({
      teamId: owner.teamId,
      tmbId: member.tmbId,
      type: ApiKeyTypeEnum.app,
      appId: String(app._id),
      apiKey: 'missing-member-key'
    });
    await connectionMongo.connection
      .collection(TeamMemberCollectionName)
      .deleteOne({ _id: new Types.ObjectId(member.tmbId) });
    const result = await callList({
      auth: owner,
      query: { type: 'app', appId: String(app._id) }
    });
    expect(result.code).toBe(200);
    expect(result.data).toHaveLength(1);
    expect(result.data[0].sourceMember).toBeUndefined();
    expect(result.data[0]).not.toHaveProperty('tmbName');
  });

  it('归属成员存在但缺失 name 字段时仍返回 200 并回落格式化 sourceMember', async () => {
    const {
      owner,
      members: [member]
    } = await getFakeUsers(1);
    const app = await MongoApp.create({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      name: 'legacy-member-name-app',
      type: AppTypeEnum.simple
    });
    await createOpenApiKey({
      teamId: owner.teamId,
      tmbId: member.tmbId,
      type: ApiKeyTypeEnum.app,
      appId: String(app._id),
      apiKey: 'legacy-member-name-key'
    });
    await connectionMongo.connection.collection(TeamMemberCollectionName).updateOne(
      { _id: new Types.ObjectId(member.tmbId) },
      {
        $unset: { name: '' },
        $set: { avatar: '/imgs/legacy-member.png', status: 'future_status' }
      }
    );

    const result = await callList({
      auth: owner,
      query: { type: 'app', appId: String(app._id) }
    });
    expect(result.code).toBe(200);
    expect(result.data).toHaveLength(1);
    expect(result.data[0].sourceMember).toEqual({
      name: 'unknown',
      avatar: '/imgs/legacy-member.png',
      status: 'unknown'
    });
  });

  it('returns tags and filters APIKeys by keyword and tags', async () => {
    const user = await getRootUser();
    const [prodTag, customerTag] = await Promise.all([
      openApiTagRepo.create({
        data: {
          teamId: user.teamId,
          tmbId: user.tmbId,
          name: '生产环境',
          normalizedName: '生产环境',
          type: 'custom',
          order: 100
        }
      }),
      openApiTagRepo.create({
        data: {
          teamId: user.teamId,
          tmbId: user.tmbId,
          name: '客户 A',
          normalizedName: '客户 a',
          type: 'custom',
          order: 101
        }
      })
    ]);
    await createOpenApiKeys([
      {
        type: ApiKeyTypeEnum.personal,
        teamId: user.teamId,
        tmbId: user.tmbId,
        apiKey: 'fastgpt-production-secret',
        name: 'production customer key',
        tagIds: [prodTag._id, customerTag._id]
      },
      {
        type: ApiKeyTypeEnum.personal,
        teamId: user.teamId,
        tmbId: user.tmbId,
        apiKey: 'fastgpt-debug-secret',
        name: 'debug key',
        tagIds: [prodTag._id]
      }
    ]);

    const result = await callList({
      auth: user,
      query: {
        keyword: 'customer',
        tags: [String(prodTag._id), String(customerTag._id)]
      }
    });

    expect(result.code).toBe(200);
    expect(result.data).toHaveLength(1);
    expect(result.data[0].name).toBe('production customer key');
    expect(result.data[0].tagIds).toEqual([String(prodTag._id), String(customerTag._id)]);
    expect(result.data[0].tags.map((tag) => tag.name)).toEqual(['生产环境', '客户 A']);

    const commaQueryResult = await callList({
      auth: user,
      query: {
        tags: `${prodTag._id},${customerTag._id}`
      }
    });
    expect(commaQueryResult.code).toBe(200);
    expect(commaQueryResult.data.map((item) => item.name)).toEqual(['production customer key']);
  });

  it('filters APIKeys by key value keyword contains match', async () => {
    const user = await getRootUser();
    await createOpenApiKeys([
      {
        type: ApiKeyTypeEnum.personal,
        teamId: user.teamId,
        tmbId: user.tmbId,
        apiKey: 'fastgpt-search-value-secret',
        name: 'normal name'
      },
      {
        type: ApiKeyTypeEnum.personal,
        teamId: user.teamId,
        tmbId: user.tmbId,
        apiKey: 'fastgpt-other-secret',
        name: 'other name'
      }
    ]);

    const result = await callList({
      auth: user,
      query: {
        keyword: 'search-value'
      }
    });

    expect(result.code).toBe(200);
    expect(result.data).toHaveLength(1);
    expect(result.data[0].name).toBe('normal name');
    expect(result.data[0].apiKey).toBe('******cret');

    const discontinuousResult = await callList({
      auth: user,
      query: {
        keyword: 'searchsecret'
      }
    });

    expect(discontinuousResult.code).toBe(200);
    expect(discontinuousResult.data).toHaveLength(0);

    const shortKeyFragmentResult = await callList({
      auth: user,
      query: {
        keyword: 'val'
      }
    });

    expect(shortKeyFragmentResult.code).toBe(200);
    expect(shortKeyFragmentResult.data).toHaveLength(1);
    expect(shortKeyFragmentResult.data[0].name).toBe('normal name');
  });

  it('returns persisted appName snapshot without filling missing appName on list', async () => {
    const user = await getRootUser();
    const app = await MongoApp.create({
      teamId: user.teamId,
      tmbId: user.tmbId,
      name: '历史应用',
      type: AppTypeEnum.simple
    });
    const openapi = await createOpenApiKey({
      type: ApiKeyTypeEnum.app,
      teamId: user.teamId,
      tmbId: user.tmbId,
      appId: String(app._id),
      apiKey: 'fastgpt-legacy-appname-secret',
      name: 'legacy appName key'
    });
    await insertRawOpenApiDoc({
      type: ApiKeyTypeEnum.app,
      teamId: user.teamId,
      tmbId: user.tmbId,
      appId: new Types.ObjectId(String(app._id)),
      appName: '已有快照',
      apiKey: 'fastgpt-existing-appname-secret',
      name: 'existing appName key'
    });

    const result = await callList({
      auth: user,
      query: { type: 'app', appId: String(app._id) }
    });

    expect(result.code).toBe(200);
    expect(result.data.find((item) => item.name === 'legacy appName key')?.appName).toBeUndefined();
    expect(result.data.find((item) => item.name === 'existing appName key')?.appName).toBe(
      '已有快照'
    );

    const updated = await openApiRepo.findById({ id: openapi._id });
    expect(updated?.appName).toBeUndefined();
  });

  it('sorts personal keys by last used time without mixing bound keys', async () => {
    const user = await getRootUser();
    const app = await MongoApp.create({
      teamId: user.teamId,
      tmbId: user.tmbId,
      name: '排序应用',
      type: AppTypeEnum.simple
    });

    await createOpenApiKeys([
      {
        type: ApiKeyTypeEnum.app,
        teamId: user.teamId,
        tmbId: user.tmbId,
        appId: String(app._id),
        apiKey: 'fastgpt-app-old-used',
        name: 'app old used',
        lastUsedTime: new Date('2024-01-01T00:00:00.000Z')
      },
      {
        type: ApiKeyTypeEnum.personal,
        teamId: user.teamId,
        tmbId: user.tmbId,
        apiKey: 'fastgpt-global-new-used',
        name: 'global new used',
        lastUsedTime: new Date('2026-01-01T00:00:00.000Z')
      },
      {
        type: ApiKeyTypeEnum.personal,
        teamId: user.teamId,
        tmbId: user.tmbId,
        apiKey: 'fastgpt-global-middle-used',
        name: 'global middle used',
        lastUsedTime: new Date('2025-01-01T00:00:00.000Z')
      }
    ]);

    const result = await callList({
      auth: user,
      query: {
        appId: String(app._id),
        sortBy: 'lastUsedTime'
      }
    });

    expect(result.code).toBe(200);
    expect(result.data.map((item) => item.name)).toEqual(['global new used', 'global middle used']);
  });

  it('sorts by remaining points ascending with unlimited keys last', async () => {
    const user = await getRootUser();
    const app = await MongoApp.create({
      teamId: user.teamId,
      tmbId: user.tmbId,
      name: '积分排序应用',
      type: AppTypeEnum.simple
    });

    await createOpenApiKeys([
      {
        type: ApiKeyTypeEnum.app,
        teamId: user.teamId,
        tmbId: user.tmbId,
        appId: String(app._id),
        apiKey: 'fastgpt-app-limited',
        name: 'app limited remaining',
        usagePoints: 95,
        limit: {
          maxUsagePoints: 100
        }
      },
      {
        type: ApiKeyTypeEnum.app,
        teamId: user.teamId,
        tmbId: user.tmbId,
        appId: String(app._id),
        apiKey: 'fastgpt-app-unlimited',
        name: 'app unlimited remaining',
        usagePoints: 999,
        limit: {
          maxUsagePoints: -1
        }
      },
      {
        type: ApiKeyTypeEnum.personal,
        teamId: user.teamId,
        tmbId: user.tmbId,
        apiKey: 'fastgpt-low-remaining',
        name: 'low remaining',
        usagePoints: 90,
        limit: {
          maxUsagePoints: 100
        }
      },
      {
        type: ApiKeyTypeEnum.personal,
        teamId: user.teamId,
        tmbId: user.tmbId,
        apiKey: 'fastgpt-high-remaining',
        name: 'high remaining',
        usagePoints: 10,
        limit: {
          maxUsagePoints: 100
        }
      },
      {
        type: ApiKeyTypeEnum.personal,
        teamId: user.teamId,
        tmbId: user.tmbId,
        apiKey: 'fastgpt-unlimited',
        name: 'unlimited remaining',
        usagePoints: 999,
        limit: {
          maxUsagePoints: -1
        }
      }
    ]);

    const result = await callList({
      auth: user,
      query: {
        appId: String(app._id),
        sortBy: 'remainingPoints'
      }
    });

    expect(result.code).toBe(200);
    expect(result.data.map((item) => item.name)).toEqual([
      'low remaining',
      'high remaining',
      'unlimited remaining'
    ]);
  });

  it('returns disabled status and marks disabled keys as non-copyable', async () => {
    const user = await getRootUser();
    await createOpenApiKeys([
      {
        type: ApiKeyTypeEnum.personal,
        teamId: user.teamId,
        tmbId: user.tmbId,
        apiKey: 'fastgpt-active-list-key',
        name: 'active key'
      },
      {
        type: ApiKeyTypeEnum.personal,
        teamId: user.teamId,
        tmbId: user.tmbId,
        apiKey: 'fastgpt-disabled-list-key',
        name: 'disabled key',
        disabled: true
      }
    ]);

    const result = await callList({
      auth: user,
      query: {}
    });

    expect(result.code).toBe(200);
    expect(result.data.find((item) => item.name === 'active key')).toMatchObject({
      disabled: false,
      canCopy: true
    });
    expect(result.data.find((item) => item.name === 'disabled key')).toMatchObject({
      disabled: true,
      canCopy: false
    });
  });
});
