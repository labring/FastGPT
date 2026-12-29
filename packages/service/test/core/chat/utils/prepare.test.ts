import { updateChatPublishSource } from '@fastgpt/service/core/chat/publishSource/service';
import * as generationLeaseMod from '@fastgpt/service/core/chat/generationLease';
const { getChatGenerationLeaseState, tryStartChatGenerationLease, getChatGenerationStatuses } =
  generationLeaseMod;
import { MODERATION_BLOCKED_ERROR_MESSAGE } from '@fastgpt/global/core/plugin/moderation/constants';
import {
  ChatEntryModerationError,
  ChatGeneratingConflictError
} from '@fastgpt/global/core/chat/error';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppVersionRepoToken } from '@fastgpt/dal/db/repos/appVersion/repo';
import { ChatCheckpointRepoToken } from '@fastgpt/dal/db/repos/chatCheckpoint/repo';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import { S3TtlClaimedForDeletionError } from '@fastgpt/dal/db/repos/s3Ttl/repo.type';
import type { ChatItemRepository } from '@fastgpt/dal/db/repos/chatItem/repo.type';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { ChatGenerationLeaseCache } from '@fastgpt/dal/redis/lease/chat/chatGenerationLease';
import {
  createChatStopController,
  setAgentRuntimeStop,
  shouldWorkflowStop
} from '@fastgpt/service/core/chat/stop';
import {
  getPreparedRoundDataIds,
  prepareChatRound,
  preChatRound,
  rollbackUnstartedQueryInteractiveRound,
  sealLegacyTailInteractiveInTx,
  stripUserContentFileUrls,
  type PrepareChatRoundParams,
  type PreChatRoundParams
} from '@fastgpt/service/core/chat/utils/prepare';
import {
  getWorkflowServiceUnavailableI18nMessage,
  WorkflowServiceUnavailableError
} from '@fastgpt/service/core/workflow/transport/errors';
import { settleUnstartedPreparedRound } from '@fastgpt/service/core/workflow/transport/httpRunner';
import { insertAppDoc } from '@test/utils/appFixture';
import {
  countChatItemDocs,
  findChatItemDocById,
  findChatItemDocs,
  findOneChatItemDoc,
  insertChatItemDoc,
  insertChatItemDocs,
  updateOneChatItemDoc
} from '@test/utils/chatItemFixture';
import {
  countChatDocs,
  findOneChatDoc,
  insertChatDoc,
  updateOneChatDoc
} from '@test/utils/chatFixture';
import {
  ChatSourceEnum,
  ChatFileTypeEnum,
  ChatGenerateStatusEnum,
  ChatRoleEnum,
  ChatSourceTypeEnum,
  NO_RECORD_CHAT_ID
} from '@fastgpt/global/core/chat/constants';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { buildTeamMemberNameSortKey } from '@fastgpt/service/support/user/team/sortKey';
import {
  TeamMemberRoleEnum,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { chatValue2RuntimePrompt } from '@fastgpt/global/core/chat/adapt';
import { failChatRound } from '@fastgpt/service/core/chat/saveChat';
import {
  chatCheckpointService,
  WORKFLOW_INTERRUPT_EXPIRED_ERROR
} from '@fastgpt/service/core/workflow/checkpoint/service';
import type { PendingInterruptEntry } from '@fastgpt/global/core/workflow/checkpoint/type';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { UserError } from '@fastgpt/global/common/error/utils';

const chatItemRepoOverrides = vi.hoisted<Partial<ChatItemRepository>>(() => ({}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'ChatItemRepository',
    overrides: chatItemRepoOverrides
  });
});

const createPrepareParams = (
  overrides?: Partial<PrepareChatRoundParams>,
  ids?: { appId?: string; teamId?: string; tmbId?: string }
): PrepareChatRoundParams => ({
  chatId: 'test-chat-id',
  sourceType: ChatSourceTypeEnum.app,
  sourceId: ids?.appId || '67e0d5535c02d1d5cdede71f',
  teamId: ids?.teamId || '654a4107c32f3bf5f998452f',
  tmbId: ids?.tmbId || '65ab7007462ada7dbb899948',
  source: 'online' as any,
  userContent: {
    obj: ChatRoleEnum.Human,
    value: [
      {
        text: {
          content: 'Hello, how are you?'
        }
      }
    ]
  },
  responseChatItemId: 'test-response-data-id',
  ...overrides
});

const createPreChatRoundParams = (
  overrides?: Partial<PreChatRoundParams>,
  ids?: { appId?: string; teamId?: string; tmbId?: string }
): PreChatRoundParams & { chatId: string } => createPrepareParams(overrides, ids);

