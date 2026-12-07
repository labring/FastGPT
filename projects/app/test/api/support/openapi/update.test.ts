import { injectRepo } from '@fastgpt/dal/db/container';
import { OpenApiRepoToken } from '@fastgpt/dal/db/repos/openApi/repo';
import { OpenApiTagRepoToken } from '@fastgpt/dal/db/repos/openApiTag/repo';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import type { UpdateApiKeyBodyType } from '@fastgpt/global/openapi/support/openapi/api';
import handler from '@/pages/api/support/openapi/update';
import { Types } from '@fastgpt/service/common/mongo';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { getFakeUsers } from '@test/datas/users';
import { createOpenApiKey, insertRawOpenApiDoc } from '@test/utils/openApiFixture';
import { Call } from '@test/utils/request';
import { describe, expect, it } from 'vitest';

const openApiTagRepo = injectRepo(OpenApiTagRepoToken);
const openApiRepo = injectRepo(OpenApiRepoToken);

describe('support/openapi/update', () => {
  it('owner cannot enable proxy on a historical personal key with a default app', async () => {
    const { owner } = await getFakeUsers(1);
    const app = await MongoApp.create({
      name: 'default app',
      type: 'simple',
      tmbId: owner.tmbId,
      teamId: owner.teamId
    });
    const key = await insertRawOpenApiDoc({
      type: 'personal',
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      apiKey: 'default-app-proxy',
      appId: new Types.ObjectId(app._id),
      authProxy: false
    });
    const result = await Call(handler, {
      auth: owner,
      body: { _id: String(key._id), authProxy: true }
    });
    expect(result.error).toBeDefined();
    expect((await openApiRepo.findById({ id: String(key._id) }))?.authProxy).toBe(false);
  });

  it('member can update their own APIKey base fields', async () => {
    const { members } = await getFakeUsers(1);
    const [member] = members;
    const openapi = await createOpenApiKey({
      type: ApiKeyTypeEnum.personal,
      teamId: member.teamId,
      tmbId: member.tmbId,
      apiKey: 'fastgpt-member-update-own',
      name: 'member key',
      limit: {
        maxUsagePoints: 100
      }
    });

    const res = await Call<UpdateApiKeyBodyType>(handler, {
      auth: member,
      body: {
        _id: String(openapi._id),
        name: 'member updated key',
        limit: {
          maxUsagePoints: 200
        }
      }
    });

    expect(res.error).toBeUndefined();
    expect(res.code).toBe(200);

    const updated = await openApiRepo.findById({ id: openapi._id });
    expect(updated?.name).toBe('member updated key');
    expect(updated?.limit?.maxUsagePoints).toBe(200);
  });

  it('team owner cannot update other member APIKey', async () => {
    const { owner, members } = await getFakeUsers(1);
    const [member] = members;
    const openapi = await createOpenApiKey({
      type: ApiKeyTypeEnum.personal,
      teamId: member.teamId,
      tmbId: member.tmbId,
      apiKey: 'fastgpt-member-update-private',
      name: 'member private key'
    });

    const res = await Call<UpdateApiKeyBodyType>(handler, {
      auth: owner,
      body: {
        _id: String(openapi._id),
        name: 'owner updated key'
      }
    });

    expect(res.code).toBe(500);

    const updated = await openApiRepo.findById({ id: openapi._id });
    expect(updated?.name).toBe('member private key');
  });

  it('team owner can enable authProxy for global APIKey', async () => {
    const { owner } = await getFakeUsers(1);
    const openapi = await createOpenApiKey({
      type: ApiKeyTypeEnum.personal,
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      apiKey: 'fastgpt-owner-auth-proxy',
      authProxy: false,
      name: 'owner key'
    });

    const res = await Call<UpdateApiKeyBodyType>(handler, {
      auth: owner,
      body: {
        _id: String(openapi._id),
        authProxy: true
      }
    });

    expect(res.error).toBeUndefined();
    expect(res.code).toBe(200);

    const updated = await openApiRepo.findById({ id: openapi._id });
    expect(updated?.authProxy).toBe(true);
  });

  it('non-owner cannot enable authProxy for global APIKey', async () => {
    const { members } = await getFakeUsers(1);
    const [member] = members;
    const openapi = await createOpenApiKey({
      type: ApiKeyTypeEnum.personal,
      teamId: member.teamId,
      tmbId: member.tmbId,
      apiKey: 'fastgpt-member-auth-proxy',
      authProxy: false,
      name: 'member key'
    });

    const res = await Call<UpdateApiKeyBodyType>(handler, {
      auth: member,
      body: {
        _id: String(openapi._id),
        authProxy: true
      }
    });

    expect(res.code).toBe(500);

    const updated = await openApiRepo.findById({ id: openapi._id });
    expect(updated?.authProxy).toBe(false);
  });

  it('app APIKey cannot enable authProxy', async () => {
    const { owner } = await getFakeUsers(1);
    const app = await MongoApp.create({
      name: 'app auth proxy update',
      type: 'simple',
      tmbId: owner.tmbId,
      teamId: owner.teamId
    });
    const openapi = await createOpenApiKey({
      type: ApiKeyTypeEnum.app,
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      appId: String(app._id),
      apiKey: 'fastgpt-app-auth-proxy',
      authProxy: false,
      name: 'app key'
    });

    const res = await Call<UpdateApiKeyBodyType>(handler, {
      auth: owner,
      body: {
        _id: String(openapi._id),
        authProxy: true
      }
    });

    expect(res.code).toBe(500);

    const updated = await openApiRepo.findById({ id: openapi._id });
    expect(updated?.authProxy).toBe(false);
  });

  it('replaces and clears APIKey tags', async () => {
    const { owner } = await getFakeUsers(1);
    const [tagA, tagB] = await Promise.all([
      openApiTagRepo.create({
        data: {
          teamId: owner.teamId,
          tmbId: owner.tmbId,
          name: 'A',
          normalizedName: 'a',
          type: 'custom',
          order: 100
        }
      }),
      openApiTagRepo.create({
        data: {
          teamId: owner.teamId,
          tmbId: owner.tmbId,
          name: 'B',
          normalizedName: 'b',
          type: 'custom',
          order: 101
        }
      })
    ]);
    const openapi = await createOpenApiKey({
      type: ApiKeyTypeEnum.personal,
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      apiKey: 'fastgpt-tag-update',
      name: 'tag update',
      tagIds: [tagA._id]
    });

    const replaced = await Call<UpdateApiKeyBodyType>(handler, {
      auth: owner,
      body: {
        _id: String(openapi._id),
        tags: [tagB._id]
      }
    });

    expect(replaced.code).toBe(200);
    const replacedKey = await openApiRepo.findById({ id: openapi._id });
    expect(replacedKey?.tagIds || []).toEqual([tagB._id]);

    const cleared = await Call<UpdateApiKeyBodyType>(handler, {
      auth: owner,
      body: {
        _id: String(openapi._id),
        tags: []
      }
    });

    expect(cleared.code).toBe(200);
    const clearedKey = await openApiRepo.findById({ id: openapi._id });
    expect(clearedKey?.tagIds || []).toHaveLength(0);
  });

  it('rejects updating APIKey with tags from another member', async () => {
    const { owner, members } = await getFakeUsers(1);
    const [member] = members;
    const memberTag = await openApiTagRepo.create({
      data: {
        teamId: member.teamId,
        tmbId: member.tmbId,
        name: 'member tag',
        normalizedName: 'member tag',
        type: 'custom',
        order: 100
      }
    });
    const openapi = await createOpenApiKey({
      type: ApiKeyTypeEnum.personal,
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      apiKey: 'fastgpt-invalid-tag-update',
      name: 'invalid tag update'
    });

    const res = await Call<UpdateApiKeyBodyType>(handler, {
      auth: owner,
      body: {
        _id: String(openapi._id),
        tags: [memberTag._id]
      }
    });

    expect(res.code).toBe(500);
    const updated = await openApiRepo.findById({ id: openapi._id });
    expect(updated?.tagIds || []).toHaveLength(0);
  });

  it('rejects updating a disabled personal APIKey', async () => {
    const { owner } = await getFakeUsers(1);
    const openapi = await createOpenApiKey({
      type: ApiKeyTypeEnum.personal,
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      apiKey: 'fastgpt-disabled-update',
      name: 'disabled key',
      disabled: true
    });

    const res = await Call<UpdateApiKeyBodyType>(handler, {
      auth: owner,
      body: {
        _id: String(openapi._id),
        name: 'renamed disabled key'
      }
    });

    expect(res.code).toBe(500);
    expect((await openApiRepo.findById({ id: openapi._id }))?.name).toBe('disabled key');
  });
});
