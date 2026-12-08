import { afterEach, describe, expect, it, vi } from 'vitest';
import { redisCacheAdapter } from '@fastgpt/dal/redis/adapter';
import { inspectMongoExplainResult } from '@fastgpt/dal/testing';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import {
  ChatRoleEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import type { UserChatItemType } from '@fastgpt/global/core/chat/type';
import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import type { GetHistoriesResponseType } from '@fastgpt/global/openapi/core/chat/history/api';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { Types } from '@fastgpt/service/common/mongo';
import * as dialectModule from '@fastgpt/service/common/db/dialect';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { assertChatAccess } from '@fastgpt/service/core/chat/auth';
import { MongoChat } from '@fastgpt/service/core/chat/chatSchema';
import { updateChatPublishSource } from '@fastgpt/service/core/chat/publishSource/service';
import { finalizeChatRound } from '@fastgpt/service/core/chat/saveChat';
import { prepareChatRound } from '@fastgpt/service/core/chat/utils/prepare';
import { getRootUser, getUser } from '@test/datas/users';
import { Call } from '@test/utils/request';
import {
  findSystemMigrationState,
  getSystemMigrationStateCollection
} from '@test/utils/systemMigrationFixture';
import { SystemMigrationDependencyError } from '@/migration/error';
import { systemMigrations } from '@/migration/registry';
import { createSystemMigrationRunner, SystemMigrationLeaseLostError } from '@/migration/runner';
import { retrySystemMigration, startManualSystemMigration } from '@/migration/service';
import { alignOutLinkAppOwnershipBatch } from '@/migration/tasks/4181/20261208_align_outlink_app_ownership/service';
import { reconcileOutLinkChatOwnership } from '@/migration/tasks/4181/20261208_reconcile_outlink_chat_ownership';
import { reconcileOutLinkChatOwnershipBatch } from '@/migration/tasks/4181/20261208_reconcile_outlink_chat_ownership/service';
import * as getHistoriesApi from '@/pages/api/core/chat/history/getHistories';
import {
  createOutLinkMigrationTestContext,
  getOutLinksCol
} from '../outlink_ownership_shared/testHelper';

vi.mock('@/migration/constants', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/migration/constants')>();
  return {
    ...actual,
    systemMigrationBatchSize: 2
  };
});

const createContext = () =>
  createOutLinkMigrationTestContext('20261208_reconcile_outlink_chat_ownership');

