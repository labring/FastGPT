import { beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import type {
  OutLinkCountResponseType,
  OutLinkListResponseType
} from '@fastgpt/global/openapi/support/outLink/api';
import { connectionMongo } from '@fastgpt/service/common/mongo';
import { deleteOneAppDoc, insertAppDoc } from '@test/utils/appFixture';
import { authChatTargetCrud } from '@fastgpt/service/core/chat/auth';
import { authOutLinkLimit } from '@fastgpt/service/support/outLink/runtime/auth';
import { authOutLinkValid } from '@fastgpt/service/support/permission/publish/authLink';
import { getRootUser, getUser } from '@test/datas/users';
import { createNextHttpContext } from '@test/utils/httpFixture';
import { Call } from '@test/utils/request';
import * as countApi from '@/pages/api/support/outLink/count';
import * as createApi from '@/pages/api/support/outLink/create';
import * as listApi from '@/pages/api/support/outLink/list';
import * as updateApi from '@/pages/api/support/outLink/update';

const mocks = vi.hoisted(() => ({
  assertOutLinkRateLimit: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('@fastgpt/service/common/rateLimit/interface/outLink', () => ({
  assertOutLinkRateLimit: mocks.assertOutLinkRateLimit
}));

const { ObjectId } = connectionMongo.Types;

describe('OutLink API & Runtime Live MongoDB Compatibility', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('serializes creates per app and channel even when the app ID casing differs', async () => {
    const auth = await getRootUser();
    const app = await insertAppDoc({
      name: 'Quota',
      type: 'simple',
      teamId: auth.teamId,
      tmbId: auth.tmbId
    });
    const appId = String(app._id);
    const resource = global.systemInstanceConfig!.resource;
    const previous = resource.outLinkMaxCount;
    resource.outLinkMaxCount = 1;
    try {
      const create = (id: string, type: PublishChannelEnum) =>
        Call(createApi.default, { auth, body: { appId: id, name: 'test', type } });
      const results = await Promise.all([
        create(appId, PublishChannelEnum.share),
        create(appId.toUpperCase(), PublishChannelEnum.share)
      ]);
      expect(results.filter((res) => res.code === 200)).toHaveLength(1);
      expect(results.find((res) => res.code !== 200)?.error).toBe('outlinkExceedLimit');
      expect((await create(appId, PublishChannelEnum.feishu)).code).toBe(200);
    } finally {
      resource.outLinkMaxCount = previous;
      await deleteOneAppDoc({ _id: app._id });
    }
  });

  it('accepts explicit app: null on create/update APIs and distinguishes omitted app from explicit clear', async () => {
    const rootUser = await getRootUser();
    const app = await insertAppDoc({
      name: 'App for Null App Config',
      type: 'simple',
      teamId: rootUser.teamId,
      tmbId: rootUser.tmbId
    });

    const createShareRes = await Call<Record<string, unknown>, Record<string, never>, string>(
      createApi.default,
      {
        auth: rootUser,
        body: {
          appId: String(app._id),
          name: 'Share Without Provider Config',
          type: PublishChannelEnum.share,
          app: null
        }
      }
    );
    expect(createShareRes.code).toBe(200);
    expect(createShareRes.data).toBeTruthy();

    const createdShare = await injectRepo(OutLinkRepoToken).findByShareIdAndType({
      shareId: createShareRes.data,
      type: PublishChannelEnum.share
    });
    expect(createdShare).not.toBeNull();
    expect(createdShare?.app).toBeUndefined();
    expect(createdShare?.limit?.QPM).toBe(100);

    const updateShareNullRes = await Call<Record<string, unknown>, Record<string, never>, string>(
      updateApi.default,
      {
        auth: rootUser,
        body: {
          _id: createdShare!._id,
          name: 'Share Updated With Null App',
          app: null
        }
      }
    );
    expect(updateShareNullRes.code).toBe(200);
    expect(updateShareNullRes.data).toBe(createdShare!.shareId);

    const createFeishuRes = await Call<Record<string, unknown>, Record<string, never>, string>(
      createApi.default,
      {
        auth: rootUser,
        body: {
          appId: String(app._id),
          name: 'Feishu Bot',
          limit: { maxUsagePoints: 0 },
          type: PublishChannelEnum.feishu,
          app: { appId: 'cli_a', appSecret: 'sec_a' }
        }
      }
    );
    expect(createFeishuRes.code).toBe(200);
    const createdFeishu = await injectRepo(OutLinkRepoToken).findByShareIdAndType({
      shareId: createFeishuRes.data,
      type: PublishChannelEnum.feishu
    });
    expect(createdFeishu?.limit).toEqual({ QPM: 100, maxUsagePoints: 0 });
    expect(createdFeishu?.app).toEqual({ appId: 'cli_a', appSecret: 'sec_a' });

    // 省略 app 时保留既有第三方配置
    const renameRes = await Call<Record<string, unknown>, Record<string, never>, string>(
      updateApi.default,
      {
        auth: rootUser,
        body: {
          _id: createdFeishu!._id,
          name: 'Feishu Bot Renamed'
        }
      }
    );
    expect(renameRes.code).toBe(200);
    const afterRename = await injectRepo(OutLinkRepoToken).findByIdInTeam({
      id: createdFeishu!._id,
      teamId: String(rootUser.teamId)
    });
    expect(afterRename?.name).toBe('Feishu Bot Renamed');
    expect(afterRename?.app).toEqual({ appId: 'cli_a', appSecret: 'sec_a' });

    // 显式传 app: null 清空第三方配置
    const clearAppRes = await Call<Record<string, unknown>, Record<string, never>, string>(
      updateApi.default,
      {
        auth: rootUser,
        body: {
          _id: createdFeishu!._id,
          app: null
        }
      }
    );
    expect(clearAppRes.code).toBe(200);
    const afterClear = await injectRepo(OutLinkRepoToken).findByIdInTeam({
      id: createdFeishu!._id,
      teamId: String(rootUser.teamId)
    });
    expect(afterClear?.app).toBeUndefined();
    const rawFeishu = await connectionMongo.connection.db
      ?.collection('outlinks')
      .findOne({ _id: new ObjectId(createdFeishu!._id) });
    expect(rawFeishu?.app).toBeNull();
  });

  it('preserves cross-team share management for root and scopes MCP creation to the app team', async () => {
    const rootUser = await getRootUser();
    const otherOwner = await getUser('outlink-cross-team-list-owner');
    const foreignApp = await insertAppDoc({
      name: 'Foreign Team App',
      type: 'simple',
      teamId: otherOwner.teamId,
      tmbId: otherOwner.tmbId
    });

    try {
      await injectRepo(OutLinkRepoToken).create({
        data: {
          shareId: `foreign-existing-${Date.now()}`,
          teamId: String(otherOwner.teamId),
          tmbId: String(otherOwner.tmbId),
          appId: String(foreignApp._id),
          name: 'Existing Foreign Share',
          type: PublishChannelEnum.share
        }
      });

      const listBeforeCreate = await Call<
        Record<string, never>,
        Record<string, string>,
        OutLinkListResponseType
      >(listApi.default, {
        auth: rootUser,
        query: {
          appId: String(foreignApp._id),
          type: PublishChannelEnum.share
        }
      });
      expect(listBeforeCreate.code).toBe(200);
      expect(listBeforeCreate.data?.map((item) => item.name)).toEqual(['Existing Foreign Share']);

      const createByRoot = await Call<Record<string, unknown>, Record<string, never>, string>(
        createApi.default,
        {
          auth: rootUser,
          body: {
            appId: String(foreignApp._id),
            name: 'Root Added Share',
            type: PublishChannelEnum.share,
            app: null
          }
        }
      );
      expect(createByRoot.code).toBe(200);

      // 1:1 保持基线：创建按登录会话 teamId/tmbId 落库
      const createdByRootDoc = await injectRepo(OutLinkRepoToken).findByShareIdAndType({
        shareId: createByRoot.data,
        type: PublishChannelEnum.share
      });
      expect(createdByRootDoc).toMatchObject({
        teamId: String(rootUser.teamId),
        tmbId: String(rootUser.tmbId),
        appId: String(foreignApp._id)
      });

      // 1:1 保持基线：list 按 (appId, type) 查询，root 与应用所属团队均可见全部渠道
      const [rootListAfterCreate, ownerListAfterCreate] = await Promise.all([
        Call<Record<string, never>, Record<string, string>, OutLinkListResponseType>(
          listApi.default,
          {
            auth: rootUser,
            query: {
              appId: String(foreignApp._id),
              type: PublishChannelEnum.share
            }
          }
        ),
        Call<Record<string, never>, Record<string, string>, OutLinkListResponseType>(
          listApi.default,
          {
            auth: otherOwner,
            query: {
              appId: String(foreignApp._id),
              type: PublishChannelEnum.share
            }
          }
        )
      ]);
      expect(rootListAfterCreate.code).toBe(200);
      expect(ownerListAfterCreate.code).toBe(200);
      expect(rootListAfterCreate.data?.map((item) => item.name)).toEqual([
        'Root Added Share',
        'Existing Foreign Share'
      ]);
      expect(ownerListAfterCreate.data?.map((item) => item.name)).toEqual([
        'Root Added Share',
        'Existing Foreign Share'
      ]);

      // 1:1 保持基线：count 按调用方会话 teamId 聚合
      const [rootCountRes, ownerCountRes] = await Promise.all([
        Call<Record<string, never>, Record<string, string>, OutLinkCountResponseType>(
          countApi.default,
          {
            auth: rootUser,
            query: { appId: String(foreignApp._id) }
          }
        ),
        Call<Record<string, never>, Record<string, string>, OutLinkCountResponseType>(
          countApi.default,
          {
            auth: otherOwner,
            query: { appId: String(foreignApp._id) }
          }
        )
      ]);
      expect(rootCountRes.code).toBe(200);
      expect(ownerCountRes.code).toBe(200);
      expect(rootCountRes.data?.share).toBe(1);
      expect(ownerCountRes.data?.share).toBe(1);

      const createMcpByRoot = await Call(createApi.default, {
        auth: rootUser,
        body: {
          appId: String(foreignApp._id),
          name: 'Root Added MCP',
          type: PublishChannelEnum.mcp,
          app: { toolName: 'foreign_app', description: 'Foreign team tool' }
        }
      });
      expect(createMcpByRoot.error).toBe(CommonErrEnum.invalidResource);
      expect(
        await injectRepo(OutLinkRepoToken).listByAppAndType({
          appId: String(foreignApp._id),
          type: PublishChannelEnum.mcp
        })
      ).toEqual([]);
    } finally {
      await injectRepo(OutLinkRepoToken).deleteByTeamAndApps({
        teamId: String(otherOwner.teamId),
        appIds: [String(foreignApp._id)]
      });
      await injectRepo(OutLinkRepoToken).deleteByTeamAndApps({
        teamId: String(rootUser.teamId),
        appIds: [String(foreignApp._id)]
      });
      await deleteOneAppDoc({ _id: foreignApp._id });
    }
  });

  it('preserves stored zero QPM until explicitly edited and patches limits independently', async () => {
    const auth = await getRootUser();
    const app = await insertAppDoc({
      name: 'Legacy QPM',
      type: 'simple',
      teamId: auth.teamId,
      tmbId: auth.tmbId
    });
    const links = connectionMongo.connection.db!.collection('outlinks');
    const _id = new ObjectId();
    const expiredTime = new Date('2035-01-01');
    const hookUrl = 'https://example.com/hook';
    try {
      await links.insertOne({
        _id,
        shareId: String(_id),
        teamId: new ObjectId(auth.teamId),
        tmbId: new ObjectId(auth.tmbId),
        appId: app._id,
        type: PublishChannelEnum.share,
        name: 'Legacy',
        usagePoints: 0,
        limit: { QPM: 0, maxUsagePoints: 10, expiredTime, hookUrl }
      });
      const edit = async (patch: Record<string, unknown>) => {
        const result = await Call(updateApi.default, {
          auth,
          body: { _id: String(_id), ...patch }
        });
        expect(result.code).toBe(200);
        return links.findOne({ _id });
      };
      expect(await edit({ name: '$name' })).toMatchObject({ name: '$name', limit: { QPM: 0 } });
      expect((await edit({ limit: { maxUsagePoints: 0 } }))?.limit).toEqual({
        QPM: 0,
        maxUsagePoints: 0,
        expiredTime,
        hookUrl
      });
      expect((await edit({ limit: { QPM: 12, expiredTime: null } }))?.limit).toEqual({
        QPM: 12,
        maxUsagePoints: 0,
        hookUrl
      });
      await links.updateOne({ _id }, { $set: { limit: null } });
      expect((await edit({ limit: { maxUsagePoints: 3 } }))?.limit).toEqual({ maxUsagePoints: 3 });
    } finally {
      await links.deleteOne({ _id });
      await deleteOneAppDoc({ _id: app._id });
    }
  });

  it('saves a missing MCP QPM when the stored limit is null without replacing tool settings', async () => {
    const auth = await getRootUser();
    const app = await insertAppDoc({
      name: 'MCP',
      type: 'simple',
      teamId: auth.teamId,
      tmbId: auth.tmbId
    });
    const links = connectionMongo.connection.db!.collection('outlinks');
    const _id = new ObjectId();
    try {
      await links.insertOne({
        _id,
        shareId: String(_id),
        teamId: new ObjectId(auth.teamId),
        tmbId: new ObjectId(auth.tmbId),
        appId: app._id,
        type: PublishChannelEnum.mcp,
        name: 'Support',
        app: { toolName: 'support', description: 'Help' },
        limit: null
      });
      const result = await Call(updateApi.default, {
        auth,
        body: { _id: String(_id), app: { description: '$name' }, limit: { QPM: 100 } }
      });
      expect(result.code).toBe(200);
      expect(await links.findOne({ _id })).toMatchObject({
        app: { toolName: 'support', description: '$name' },
        limit: { QPM: 100 }
      });
    } finally {
      await links.deleteOne({ _id });
      await deleteOneAppDoc({ _id: app._id });
    }
  });

  it('skips missing QPM until the legacy link is saved and preserves explicit settings', async () => {
    const owner = await getUser('legacy-share-runtime-owner');
    const app = await insertAppDoc({
      name: 'Legacy Share Runtime App',
      type: 'simple',
      teamId: owner.teamId,
      tmbId: owner.tmbId
    });
    const outlinksCol = connectionMongo.connection.db!.collection('outlinks');
    const legacyShareId = `legacy-missing-${Date.now()}`;
    const explicitFalseShareId = `explicit-false-${Date.now()}`;

    await outlinksCol.insertMany([
      {
        _id: new ObjectId(),
        shareId: legacyShareId,
        teamId: new ObjectId(owner.teamId),
        tmbId: new ObjectId(owner.tmbId),
        appId: app._id,
        type: PublishChannelEnum.share,
        name: 'Legacy Absent Flags',
        usagePoints: 0,
        limit: {
          QPM: null,
          maxUsagePoints: null
        }
      },
      {
        _id: new ObjectId(),
        shareId: explicitFalseShareId,
        teamId: new ObjectId(owner.teamId),
        tmbId: new ObjectId(owner.tmbId),
        appId: app._id,
        type: PublishChannelEnum.share,
        name: 'Explicit False Flags',
        usagePoints: 0,
        showRunningStatus: false,
        limit: {
          QPM: 60,
          maxUsagePoints: 100
        }
      }
    ]);

    // 1. 历史缺省记录：鉴权保留 undefined，历史聊天鉴权按 ?? true 返回 true，限流跳过 QPM
    const withNull = await authOutLinkValid({ shareId: legacyShareId });
    expect(withNull.outLinkConfig.limit?.QPM).toBeUndefined();
    // 缺失字段会触发 Mongoose 默认值，单独验证真实缺失时鉴权和列表均保持未设置。
    await outlinksCol.updateOne({ shareId: legacyShareId }, { $unset: { 'limit.QPM': '' } });
    const legacyValid = await authOutLinkValid({ shareId: legacyShareId });
    expect(legacyValid.outLinkConfig.limit?.QPM).toBeUndefined();
    expect(legacyValid.outLinkConfig.showRunningStatus).toBeUndefined();

    const legacyChatAuth = await authChatTargetCrud({
      req: createNextHttpContext().req,
      authToken: true,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: String(app._id),
      outLinkAuthData: { shareId: legacyShareId, outLinkUid: 'guest-legacy' }
    });
    expect(legacyChatAuth.showRunningStatus).toBe(true);

    await authOutLinkLimit({
      outLink: legacyValid.outLinkConfig,
      outLinkUid: 'guest-legacy',
      question: 'hello'
    });
    expect(mocks.assertOutLinkRateLimit).not.toHaveBeenCalled();

    // 2. 显式 false 与显式 QPM 记录：保持 false 且正常执行 QPM 限流
    const explicitValid = await authOutLinkValid({ shareId: explicitFalseShareId });
    expect(explicitValid.outLinkConfig.showRunningStatus).toBe(false);
    expect(explicitValid.outLinkConfig.limit?.QPM).toBe(60);

    const explicitChatAuth = await authChatTargetCrud({
      req: createNextHttpContext().req,
      authToken: true,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: String(app._id),
      outLinkAuthData: { shareId: explicitFalseShareId, outLinkUid: 'guest-explicit' }
    });
    expect(explicitChatAuth.showRunningStatus).toBe(false);

    await authOutLinkLimit({
      outLink: explicitValid.outLinkConfig,
      outLinkUid: 'guest-explicit',
      question: 'hello'
    });
    expect(mocks.assertOutLinkRateLimit).toHaveBeenCalledExactlyOnceWith({
      outLinkId: explicitValid.outLinkConfig._id,
      uid: 'guest-explicit',
      limit: 60
    });

    // 3. 列表保留未设置的 QPM，其他展示字段继续补齐。
    const listRes = await Call<
      Record<string, never>,
      Record<string, string>,
      OutLinkListResponseType
    >(listApi.default, {
      auth: owner,
      query: {
        appId: String(app._id),
        type: PublishChannelEnum.share
      }
    });
    expect(listRes.code).toBe(200);
    const listedLegacy = listRes.data?.find((item) => item.shareId === legacyShareId);
    expect(listedLegacy).toMatchObject({
      showRunningStatus: false,
      showCite: false,
      showWholeResponse: true,
      limit: { maxUsagePoints: -1 }
    });
    expect(listedLegacy?.limit?.QPM).toBeUndefined();

    // 4. 只提交编辑弹窗补齐的 QPM，再读时按新额度限流，保留未修改的原始字段。
    const update = await Call(updateApi.default, {
      auth: owner,
      body: { _id: listedLegacy?._id, limit: { QPM: 100 } }
    });
    expect(update.code).toBe(200);
    const saved = await outlinksCol.findOne({ shareId: legacyShareId });
    expect(saved?.limit).toEqual({ QPM: 100, maxUsagePoints: null });
    const { outLinkConfig } = await authOutLinkValid({ shareId: legacyShareId });
    await authOutLinkLimit({
      outLink: outLinkConfig,
      outLinkUid: 'guest-legacy',
      question: 'hello'
    });
    expect(mocks.assertOutLinkRateLimit).toHaveBeenLastCalledWith({
      outLinkId: outLinkConfig._id,
      uid: 'guest-legacy',
      limit: 100
    });
  });
});
