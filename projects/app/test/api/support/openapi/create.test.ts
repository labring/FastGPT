import { injectRepo } from '@fastgpt/dal/db/container';
import { OpenApiTagRepoToken } from '@fastgpt/dal/db/repos/openApiTag/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { Types } from '@fastgpt/service/common/mongo';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import type { EditApiKeyProps } from '@/global/support/openapi/api';
import * as createapi from '@/pages/api/support/openapi/create';
import { TeamApikeyCreatePermissionVal } from '@fastgpt/global/support/permission/user/constant';
import { insertAppDoc, insertAppDocs, updateOneAppDoc } from '@test/utils/appFixture';
import { insertResourcePermissionDoc } from '@test/utils/resourcePermissionFixture';
import { getFakeUsers } from '@test/datas/users';
import {
  countOpenApiDocs,
  createOpenApiKeys,
  findOneOpenApiDoc,
  insertRawOpenApiDoc
} from '@test/utils/openApiFixture';
import { Call } from '@test/utils/request';
import { beforeEach, describe, it, expect, vi } from 'vitest';
import { OpenApiErrEnum } from '@fastgpt/global/common/error/code/openapi';
import { resolveSystemInstanceConfig } from '@fastgpt/global/common/system/config/schema';

const openApiTagRepo = injectRepo(OpenApiTagRepoToken);

const lock = vi.hoisted(() => ({ beforeCreate: undefined as undefined | (() => Promise<void>) }));
vi.mock('@fastgpt/service/support/user/lock', () => ({
  withTeamLock: vi.fn(async (_teamId, fn) => {
    await lock.beforeCreate?.();
    return fn();
  })
}));