describe('20261208_reconcile_outlink_chat_ownership', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('repairs bound chats reverted from B back to A by an in-flight v4.18.0 finalizeChatRound across migration and restores next-round continuation', async () => {
    const rootUser = await getRootUser();
    const targetOwner = await getUser('outlink-reconcile-inflight-owner');
    const foreignApp = await MongoApp.create({
      name: 'Foreign Team In-Flight Chat App',
      type: 'simple',
      teamId: targetOwner.teamId,
      tmbId: targetOwner.tmbId
    });
    const outlinksCol = getOutLinksCol();
    const shareChannelId = new Types.ObjectId();
    const shareId = `inflight-share-${Date.now()}`;
    const wecomChannelId = new Types.ObjectId();
    const wecomShareId = `inflight-wecom-${Date.now()}`;
    const visitorUid = 'inflight-visitor-1';
    const shareChatId = `inflight-share-chat-${Date.now()}`;
    const wecomChatId = `inflight-wecom-chat-${Date.now()}`;
    const shareRound1DataId = `share-round-1-${Date.now()}`;
    const wecomRound1DataId = `wecom-round-1-${Date.now()}`;

    await outlinksCol.insertMany([
      {
        _id: shareChannelId,
        shareId,
        teamId: new Types.ObjectId(rootUser.teamId),
        tmbId: new Types.ObjectId(rootUser.tmbId),
        appId: foreignApp._id,
        type: PublishChannelEnum.share,
        name: 'In-flight Cross-Team Share',
        allowAnonymous: true,
        usagePoints: 0
      },
      {
        _id: wecomChannelId,
        shareId: wecomShareId,
        teamId: new Types.ObjectId(rootUser.teamId),
        tmbId: new Types.ObjectId(rootUser.tmbId),
        appId: foreignApp._id,
        type: PublishChannelEnum.wecomWebsocket,
        name: 'In-flight Cross-Team Wecom',
        usagePoints: 0
      }
    ]);

    // 1. 升级前：旧 v4.18.0 节点按团队 A 准备一轮进行中的分享对话与企微长连接对话（含真实会话与消息占位）。
    const shareUserContentRound1: UserChatItemType & { dataId: string } = {
      dataId: shareRound1DataId,
      obj: ChatRoleEnum.Human,
      value: [{ text: { content: 'Round 1 before migration' } }]
    };
    const sharePublishSource = {
      type: ChatSourceEnum.share,
      id: String(shareChannelId)
    };
    await updateChatPublishSource({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: String(foreignApp._id),
      chatId: shareChatId,
      teamId: rootUser.teamId,
      tmbId: rootUser.tmbId,
      source: ChatSourceEnum.share,
      publishSource: sharePublishSource,
      sourceName: 'In-flight Cross-Team Share',
      outLinkUid: visitorUid
    });
    await prepareChatRound({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: String(foreignApp._id),
      chatId: shareChatId,
      teamId: rootUser.teamId,
      tmbId: rootUser.tmbId,
      source: ChatSourceEnum.share,
      publishSource: sharePublishSource,
      sourceName: 'In-flight Cross-Team Share',
      outLinkUid: visitorUid,
      userContent: shareUserContentRound1,
      responseChatItemId: shareRound1DataId
    });

    const wecomUserContentRound1: UserChatItemType & { dataId: string } = {
      dataId: wecomRound1DataId,
      obj: ChatRoleEnum.Human,
      value: [{ text: { content: 'Wecom round 1 before migration' } }]
    };
    const wecomPublishSource = {
      type: ChatSourceEnum.wecom,
      id: String(wecomChannelId)
    };
    await updateChatPublishSource({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: String(foreignApp._id),
      chatId: wecomChatId,
      teamId: rootUser.teamId,
      tmbId: rootUser.tmbId,
      source: ChatSourceEnum.wecom,
      publishSource: wecomPublishSource,
      sourceName: 'In-flight Cross-Team Wecom',
      outLinkUid: 'wecom-user-1'
    });
    await prepareChatRound({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: String(foreignApp._id),
      chatId: wecomChatId,
      teamId: rootUser.teamId,
      tmbId: rootUser.tmbId,
      source: ChatSourceEnum.wecom,
      publishSource: wecomPublishSource,
      sourceName: 'In-flight Cross-Team Wecom',
      outLinkUid: 'wecom-user-1',
      userContent: wecomUserContentRound1,
      responseChatItemId: wecomRound1DataId
    });

    expect(String((await MongoChat.collection.findOne({ chatId: shareChatId }))?.teamId)).toBe(
      rootUser.teamId
    );
    expect(String((await MongoChat.collection.findOne({ chatId: wecomChatId }))?.teamId)).toBe(
      rootUser.teamId
    );

    // 2. 新节点启动：真实注册顺序下执行启动阻塞迁移 20261208_align_outlink_app_ownership，
    //    将渠道和会话均从 A 迁入 B；收尾任务 20261208_reconcile_outlink_chat_ownership 保持 waiting 等待旧节点退出。
    const targetTaskIds = new Set([
      '20261208_align_outlink_app_ownership',
      '20261208_reconcile_outlink_chat_ownership'
    ]);
    await getSystemMigrationStateCollection().insertMany(
      systemMigrations
        .filter((migration) => !targetTaskIds.has(migration.id))
        .map((migration) => ({
          _id: migration.id,
          status: SystemMigrationStatusEnum.succeeded
        }))
    );

    vi.spyOn(redisCacheAdapter, 'evalScript').mockResolvedValue(1);
    const runner = createSystemMigrationRunner({
      migrations: systemMigrations,
      timing: { blockingPollIntervalMs: 20, scanIntervalMs: 50 }
    });
    try {
      await runner.start();
      await runner.waitForBlockingMigrations();
      runner.startBackgroundMigrations();

      expect((await findSystemMigrationState('20261208_align_outlink_app_ownership'))?.status).toBe(
        SystemMigrationStatusEnum.succeeded
      );
      expect(
        (await findSystemMigrationState('20261208_reconcile_outlink_chat_ownership'))?.status
      ).toBe(SystemMigrationStatusEnum.waiting);

      // 观察到阶段 1 结果：渠道与会话均已由 A 变为 B。
      expect(String((await outlinksCol.findOne({ _id: shareChannelId }))?.teamId)).toBe(
        targetOwner.teamId
      );
      expect(String((await outlinksCol.findOne({ _id: wecomChannelId }))?.teamId)).toBe(
        targetOwner.teamId
      );
      expect(String((await MongoChat.collection.findOne({ chatId: shareChatId }))?.teamId)).toBe(
        targetOwner.teamId
      );
      expect(String((await MongoChat.collection.findOne({ chatId: wecomChatId }))?.teamId)).toBe(
        targetOwner.teamId
      );

      // 3. 在途回答跨过迁移完成时刻：旧 v4.18.0 节点以请求开始时的 teamId=A 执行真实 finalizeChatRound。
      await finalizeChatRound({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: String(foreignApp._id),
        chatId: shareChatId,
        teamId: rootUser.teamId,
        tmbId: rootUser.tmbId,
        nodes: [],
        source: ChatSourceEnum.share,
        publishSource: sharePublishSource,
        sourceName: 'In-flight Cross-Team Share',
        outLinkUid: visitorUid,
        userContent: shareUserContentRound1,
        aiContent: {
          dataId: shareRound1DataId,
          obj: ChatRoleEnum.AI,
          value: [{ text: { content: 'Answer 1 finalized by v4.18.0 node' } }]
        },
        durationSeconds: 1.5
      });
      await finalizeChatRound({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: String(foreignApp._id),
        chatId: wecomChatId,
        teamId: rootUser.teamId,
        tmbId: rootUser.tmbId,
        nodes: [],
        source: ChatSourceEnum.wecom,
        publishSource: wecomPublishSource,
        sourceName: 'In-flight Cross-Team Wecom',
        outLinkUid: 'wecom-user-1',
        userContent: wecomUserContentRound1,
        aiContent: {
          dataId: wecomRound1DataId,
          obj: ChatRoleEnum.AI,
          value: [{ text: { content: 'Wecom answer 1 finalized by v4.18.0 node' } }]
        },
        durationSeconds: 1.2
      });

      // 观察到复现现象：会话团队 A -> B -> A，渠道仍保持 B；直接续聊与团队 B 查日志均被拒，重跑启动对齐批次亦会跳过。
      const revertedShareChat = await MongoChat.collection.findOne({ chatId: shareChatId });
      const revertedWecomChat = await MongoChat.collection.findOne({ chatId: wecomChatId });
      expect(String(revertedShareChat?.teamId)).toBe(rootUser.teamId);
      expect(String(revertedWecomChat?.teamId)).toBe(rootUser.teamId);
      expect(String((await outlinksCol.findOne({ _id: shareChannelId }))?.teamId)).toBe(
        targetOwner.teamId
      );

      await expect(
        updateChatPublishSource({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: String(foreignApp._id),
          chatId: shareChatId,
          teamId: targetOwner.teamId,
          tmbId: targetOwner.tmbId,
          source: ChatSourceEnum.share,
          publishSource: sharePublishSource,
          sourceName: 'In-flight Cross-Team Share',
          outLinkUid: visitorUid
        })
      ).rejects.toBe(ChatErrEnum.unAuthChat);
      expect(() =>
        assertChatAccess({
          chat: {
            teamId: String(revertedShareChat!.teamId),
            tmbId: String(revertedShareChat!.tmbId),
            outLinkUid: String(revertedShareChat!.outLinkUid)
          },
          scope: { teamId: targetOwner.teamId }
        })
      ).toThrow(ChatErrEnum.unAuthChat);

      const skippedStartupBatch = await alignOutLinkAppOwnershipBatch({
        ids: [String(shareChannelId), String(wecomChannelId)]
      });
      expect(skippedStartupBatch.alignedCount).toBe(0);
      expect(String((await MongoChat.collection.findOne({ chatId: shareChatId }))?.teamId)).toBe(
        rootUser.teamId
      );

      // 4. 验证收尾查询在真实 Mongo 索引上命中既有局部索引，零全表扫描与内存排序。
      await MongoChat.createIndexes();
      const boundExplain = await MongoChat.collection
        .find(
          {
            'publishSource.type': ChatSourceEnum.share,
            'publishSource.id': {
              $in: [shareChannelId, String(shareChannelId)],
              $exists: true
            },
            teamId: { $ne: new Types.ObjectId(targetOwner.teamId) },
            appId: { $in: [foreignApp._id, String(foreignApp._id)] },
            $or: [{ sourceType: ChatSourceTypeEnum.app }, { sourceType: { $exists: false } }]
          },
          { projection: { _id: 1, teamId: 1, appId: 1, sourceType: 1, publishSource: 1 } }
        )
        .explain('executionStats');
      const boundSummary = inspectMongoExplainResult(boundExplain);
      expect(boundSummary.hasCollscan).toBe(false);
      expect(boundSummary.hasSort).toBe(false);
      expect(
        boundSummary.usesIndex('publishSource.type_1_publishSource.id_1_outLinkUid_1_updateTime_-1')
      ).toBe(true);

      // 5. 旧节点退出后，管理员通过标准手动入口入队收尾任务并唤醒 runner 等待执行完成。
      await startManualSystemMigration('20261208_reconcile_outlink_chat_ownership');
      await runner.wake();
      await vi.waitFor(
        async () => {
          const state = await findSystemMigrationState('20261208_reconcile_outlink_chat_ownership');
          expect(state?.status).toBe(SystemMigrationStatusEnum.succeeded);
        },
        { timeout: 10000 }
      );
      const reconcileState = await findSystemMigrationState(
        '20261208_reconcile_outlink_chat_ownership'
      );
      expect(reconcileState?.result).toMatchObject({
        alignedOutLinkCount: 0,
        reconciledChatCount: 2,
        deduplicatedCount: 0,
        orphanCount: 0
      });

      // 6. 验证最终归属稳定收敛为 B，且原访客与企微固定会话的下一轮完整对话及应用日志访问均可继续。
      const healedShareChat = await MongoChat.collection.findOne({ chatId: shareChatId });
      const healedWecomChat = await MongoChat.collection.findOne({ chatId: wecomChatId });
      expect(healedShareChat).toMatchObject({
        teamId: new Types.ObjectId(targetOwner.teamId),
        tmbId: new Types.ObjectId(rootUser.tmbId),
        outLinkUid: visitorUid,
        publishSource: { type: ChatSourceEnum.share, id: shareChannelId }
      });
      expect(healedWecomChat).toMatchObject({
        teamId: new Types.ObjectId(targetOwner.teamId),
        outLinkUid: 'wecom-user-1',
        publishSource: { type: ChatSourceEnum.wecom, id: wecomChannelId }
      });

      const shareRound2DataId = `share-round-2-${Date.now()}`;
      const shareUserContentRound2: UserChatItemType & { dataId: string } = {
        dataId: shareRound2DataId,
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'Round 2 after reconcile' } }]
      };
      await expect(
        updateChatPublishSource({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: String(foreignApp._id),
          chatId: shareChatId,
          teamId: targetOwner.teamId,
          tmbId: targetOwner.tmbId,
          source: ChatSourceEnum.share,
          publishSource: sharePublishSource,
          sourceName: 'In-flight Cross-Team Share',
          outLinkUid: visitorUid
        })
      ).resolves.toEqual(sharePublishSource);
      await prepareChatRound({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: String(foreignApp._id),
        chatId: shareChatId,
        teamId: targetOwner.teamId,
        tmbId: targetOwner.tmbId,
        source: ChatSourceEnum.share,
        publishSource: sharePublishSource,
        sourceName: 'In-flight Cross-Team Share',
        outLinkUid: visitorUid,
        userContent: shareUserContentRound2,
        responseChatItemId: shareRound2DataId
      });
      await finalizeChatRound({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: String(foreignApp._id),
        chatId: shareChatId,
        teamId: targetOwner.teamId,
        tmbId: targetOwner.tmbId,
        nodes: [],
        source: ChatSourceEnum.share,
        publishSource: sharePublishSource,
        sourceName: 'In-flight Cross-Team Share',
        outLinkUid: visitorUid,
        userContent: shareUserContentRound2,
        aiContent: {
          dataId: shareRound2DataId,
          obj: ChatRoleEnum.AI,
          value: [{ text: { content: 'Answer 2 on v4.18.1 node' } }]
        },
        durationSeconds: 0.8
      });
      expect(String((await MongoChat.collection.findOne({ chatId: shareChatId }))?.teamId)).toBe(
        targetOwner.teamId
      );

      await expect(
        updateChatPublishSource({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: String(foreignApp._id),
          chatId: wecomChatId,
          teamId: targetOwner.teamId,
          tmbId: targetOwner.tmbId,
          source: ChatSourceEnum.wecom,
          publishSource: wecomPublishSource,
          sourceName: 'In-flight Cross-Team Wecom',
          outLinkUid: 'wecom-user-1'
        })
      ).resolves.toEqual(wecomPublishSource);

      expect(() =>
        assertChatAccess({
          chat: {
            teamId: String(healedShareChat!.teamId),
            tmbId: String(healedShareChat!.tmbId),
            outLinkUid: String(healedShareChat!.outLinkUid)
          },
          scope: { teamId: targetOwner.teamId }
        })
      ).not.toThrow();

      const historiesRes = await Call<
        Record<string, unknown>,
        Record<string, unknown>,
        GetHistoriesResponseType
      >(getHistoriesApi.default, {
        body: {
          outLinkAuthData: {
            shareId,
            outLinkUid: visitorUid
          }
        },
        query: { offset: 0, pageSize: 20 }
      });
      expect(historiesRes.code).toBe(200);
      expect(historiesRes.data?.list.map((item) => item.chatId)).toContain(shareChatId);

      // 7. 真实跨团队/跨渠道/冒充访客越权访问仍严格拦截，不因收尾修复放宽运行期租户边界。
      await expect(
        updateChatPublishSource({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: String(foreignApp._id),
          chatId: shareChatId,
          teamId: rootUser.teamId,
          tmbId: rootUser.tmbId,
          source: ChatSourceEnum.share,
          publishSource: sharePublishSource,
          outLinkUid: visitorUid
        })
      ).rejects.toBe(ChatErrEnum.unAuthChat);
      await expect(
        updateChatPublishSource({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: String(foreignApp._id),
          chatId: shareChatId,
          teamId: targetOwner.teamId,
          tmbId: targetOwner.tmbId,
          source: ChatSourceEnum.share,
          publishSource: sharePublishSource,
          outLinkUid: 'other-visitor'
        })
      ).rejects.toBe(ChatErrEnum.unAuthChat);
      await expect(
        updateChatPublishSource({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: String(foreignApp._id),
          chatId: shareChatId,
          teamId: targetOwner.teamId,
          tmbId: targetOwner.tmbId,
          source: ChatSourceEnum.share,
          publishSource: { type: ChatSourceEnum.share, id: new Types.ObjectId().toString() },
          outLinkUid: visitorUid
        })
      ).rejects.toBe(ChatErrEnum.unAuthChat);
    } finally {
      await runner.stop();
    }
  });

  it('reconciles v4.17.7 unbackfilled shareId chats, late cross-team outlinks, and keeps unrelated records isolated and idempotent', async () => {
    const rootUser = await getRootUser();
    const ownerB = await getUser('outlink-reconcile-legacy-owner-b');
    const ownerC = await getUser('outlink-reconcile-legacy-owner-c');
    const appB = await MongoApp.create({
      name: 'App B',
      type: 'simple',
      teamId: ownerB.teamId,
      tmbId: ownerB.tmbId
    });
    const appC = await MongoApp.create({
      name: 'App C',
      type: 'simple',
      teamId: ownerC.teamId,
      tmbId: ownerC.tmbId
    });
    const outlinksCol = getOutLinksCol();
    const alignedShareId = new Types.ObjectId();
    const alignedShareCode = `aligned-share-${Date.now()}`;
    const lateCrossTeamChannelId = new Types.ObjectId();
    const lateCrossTeamShareCode = `late-cross-team-${Date.now()}`;
    const otherChannelId = new Types.ObjectId();
    const orphanChannelId = new Types.ObjectId();
    const playgroundId = new Types.ObjectId();

    await outlinksCol.insertMany([
      {
        _id: alignedShareId,
        shareId: alignedShareCode,
        teamId: new Types.ObjectId(ownerB.teamId),
        tmbId: new Types.ObjectId(ownerB.tmbId),
        appId: appB._id,
        type: PublishChannelEnum.share,
        name: 'Already Aligned Share',
        usagePoints: 0
      },
      {
        _id: lateCrossTeamChannelId,
        shareId: lateCrossTeamShareCode,
        teamId: new Types.ObjectId(rootUser.teamId),
        tmbId: new Types.ObjectId(rootUser.tmbId),
        appId: appB._id,
        type: PublishChannelEnum.feishu,
        name: 'Late Window Cross-Team Feishu',
        usagePoints: 0
      },
      {
        _id: otherChannelId,
        shareId: `other-channel-${Date.now()}`,
        teamId: new Types.ObjectId(ownerC.teamId),
        tmbId: new Types.ObjectId(ownerC.tmbId),
        appId: appC._id,
        type: PublishChannelEnum.share,
        name: 'Team C Share',
        usagePoints: 0
      },
      {
        _id: orphanChannelId,
        shareId: `orphan-channel-${Date.now()}`,
        teamId: new Types.ObjectId(rootUser.teamId),
        tmbId: new Types.ObjectId(rootUser.tmbId),
        appId: new Types.ObjectId(),
        type: PublishChannelEnum.share,
        name: 'Orphan Share',
        usagePoints: 0
      },
      {
        _id: playgroundId,
        shareId: `playground-${Date.now()}`,
        teamId: new Types.ObjectId(ownerB.teamId),
        tmbId: new Types.ObjectId(ownerB.tmbId),
        appId: appB._id,
        type: PublishChannelEnum.playground,
        name: 'Aligned Playground',
        usagePoints: 0
      }
    ]);

    const legacyUnbackfilledChatId = 'chat-v4177-late-unbackfilled';
    const stringTeamBoundChatId = 'chat-string-team-bound';
    const healthyBoundChatId = 'chat-already-aligned-b';
    const wrongAppBoundChatId = 'chat-wrong-app-negative';
    const nonAppSourceChatId = 'chat-skill-edit-negative';
    const otherChannelChatId = 'chat-other-channel-negative';
    const lateChannelBoundChatId = 'chat-late-feishu-bound';
    await MongoChat.collection.insertMany([
      {
        _id: new Types.ObjectId(),
        chatId: legacyUnbackfilledChatId,
        teamId: new Types.ObjectId(rootUser.teamId),
        tmbId: new Types.ObjectId(rootUser.tmbId),
        appId: appB._id,
        source: ChatSourceEnum.share,
        shareId: alignedShareCode,
        sourceName: { legacyInvalid: true },
        outLinkUid: 'v4177-visitor'
      },
      {
        _id: new Types.ObjectId(),
        chatId: stringTeamBoundChatId,
        teamId: ownerB.teamId,
        tmbId: new Types.ObjectId(ownerB.tmbId),
        appId: appB._id,
        sourceType: ChatSourceTypeEnum.app,
        source: ChatSourceEnum.share,
        outLinkUid: 'string-team-visitor',
        publishSource: { type: ChatSourceEnum.share, id: alignedShareId }
      },
      {
        _id: new Types.ObjectId(),
        chatId: healthyBoundChatId,
        teamId: new Types.ObjectId(ownerB.teamId),
        tmbId: new Types.ObjectId(ownerB.tmbId),
        appId: appB._id,
        sourceType: ChatSourceTypeEnum.app,
        source: ChatSourceEnum.share,
        outLinkUid: 'healthy-visitor',
        publishSource: { type: ChatSourceEnum.share, id: alignedShareId }
      },
      {
        _id: new Types.ObjectId(),
        chatId: wrongAppBoundChatId,
        teamId: new Types.ObjectId(ownerC.teamId),
        tmbId: new Types.ObjectId(ownerC.tmbId),
        appId: appC._id,
        sourceType: ChatSourceTypeEnum.app,
        source: ChatSourceEnum.share,
        outLinkUid: 'neg-wrong-app',
        publishSource: { type: ChatSourceEnum.share, id: alignedShareId }
      },
      {
        _id: new Types.ObjectId(),
        chatId: nonAppSourceChatId,
        teamId: new Types.ObjectId(rootUser.teamId),
        tmbId: new Types.ObjectId(rootUser.tmbId),
        appId: appB._id,
        sourceType: ChatSourceTypeEnum.skillEdit,
        source: ChatSourceEnum.share,
        outLinkUid: 'neg-skill-edit',
        publishSource: { type: ChatSourceEnum.share, id: alignedShareId }
      },
      {
        _id: new Types.ObjectId(),
        chatId: otherChannelChatId,
        teamId: new Types.ObjectId(ownerC.teamId),
        tmbId: new Types.ObjectId(ownerC.tmbId),
        appId: appC._id,
        sourceType: ChatSourceTypeEnum.app,
        source: ChatSourceEnum.share,
        outLinkUid: 'neg-other-channel',
        publishSource: { type: ChatSourceEnum.share, id: otherChannelId }
      },
      {
        _id: new Types.ObjectId(),
        chatId: lateChannelBoundChatId,
        teamId: new Types.ObjectId(rootUser.teamId),
        tmbId: new Types.ObjectId(rootUser.tmbId),
        appId: appB._id,
        sourceType: ChatSourceTypeEnum.app,
        source: ChatSourceEnum.feishu,
        outLinkUid: 'feishu-user-1',
        publishSource: { type: ChatSourceEnum.feishu, id: lateCrossTeamChannelId }
      }
    ]);

    // 验证未回填旧 shareId 收尾查询命中既有局部索引。
    await MongoChat.createIndexes();
    const legacyExplain = await MongoChat.collection
      .find(
        {
          shareId: { $eq: alignedShareCode, $exists: true },
          publishSource: null,
          teamId: { $ne: new Types.ObjectId(ownerB.teamId) },
          appId: { $in: [appB._id, String(appB._id)] },
          source: ChatSourceEnum.share,
          $or: [{ sourceType: ChatSourceTypeEnum.app }, { sourceType: { $exists: false } }]
        },
        {
          projection: {
            _id: 1,
            teamId: 1,
            appId: 1,
            sourceType: 1,
            source: 1,
            shareId: 1,
            sourceName: 1,
            publishSource: 1
          }
        }
      )
      .explain('executionStats');
    const legacySummary = inspectMongoExplainResult(legacyExplain);
    expect(legacySummary.hasCollscan).toBe(false);
    expect(legacySummary.hasSort).toBe(false);
    expect(legacySummary.usesIndex('shareId_1_outLinkUid_1_updateTime_-1')).toBe(true);

    const first = createContext();
    const result = await reconcileOutLinkChatOwnership(first.context);
    expect(result).toMatchObject({
      scannedCount: 5,
      alignedOutLinkCount: 1,
      reconciledChatCount: 3,
      deduplicatedCount: 0,
      orphanCount: 1
    });

    expect(await MongoChat.collection.findOne({ chatId: legacyUnbackfilledChatId })).toMatchObject({
      teamId: new Types.ObjectId(ownerB.teamId),
      publishSource: { type: ChatSourceEnum.share, id: alignedShareId }
    });
    expect(await MongoChat.collection.findOne({ chatId: stringTeamBoundChatId })).toMatchObject({
      teamId: new Types.ObjectId(ownerB.teamId)
    });
    expect(await MongoChat.collection.findOne({ chatId: lateChannelBoundChatId })).toMatchObject({
      teamId: new Types.ObjectId(ownerB.teamId)
    });
    expect(await outlinksCol.findOne({ _id: lateCrossTeamChannelId })).toMatchObject({
      teamId: new Types.ObjectId(ownerB.teamId),
      tmbId: new Types.ObjectId(ownerB.tmbId)
    });

    // 负对照记录完全不受影响。
    expect(
      String((await MongoChat.collection.findOne({ chatId: wrongAppBoundChatId }))?.teamId)
    ).toBe(ownerC.teamId);
    expect(
      String((await MongoChat.collection.findOne({ chatId: nonAppSourceChatId }))?.teamId)
    ).toBe(rootUser.teamId);
    expect(
      String((await MongoChat.collection.findOne({ chatId: otherChannelChatId }))?.teamId)
    ).toBe(ownerC.teamId);

    // 再次执行收尾批次零写入幂等。
    const chatBulkWriteSpy = vi.spyOn(MongoChat.collection, 'bulkWrite');
    const rerun = await reconcileOutLinkChatOwnershipBatch({
      ids: [
        String(alignedShareId),
        String(lateCrossTeamChannelId),
        String(otherChannelId),
        String(orphanChannelId),
        String(playgroundId)
      ]
    });
    expect(rerun).toMatchObject({
      alignedOutLinkCount: 0,
      reconciledChatCount: 0,
      deduplicatedCount: 0,
      orphanCount: 1
    });
    expect(rerun.failures.size).toBe(0);
    expect(chatBulkWriteSpy).not.toHaveBeenCalled();
  });

  it('catches post-reconcile write-back drift in validation, reports invalid bound teamId / ambiguous shareId, and heals on retry', async () => {
    const rootUser = await getRootUser();
    const targetOwner = await getUser('outlink-reconcile-validation-owner');
    const app = await MongoApp.create({
      name: 'Validation Drift App',
      type: 'simple',
      teamId: targetOwner.teamId,
      tmbId: targetOwner.tmbId
    });
    const outlinksCol = getOutLinksCol();
    const channelId = new Types.ObjectId();
    const dupShareId = `ambiguous-reconcile-${Date.now()}`;
    const dupChannel1Id = new Types.ObjectId();
    const dupChannel2Id = new Types.ObjectId();
    const corruptChannelId = new Types.ObjectId();

    await outlinksCol.insertMany([
      {
        _id: channelId,
        shareId: `drift-share-${Date.now()}`,
        teamId: new Types.ObjectId(targetOwner.teamId),
        tmbId: new Types.ObjectId(targetOwner.tmbId),
        appId: app._id,
        type: PublishChannelEnum.share,
        name: 'Drift Check Share',
        usagePoints: 0
      },
      {
        _id: dupChannel1Id,
        shareId: dupShareId,
        teamId: new Types.ObjectId(targetOwner.teamId),
        tmbId: new Types.ObjectId(targetOwner.tmbId),
        appId: app._id,
        type: PublishChannelEnum.share,
        name: 'Dup Share 1',
        usagePoints: 0
      },
      {
        _id: dupChannel2Id,
        shareId: dupShareId,
        teamId: new Types.ObjectId(targetOwner.teamId),
        tmbId: new Types.ObjectId(targetOwner.tmbId),
        appId: app._id,
        type: PublishChannelEnum.share,
        name: 'Dup Share 2',
        usagePoints: 0
      },
      {
        _id: corruptChannelId,
        shareId: `corrupt-team-share-${Date.now()}`,
        teamId: new Types.ObjectId(targetOwner.teamId),
        tmbId: new Types.ObjectId(targetOwner.tmbId),
        appId: app._id,
        type: PublishChannelEnum.share,
        name: 'Corrupt Chat Team Share',
        usagePoints: 0
      }
    ]);

    const driftChatId = 'chat-drift-during-validation';
    const dupChatId = 'chat-ambiguous-share-id';
    const corruptChatId = 'chat-invalid-team-id';
    await MongoChat.collection.insertMany([
      {
        _id: new Types.ObjectId(),
        chatId: driftChatId,
        teamId: new Types.ObjectId(rootUser.teamId),
        tmbId: new Types.ObjectId(rootUser.tmbId),
        appId: app._id,
        sourceType: ChatSourceTypeEnum.app,
        source: ChatSourceEnum.share,
        outLinkUid: 'drift-visitor',
        publishSource: { type: ChatSourceEnum.share, id: channelId }
      },
      {
        _id: new Types.ObjectId(),
        chatId: dupChatId,
        teamId: new Types.ObjectId(rootUser.teamId),
        tmbId: new Types.ObjectId(rootUser.tmbId),
        appId: app._id,
        source: ChatSourceEnum.share,
        shareId: dupShareId,
        outLinkUid: 'dup-visitor'
      },
      {
        _id: new Types.ObjectId(),
        chatId: corruptChatId,
        teamId: 'not-a-valid-object-id',
        tmbId: new Types.ObjectId(rootUser.tmbId),
        appId: app._id,
        sourceType: ChatSourceTypeEnum.app,
        source: ChatSourceEnum.share,
        outLinkUid: 'corrupt-visitor',
        publishSource: { type: ChatSourceEnum.share, id: corruptChannelId }
      }
    ]);

    // 1. 首次运行：歧义 shareId 与非法 bound teamId 均报告脱敏失败并阻止进入完成状态。
    const state = createContext();
    await expect(reconcileOutLinkChatOwnership(state.context)).rejects.toThrow(
      'Some outlink chat ownership records failed reconciliation'
    );
    expect(state.failures()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          stageKey: 'reconcile',
          data: { id: String(dupChannel1Id) },
          reason: {
            message: expect.stringContaining('Legacy shareId matches multiple outlinks')
          }
        }),
        expect.objectContaining({
          stageKey: 'reconcile',
          data: { id: String(corruptChannelId) },
          reason: {
            message: 'Bound chat has invalid teamId ownership'
          }
        })
      ])
    );
    // 冲突记录与坏数据未被篡改。
    expect(
      (await MongoChat.collection.findOne({ chatId: dupChatId }))?.publishSource
    ).toBeUndefined();
    expect((await MongoChat.collection.findOne({ chatId: corruptChatId }))?.teamId).toBe(
      'not-a-valid-object-id'
    );

    // 2. 修复冲突与坏数据，但在进入 validation 前模拟尚未退出的旧节点再次把 driftChatId 写回团队 A。
    await outlinksCol.deleteOne({ _id: dupChannel2Id });
    await MongoChat.collection.updateOne(
      { chatId: corruptChatId },
      { $set: { teamId: new Types.ObjectId(rootUser.teamId) } }
    );
    let injectedDrift = false;
    state.context.reportProgress.mockImplementation(async (progress) => {
      if (progress.key === 'validation' && progress.status === 'running' && !injectedDrift) {
        injectedDrift = true;
        await MongoChat.collection.updateOne(
          { chatId: driftChatId },
          { $set: { teamId: new Types.ObjectId(rootUser.teamId) } }
        );
      }
    });

    await expect(reconcileOutLinkChatOwnership(state.context)).rejects.toThrow(
      'OutLink bound chat ownership reconciliation validation failed'
    );
    expect(state.failures()).toEqual([
      {
        stageKey: 'validation',
        data: { id: String(channelId) },
        reason: {
          message: 'Bound chats for outlink are not aligned with its associated app team'
        }
      }
    ]);

    // 3. 再次重试：自动优先重试 validation 发现的 channelId，修复漂移并顺利通过全量校验。
    const finalResult = await reconcileOutLinkChatOwnership(state.context);
    expect(finalResult.reconciledChatCount).toBeGreaterThanOrEqual(4);
    expect(state.failures()).toEqual([]);
    expect(String((await MongoChat.collection.findOne({ chatId: driftChatId }))?.teamId)).toBe(
      targetOwner.teamId
    );
    expect(String((await MongoChat.collection.findOne({ chatId: dupChatId }))?.teamId)).toBe(
      targetOwner.teamId
    );
    expect(String((await MongoChat.collection.findOne({ chatId: corruptChatId }))?.teamId)).toBe(
      targetOwner.teamId
    );

    // 4. 校验失租中止：首批前抛出 SystemMigrationLeaseLostError，不写入也不推进 checkpoint。
    const leaseState = createContext();
    leaseState.context.assertActive
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new SystemMigrationLeaseLostError());
    await expect(reconcileOutLinkChatOwnership(leaseState.context)).rejects.toThrow(
      SystemMigrationLeaseLostError
    );
    expect(leaseState.context.saveCheckpoint).toHaveBeenCalledTimes(1);
  });

  it('enforces dependsOn before manual enqueue, supports retrySystemMigration after failure, and auto-skips on pure OceanBase', async () => {
    // 1. 前置启动任务未成功时拒绝手动入队。
    await expect(
      startManualSystemMigration('20261208_reconcile_outlink_chat_ownership')
    ).rejects.toThrow(SystemMigrationDependencyError);

    // 2. 前置成功但收尾失败后允许管理员通过 retrySystemMigration 重置为 pending。
    await getSystemMigrationStateCollection().insertMany([
      {
        _id: '20261208_align_outlink_app_ownership',
        status: SystemMigrationStatusEnum.succeeded
      },
      {
        _id: '20261208_reconcile_outlink_chat_ownership',
        status: SystemMigrationStatusEnum.failed
      }
    ]);
    await retrySystemMigration('20261208_reconcile_outlink_chat_ownership');
    expect(
      (await findSystemMigrationState('20261208_reconcile_outlink_chat_ownership'))?.status
    ).toBe(SystemMigrationStatusEnum.pending);

    // 3. 纯 OceanBase 无旧 Mongo 源时，自动收敛为 succeeded 无需人工触发。
    await getSystemMigrationStateCollection().deleteMany({});
    vi.spyOn(dialectModule, 'hasLegacyMongoSource').mockReturnValue(false);
    const reconcileMigration = systemMigrations.find(
      ({ id }) => id === '20261208_reconcile_outlink_chat_ownership'
    )!;
    const alignMigration = systemMigrations.find(
      ({ id }) => id === '20261208_align_outlink_app_ownership'
    )!;
    const runner = createSystemMigrationRunner({
      migrations: [alignMigration, reconcileMigration],
      timing: { blockingPollIntervalMs: 20, scanIntervalMs: 40 }
    });
    try {
      await runner.start();
      await runner.waitForBlockingMigrations();
      runner.startBackgroundMigrations();
      await vi.waitFor(
        async () => {
          expect(
            (await findSystemMigrationState('20261208_reconcile_outlink_chat_ownership'))?.status
          ).toBe(SystemMigrationStatusEnum.succeeded);
        },
        { timeout: 10000 }
      );
    } finally {
      await runner.stop();
    }
  });
});