describe('prepare chat round', () => {
  let testAppId: string;
  let testTeamId: string;
  let testTmbId: string;

  beforeEach(async () => {
    const user = await injectRepo(UserRepoToken).create({
      data: {
        username: 'test-user',
        password: 'test-password'
      }
    });
    const team = await injectRepo(TeamRepoToken).create({
      data: {
        name: 'Test Team',
        ownerId: user._id,
        avatar: 'test-avatar',
        createTime: new Date(),
        balance: 0
      }
    });
    testTeamId = String(team._id);

    const teamMember = await injectRepo(TeamMemberRepoToken).create({
      data: {
        teamId: String(team._id),
        userId: String(user._id),
        name: 'Test Member',
        nameSortKey: buildTeamMemberNameSortKey('Test Member'),
        role: TeamMemberRoleEnum.owner,
        status: TeamMemberStatusEnum.active,
        createTime: new Date()
      }
    });
    testTmbId = String(teamMember._id);

    const app = await insertAppDoc({
      name: 'Test App',
      type: AppTypeEnum.simple,
      teamId: team._id,
      tmbId: teamMember._id,
      avatar: 'test-avatar',
      intro: 'Test intro'
    });
    testAppId = String(app._id);
  });

  it('should pre-create a new chat round with generated chatId when chatId is empty', async () => {
    const params = createPreChatRoundParams(
      { chatId: '', responseChatItemId: 'generated-round-data-id' },
      { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
    );

    const result = await preChatRound({
      chatId: params.chatId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: testAppId,
      teamId: testTeamId,
      tmbId: testTmbId,
      source: params.source,
      sourceName: params.sourceName,
      outLinkUid: params.outLinkUid,
      userContent: params.userContent,
      responseChatItemId: params.responseChatItemId
    });
    try {
      expect(result.chatId).toBeTruthy();
      expect(result.chatId).not.toBe('');
      expect(result.responseChatItemId).toBe('generated-round-data-id');
      expect(result.shouldPersistChatRound).toBe(true);
      expect(result.shouldFinalizePreparedRound).toBe(true);
      expect(typeof result.releaseGenerationLeaseIfOwned).toBe('function');
      expect(params.userContent.dataId).toBe('generated-round-data-id');

      const chatItems = await findChatItemDocs({ appId: testAppId, chatId: result.chatId });
      expect(chatItems).toHaveLength(2);
      expect(chatItems.map((item) => item.dataId)).toEqual([
        'generated-round-data-id',
        'generated-round-data-id'
      ]);
    } finally {
      await result.releaseGenerationLease?.();
    }
  });

  it('should skip persistence for no-record chat id and keep caller ids', async () => {
    const params = createPreChatRoundParams(
      {
        chatId: NO_RECORD_CHAT_ID,
        responseChatItemId: 'client-response-data-id'
      },
      { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
    );

    const result = await preChatRound(params);
    try {
      expect(result).toEqual({
        chatId: NO_RECORD_CHAT_ID,
        responseChatItemId: 'client-response-data-id',
        shouldPersistChatRound: false,
        shouldFinalizePreparedRound: false,
        runId: expect.any(String),
        epoch: 1,
        entryModerationChecked: {
          queryChecked: true,
          variablesChecked: false
        }
      });
      expect(await countChatDocs({ appId: testAppId })).toBe(0);
      expect(await countChatItemDocs({ appId: testAppId })).toBe(0);
    } finally {
      await result.releaseGenerationLease?.();
    }
  });

  it('honors a stop received immediately after lease acquisition without persisting and preserves a stop received after entry moderation completes', async () => {
    // 1. 刚拿到租约、尚未完成入口审核时收到停止：不丢失停止意图，且不落库占位消息、释放租约。
    const preModerationParams = createPreChatRoundParams(
      { chatId: 'stop-right-after-acquire-chat' },
      { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
    );
    const originalAcquire = ChatGenerationLeaseCache.prototype.tryAcquire;
    const acquire = vi
      .spyOn(ChatGenerationLeaseCache.prototype, 'tryAcquire')
      .mockImplementationOnce(async function (this: ChatGenerationLeaseCache, input) {
        const acquired = await originalAcquire.call(this, input);
        if (acquired.acquired) {
          await setAgentRuntimeStop({
            sourceType: preModerationParams.sourceType,
            sourceId: input.params.sourceId,
            chatId: input.params.chatId
          });
        }
        return acquired;
      });
    try {
      const stoppedPrepared = await preChatRound(preModerationParams);
      expect(stoppedPrepared.stopped).toBe(true);
      expect(stoppedPrepared.shouldPersistChatRound).toBe(false);
      expect(
        await countChatItemDocs({
          appId: testAppId,
          chatId: preModerationParams.chatId
        })
      ).toBe(0);
    } finally {
      acquire.mockRestore();
    }

    // 2. 入口审核完成后（例如占位持久化阶段）收到停止：保留停止标记交接给下游执行控制器。
    const postModerationParams = createPreChatRoundParams(
      { chatId: 'stop-after-entry-moderation-chat' },
      { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
    );
    chatItemRepoOverrides.createMany = async (createParams) => {
      delete chatItemRepoOverrides.createMany;
      const created = await injectRepo(ChatItemRepoToken).createMany(createParams);
      await setAgentRuntimeStop({
        sourceType: postModerationParams.sourceType,
        sourceId: postModerationParams.sourceId,
        chatId: postModerationParams.chatId!
      });
      return created;
    };
    let prepared: Awaited<ReturnType<typeof preChatRound>> | undefined;
    try {
      prepared = await preChatRound(postModerationParams);
      expect(prepared.stopped).toBeUndefined();
      const controller = await createChatStopController({
        sourceType: postModerationParams.sourceType,
        sourceId: postModerationParams.sourceId,
        chatId: prepared.chatId
      });
      try {
        expect(controller.checkIsStopping()).toBe(true);
      } finally {
        await controller.cleanup();
      }
    } finally {
      resetDalRepoOverrides(chatItemRepoOverrides);
      await prepared?.releaseGenerationLease?.();
    }
  });

  it('aborts entry moderation on stop without persisting unmoderated input, releases lease, and preserves existing chat history', async () => {
    const entryModerationMod = await import('@fastgpt/service/core/plugin/moderation/entry');
    const chatId = 'stop-during-entry-moderation-chat';
    await insertChatDoc({
      appId: testAppId,
      chatId,
      teamId: testTeamId,
      tmbId: testTmbId,
      sourceType: ChatSourceTypeEnum.app,
      source: ChatSourceEnum.online,
      title: 'Existing Topic',
      variables: { customer: 'alice' }
    });
    await insertChatItemDocs([
      {
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId: testAppId,
        chatId,
        dataId: 'round-1',
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'prior safe prompt' } }]
      },
      {
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId: testAppId,
        chatId,
        dataId: 'round-1',
        obj: ChatRoleEnum.AI,
        value: [{ text: { content: 'prior answer' } }]
      }
    ]);

    const params = createPreChatRoundParams(
      {
        chatId,
        responseChatItemId: 'cancelled-round-2',
        userContent: {
          obj: ChatRoleEnum.Human,
          value: [{ text: { content: 'unmoderated draft text' } }]
        }
      },
      { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
    );
    const moderationStarted = Promise.withResolvers<AbortSignal | undefined>();
    const moderationSpy = vi
      .spyOn(entryModerationMod, 'checkEntryModeration')
      .mockImplementationOnce(async ({ signal }) => {
        moderationStarted.resolve(signal);
        await new Promise<void>((resolve) => {
          if (signal?.aborted) {
            resolve();
            return;
          }
          signal?.addEventListener('abort', () => resolve(), { once: true });
        });
      });

    let prepared: Awaited<ReturnType<typeof preChatRound>> | undefined;
    try {
      const preparePromise = preChatRound(params);
      const entrySignal = await moderationStarted.promise;
      expect(entrySignal).toBeInstanceOf(AbortSignal);
      expect(entrySignal?.aborted).toBe(false);

      await setAgentRuntimeStop({
        sourceType: params.sourceType,
        sourceId: params.sourceId,
        chatId
      });
      expect(entrySignal?.aborted).toBe(true);

      prepared = await preparePromise;
      expect(prepared.stopped).toBe(true);
      expect(prepared.shouldPersistChatRound).toBe(false);
      expect(prepared.shouldFinalizePreparedRound).toBe(false);
      expect(prepared.releaseGenerationLease).toBeUndefined();
      expect(prepared.titleGeneration).toBeUndefined();

      // 租约与停止标记均已释放，允许立即发起新轮且历史不含未审正文、既有会话字段完整。
      const statuses = await getChatGenerationStatuses({
        sourceType: params.sourceType,
        sourceId: params.sourceId,
        chatIds: [chatId]
      });
      expect(statuses.get(chatId)).toBe(ChatGenerateStatusEnum.done);

      expect(
        await shouldWorkflowStop({
          sourceType: params.sourceType,
          sourceId: params.sourceId,
          chatId
        })
      ).toBe(false);

      const persistedItems = await findChatItemDocs({ appId: testAppId, chatId });
      expect(persistedItems).toHaveLength(2);
      expect(persistedItems.every((item) => item.dataId === 'round-1')).toBe(true);
      expect(JSON.stringify(persistedItems)).not.toContain('unmoderated draft text');

      const persistedChat = await findOneChatDoc({ appId: testAppId, chatId });
      expect(persistedChat?.title).toBe('Existing Topic');
      expect(persistedChat?.variables).toEqual({ customer: 'alice' });
    } finally {
      moderationSpy.mockRestore();
      await prepared?.releaseGenerationLease?.();
    }
  });

  it('should generate responseChatItemId when client does not provide one', async () => {
    const params = createPreChatRoundParams(
      {
        responseChatItemId: undefined
      },
      { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
    );

    const result = await preChatRound(params);
    try {
      expect(result.responseChatItemId).toBeTruthy();
      expect(result.shouldFinalizePreparedRound).toBe(true);
      expect(params.userContent.dataId).toBe(result.responseChatItemId);

      const chatItems = await findChatItemDocs({ appId: testAppId, chatId: params.chatId });
      expect(chatItems).toHaveLength(2);
      expect(new Set(chatItems.map((item) => item.dataId))).toEqual(
        new Set([result.responseChatItemId])
      );
    } finally {
      await result.releaseGenerationLease?.();
    }
  });

  it('should reject when the chat is already generating', async () => {
    const originalUpdateTime = new Date('2026-01-01T00:00:00.000Z');
    const params = createPreChatRoundParams(
      {
        chatId: 'generating-chat-id',
        sourceName: 'new-source-name'
      },
      { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
    );
    await insertChatDoc({
      appId: testAppId,
      chatId: params.chatId,
      teamId: testTeamId,
      tmbId: testTmbId,
      sourceType: ChatSourceTypeEnum.app,
      source: params.source,
      sourceName: 'original-source-name',
      updateTime: originalUpdateTime
    });

    const lease = await tryStartChatGenerationLease({
      sourceType: params.sourceType,
      sourceId: params.sourceId,
      chatId: params.chatId!
    });
    try {
      await expect(preChatRound(params)).rejects.toBe(ChatErrEnum.chatIsGenerating);

      const chat = await findOneChatDoc({ appId: testAppId, chatId: params.chatId });
      expect(chat?.sourceName).toBe('original-source-name');
      expect(chat?.updateTime?.getTime()).toBe(originalUpdateTime.getTime());
      expect(chat).not.toHaveProperty('chatGenerateStatus');
      expect(await countChatItemDocs({ appId: testAppId, chatId: params.chatId })).toBe(0);
    } finally {
      await lease?.release();
    }
  });

  it.each([false, true])(
    'preChat 交互续跑=%s：执行前写入本次来源，失败尾部保留来源',
    async (interactive) => {
      const params = createPreChatRoundParams(
        {
          source: 'api',
          publishSource: { type: ChatSourceEnum.api, id: testAppId },
          sourceName: '本次渠道'
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );
      await updateChatPublishSource({
        ...params,
        chatId: params.chatId!,
        sourceName: '上一渠道',
        publishSource: { type: ChatSourceEnum.api, id: testTmbId }
      });
      if (interactive) {
        await insertChatItemDoc({
          appId: testAppId,
          sourceType: ChatSourceTypeEnum.app,
          teamId: testTeamId,
          tmbId: testTmbId,
          chatId: params.chatId,
          obj: ChatRoleEnum.AI,
          dataId: 'previous-ai',
          value: []
        });
        await chatCheckpointService.saveSuspendedCheckpoint({
          teamId: testTeamId,
          sourceType: ChatSourceTypeEnum.app,
          sourceId: testAppId,
          chatId: params.chatId!,
          aiChatItemDataId: 'previous-ai',
          scopes: {},
          pendingInterrupts: [
            {
              interruptId: 'int-publish-source',
              scopePath: 'root',
              priority: 1,
              rootEntryNodeId: 'select_node',
              sourceNodeId: 'select_node',
              prompt: {
                type: 'userSelect',
                params: {
                  description: '',
                  userSelectOptions: [{ key: 'a', value: 'A' }]
                }
              }
            }
          ]
        });
      }
      const prepared = await preChatRound(params);
      try {
        const chat = await findOneChatDoc({ appId: testAppId, chatId: params.chatId });
        expect(String(chat?.publishSource?.id)).toBe(testAppId);
        expect(chat?.sourceName).toBe('本次渠道');
        expect(prepared.responseChatItemId).toBe(
          interactive ? 'previous-ai' : params.responseChatItemId
        );
        const count = await countChatItemDocs({
          appId: testAppId,
          chatId: params.chatId
        });
        expect(count).toBe(interactive ? 1 : 2);
        await failChatRound({
          sourceType: params.sourceType,
          sourceId: params.sourceId,
          chatId: prepared.chatId,
          responseChatItemId: prepared.responseChatItemId,
          error: new Error('runtime failure')
        });
        expect(
          String(
            (await findOneChatDoc({ appId: testAppId, chatId: params.chatId }))?.publishSource?.id
          )
        ).toBe(testAppId);
      } finally {
        await prepared.releaseGenerationLease?.();
      }
    }
  );

  it('rejects a second send before writing messages and identifies the original round', async () => {
    const params = createPreChatRoundParams(
      { chatId: 'busy-chat', responseChatItemId: 'active-A' },
      { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
    );
    const active = await preChatRound(params);
    try {
      await expect(
        preChatRound({
          ...params,
          responseChatItemId: 'rejected-B',
          userContent: { ...params.userContent, value: [{ text: { content: 'rejected message' } }] }
        })
      ).rejects.toMatchObject({
        name: ChatGeneratingConflictError.name,
        data: { responseChatItemId: 'active-A' }
      });
      const records = await findChatItemDocs({ appId: testAppId, chatId: params.chatId });
      expect(records).toHaveLength(2);
      expect(records.every((item) => item.dataId === 'active-A')).toBe(true);
      expect(await countChatItemDocs({ dataId: 'rejected-B' })).toBe(0);
    } finally {
      await active.releaseGenerationLease?.();
    }
  });

  it('prepares a persisted round when acquiring the generation lease fails', async () => {
    const params = createPreChatRoundParams(
      { chatId: 'redis-unavailable-chat' },
      { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
    );
    const acquire = vi
      .spyOn(ChatGenerationLeaseCache.prototype, 'tryAcquire')
      .mockRejectedValueOnce(new Error('Redis unavailable'));
    try {
      const prepared = await preChatRound(params);
      expect(prepared.shouldPersistChatRound).toBe(true);
      expect(prepared.shouldFinalizePreparedRound).toBe(true);
      expect(await countChatDocs({ appId: testAppId, chatId: params.chatId })).toBe(1);
      const items = await findChatItemDocs({ appId: testAppId, chatId: params.chatId });
      expect(items.map((item) => item.obj).sort()).toEqual(
        [ChatRoleEnum.Human, ChatRoleEnum.AI].sort()
      );
      await expect(prepared.releaseGenerationLease?.()).resolves.toBeUndefined();

      // Redis 降级并发：轮次 B 落盘新选择卡与断点后，轮次 A 迟到失败不得误清 B 的断点或过期 B 的卡片
      const roundB = await preChatRound(
        createPreChatRoundParams(
          { chatId: params.chatId, responseChatItemId: 'round-b-ai' },
          { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
        )
      );
      try {
        const selectPrompt = {
          type: 'userSelect' as const,
          params: { description: 'Pick one', userSelectOptions: [{ key: 'a', value: 'A' }] }
        };
        await updateOneChatItemDoc(
          { appId: testAppId, chatId: params.chatId, dataId: 'round-b-ai', obj: ChatRoleEnum.AI },
          {
            $set: {
              value: [{ interactive: { ...selectPrompt, interruptId: 'int-b', status: 'pending' } }]
            }
          }
        );
        await chatCheckpointService.saveSuspendedCheckpoint({
          teamId: testTeamId,
          sourceType: ChatSourceTypeEnum.app,
          sourceId: testAppId,
          chatId: params.chatId!,
          aiChatItemDataId: 'round-b-ai',
          scopes: {},
          pendingInterrupts: [
            {
              interruptId: 'int-b',
              scopePath: 'root/n1',
              priority: 1,
              rootEntryNodeId: 'n1',
              sourceNodeId: 'n1',
              prompt: selectPrompt
            }
          ]
        });

        await failChatRound({
          sourceType: params.sourceType,
          sourceId: testAppId,
          chatId: params.chatId!,
          responseChatItemId: prepared.responseChatItemId,
          error: new Error('Late round A failed')
        });

        const roundBAi = await findOneChatItemDoc({
          appId: testAppId,
          chatId: params.chatId,
          dataId: 'round-b-ai',
          obj: ChatRoleEnum.AI
        });
        expect(roundBAi?.obj === ChatRoleEnum.AI && roundBAi.value[0]?.interactive?.status).toBe(
          'pending'
        );
        expect(
          (
            await chatCheckpointService.findByChat({
              sourceType: params.sourceType,
              sourceId: testAppId,
              chatId: params.chatId!
            })
          )?.aiChatItemDataId
        ).toBe('round-b-ai');
      } finally {
        await roundB.releaseGenerationLease?.();
      }
    } finally {
      acquire.mockRestore();
    }
  });

  it('rejects explicit, implicit, and activeRun-shell resumes when lease cannot be acquired while preserving in-flight queued hot answers', async () => {
    const chatId = 'redis-down-resume-guard';
    const checkpointRepo = injectRepo(ChatCheckpointRepoToken);
    if (
      !checkpointRepo.initActiveRun ||
      !checkpointRepo.enqueueActiveRunAnswers ||
      !checkpointRepo.trySealActiveRun ||
      !checkpointRepo.registerActiveRunInterrupt ||
      !checkpointRepo.findActiveRunByChat
    ) {
      throw new Error('Expected chatCheckpointRepo with activeRun methods');
    }
    const baseScope = { sourceType: ChatSourceTypeEnum.app, sourceId: testAppId, chatId };
    const makeSelect = (id: string, node: string) => ({
      interruptId: id,
      scopePath: `root/${node}`,
      priority: 1 as const,
      rootEntryNodeId: node,
      sourceNodeId: node,
      prompt: {
        type: 'userSelect' as const,
        params: { description: id, userSelectOptions: [{ key: 'a', value: 'A' }] }
      }
    });
    const [intA, intB] = [makeSelect('int-a', 'nA'), makeSelect('int-b', 'nB')];

    await insertChatItemDoc({
      appId: testAppId,
      sourceType: ChatSourceTypeEnum.app,
      teamId: testTeamId,
      tmbId: testTmbId,
      chatId,
      obj: ChatRoleEnum.AI,
      dataId: 'ai-running-1',
      value: []
    });
    await chatCheckpointService.saveSuspendedCheckpoint({
      teamId: testTeamId,
      ...baseScope,
      aiChatItemDataId: 'ai-running-1',
      scopes: {},
      pendingInterrupts: [intA, intB]
    });
    await checkpointRepo.initActiveRun({
      teamId: testTeamId,
      ...baseScope,
      aiChatItemDataId: 'ai-running-1',
      runId: 'run-1',
      initialActiveEntries: [intB],
      initialConsumedIds: ['int-a']
    });
    expect(
      await checkpointRepo.enqueueActiveRunAnswers({
        ...baseScope,
        runId: 'run-1',
        answers: [{ interruptId: 'int-b', payload: 'A' }]
      })
    ).toEqual({ status: 'accepted', acceptedInterruptIds: ['int-b'], runId: 'run-1' });

    const acquire = vi
      .spyOn(ChatGenerationLeaseCache.prototype, 'tryAcquire')
      .mockRejectedValue(new Error('Redis down'));
    try {
      const baseParams = createPreChatRoundParams(
        { chatId },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );
      await expect(
        preChatRound({ ...baseParams, interruptAnswers: [{ interruptId: 'int-a', payload: 'A' }] })
      ).rejects.toBe(ChatErrEnum.chatIsGenerating);
      await expect(preChatRound(baseParams)).rejects.toBe(ChatErrEnum.chatIsGenerating);
      expect(await checkpointRepo.trySealActiveRun({ ...baseScope, runId: 'run-1' })).toEqual({
        status: 'has_pending_answers',
        answers: [{ interruptId: 'int-b', payload: 'A' }]
      });

      const shellScope = { ...baseScope, chatId: 'redis-down-active-shell' };
      await checkpointRepo.registerActiveRunInterrupt({
        teamId: testTeamId,
        ...shellScope,
        aiChatItemDataId: 'ai-shell',
        runId: 'run-shell',
        entry: intA
      });
      await expect(
        preChatRound(
          createPreChatRoundParams(
            { chatId: shellScope.chatId },
            { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
          )
        )
      ).rejects.toBe(ChatErrEnum.chatIsGenerating);
      expect((await checkpointRepo.findActiveRunByChat(shellScope))?.runId).toBe('run-shell');
    } finally {
      acquire.mockRestore();
    }
  });

  it('starts a new round despite a legacy Mongo generating field when no lease exists', async () => {
    const params = createPreChatRoundParams(
      { chatId: 'legacy-status-chat', responseChatItemId: 'legacy-new-round' },
      { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
    );
    const chat = await insertChatDoc({
      appId: testAppId,
      chatId: params.chatId,
      teamId: testTeamId,
      tmbId: testTmbId,
      sourceType: ChatSourceTypeEnum.app,
      source: params.source,
      title: 'Existing title'
    });
    await updateOneChatDoc({ _id: chat._id }, { $set: { chatGenerateStatus: 0 } });
    const prepared = await preChatRound(params);
    try {
      expect(prepared.shouldFinalizePreparedRound).toBe(true);
      expect(
        (
          await getChatGenerationStatuses({
            sourceType: params.sourceType,
            sourceId: params.sourceId,
            chatIds: [prepared.chatId]
          })
        ).get(prepared.chatId)
      ).toBe(ChatGenerateStatusEnum.generating);
    } finally {
      await prepared.releaseGenerationLease?.();
    }
  });

  it('should reject duplicated AI dataId and release the lease for retry', async () => {
    const params = createPreChatRoundParams(
      { responseChatItemId: 'duplicated-ai-data-id' },
      { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
    );
    await insertChatItemDoc({
      teamId: testTeamId,
      tmbId: testTmbId,
      sourceType: ChatSourceTypeEnum.app,
      appId: testAppId,
      chatId: params.chatId,
      dataId: 'duplicated-ai-data-id',
      obj: ChatRoleEnum.AI,
      value: []
    });

    await expect(
      preChatRound({
        chatId: params.chatId,
        sourceType: ChatSourceTypeEnum.app,
        sourceId: testAppId,
        teamId: testTeamId,
        tmbId: testTmbId,
        source: params.source,
        sourceName: params.sourceName,
        outLinkUid: params.outLinkUid,
        userContent: params.userContent,
        responseChatItemId: params.responseChatItemId
      })
    ).rejects.toThrow('Chat dataId already exists: duplicated-ai-data-id');

    const chat = await findOneChatDoc({ appId: testAppId, chatId: params.chatId });
    expect(chat).toBeNull();

    // 准备失败必须释放 Redis 租约，使同一会话可以立即重试。
    const retry = await preChatRound({ ...params, responseChatItemId: 'retry-ai-data-id' });
    try {
      expect(retry.shouldFinalizePreparedRound).toBe(true);
    } finally {
      await retry.releaseGenerationLease?.();
    }
  });

  it('should reuse previous AI dataId for interactive continue without creating placeholders', async () => {
    const params = createPreChatRoundParams(
      { responseChatItemId: 'client-new-data-id' },
      { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
    );
    await insertChatDoc({
      appId: testAppId,
      chatId: params.chatId,
      teamId: testTeamId,
      tmbId: testTmbId,
      sourceType: ChatSourceTypeEnum.app,
      source: params.source
    });
    await insertChatItemDoc({
      teamId: testTeamId,
      tmbId: testTmbId,
      sourceType: ChatSourceTypeEnum.app,
      appId: testAppId,
      chatId: params.chatId,
      dataId: 'previous-ai-data-id',
      obj: ChatRoleEnum.AI,
      value: [
        {
          text: {
            content: 'pending interactive'
          }
        }
      ]
    });
    await chatCheckpointService.saveSuspendedCheckpoint({
      teamId: testTeamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: testAppId,
      chatId: params.chatId!,
      aiChatItemDataId: 'previous-ai-data-id',
      scopes: {},
      pendingInterrupts: [
        {
          interruptId: 'int-select-reuse',
          scopePath: 'root',
          priority: 1,
          rootEntryNodeId: 'select_node',
          sourceNodeId: 'select_node',
          prompt: {
            type: 'userSelect',
            params: {
              description: '',
              userSelectOptions: [{ key: 'a', value: 'A' }]
            }
          }
        }
      ]
    });

    const result = await preChatRound({
      chatId: params.chatId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: testAppId,
      teamId: testTeamId,
      tmbId: testTmbId,
      source: params.source,
      sourceName: params.sourceName,
      outLinkUid: params.outLinkUid,
      userContent: params.userContent,
      responseChatItemId: params.responseChatItemId,
      interruptId: 'int-select-reuse'
    });
    try {
      expect(result.responseChatItemId).toBe('previous-ai-data-id');
      expect(result.shouldFinalizePreparedRound).toBe(false);
      expect(result.activeCheckpoint?.aiChatItemDataId).toBe('previous-ai-data-id');
      expect(result.answeringInterrupt?.interruptId).toBe('int-select-reuse');
      // 持锁后通过 updateRecovery 原子更新为 reusePreviousAi，并发发送返回精确冲突恢复目标。
      await expect(preChatRound(params)).rejects.toMatchObject({
        name: ChatGeneratingConflictError.name,
        data: { reusePreviousAi: true }
      });
      expect(await countChatItemDocs({ appId: testAppId, chatId: params.chatId })).toBe(1);
    } finally {
      await result.releaseGenerationLease?.();
    }
  });

  it('rejects explicit expired or mismatched interruptId with UserError and releases lease', async () => {
    const params = createPreChatRoundParams(
      {
        chatId: 'expired-interrupt-chat',
        responseChatItemId: 'client-new-data-id',
        interruptId: 'int-stale-id'
      },
      { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
    );

    await expect(preChatRound(params)).rejects.toThrow(UserError);
    await expect(preChatRound(params)).rejects.toThrow(WORKFLOW_INTERRUPT_EXPIRED_ERROR);
    expect(await countChatItemDocs({ appId: testAppId, chatId: params.chatId })).toBe(0);
    const statuses = await getChatGenerationStatuses({
      sourceType: params.sourceType,
      sourceId: params.sourceId,
      chatIds: [params.chatId!]
    });
    expect(statuses.get(params.chatId!)).toBe(ChatGenerateStatusEnum.done);
  });

  it.each([
    { sourceType: ChatSourceTypeEnum.app, nested: true },
    { sourceType: ChatSourceTypeEnum.chatAgentHelper, nested: false },
    { sourceType: ChatSourceTypeEnum.workflowBuilder, nested: true }
  ])(
    'preserves a visible new user round for $sourceType Ask, even if generation fails',
    async ({ sourceType, nested }) => {
      const params = createPreChatRoundParams(
        {
          responseChatItemId: 'client-new-data-id',
          sourceType,
          userContent: {
            obj: ChatRoleEnum.Human,
            dataId: 'answer-human-id',
            hideInUI: false,
            value: [
              {
                select: {
                  type: 'agentAsk',
                  questions: [{ question: 'Audience?', value: 'A' }]
                }
              }
            ]
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );
      await insertChatDoc({
        appId: testAppId,
        chatId: params.chatId,
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: params.sourceType,
        source: params.source
      });
      const askInterrupt: PendingInterruptEntry = {
        interruptId: 'chat-agent-helper-ask',
        scopePath: nested ? 'root/child_app/child/agent_1' : 'root/agent_1',
        priority: 1,
        rootEntryNodeId: nested ? 'child_app' : 'agent_1',
        sourceNodeId: 'agent_1',
        ...(nested ? { parentToolCallId: 'tool_1' } : {}),
        prompt: {
          type: 'agentAsk',
          params: {
            toolCallId: 'chat-agent-helper-ask',
            arguments: JSON.stringify({
              reason: 'Collect requirements',
              blockerType: 'user_choice',
              questions: [
                {
                  question: 'Audience?',
                  options: [
                    { summary: 'A', value: 'A' },
                    { summary: 'B', value: 'B' }
                  ]
                }
              ]
            })
          }
        }
      };
      await insertChatItemDoc({
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: params.sourceType,
        appId: testAppId,
        chatId: params.chatId!,
        dataId: 'previous-helper-ai-data-id',
        obj: ChatRoleEnum.AI,
        value: [
          {
            interactive: {
              ...askInterrupt.prompt,
              interruptId: askInterrupt.interruptId,
              status: 'pending'
            }
          }
        ]
      });
      await chatCheckpointService.saveSuspendedCheckpoint({
        teamId: testTeamId,
        sourceType: params.sourceType,
        sourceId: testAppId,
        chatId: params.chatId!,
        aiChatItemDataId: 'previous-helper-ai-data-id',
        scopes: {},
        pendingInterrupts: [askInterrupt]
      });

      // 校验回调在写库/消费前抛错时，必须释放租约、保留原断点且不创建占位，随后合法续答可正常恢复
      await expect(
        preChatRound({
          ...params,
          interruptId: 'chat-agent-helper-ask',
          validateResolvedCheckpoint: ({ answeringInterrupt }) => {
            expect(answeringInterrupt?.interruptId).toBe('chat-agent-helper-ask');
            throw new UserError('Invalid interactive reply');
          }
        })
      ).rejects.toThrow('Invalid interactive reply');
      expect(
        await chatCheckpointService.findByChat({
          sourceType: params.sourceType,
          sourceId: testAppId,
          chatId: params.chatId!
        })
      ).not.toBeNull();

      const result = await preChatRound({
        ...params,
        interruptId: 'chat-agent-helper-ask'
      });
      try {
        expect(result.responseChatItemId).toBe('client-new-data-id');
        expect(result.shouldFinalizePreparedRound).toBe(true);
        expect(result.answeringInterrupt?.prompt.type).toBe('agentAsk');
        expect(result.answeringInterrupt?.parentToolCallId).toBe(nested ? 'tool_1' : undefined);
        const records = await findChatItemDocs(
          {
            appId: testAppId,
            chatId: params.chatId,
            sourceType: params.sourceType
          },
          { sort: { _id: 1 } }
        );
        expect(records.map((record) => [record.obj, record.dataId])).toEqual([
          [ChatRoleEnum.AI, 'previous-helper-ai-data-id'],
          [ChatRoleEnum.Human, 'client-new-data-id'],
          [ChatRoleEnum.AI, 'client-new-data-id']
        ]);
        const human = records[1];
        if (human.obj !== ChatRoleEnum.Human) throw new Error('Expected the new user record');
        expect(human.hideInUI).toBe(false);
        expect(human.value).toEqual(params.userContent.value);
        expect(human.value[0]).not.toHaveProperty('askId');
        expect(human.value[0]).not.toHaveProperty('interactiveReply');
        expect(chatValue2RuntimePrompt(params.userContent.value).text).toBe('{"answers":["A"]}');
        // query 续跑在 preChatRound 持久化新轮次时即原子消费原断点并将原提问卡落盘为 submitted，
        // 即使执行抛错或进程崩溃也不会留下悬挂断点劫持后续普通提问
        expect(
          await chatCheckpointService.findByChat({
            sourceType: params.sourceType,
            sourceId: testAppId,
            chatId: params.chatId!
          })
        ).toBeNull();
        const submittedPreviousAi = await findChatItemDocById(records[0]._id);
        expect(
          submittedPreviousAi?.obj === ChatRoleEnum.AI &&
            submittedPreviousAi.value[0]?.interactive?.status
        ).toBe('submitted');
        await failChatRound({
          sourceType,
          sourceId: testAppId,
          chatId: result.chatId,
          responseChatItemId: result.responseChatItemId,
          error: new Error('Resume failed')
        });
        const refreshedHuman = await findChatItemDocById(human._id);
        if (refreshedHuman?.obj !== ChatRoleEnum.Human) throw new Error('User record disappeared');
        expect(refreshedHuman?.value).toEqual(human.value);
        expect(refreshedHuman?.hideInUI).toBe(false);
        const failedAi = await findChatItemDocById(records[2]._id);
        if (failedAi?.obj !== ChatRoleEnum.AI) throw new Error('Expected the new AI record');
        expect(failedAi?.errorMsg).toBe('Resume failed');
        expect(
          await chatCheckpointService.findByChat({
            sourceType: params.sourceType,
            sourceId: testAppId,
            chatId: params.chatId!
          })
        ).toBeNull();
        const previousAi = await findChatItemDocById(records[0]._id);
        expect(
          previousAi?.obj === ChatRoleEnum.AI && previousAi.value[0]?.interactive?.status
        ).toBe('submitted');
      } finally {
        await result.releaseGenerationLease?.();
      }
    }
  );

  it('should release the lease when interactive continue has no undeleted previous AI item', async () => {
    const params = createPreChatRoundParams(
      {
        chatId: 'interactive-missing-ai-chat-id',
        responseChatItemId: 'client-new-data-id'
      },
      { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
    );
    // 即使存在被软删的 AI 消息，也必须按 deleteTime: null 严格排除
    await insertChatItemDoc({
      teamId: testTeamId,
      tmbId: testTmbId,
      sourceType: ChatSourceTypeEnum.app,
      appId: testAppId,
      chatId: params.chatId,
      dataId: 'soft-deleted-ai',
      deleteTime: new Date(),
      obj: ChatRoleEnum.AI,
      value: []
    });
    await chatCheckpointService.saveSuspendedCheckpoint({
      teamId: testTeamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: testAppId,
      chatId: params.chatId!,
      aiChatItemDataId: 'soft-deleted-ai',
      scopes: {},
      pendingInterrupts: [
        {
          interruptId: 'int-orphan',
          scopePath: 'root',
          priority: 1,
          rootEntryNodeId: 'select_1',
          sourceNodeId: 'select_1',
          prompt: {
            type: 'userSelect',
            params: { description: '', userSelectOptions: [{ key: 'a', value: 'A' }] }
          }
        }
      ]
    });

    await expect(preChatRound(params)).rejects.toThrow(
      `Interactive continue chat item not found: ${params.chatId}`
    );

    const chat = await findOneChatDoc({ appId: testAppId, chatId: params.chatId });
    expect(chat).toBeNull();
    const statuses = await getChatGenerationStatuses({
      sourceType: params.sourceType,
      sourceId: params.sourceId,
      chatIds: [params.chatId!]
    });
    expect(statuses.get(params.chatId!)).toBe(ChatGenerateStatusEnum.done);
  });

  it('should prepare chat and placeholders without persisting runtime status', async () => {
    const responseChatItemId = 'prepared-ai-item';
    const params = createPrepareParams(
      { responseChatItemId },
      { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
    );

    await updateChatPublishSource(params);
    const result = await prepareChatRound({
      chatId: params.chatId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: testAppId,
      teamId: testTeamId,
      tmbId: testTmbId,
      source: params.source,
      sourceName: params.sourceName,
      outLinkUid: params.outLinkUid,
      userContent: params.userContent,
      responseChatItemId
    });

    expect(result.shouldGenerateTitle).toBe(true);
    expect(params.userContent.dataId).toBeDefined();
    expect(params.userContent.dataId).toBe(responseChatItemId);

    const chat = await findOneChatDoc({ appId: testAppId, chatId: params.chatId });
    expect(chat).not.toHaveProperty('chatGenerateStatus');
    expect(chat?.hasBeenRead).toBe(false);

    const chatItems = await findChatItemDocs({ appId: testAppId, chatId: params.chatId });
    expect(chatItems).toHaveLength(2);

    const humanItem = chatItems.find((item) => item.obj === ChatRoleEnum.Human);
    expect(humanItem?.dataId).toBe(responseChatItemId);
    expect(humanItem?.value[0].text?.content).toBe('Hello, how are you?');

    const aiItem = chatItems.find((item) => item.obj === ChatRoleEnum.AI);
    expect(aiItem?.dataId).toBe(responseChatItemId);
    expect(aiItem?.value).toEqual([]);
  });

  it('should skip title generation when prepared chat already has a custom title', async () => {
    const params = createPrepareParams(
      { responseChatItemId: 'prepared-ai-item-with-title' },
      { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
    );

    await insertChatDoc({
      chatId: params.chatId,
      appId: testAppId,
      teamId: testTeamId,
      tmbId: testTmbId,
      sourceType: ChatSourceTypeEnum.app,
      source: params.source,
      title: 'Manual Topic',
      customTitle: 'Manual Topic'
    });

    const result = await prepareChatRound({
      chatId: params.chatId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: testAppId,
      teamId: testTeamId,
      tmbId: testTmbId,
      source: params.source,
      sourceName: params.sourceName,
      outLinkUid: params.outLinkUid,
      userContent: params.userContent,
      responseChatItemId: params.responseChatItemId!
    });

    expect(result.shouldGenerateTitle).toBe(false);
  });

  it('should skip direct prepare for no-record chat id', async () => {
    const params = createPrepareParams(
      {
        chatId: NO_RECORD_CHAT_ID,
        responseChatItemId: 'no-record-data-id'
      },
      { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
    );

    const result = await prepareChatRound(params);

    expect(result.shouldGenerateTitle).toBe(false);
    expect(params.userContent.dataId).toBeUndefined();
    expect(await countChatDocs({ appId: testAppId })).toBe(0);
    expect(await countChatItemDocs({ appId: testAppId })).toBe(0);
  });

  it('should strip persisted file URLs before creating human placeholder', async () => {
    const params = createPrepareParams(
      {
        responseChatItemId: 'file-round-data-id',
        userContent: {
          obj: ChatRoleEnum.Human,
          value: [
            {
              file: {
                type: ChatFileTypeEnum.file,
                name: 'report.pdf',
                key: 'chat-files/report.pdf',
                url: 'https://signed-url.example/report.pdf'
              }
            }
          ]
        }
      },
      { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
    );

    await updateChatPublishSource(params);
    await prepareChatRound(params);

    const humanItem = await findOneChatItemDoc({
      appId: testAppId,
      chatId: params.chatId,
      obj: ChatRoleEnum.Human
    });
    if (humanItem?.obj !== ChatRoleEnum.Human) {
      throw new Error('Expected Human chat item');
    }
    expect(humanItem.value[0].file?.url).toBe('');
    expect(params.userContent.value[0].file?.url).toBe('https://signed-url.example/report.pdf');
  });

  it('should only strip file URL when file key exists', () => {
    const userContent = {
      obj: ChatRoleEnum.Human,
      value: [
        {
          file: {
            type: ChatFileTypeEnum.file,
            name: 'local.pdf',
            url: 'blob:http://localhost/file'
          }
        }
      ]
    } as any;

    stripUserContentFileUrls(userContent);

    expect(userContent.value[0].file.url).toBe('blob:http://localhost/file');
  });

  it('should return prepared human and ai dataIds and reject missing values', () => {
    expect(
      getPreparedRoundDataIds({
        userContent: {
          obj: ChatRoleEnum.Human,
          dataId: 'human-data-id',
          value: []
        },
        aiContent: {
          obj: ChatRoleEnum.AI,
          dataId: 'ai-data-id',
          value: []
        }
      })
    ).toEqual({
      humanDataId: 'human-data-id',
      aiDataId: 'ai-data-id'
    });

    expect(() =>
      getPreparedRoundDataIds({
        userContent: {
          obj: ChatRoleEnum.Human,
          value: []
        },
        aiContent: {
          obj: ChatRoleEnum.AI,
          dataId: 'ai-data-id',
          value: []
        }
      })
    ).toThrow('Pending chat round human dataId is missing');

    expect(() =>
      getPreparedRoundDataIds({
        userContent: {
          obj: ChatRoleEnum.Human,
          dataId: 'human-data-id',
          value: []
        },
        aiContent: {
          obj: ChatRoleEnum.AI,
          value: []
        }
      })
    ).toThrow('Pending chat round ai dataId is missing');
  });

  it.each([
    {
      mode: 'submit',
      prompt: {
        type: 'userSelect' as const,
        params: { description: 'Pick', userSelectOptions: [{ key: 'a', value: 'A' }] }
      }
    },
    {
      mode: 'query',
      prompt: {
        type: 'agentAsk' as const,
        params: {
          toolCallId: 'ask-stop-1',
          arguments: JSON.stringify({
            reason: 'Need confirmation',
            blockerType: 'user_choice',
            questions: [
              {
                question: 'Confirm?',
                options: [
                  { summary: 'Yes', value: 'yes' },
                  { summary: 'No', value: 'no' }
                ]
              }
            ]
          })
        }
      }
    }
  ])(
    'expires pending interactive card and deletes checkpoint when stopped during entry moderation ($mode)',
    async ({ mode, prompt }) => {
      const chatId = `chat-stop-mod-${mode}`;
      const aiDataId = `ai-stop-mod-${mode}`;
      const interruptId = `int-stop-mod-${mode}`;

      await insertChatDoc({
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId: testAppId,
        chatId,
        source: ChatSourceEnum.online
      });
      await insertChatItemDoc({
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId: testAppId,
        chatId,
        dataId: aiDataId,
        obj: ChatRoleEnum.AI,
        value: [{ interactive: { ...prompt, interruptId, status: 'pending' } }]
      });
      await chatCheckpointService.saveSuspendedCheckpoint({
        teamId: testTeamId,
        sourceType: ChatSourceTypeEnum.app,
        sourceId: testAppId,
        chatId,
        aiChatItemDataId: aiDataId,
        scopes: {},
        pendingInterrupts: [
          {
            interruptId,
            scopePath: 'root/n1',
            priority: 1,
            rootEntryNodeId: 'n1',
            sourceNodeId: 'n1',
            prompt
          }
        ]
      });

      const entryModerationMod = await import('@fastgpt/service/core/plugin/moderation/entry');
      const moderationSpy = vi
        .spyOn(entryModerationMod, 'checkEntryModeration')
        .mockImplementationOnce(async () => {
          await setAgentRuntimeStop({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: testAppId,
            chatId
          });
        });

      try {
        const result = await preChatRound(
          createPreChatRoundParams(
            {
              chatId,
              interruptId,
              userContent: { obj: ChatRoleEnum.Human, value: [{ text: { content: 'A' } }] }
            },
            { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
          )
        );

        expect(result.stopped).toBe(true);
        expect(
          await chatCheckpointService.findByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: testAppId,
            chatId
          })
        ).toBeNull();
        const updatedAi = await findOneChatItemDoc({
          appId: testAppId,
          chatId,
          dataId: aiDataId
        });
        expect(updatedAi?.obj === ChatRoleEnum.AI && updatedAi.value[0]?.interactive?.status).toBe(
          'expired'
        );

        // query 模式审核期间断点已被外部软删/抢先消费：原子 CAS 未命中必须抛过期错误且回滚不写新占位
        if (mode === 'query') {
          await chatCheckpointService.saveSuspendedCheckpoint({
            teamId: testTeamId,
            sourceType: ChatSourceTypeEnum.app,
            sourceId: testAppId,
            chatId,
            aiChatItemDataId: aiDataId,
            scopes: {},
            pendingInterrupts: [
              {
                interruptId,
                scopePath: 'root/n1',
                priority: 1,
                rootEntryNodeId: 'n1',
                sourceNodeId: 'n1',
                prompt
              }
            ]
          });
          moderationSpy.mockImplementationOnce(async () => {
            await chatCheckpointService.deleteByChat({
              sourceType: ChatSourceTypeEnum.app,
              sourceId: testAppId,
              chatId
            });
          });
          await expect(
            preChatRound(
              createPreChatRoundParams(
                {
                  chatId,
                  interruptId,
                  responseChatItemId: 'cas-aborted-round',
                  userContent: { obj: ChatRoleEnum.Human, value: [{ text: { content: 'A' } }] }
                },
                { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
              )
            )
          ).rejects.toThrow(WORKFLOW_INTERRUPT_EXPIRED_ERROR);
          expect(await countChatItemDocs({ appId: testAppId, chatId })).toBe(1);
        }
      } finally {
        moderationSpy.mockRestore();
      }
    }
  );

  it('rollbackUnstartedQueryInteractiveRound atomically restores checkpoint & pending cards so retrying the same interruptId succeeds', async () => {
    const chatId = 'query-503-rollback-chat';
    const aiDataId = 'paused-ai-1';
    const makeAskPrompt = (id: string) => ({
      type: 'agentAsk' as const,
      params: {
        toolCallId: `ask-${id}`,
        arguments: JSON.stringify({
          reason: `pick ${id}`,
          blockerType: 'user_choice',
          questions: [
            {
              question: `Q${id}?`,
              options: [
                { summary: 'A', value: 'a' },
                { summary: 'B', value: 'b' }
              ]
            }
          ]
        })
      }
    });
    const [prompt1, prompt2] = [makeAskPrompt('1'), makeAskPrompt('2')];
    await insertChatDoc({
      teamId: testTeamId,
      tmbId: testTmbId,
      sourceType: ChatSourceTypeEnum.app,
      appId: testAppId,
      chatId,
      source: ChatSourceEnum.online
    });
    await insertChatItemDoc({
      teamId: testTeamId,
      tmbId: testTmbId,
      sourceType: ChatSourceTypeEnum.app,
      appId: testAppId,
      chatId,
      dataId: aiDataId,
      obj: ChatRoleEnum.AI,
      value: [
        { interactive: { ...prompt1, interruptId: 'int-q-1', status: 'pending' } },
        { interactive: { ...prompt2, interruptId: 'int-q-2', status: 'pending' } }
      ]
    });
    await chatCheckpointService.saveSuspendedCheckpoint({
      teamId: testTeamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: testAppId,
      chatId,
      aiChatItemDataId: aiDataId,
      scopes: {},
      pendingInterrupts: [
        {
          interruptId: 'int-q-1',
          scopePath: 'root/n1',
          priority: 1,
          rootEntryNodeId: 'n1',
          sourceNodeId: 'n1',
          prompt: prompt1
        },
        {
          interruptId: 'int-q-2',
          scopePath: 'root/n2',
          priority: 1,
          rootEntryNodeId: 'n2',
          sourceNodeId: 'n2',
          prompt: prompt2
        }
      ]
    });

    const roundInput = (responseChatItemId: string) =>
      createPreChatRoundParams(
        {
          chatId,
          interruptId: 'int-q-1',
          responseChatItemId,
          userContent: { obj: ChatRoleEnum.Human, value: [{ text: { content: 'A' } }] }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );
    const first = await preChatRound(roundInput('unstarted-round-503'));
    await first.releaseGenerationLease?.();

    expect(
      await rollbackUnstartedQueryInteractiveRound({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: testAppId,
        chatId,
        responseChatItemId: first.responseChatItemId,
        activeCheckpoint: first.activeCheckpoint!,
        answeringInterrupt: first.answeringInterrupt!
      })
    ).toBe(true);

    const restoredAi = await findOneChatItemDoc({ appId: testAppId, chatId, dataId: aiDataId });
    expect(
      restoredAi?.obj === ChatRoleEnum.AI && restoredAi.value.map((v) => v.interactive?.status)
    ).toEqual(['pending', 'pending']);
    const restoredCp = await chatCheckpointService.findByChat({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: testAppId,
      chatId
    });
    expect(restoredCp?.pendingInterrupts.map((item) => item.interruptId)).toEqual([
      'int-q-1',
      'int-q-2'
    ]);

    // 1. Verbatim retry with the EXACT SAME interruptId AND responseChatItemId succeeds
    const retry = await preChatRound(roundInput('unstarted-round-503'));
    await retry.releaseGenerationLease?.();
    expect(retry.answeringInterrupt?.interruptId).toBe('int-q-1');
    expect(retry.responseChatItemId).toBe('unstarted-round-503');

    // 1b. Fence isolation: while `retry`'s empty placeholder is STILL latest active item,
    // if another round has already armed `genRunId`, fenced rollback MUST return false
    // WITHOUT archiving placeholder, restoring interactive cards, or recreating checkpoint.
    await updateChatPublishSource({
      ...roundInput('round-b-arm'),
      chatId,
      genRunId: 'run-b-already-armed'
    });
    expect(
      await rollbackUnstartedQueryInteractiveRound({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: testAppId,
        chatId,
        responseChatItemId: retry.responseChatItemId,
        activeCheckpoint: retry.activeCheckpoint!,
        answeringInterrupt: retry.answeringInterrupt!,
        fenceRunId: 'run-a-stale-fence'
      })
    ).toBe(false);
    const untouchedPlaceholder = await findOneChatItemDoc({
      appId: testAppId,
      chatId,
      dataId: retry.responseChatItemId,
      obj: ChatRoleEnum.AI
    });
    expect(untouchedPlaceholder).toBeTruthy();
    const untouchedCards = await findOneChatItemDoc({
      appId: testAppId,
      chatId,
      dataId: aiDataId
    });
    expect(
      untouchedCards?.obj === ChatRoleEnum.AI &&
        untouchedCards.value.map((v) => v.interactive?.status)
    ).toEqual(['submitted', 'expired']);
    expect(
      await chatCheckpointService.findByChat({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: testAppId,
        chatId
      })
    ).toBeNull();

    // 2. Round isolation: while `retry` is STILL generating, once Round B pre-writes to the same chat,
    // late rollback of `retry` MUST be blocked by the latest-round guard (leaving checkpoint deleted).
    const roundB = await preChatRound(
      createPreChatRoundParams(
        {
          chatId,
          responseChatItemId: 'round-b-id',
          userContent: { obj: ChatRoleEnum.Human, value: [{ text: { content: 'B' } }] }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      )
    );
    try {
      expect(
        await rollbackUnstartedQueryInteractiveRound({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: testAppId,
          chatId,
          responseChatItemId: retry.responseChatItemId,
          activeCheckpoint: retry.activeCheckpoint!,
          answeringInterrupt: retry.answeringInterrupt!
        })
      ).toBe(false);
      expect(
        await chatCheckpointService.findByChat({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: testAppId,
          chatId
        })
      ).toBeNull();
      // And finalizing the verbatim-retried responseChatItemId updates the live item cleanly.
      const finalizedId = await injectRepo(ChatItemRepoToken).finalizePreparedItem({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: testAppId,
        chatId,
        dataId: retry.responseChatItemId,
        obj: ChatRoleEnum.AI,
        data: { value: [{ text: { content: 'retried-answer' } }] }
      });
      expect(finalizedId).toBeTruthy();

      // 3. Normal persisted round queue timeout stores static i18n key (not raw English diagnostic) in DB errorMsg.
      await settleUnstartedPreparedRound({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: testAppId,
        chatId,
        responseChatItemId: roundB.responseChatItemId,
        preparedRound: roundB,
        error: new WorkflowServiceUnavailableError({
          reason: 'queue_timeout',
          message: 'Workflow queue wait timed out. Please retry later.'
        })
      });
      const failedRoundBAi = await findOneChatItemDoc({
        appId: testAppId,
        chatId,
        dataId: roundB.responseChatItemId,
        obj: ChatRoleEnum.AI
      });
      expect(failedRoundBAi?.obj === ChatRoleEnum.AI && failedRoundBAi.errorMsg).toBe(
        getWorkflowServiceUnavailableI18nMessage('queue_timeout')
      );
    } finally {
      await roundB.releaseGenerationLease?.();
    }
  });

  it('moderates all structured interruptAnswers in preChatRound and keeps checkpoint intact when the second card is blocked', async () => {
    const chatId = `chat-mod-batch-${Date.now()}`;
    const aiDataId = 'ai-mod-batch-1';
    await insertChatDoc({
      teamId: testTeamId,
      tmbId: testTmbId,
      appId: testAppId,
      chatId,
      source: ChatSourceEnum.test,
      title: 'Moderation Batch'
    });
    await insertChatItemDocs([
      {
        teamId: testTeamId,
        tmbId: testTmbId,
        appId: testAppId,
        chatId,
        dataId: aiDataId,
        obj: ChatRoleEnum.AI,
        value: [
          {
            interactive: {
              type: 'userInput',
              interruptId: 'int-form-1',
              status: 'pending',
              params: { description: 'Form 1', inputForm: [] }
            }
          },
          {
            interactive: {
              type: 'userInput',
              interruptId: 'int-form-2',
              status: 'pending',
              params: { description: 'Form 2', inputForm: [] }
            }
          }
        ]
      }
    ]);
    await chatCheckpointService.saveSuspendedCheckpoint({
      teamId: testTeamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: testAppId,
      chatId,
      aiChatItemDataId: aiDataId,
      scopes: {},
      pendingInterrupts: [
        {
          interruptId: 'int-form-1',
          scopePath: 'root/f1',
          priority: 1,
          rootEntryNodeId: 'f1',
          sourceNodeId: 'f1',
          prompt: { type: 'userInput', params: { description: 'Form 1', inputForm: [] } }
        },
        {
          interruptId: 'int-form-2',
          scopePath: 'root/f2',
          priority: 1,
          rootEntryNodeId: 'f2',
          sourceNodeId: 'f2',
          prompt: { type: 'userInput', params: { description: 'Form 2', inputForm: [] } }
        }
      ]
    });

    const entryModerationMod = await import('@fastgpt/service/core/plugin/moderation/entry');
    const moderationSpy = vi
      .spyOn(entryModerationMod, 'checkEntryModeration')
      .mockImplementationOnce(async ({ query }) => {
        const joined = (query ?? []).map((item) => item.text?.content ?? '').join('\n');
        if (joined.includes('blocked-second-card')) {
          throw new UserError(MODERATION_BLOCKED_ERROR_MESSAGE);
        }
      });

    try {
      await expect(
        preChatRound(
          createPreChatRoundParams(
            {
              chatId,
              // 模拟 chatTest / completions 仅将首卡文本放入 userContent，第二张卡内容仅在 interruptAnswers 中
              userContent: {
                obj: ChatRoleEnum.Human,
                value: [{ text: { content: JSON.stringify({ note: 'safe-first-card' }) } }]
              },
              interruptAnswers: [
                { interruptId: 'int-form-1', payload: { note: 'safe-first-card' } },
                { interruptId: 'int-form-2', payload: { note: 'blocked-second-card' } }
              ]
            },
            { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
          )
        )
      ).rejects.toBeInstanceOf(ChatEntryModerationError);

      expect(moderationSpy).toHaveBeenCalledTimes(1);
      // 审核拦截后断点必须完好保留，且租约已释放
      const cpAfterBlock = await chatCheckpointService.findByChat({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: testAppId,
        chatId
      });
      expect(cpAfterBlock?.pendingInterrupts.map((item) => item.interruptId)).toEqual([
        'int-form-1',
        'int-form-2'
      ]);
      const leaseState = await getChatGenerationLeaseState({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: testAppId,
        chatId
      });
      expect(leaseState.status).toBe(ChatGenerateStatusEnum.done);

      // 冷恢复密码字段脱敏：即使 userContent 含私有文件 URL 被剥离或 v1/v2 messages 格式不同，审核均绝不泄露明文/密文密码
      await chatCheckpointService.saveSuspendedCheckpoint({
        teamId: testTeamId,
        sourceType: ChatSourceTypeEnum.app,
        sourceId: testAppId,
        chatId,
        aiChatItemDataId: aiDataId,
        scopes: {},
        pendingInterrupts: [
          {
            interruptId: 'int-form-1',
            scopePath: 'root/f1',
            priority: 1,
            rootEntryNodeId: 'f1',
            sourceNodeId: 'f1',
            prompt: {
              type: 'userInput',
              params: {
                description: 'Form 1',
                inputForm: [
                  {
                    type: FlowNodeInputTypeEnum.password,
                    key: 'apiKey',
                    label: 'API Key',
                    required: true
                  },
                  {
                    type: FlowNodeInputTypeEnum.fileSelect,
                    key: 'docs',
                    label: 'Docs',
                    required: false
                  },
                  { type: FlowNodeInputTypeEnum.input, key: 'note', label: 'Note', required: false }
                ]
              }
            }
          },
          {
            interruptId: 'int-form-2',
            scopePath: 'root/f2',
            priority: 1,
            rootEntryNodeId: 'f2',
            sourceNodeId: 'f2',
            prompt: { type: 'userInput', params: { description: 'Form 2', inputForm: [] } }
          }
        ]
      });

      const capturedQueries: string[] = [];
      moderationSpy.mockReset();
      moderationSpy.mockImplementation(async ({ query }) => {
        capturedQueries.push(JSON.stringify(query ?? []));
      });

      // 场景 A：submit.ts 私有文件 URL 被置空导致 userContent 文本与原始 interruptAnswers 不等
      const roundA = await preChatRound(
        createPreChatRoundParams(
          {
            chatId,
            userContent: {
              obj: ChatRoleEnum.Human,
              value: [
                {
                  text: {
                    content: JSON.stringify({
                      apiKey: 'sk-cold-secret-1',
                      docs: [{ key: 'chat/a/b/c/f.pdf', url: '' }],
                      note: 'safe-file-note'
                    })
                  }
                }
              ]
            },
            interruptAnswers: [
              {
                interruptId: 'int-form-1',
                payload: {
                  apiKey: 'sk-cold-secret-1',
                  docs: [{ key: 'chat/a/b/c/f.pdf', url: 'https://s3.internal/signed?sig=1' }],
                  note: 'safe-file-note'
                }
              }
            ]
          },
          { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
        )
      );
      await roundA.releaseGenerationLease?.();
      expect(capturedQueries[0]).toContain('safe-file-note');
      expect(capturedQueries[0]).not.toContain('sk-cold-secret-1');
      expect(capturedQueries[0]).not.toContain('"secret"');

      // 场景 B：v1/v2 completions 多卡携带键序/空白不同的 messages 文本
      const roundB = await preChatRound(
        createPreChatRoundParams(
          {
            chatId,
            userContent: {
              obj: ChatRoleEnum.Human,
              value: [
                {
                  text: {
                    content: '{ "note": "safe-v2-note", "apiKey": "sk-cold-secret-2" }'
                  }
                }
              ]
            },
            interruptAnswers: [
              {
                interruptId: 'int-form-1',
                payload: { apiKey: 'sk-cold-secret-2', note: 'safe-v2-note' }
              },
              { interruptId: 'int-form-2', payload: { note: 'second-card-note' } }
            ]
          },
          { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
        )
      );
      await roundB.releaseGenerationLease?.();
      expect(capturedQueries[1]).toContain('safe-v2-note');
      expect(capturedQueries[1]).toContain('second-card-note');
      expect(capturedQueries[1]).not.toContain('sk-cold-secret-2');
      expect(capturedQueries[1]).not.toContain('"secret"');
    } finally {
      moderationSpy.mockRestore();
    }
  });

  it('sealLegacyTailInteractiveInTx returns only newly expired non-displayOnly pending interrupt IDs and is idempotent on repeat calls', async () => {
    const chatId = `chat-seal-return-${createEntityId()}`;
    await insertChatDoc({
      teamId: testTeamId,
      tmbId: testTmbId,
      appId: testAppId,
      chatId,
      source: ChatSourceEnum.online
    });
    await insertChatItemDoc({
      teamId: testTeamId,
      tmbId: testTmbId,
      appId: testAppId,
      chatId,
      dataId: 'ai-seal-tail',
      obj: ChatRoleEnum.AI,
      value: [
        {
          interactive: {
            type: 'userSelect',
            interruptId: 'old-expired-id',
            status: 'expired',
            params: { description: 'Already expired', userSelectOptions: [] }
          }
        },
        {
          interactive: {
            type: 'userSelect',
            interruptId: 'already-submitted-id',
            status: 'submitted',
            params: { description: 'Submitted', userSelectOptions: [], userSelectedVal: 'Yes' }
          }
        },
        {
          displayOnly: true,
          interactive: {
            type: 'userSelect',
            interruptId: 'display-only-pending-id',
            status: 'pending',
            params: { description: 'DisplayOnly', userSelectOptions: [] }
          }
        },
        {
          interactive: {
            type: 'userSelect',
            interruptId: 'pending-tail-1',
            status: 'pending',
            params: { description: 'Pending 1', userSelectOptions: [] }
          }
        },
        {
          interactive: {
            type: 'userInput',
            interruptId: 'pending-tail-2',
            status: 'pending',
            params: { description: 'Pending 2', inputForm: [] }
          }
        }
      ]
    });

    const firstSealed = await sealLegacyTailInteractiveInTx({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: testAppId,
      chatId,
      expirePendingCards: true
    });
    expect(firstSealed).toEqual(['pending-tail-1', 'pending-tail-2']);

    const secondSealed = await sealLegacyTailInteractiveInTx({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: testAppId,
      chatId,
      expirePendingCards: true
    });
    expect(secondSealed).toEqual([]);
  });

  it('expires only the exact version-mismatched stale checkpoint under lease CAS without touching newer v2 cold checkpoints or active runs', async () => {
    const casAppId = createEntityId();
    const ver1Id = createEntityId();
    const ver2Id = createEntityId();
    const chatId = `chat-ver-cas-${createEntityId()}`;
    const scope = { sourceType: ChatSourceTypeEnum.app, sourceId: casAppId, chatId };
    const appVersionRepo = injectRepo(AppVersionRepoToken);
    await appVersionRepo.create({
      data: { id: ver1Id, tmbId: testTmbId, appId: casAppId, isPublish: true }
    });
    await appVersionRepo.create({
      data: { id: ver2Id, tmbId: testTmbId, appId: casAppId, isPublish: true }
    });
    await insertAppDoc({
      _id: casAppId,
      teamId: testTeamId,
      tmbId: testTmbId,
      publishedVersionId: ver2Id
    });
    await insertChatDoc({
      teamId: testTeamId,
      tmbId: testTmbId,
      appId: casAppId,
      chatId,
      source: ChatSourceEnum.online
    });
    const seedRound = async (ver: string, dataId: string, interruptId: string, nodeId: string) => {
      const prompt = {
        type: 'userSelect' as const,
        params: { description: ver, userSelectOptions: [{ key: 'k1', value: 'Yes' }] }
      };
      await insertChatItemDoc({
        teamId: testTeamId,
        tmbId: testTmbId,
        appId: casAppId,
        chatId,
        dataId,
        obj: ChatRoleEnum.AI,
        value: [{ interactive: { ...prompt, interruptId, status: 'pending' } }]
      });
      return chatCheckpointService.saveSuspendedCheckpoint({
        ...scope,
        teamId: testTeamId,
        aiChatItemDataId: dataId,
        appVersionId: ver,
        scopes: {},
        pendingInterrupts: [
          {
            interruptId,
            scopePath: `root/${nodeId}`,
            priority: 1,
            rootEntryNodeId: nodeId,
            sourceNodeId: nodeId,
            prompt
          }
        ]
      });
    };
    const submitStaleV1 = () =>
      preChatRound(
        createPreChatRoundParams(
          {
            chatId,
            appVersionId: ver2Id,
            interruptAnswers: [{ interruptId: 'int-v1', payload: 'Yes' }],
            userContent: { obj: ChatRoleEnum.Human, value: [{ text: { content: 'Yes' } }] }
          },
          { appId: casAppId, teamId: testTeamId, tmbId: testTmbId }
        )
      );

    // 1. 库内为 v1 旧冷断点，收到 v2 显式恢复请求：服务端持租事务内精确作废 v1 断点与旧卡，再抛 versionChanged
    const v1Checkpoint = await seedRound(ver1Id, 'ai-v1', 'int-v1', 'sel1');
    await expect(submitStaleV1()).rejects.toThrow(ChatErrEnum.chatInterruptVersionChanged);
    expect(await chatCheckpointService.findByChat(scope)).toBeNull();
    const expiredV1Ai = await findOneChatItemDoc({ appId: casAppId, chatId, dataId: 'ai-v1' });
    expect(expiredV1Ai?.obj === ChatRoleEnum.AI && expiredV1Ai.value[0]?.interactive?.status).toBe(
      'expired'
    );

    // 2. 同一会话随后开启 v2 新冷断点：迟到 v1 提交返回 expired 且绝不删改 int-v2；带 v1 CAS 条件的删除同样返回 0
    await seedRound(ver2Id, 'ai-v2', 'int-v2', 'sel2');
    await expect(submitStaleV1()).rejects.toThrow(WORKFLOW_INTERRUPT_EXPIRED_ERROR);
    expect(
      await chatCheckpointService.deleteByChat({
        ...scope,
        aiChatItemDataId: v1Checkpoint.aiChatItemDataId,
        interruptId: 'int-v1',
        appVersionId: ver1Id,
        version: v1Checkpoint.version ?? 0,
        requireNoActiveRun: true
      })
    ).toBe(0);
    const intactV2Checkpoint = await chatCheckpointService.findByChat(scope);
    expect(intactV2Checkpoint?.pendingInterrupts.map((item) => item.interruptId)).toEqual([
      'int-v2'
    ]);
    const intactV2Ai = await findOneChatItemDoc({ appId: casAppId, chatId, dataId: 'ai-v2' });
    expect(intactV2Ai?.obj === ChatRoleEnum.AI && intactV2Ai.value[0]?.interactive?.status).toBe(
      'pending'
    );

    // 3. 同一断点存在在途 activeRun 时，requireNoActiveRun=true 原子保护绝不误删在途收件箱
    const ckptRepo = injectRepo(ChatCheckpointRepoToken);
    await ckptRepo.initActiveRun?.({
      ...scope,
      teamId: testTeamId,
      aiChatItemDataId: 'ai-v2',
      appVersionId: ver2Id,
      runId: 'run-v2',
      initialActiveEntries: intactV2Checkpoint?.pendingInterrupts ?? []
    });
    expect(
      await chatCheckpointService.deleteByChat({
        ...scope,
        aiChatItemDataId: 'ai-v2',
        appVersionId: ver2Id,
        requireNoActiveRun: true
      })
    ).toBe(0);
    expect((await ckptRepo.findActiveRunByChat?.(scope))?.runId).toBe('run-v2');
  });

  it('protects newer v2 checkpoint from stale ver-1 request snapshots under reverse timing (explicit mismatch, explicit match, and plain new message)', async () => {
    const verAppId = createEntityId();
    const ver1Id = createEntityId();
    const ver2Id = createEntityId();
    const chatId = `chat-rev-ver-${createEntityId()}`;
    const scope = { sourceType: ChatSourceTypeEnum.app, sourceId: verAppId, chatId };
    const appVersionRepo = injectRepo(AppVersionRepoToken);
    await appVersionRepo.create({
      data: { id: ver1Id, tmbId: testTmbId, appId: verAppId, isPublish: true }
    });
    await appVersionRepo.create({
      data: { id: ver2Id, tmbId: testTmbId, appId: verAppId, isPublish: true }
    });
    await insertAppDoc({
      _id: verAppId,
      teamId: testTeamId,
      tmbId: testTmbId,
      publishedVersionId: ver2Id
    });
    await insertChatDoc({
      teamId: testTeamId,
      tmbId: testTmbId,
      appId: verAppId,
      chatId,
      source: ChatSourceEnum.online
    });
    const promptV2 = {
      type: 'userSelect' as const,
      params: { description: 'v2', userSelectOptions: [{ key: 'k1', value: 'Yes' }] }
    };
    const mkEntry = (id: string, node: string) => ({
      interruptId: id,
      scopePath: `root/${node}`,
      priority: 1 as const,
      rootEntryNodeId: node,
      sourceNodeId: node,
      prompt: promptV2
    });
    const ans = (id: string) => [{ interruptId: id, payload: 'Yes' }];
    const seedCkpt = async (opts: {
      dataId: string;
      appVersionId: string;
      entries: ReturnType<typeof mkEntry>[];
      scopes?: Record<string, { nodeState?: Record<string, unknown> }>;
    }) => {
      await insertChatItemDoc({
        teamId: testTeamId,
        tmbId: testTmbId,
        appId: verAppId,
        chatId,
        dataId: opts.dataId,
        obj: ChatRoleEnum.AI,
        value: opts.entries.map((e) => ({
          interactive: { ...e.prompt, interruptId: e.interruptId, status: 'pending' as const }
        }))
      });
      await chatCheckpointService.saveSuspendedCheckpoint({
        ...scope,
        teamId: testTeamId,
        aiChatItemDataId: opts.dataId,
        appVersionId: opts.appVersionId,
        scopes: opts.scopes ?? {},
        pendingInterrupts: opts.entries
      });
    };
    const getStatuses = async (dataId: string) => {
      const doc = await findOneChatItemDoc({ appId: verAppId, chatId, dataId });
      return doc?.obj === ChatRoleEnum.AI ? doc.value.map((v) => v.interactive?.status) : [];
    };
    await seedCkpt({ dataId: 'ai-v2', appVersionId: ver2Id, entries: [mkEntry('int-v2', 'sel2')] });

    const deleteSpy = vi.spyOn(chatCheckpointService, 'deleteByChat');
    const callRound = (overrides: Partial<PreChatRoundParams>) =>
      preChatRound(
        createPreChatRoundParams(
          {
            chatId,
            userContent: { obj: ChatRoleEnum.Human, value: [{ text: { content: 'Yes' } }] },
            ...overrides
          },
          { appId: verAppId, teamId: testTeamId, tmbId: testTmbId }
        )
      );

    try {
      // ① 请求 A 携带 int-v1 + 旧快照 ver-1，库里已是 ver-2（int-v2）：直接报 expired、0 删除、int-v2 保持 pending
      await expect(
        callRound({ appVersionId: ver1Id, interruptAnswers: ans('int-v1') })
      ).rejects.toThrow(WORKFLOW_INTERRUPT_EXPIRED_ERROR);
      expect(deleteSpy).not.toHaveBeenCalled();

      // ② 请求携带 int-v2 + 旧快照 ver-1（权威正式版本已是 ver-2），以及普通新消息带旧快照 ver-1：均零误删、零误过期
      await expect(
        callRound({ appVersionId: ver1Id, interruptAnswers: ans('int-v2') })
      ).rejects.toThrow(ChatErrEnum.chatInterruptVersionChanged);
      await expect(callRound({ appVersionId: ver1Id })).rejects.toThrow(
        ChatErrEnum.chatInterruptVersionChanged
      );
      expect(deleteSpy).not.toHaveBeenCalled();

      const intactCkpt = await chatCheckpointService.findByChat(scope);
      expect(intactCkpt?.appVersionId).toBe(ver2Id);
      expect(intactCkpt?.pendingInterrupts.map((e) => e.interruptId)).toEqual(['int-v2']);
      expect(await getStatuses('ai-v2')).toEqual(['pending']);

      // 请求 B 携带权威 ver-2 提交 int-v2 正常续跑
      const resumed = await callRound({ appVersionId: ver2Id, interruptAnswers: ans('int-v2') });
      await resumed.releaseGenerationLease?.();
      expect(resumed.answeringInterrupt?.interruptId).toBe('int-v2');

      // ③ 正向场景：库里确为旧 ver-1 断点、权威版本已升 ver-2
      //    先验证同时携带过期顶层 interruptId + 有效 interruptAnswers 时直接报 expired、0 删除、断点与卡片保持 pending
      await seedCkpt({
        dataId: 'ai-v1-old',
        appVersionId: ver1Id,
        entries: [mkEntry('int-v1-old', 'sel1')]
      });
      await expect(
        callRound({
          appVersionId: ver2Id,
          interruptId: 'int-stale-top',
          interruptAnswers: ans('int-v1-old')
        })
      ).rejects.toThrow(WORKFLOW_INTERRUPT_EXPIRED_ERROR);
      expect(deleteSpy).not.toHaveBeenCalled();
      expect((await chatCheckpointService.findByChat(scope))?.aiChatItemDataId).toBe('ai-v1-old');
      expect(await getStatuses('ai-v1-old')).toEqual(['pending']);

      // 仅传有效 int-v1-old 正确条件删旧断点并置 expired
      await expect(
        callRound({ appVersionId: ver2Id, interruptAnswers: ans('int-v1-old') })
      ).rejects.toThrow(ChatErrEnum.chatInterruptVersionChanged);
      expect(await chatCheckpointService.findByChat(scope)).toBeNull();
      expect(await getStatuses('ai-v1-old')).toEqual(['expired']);

      // ④ 孤儿 activeRun 清理 + C1 异步失租 / C2 异 runId 接管 Fail-Closed
      const ckptRepo = injectRepo(ChatCheckpointRepoToken);
      const base = { ...scope, teamId: testTeamId, appVersionId: ver1Id };
      await ckptRepo.registerActiveRunInterrupt?.({
        ...base,
        aiChatItemDataId: 'ai-shell',
        runId: 'dead-shell',
        entry: mkEntry('int-shell', 'nS'),
        allowBootstrap: true
      });
      await expect(
        callRound({ appVersionId: ver1Id, interruptAnswers: ans('int-shell') })
      ).rejects.toThrow(WORKFLOW_INTERRUPT_EXPIRED_ERROR);
      expect(await chatCheckpointService.findByChat(scope)).toBeNull();
      await (await callRound({ appVersionId: ver2Id })).releaseGenerationLease?.();

      const [intA, intB] = [mkEntry('int-a', 'nA'), mkEntry('int-b', 'nB')];
      const savedScopes = { 'root/nA': { nodeState: { step: 1 } } };
      const coldBase = { ...base, aiChatItemDataId: 'ai-cold' };
      const initRun = (runId: string, consumed: string[] = []) =>
        ckptRepo.initActiveRun?.({
          ...coldBase,
          runId,
          initialActiveEntries: [intB],
          initialConsumedIds: consumed
        });
      await seedCkpt({
        dataId: 'ai-cold',
        appVersionId: ver1Id,
        entries: [intA, intB],
        scopes: savedScopes
      });
      await initRun('dead-1', ['int-a']);
      const resumedB = await callRound({ appVersionId: ver1Id, interruptAnswers: ans('int-b') });
      await resumedB.releaseGenerationLease?.();
      expect([
        resumedB.activeCheckpoint?.activeRun,
        resumedB.activeCheckpoint?.pendingInterrupts.map((e) => e.interruptId),
        resumedB.activeCheckpoint?.scopes
      ]).toEqual([undefined, ['int-a', 'int-b'], savedScopes]);

      const origFind = chatCheckpointService.findByChat.bind(chatCheckpointService);
      const hookFind = (fn: () => Promise<void> | void) =>
        vi.spyOn(chatCheckpointService, 'findByChat').mockImplementationOnce(async (p) => {
          const doc = await origFind(p);
          await fn();
          return doc;
        });

      // C2: 读到 dead-A 后 Worker B 接管写 live-B，Fail-Closed 抛 409 且绝不误删 live-B
      await initRun('dead-A');
      const c2Spy = hookFind(() => initRun('live-B'));
      await expect(callRound({ appVersionId: ver2Id })).rejects.toBe(ChatErrEnum.chatIsGenerating);
      c2Spy.mockRestore();
      expect((await ckptRepo.findActiveRunByChat?.(scope))?.runId).toBe('live-B');

      // C1: resolveForResume 期间失租立即 Fail-Closed 抛 409 且绝不删断点
      await ckptRepo.clearActiveRun?.({ ...scope, runId: 'live-B' });
      const lostCtrl = new AbortController();
      const leaseSpy = vi
        .spyOn(generationLeaseMod, 'tryStartChatGenerationLease')
        .mockResolvedValueOnce({
          release: async () => undefined,
          releaseIfOwned: async () => true,
          updateRecovery: async () => true,
          handoff: () => undefined,
          getLeaseValue: () => 'tok-c1',
          getRecovery: () => undefined,
          leaseLostSignal: lostCtrl.signal
        });
      const c1Spy = hookFind(() => lostCtrl.abort('lease_lost'));
      await expect(callRound({ appVersionId: ver2Id })).rejects.toBe(ChatErrEnum.chatIsGenerating);
      leaseSpy.mockRestore();
      c1Spy.mockRestore();
      expect((await chatCheckpointService.findByChat(scope))?.aiChatItemDataId).toBe('ai-cold');

      await initRun('dead-2');
      await expect(
        callRound({ appVersionId: ver2Id, interruptAnswers: ans('int-b') })
      ).rejects.toThrow(ChatErrEnum.chatInterruptVersionChanged);
      expect(await chatCheckpointService.findByChat(scope)).toBeNull();
      expect(await getStatuses('ai-cold')).toEqual(['expired', 'expired']);
    } finally {
      deleteSpy.mockRestore();
    }
  });

  it('converts S3TtlClaimedForDeletionError during preChatRound into chatFileExpired and releases lease', async () => {
    const persistChatFilesMod = await import('@fastgpt/service/core/chat/utils/persistChatFiles');
    const chatId = 'claimed-expired-file-chat';
    const claimedKey = `chat/app/${testAppId}/${testTmbId}/${chatId}/file/expired.docx`;
    const persistSpy = vi
      .spyOn(persistChatFilesMod, 'persistChatFiles')
      .mockRejectedValueOnce(new S3TtlClaimedForDeletionError('fastgpt-private', [claimedKey]));

    try {
      const params = createPreChatRoundParams(
        {
          chatId,
          responseChatItemId: 'claimed-expired-round-1',
          userContent: {
            obj: ChatRoleEnum.Human,
            value: [
              {
                file: {
                  type: ChatFileTypeEnum.document,
                  name: 'expired.docx',
                  key: claimedKey,
                  url: ''
                }
              }
            ]
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      await expect(preChatRound(params)).rejects.toMatchObject({
        name: 'UserError',
        message: ChatErrEnum.chatFileExpired
      });

      const statuses = await getChatGenerationStatuses({
        sourceType: params.sourceType,
        sourceId: params.sourceId,
        chatIds: [chatId]
      });
      expect(statuses.get(chatId)).toBe(ChatGenerateStatusEnum.done);
    } finally {
      persistSpy.mockRestore();
    }
  });
});