describe('support/openapi/create', () => {
  beforeEach(() => {
    global.systemInstanceConfig = resolveSystemInstanceConfig({});
    lock.beforeCreate = undefined;
  });

  it('creates personal and app keys with explicit immutable types', async () => {
    const users = await getFakeUsers(2);
    await insertResourcePermissionDoc({
      resourceType: 'team',
      teamId: users.members[0].teamId,
      resourceId: null,
      tmbId: users.members[0].tmbId,
      permission: TeamApikeyCreatePermissionVal
    });

    const res = await Call<EditApiKeyProps>(createapi.default, {
      auth: users.members[0],
      body: {
        name: 'system key',
        limit: {
          maxUsagePoints: 1000
        }
      }
    });
    expect(res.error).toBeUndefined();
    expect(res.code).toBe(200);

    const systemKey = await findOneOpenApiDoc({
      teamId: users.members[0].teamId,
      tmbId: users.members[0].tmbId,
      name: 'system key'
    });
    expect(systemKey?.appId).toBeUndefined();

    const app = await insertAppDoc({
      name: 'a',
      type: 'simple',
      tmbId: users.members[1].tmbId,
      teamId: users.members[1].teamId
    });
    const res2 = await Call<EditApiKeyProps>(createapi.default, {
      auth: users.members[1],
      body: {
        type: 'app',
        appId: String(app._id).toUpperCase(),
        name: 'legacy appId input key',
        limit: {
          maxUsagePoints: 1000
        }
      } as EditApiKeyProps
    });
    expect(res2.error).toBeUndefined();
    expect(res2.code).toBe(200);

    const legacyInputKey = await findOneOpenApiDoc({
      teamId: users.members[1].teamId,
      tmbId: users.members[1].tmbId,
      name: 'legacy appId input key'
    });
    expect(legacyInputKey?.appId).toBeInstanceOf(Types.ObjectId);
    expect(String(legacyInputKey?.appId)).toBe(String(app._id));
    expect(legacyInputKey?.type).toBe('app');
  });

  it('counts legacy default-app keys as personal quota and keeps explicit app quotas independent', async () => {
    const { owner, members } = await getFakeUsers(1);
    const [app, otherApp] = await insertAppDocs(
      ['quota app', 'other app'].map((name) => ({
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        name,
        type: 'simple'
      }))
    );
    const appId = String(app._id);
    await createOpenApiKeys(
      Array.from({ length: 99 }, (_, index) => ({
        teamId: owner.teamId,
        tmbId: members[0].tmbId,
        type: ApiKeyTypeEnum.app,
        appId,
        apiKey: `quota-key-${index}`
      }))
    );
    await insertRawOpenApiDoc({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      type: ApiKeyTypeEnum.personal,
      appId: new Types.ObjectId(appId),
      apiKey: 'migrated-default-app-quota'
    });
    global.systemInstanceConfig!.auth.openApiKeyMaxCount = 2;

    const personal = await Call(createapi.default, {
      auth: owner,
      body: { name: 'personal alongside one legacy default-app key' }
    });
    expect(personal.error).toBeUndefined();
    const last = await Call(createapi.default, {
      auth: owner,
      body: { type: 'app', appId, name: '100th app key with full personal quota' }
    });
    expect(last.error).toBeUndefined();
    const result = await Call(createapi.default, {
      auth: owner,
      body: { type: 'app', appId, name: '101st app key' }
    });
    expect(result.error).toBe(OpenApiErrEnum.exceedLimit);
    expect(await countOpenApiDocs({ appId })).toBe(101);

    const other = await Call(createapi.default, {
      auth: owner,
      body: { type: 'app', appId: String(otherApp._id), name: 'other app has its own quota' }
    });
    expect(other.error).toBeUndefined();
    const extraPersonal = await Call(createapi.default, {
      auth: owner,
      body: { name: 'personal quota includes the historical key' }
    });
    expect(extraPersonal.error).toBe(OpenApiErrEnum.exceedLimit);
    expect(await countOpenApiDocs({ tmbId: owner.tmbId, type: 'personal' })).toBe(2);
  });

  it('rechecks membership inside the team lease after a completed handover', async () => {
    const users = await getFakeUsers(1);
    const member = users.members[0];
    await insertResourcePermissionDoc({
      resourceType: 'team',
      teamId: member.teamId,
      resourceId: null,
      tmbId: member.tmbId,
      permission: TeamApikeyCreatePermissionVal
    });
    const app = await insertAppDoc({
      name: 'owned app',
      type: 'simple',
      teamId: member.teamId,
      tmbId: member.tmbId
    });
    lock.beforeCreate = async () => {
      await updateOneAppDoc({
        filter: { _id: app._id },
        update: { $set: { tmbId: users.owner.tmbId } }
      });
      await injectRepo(TeamMemberRepoToken).updateStatusByIdAndUser({
        id: member.tmbId,
        userId: member.userId,
        status: TeamMemberStatusEnum.leave,
        updateTime: new Date()
      });
    };
    const res = await Call(createapi.default, {
      auth: member,
      body: { type: 'app', appId: String(app._id), name: 'late key' }
    });
    expect(res.error).toBeDefined();
    expect(await countOpenApiDocs({ appId: String(app._id) })).toBe(0);
  });

  it('rechecks membership inside the team lease when creating a personal API key after a completed handover', async () => {
    const users = await getFakeUsers(1);
    const member = users.members[0];
    await insertResourcePermissionDoc({
      resourceType: 'team',
      teamId: member.teamId,
      resourceId: null,
      tmbId: member.tmbId,
      permission: TeamApikeyCreatePermissionVal
    });
    lock.beforeCreate = async () => {
      await injectRepo(TeamMemberRepoToken).updateStatusByIdAndUser({
        id: member.tmbId,
        userId: member.userId,
        status: TeamMemberStatusEnum.leave,
        updateTime: new Date()
      });
    };

    const res = await Call(createapi.default, {
      auth: member,
      body: { name: 'late personal key' }
    });

    expect(res.error).toBeDefined();
    expect(await countOpenApiDocs({ tmbId: member.tmbId })).toBe(0);
  });

  it('team owner can create global APIKey with authProxy enabled', async () => {
    const users = await getFakeUsers(1);

    const res = await Call<EditApiKeyProps>(createapi.default, {
      auth: users.owner,
      body: {
        name: 'owner auth proxy key',
        authProxy: true,
        limit: {
          maxUsagePoints: 1000
        }
      }
    });

    expect(res.error).toBeUndefined();
    expect(res.code).toBe(200);

    const openapi = await findOneOpenApiDoc({
      teamId: users.owner.teamId,
      name: 'owner auth proxy key'
    });
    expect(openapi?.authProxy).toBe(true);
  });

  it('non-owner cannot enable authProxy when creating global APIKey', async () => {
    const users = await getFakeUsers(1);
    await insertResourcePermissionDoc({
      resourceType: 'team',
      teamId: users.members[0].teamId,
      resourceId: null,
      tmbId: users.members[0].tmbId,
      permission: TeamApikeyCreatePermissionVal
    });

    const res = await Call<EditApiKeyProps>(createapi.default, {
      auth: users.members[0],
      body: {
        name: 'member auth proxy key',
        authProxy: true,
        limit: {
          maxUsagePoints: 1000
        }
      }
    });

    expect(res.code).toBe(500);
    expect(await findOneOpenApiDoc({ name: 'member auth proxy key' })).toBeNull();
  });

  it('rejects appId on a personal credential', async () => {
    const users = await getFakeUsers(1);
    const app = await insertAppDoc({
      name: 'auth proxy app',
      type: 'simple',
      tmbId: users.owner.tmbId,
      teamId: users.owner.teamId
    });

    const res = await Call<EditApiKeyProps>(createapi.default, {
      auth: users.owner,
      body: {
        appId: String(app._id),
        name: 'app auth proxy key',
        authProxy: true,
        limit: {
          maxUsagePoints: 1000
        }
      } as EditApiKeyProps
    });

    expect(res.code).toBe(500);

    const openapi = await findOneOpenApiDoc({
      teamId: users.owner.teamId,
      tmbId: users.owner.tmbId,
      name: 'app auth proxy key'
    });
    expect(openapi).toBeNull();
  });

  it('uses auth.openApiKeyMaxCount from instance config as create limit', async () => {
    global.systemInstanceConfig!.auth.openApiKeyMaxCount = 1;
    const users = await getFakeUsers(1);
    await insertResourcePermissionDoc({
      resourceType: 'team',
      teamId: users.members[0].teamId,
      resourceId: null,
      tmbId: users.members[0].tmbId,
      permission: TeamApikeyCreatePermissionVal
    });

    const firstRes = await Call<EditApiKeyProps>(createapi.default, {
      auth: users.members[0],
      body: {
        name: 'first env limited key',
        limit: {
          maxUsagePoints: 1000
        }
      }
    });
    expect(firstRes.code).toBe(200);

    const secondRes = await Call<EditApiKeyProps>(createapi.default, {
      auth: users.members[0],
      body: {
        name: 'second env limited key',
        limit: {
          maxUsagePoints: 1000
        }
      }
    });

    expect(secondRes.code).toBe(500);
    expect(await findOneOpenApiDoc({ name: 'second env limited key' })).toBeNull();
  });

  it('limits APIKey name to 50 chars', async () => {
    const users = await getFakeUsers(1);
    const allowedName = 'a'.repeat(50);
    const rejectedName = 'b'.repeat(51);

    const allowed = await Call<EditApiKeyProps>(createapi.default, {
      auth: users.owner,
      body: {
        name: allowedName,
        limit: {
          maxUsagePoints: 1000
        }
      }
    });
    const rejected = await Call<EditApiKeyProps>(createapi.default, {
      auth: users.owner,
      body: {
        name: rejectedName,
        limit: {
          maxUsagePoints: 1000
        }
      }
    });

    expect(allowed.code).toBe(200);
    expect(rejected.code).toBe(500);
    expect(await findOneOpenApiDoc({ name: allowedName })).not.toBeNull();
    expect(await findOneOpenApiDoc({ name: rejectedName })).toBeNull();
  });

  it('rejects empty APIKey name after trimming', async () => {
    const users = await getFakeUsers(1);

    const res = await Call<EditApiKeyProps>(createapi.default, {
      auth: users.owner,
      body: {
        name: '   ',
        limit: {
          maxUsagePoints: 1000
        }
      }
    });

    expect(res.code).toBe(500);
    expect(await findOneOpenApiDoc({ name: '   ' })).toBeNull();
  });

  it('creates APIKey with tags that belong to current member', async () => {
    const users = await getFakeUsers(1);
    const [member] = users.members;
    await insertResourcePermissionDoc({
      resourceType: 'team',
      teamId: member.teamId,
      resourceId: null,
      tmbId: member.tmbId,
      permission: TeamApikeyCreatePermissionVal
    });
    const tag = await openApiTagRepo.create({
      data: {
        teamId: member.teamId,
        tmbId: member.tmbId,
        name: '生产',
        normalizedName: '生产',
        type: 'custom',
        order: 100
      }
    });

    const res = await Call<EditApiKeyProps>(createapi.default, {
      auth: member,
      body: {
        name: 'tagged key',
        tags: [tag._id],
        limit: {
          maxUsagePoints: 1000
        }
      } as EditApiKeyProps
    });

    expect(res.code).toBe(200);

    const openapi = await findOneOpenApiDoc({ name: 'tagged key' });
    expect((openapi?.tagIds || []).map(String)).toEqual([tag._id]);
  });

  it('rejects creating APIKey with tags from another member', async () => {
    const users = await getFakeUsers(1);
    const [member] = users.members;
    await insertResourcePermissionDoc({
      resourceType: 'team',
      teamId: member.teamId,
      resourceId: null,
      tmbId: member.tmbId,
      permission: TeamApikeyCreatePermissionVal
    });
    const ownerTag = await openApiTagRepo.create({
      data: {
        teamId: users.owner.teamId,
        tmbId: users.owner.tmbId,
        name: 'owner tag',
        normalizedName: 'owner tag',
        type: 'custom',
        order: 100
      }
    });

    const res = await Call<EditApiKeyProps>(createapi.default, {
      auth: member,
      body: {
        name: 'invalid tagged key',
        tags: [ownerTag._id],
        limit: {
          maxUsagePoints: 1000
        }
      } as EditApiKeyProps
    });

    expect(res.code).toBe(500);
    expect(await findOneOpenApiDoc({ name: 'invalid tagged key' })).toBeNull();
  });

  it('excludes disabled personal APIKeys from the per-member active key limit', async () => {
    const users = await getFakeUsers(1);
    const [member] = users.members;
    await insertResourcePermissionDoc({
      resourceType: 'team',
      teamId: member.teamId,
      resourceId: null,
      tmbId: member.tmbId,
      permission: TeamApikeyCreatePermissionVal
    });
    await createOpenApiKeys(
      Array.from({ length: 10 }, (_, index) => ({
        type: ApiKeyTypeEnum.personal,
        teamId: member.teamId,
        tmbId: member.tmbId,
        apiKey: `fastgpt-disabled-quota-${index}`,
        name: `disabled-${index}`,
        disabled: true
      }))
    );

    const res = await Call<EditApiKeyProps>(createapi.default, {
      auth: member,
      body: {
        name: 'active after disabled',
        limit: {
          maxUsagePoints: 1000
        }
      }
    });

    expect(res.code).toBe(200);
    expect(await findOneOpenApiDoc({ name: 'active after disabled' })).not.toBeNull();
  });
});
