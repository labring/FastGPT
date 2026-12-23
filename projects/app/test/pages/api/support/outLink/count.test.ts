import type * as DalContainerModule from '@fastgpt/dal/db/container';
import { injectRepo } from '@fastgpt/dal/db/container';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import type { OutLinkRepository } from '@fastgpt/dal/db/repos/outLink/repo.type';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import type { OutLinkCountResponseType } from '@fastgpt/global/openapi/support/outLink/api';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { Types } from '@fastgpt/service/common/mongo';
import { deleteOneAppDoc, insertAppDoc } from '@test/utils/appFixture';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { getRootUser, getUser } from '@test/datas/users';
import { getOutLinkCollection } from '@test/utils/outLinkFixture';
import { Call } from '@test/utils/request';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as countApi from '@/pages/api/support/outLink/count';

const outLinkRepoOverrides = vi.hoisted(() => ({}) as Partial<OutLinkRepository>);

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof DalContainerModule>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'OutLinkRepository',
    overrides: outLinkRepoOverrides
  });
});

describe('OutLink Count API', () => {
  let rootUser: Awaited<ReturnType<typeof getRootUser>>;
  let testApp: { _id: Types.ObjectId };
  let otherApp: { _id: Types.ObjectId };
  let emptyApp: { _id: Types.ObjectId };

  afterEach(() => {
    resetDalRepoOverrides(outLinkRepoOverrides);
  });

  beforeEach(async () => {
    resetDalRepoOverrides(outLinkRepoOverrides);
    rootUser = await getRootUser();
    const appData = {
      type: 'simple' as const,
      tmbId: rootUser.tmbId,
      teamId: rootUser.teamId
    };
    [testApp, otherApp, emptyApp] = await Promise.all([
      insertAppDoc({ ...appData, name: 'Test App for OutLink Count' }),
      insertAppDoc({ ...appData, name: 'Other App for OutLink Count' }),
      insertAppDoc({ ...appData, name: 'Empty App for OutLink Count' })
    ]);
  });

  const createOutLink = (appId: string, type: PublishChannelEnum) =>
    injectRepo(OutLinkRepoToken).create({
      data: {
        shareId: `${appId}-${type}-${Math.random()}`,
        teamId: String(rootUser.teamId),
        tmbId: String(rootUser.tmbId),
        appId: String(appId),
        name: `Test ${type}`,
        type
      }
    });

  it('aggregates counted channels, fills missing values, excludes other types and isolates apps', async () => {
    const testAppId = String(testApp._id);
    const otherAppId = String(otherApp._id);
    await Promise.all([
      createOutLink(testAppId, PublishChannelEnum.share),
      createOutLink(testAppId, PublishChannelEnum.share),
      createOutLink(testAppId, PublishChannelEnum.mcp),
      createOutLink(testAppId, PublishChannelEnum.feishu),
      createOutLink(testAppId, PublishChannelEnum.wecom),
      createOutLink(testAppId, PublishChannelEnum.officialAccount),
      createOutLink(testAppId, PublishChannelEnum.apikey),
      createOutLink(testAppId, PublishChannelEnum.playground),
      createOutLink(testAppId, PublishChannelEnum.iframe),
      createOutLink(otherAppId, PublishChannelEnum.share),
      createOutLink(otherAppId, PublishChannelEnum.dingtalk),
      createOutLink(otherAppId, PublishChannelEnum.wechat)
    ]);

    const res = await Call<OutLinkCountResponseType>(countApi.default, {
      auth: rootUser,
      query: { appId: testAppId }
    });

    expect(res.code).toBe(200);
    expect(res.data).toEqual({
      share: 2,
      mcp: 1,
      feishu: 1,
      dingtalk: 0,
      wecom: 1,
      wechat: 0,
      official_account: 1
    });
  });

  it('returns zero for every countable channel without configurations', async () => {
    const res = await Call<OutLinkCountResponseType>(countApi.default, {
      auth: rootUser,
      query: { appId: String(emptyApp._id) }
    });

    expect(res.code).toBe(200);
    expect(res.data).toEqual({
      share: 0,
      mcp: 0,
      feishu: 0,
      dingtalk: 0,
      wecom: 0,
      wechat: 0,
      official_account: 0
    });
  });

  it('ignores unknown historical channel types in storage and in grouped count output', async () => {
    const testAppId = String(testApp._id);
    await createOutLink(testAppId, PublishChannelEnum.share);
    await getOutLinkCollection().insertOne({
      _id: new Types.ObjectId(),
      shareId: `legacy-unknown-${Math.random()}`,
      teamId: new Types.ObjectId(String(rootUser.teamId)),
      tmbId: new Types.ObjectId(String(rootUser.tmbId)),
      appId: new Types.ObjectId(testAppId),
      name: 'Legacy Unknown Channel',
      type: 'legacy_custom_channel'
    });

    const liveRes = await Call<OutLinkCountResponseType>(countApi.default, {
      auth: rootUser,
      query: { appId: testAppId }
    });
    expect(liveRes.code).toBe(200);
    expect(liveRes.data).toEqual({
      share: 1,
      mcp: 0,
      feishu: 0,
      dingtalk: 0,
      wecom: 0,
      wechat: 0,
      official_account: 0
    });

    outLinkRepoOverrides.countByTeamAppAndTypes = vi.fn().mockResolvedValue([
      { type: UNKNOWN_ENUM_VALUE, count: 5 },
      { type: PublishChannelEnum.playground, count: 3 },
      { type: PublishChannelEnum.share, count: 2 },
      { type: PublishChannelEnum.wechat, count: 1 }
    ]);
    try {
      const consumerRes = await Call<OutLinkCountResponseType>(countApi.default, {
        auth: rootUser,
        query: { appId: testAppId }
      });
      expect(consumerRes.code).toBe(200);
      expect(consumerRes.data).toEqual({
        share: 2,
        mcp: 0,
        feishu: 0,
        dingtalk: 0,
        wecom: 0,
        wechat: 1,
        official_account: 0
      });
    } finally {
      resetDalRepoOverrides(outLinkRepoOverrides);
    }
  });

  it('rejects a missing appId', async () => {
    const res = await Call<OutLinkCountResponseType>(countApi.default, {
      auth: rootUser,
      query: {}
    });

    expect(res.code).toBe(500);
    expect(res.error).toBeDefined();
  });

  it('rejects unauthenticated requests', async () => {
    const res = await Call<OutLinkCountResponseType>(countApi.default, {
      query: { appId: String(testApp._id) }
    });

    expect(res.code).toBe(500);
    expect(res.error).toBeDefined();
  });

  it('preserves baseline session teamId scoping when counting channels on another team app', async () => {
    const otherOwner = await getUser('outlink-count-cross-team-owner');
    const foreignApp = await insertAppDoc({
      name: 'Foreign App for OutLink Count',
      type: 'simple',
      tmbId: otherOwner.tmbId,
      teamId: otherOwner.teamId
    });

    try {
      await Promise.all([
        injectRepo(OutLinkRepoToken).create({
          data: {
            shareId: `foreign-share-${Math.random()}`,
            teamId: String(otherOwner.teamId),
            tmbId: String(otherOwner.tmbId),
            appId: String(foreignApp._id),
            name: 'Foreign Share',
            type: PublishChannelEnum.share
          }
        }),
        injectRepo(OutLinkRepoToken).create({
          data: {
            shareId: `root-feishu-${Math.random()}`,
            teamId: String(rootUser.teamId),
            tmbId: String(rootUser.tmbId),
            appId: String(foreignApp._id),
            name: 'Root Cross-Team Feishu',
            type: PublishChannelEnum.feishu
          }
        })
      ]);

      const rootRes = await Call<OutLinkCountResponseType>(countApi.default, {
        auth: rootUser,
        query: { appId: String(foreignApp._id) }
      });
      expect(rootRes.code).toBe(200);
      expect(rootRes.data).toEqual({
        share: 0,
        mcp: 0,
        feishu: 1,
        dingtalk: 0,
        wecom: 0,
        wechat: 0,
        official_account: 0
      });

      const ownerRes = await Call<OutLinkCountResponseType>(countApi.default, {
        auth: otherOwner,
        query: { appId: String(foreignApp._id) }
      });
      expect(ownerRes.code).toBe(200);
      expect(ownerRes.data).toEqual({
        share: 1,
        mcp: 0,
        feishu: 0,
        dingtalk: 0,
        wecom: 0,
        wechat: 0,
        official_account: 0
      });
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
});
