import { beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo, resolveRepoInstance } from '@fastgpt/dal/db/container';
import { DbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import * as dalTransactionMod from '@fastgpt/dal/db/transaction';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import type { ChatCheckpointDomainDTO } from '@fastgpt/dal/db/repos/chatCheckpoint/repo.type';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  ChatRoleEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import type { PendingInterruptEntry } from '@fastgpt/global/core/workflow/checkpoint/type';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { ClientInteractiveCard } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import {
  TeamMemberRoleEnum,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import {
  claimChatGenerationEpoch,
  failChatRound,
  finalizeChatRound,
  updateInteractiveChat,
  type Props as SaveChatProps
} from '@fastgpt/service/core/chat/saveChat';
import { preChatRound } from '@fastgpt/service/core/chat/utils/prepare';
import { createWorkflowRuntimeSummary } from '@fastgpt/service/core/workflow/dispatch/utils/summary';
import { buildTeamMemberNameSortKey } from '@fastgpt/service/support/user/team/sortKey';
import { findAppChatLogDocs } from '@test/utils/appChatLogFixture';
import { insertAppDoc } from '@test/utils/appFixture';
import { findOneChatDoc, insertChatDoc } from '@test/utils/chatFixture';
import {
  findOneChatItemDoc,
  insertChatItemDoc,
  updateOneChatItemDoc
} from '@test/utils/chatItemFixture';

describe('saveChat multi-epoch CAS and app_chat_logs anti-double-count', () => {
  let testAppId: string;
  let testTeamId: string;
  let testTmbId: string;

  beforeEach(async () => {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const user = await injectRepo(UserRepoToken).create({
      data: {
        username: `epoch-user-${suffix}`,
        password: 'test-password'
      }
    });
    const team = await injectRepo(TeamRepoToken).create({
      data: {
        name: `Epoch Team ${suffix}`,
        ownerId: user._id,
        avatar: 'test-avatar',
        createTime: new Date(),
        balance: 0
      }
    });
    testTeamId = String(team._id);
    const member = await injectRepo(TeamMemberRepoToken).create({
      data: {
        teamId: testTeamId,
        userId: String(user._id),
        name: 'Epoch Member',
        nameSortKey: buildTeamMemberNameSortKey('Epoch Member'),
        role: TeamMemberRoleEnum.owner,
        status: TeamMemberStatusEnum.active,
        createTime: new Date()
      }
    });
    testTmbId = String(member._id);
    const app = await insertAppDoc({
      teamId: testTeamId,
      tmbId: testTmbId,
      name: 'Epoch Test App',
      type: AppTypeEnum.simple
    });
    testAppId = String(app._id);
  });

  const buildSaveProps = (overrides: Partial<SaveChatProps>): SaveChatProps => ({
    chatId: 'epoch-chat-default',
    sourceType: ChatSourceTypeEnum.app,
    sourceId: testAppId,
    teamId: testTeamId,
    tmbId: testTmbId,
    nodes: [
      {
        nodeId: 'node-start',
        name: 'Start',
        flowNodeType: FlowNodeTypeEnum.workflowStart,
        inputs: [],
        outputs: []
      }
    ],
    source: ChatSourceEnum.online,
    userContent: {
      obj: ChatRoleEnum.Human,
      value: [{ text: { content: 'Question' } }]
    },
    aiContent: {
      obj: ChatRoleEnum.AI,
      value: [{ text: { content: 'Answer' } }]
    },
    durationSeconds: 1.5,
    ...overrides
  });

  it('blocks stale epoch finalizeChatRound & failChatRound from mutating chat_items or incrementing app_chat_logs', async () => {
    const chatId = `epoch-finalize-${Date.now()}`;
    const dataId = `round-epoch-${Date.now()}`;
    const baseProps = buildSaveProps({
      chatId,
      userContent: {
        dataId,
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'Question' } }]
      },
      aiContent: {
        dataId,
        obj: ChatRoleEnum.AI,
        value: [{ text: { content: 'Epoch 2 final answer' } }]
      },
      workflowRuntimeSummary: {
        ...createWorkflowRuntimeSummary(),
        totalPoints: 10,
        llmInputTokens: 100,
        llmOutputTokens: 50
      }
    });

    const prepared = await preChatRound({
      ...baseProps,
      responseChatItemId: dataId,
      runId: 'run-epoch-test'
    });
    await prepared.releaseGenerationLease?.();

    await expect(
      claimChatGenerationEpoch({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: testAppId,
        chatId: prepared.chatId,
        genRunId: 'run-epoch-test',
        genEpoch: 1
      })
    ).resolves.toBe(true);
    await expect(
      claimChatGenerationEpoch({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: testAppId,
        chatId: prepared.chatId,
        genRunId: 'run-epoch-test',
        genEpoch: 2
      })
    ).resolves.toBe(true);

    // 僵尸 epoch 1 尝试提交与标错均须被 CAS 拦截，且不得触碰 chat_items 与 app_chat_logs
    const onFinalizeConflict = vi.fn();
    await finalizeChatRound({
      ...baseProps,
      chatId: prepared.chatId,
      aiContent: {
        dataId,
        obj: ChatRoleEnum.AI,
        value: [{ text: { content: 'Zombie epoch 1 answer' } }]
      },
      generationGuard: { genRunId: 'run-epoch-test', genEpoch: 1 },
      onGenerationConflict: onFinalizeConflict
    });
    expect(onFinalizeConflict).toHaveBeenCalledTimes(1);

    const onFailConflict = vi.fn();
    await failChatRound({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: testAppId,
      chatId: prepared.chatId,
      responseChatItemId: dataId,
      error: new Error('zombie failure'),
      generationGuard: { genRunId: 'run-epoch-test', genEpoch: 1 },
      onGenerationConflict: onFailConflict
    });
    expect(onFailConflict).toHaveBeenCalledTimes(1);

    expect(await findAppChatLogDocs({ appId: testAppId })).toHaveLength(0);
    const aiBeforeEpoch2 = await findOneChatItemDoc({
      appId: testAppId,
      chatId: prepared.chatId,
      dataId,
      obj: ChatRoleEnum.AI
    });
    expect(aiBeforeEpoch2?.value).toEqual([]);
    expect(aiBeforeEpoch2?.errorMsg).toBeUndefined();

    // 合法 epoch 2 提交成功，仅写入 1 次 app_chat_logs 统计
    const onEpoch2Conflict = vi.fn();
    await finalizeChatRound({
      ...baseProps,
      chatId: prepared.chatId,
      generationGuard: { genRunId: 'run-epoch-test', genEpoch: 2 },
      onGenerationConflict: onEpoch2Conflict
    });
    expect(onEpoch2Conflict).not.toHaveBeenCalled();

    const aiAfterEpoch2 = await findOneChatItemDoc({
      appId: testAppId,
      chatId: prepared.chatId,
      dataId,
      obj: ChatRoleEnum.AI
    });
    expect(aiAfterEpoch2?.value).toEqual([{ text: { content: 'Epoch 2 final answer' } }]);
    const logs = await findAppChatLogDocs({ appId: testAppId });
    expect(logs).toHaveLength(1);
    expect(logs[0]?.chatItemCount).toBe(1);
    expect(logs[0]?.totalPoints).toBe(10);

    // 再次提交同一 epoch 2 也必须被拒绝，app_chat_logs 统计绝不翻倍
    const onDupConflict = vi.fn();
    await finalizeChatRound({
      ...baseProps,
      chatId: prepared.chatId,
      generationGuard: { genRunId: 'run-epoch-test', genEpoch: 2 },
      onGenerationConflict: onDupConflict
    });
    expect(onDupConflict).toHaveBeenCalledTimes(1);
    const logsAfterDup = await findAppChatLogDocs({ appId: testAppId });
    expect(logsAfterDup).toHaveLength(1);
    expect(logsAfterDup[0]?.chatItemCount).toBe(1);
    expect(logsAfterDup[0]?.totalPoints).toBe(10);
  });

  it('blocks stale epoch updateInteractiveChat (submit mode) from mutating chat_items or incrementing app_chat_logs', async () => {
    const chatId = `epoch-interactive-${Date.now()}`;
    const dataId = `interactive-epoch-${Date.now()}`;
    const interruptId = 'interrupt-epoch-1';
    const pendingCard: ClientInteractiveCard = {
      type: 'userSelect',
      status: 'pending',
      interruptId,
      params: {
        description: 'Pick one',
        userSelectOptions: [{ key: 'a', value: 'Option A' }]
      }
    };

    await insertChatDoc({
      teamId: testTeamId,
      tmbId: testTmbId,
      appId: testAppId,
      chatId,
      source: ChatSourceEnum.online,
      sourceType: ChatSourceTypeEnum.app
    });
    await insertChatItemDoc({
      teamId: testTeamId,
      tmbId: testTmbId,
      appId: testAppId,
      chatId,
      dataId,
      obj: ChatRoleEnum.AI,
      value: [{ interactive: pendingCard }]
    });

    const chatRepo = injectRepo(ChatRepoToken);
    const guardSnap = await chatRepo.findPublishSourceGuardBySourceChatId({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: testAppId,
      chatId
    });
    expect(guardSnap).not.toBeNull();
    await chatRepo.compareAndSetPublishSource({
      data: {
        id: guardSnap!._id,
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.app,
        sourceId: testAppId,
        chatId,
        publishSource: { type: ChatSourceEnum.online },
        source: ChatSourceEnum.online,
        guardMode: 'none',
        genRunId: 'run-interactive',
        now: new Date()
      }
    });
    await claimChatGenerationEpoch({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: testAppId,
      chatId,
      genRunId: 'run-interactive',
      genEpoch: 1
    });
    await claimChatGenerationEpoch({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: testAppId,
      chatId,
      genRunId: 'run-interactive',
      genEpoch: 2
    });

    const answeringInterrupt: PendingInterruptEntry = {
      interruptId,
      scopePath: 'root',
      priority: 1,
      rootEntryNodeId: 'n-select',
      sourceNodeId: 'n-select',
      prompt: {
        type: 'userSelect',
        params: {
          description: 'Pick one',
          userSelectOptions: [{ key: 'a', value: 'Option A' }]
        }
      }
    };
    const activeCheckpoint: ChatCheckpointDomainDTO = {
      _id: '67e0d5535c02d1d5cdede799',
      teamId: testTeamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: testAppId,
      chatId,
      aiChatItemDataId: dataId,
      scopes: {},
      pendingInterrupts: [answeringInterrupt],
      createdAt: new Date(),
      updatedAt: new Date()
    };

    const onStaleConflict = vi.fn();
    await updateInteractiveChat({
      ...buildSaveProps({
        chatId,
        userContent: {
          obj: ChatRoleEnum.Human,
          value: [{ text: { content: 'Option A' } }]
        },
        aiContent: {
          dataId,
          obj: ChatRoleEnum.AI,
          value: [{ text: { content: 'Zombie interactive output' } }]
        },
        workflowRuntimeSummary: {
          ...createWorkflowRuntimeSummary(),
          totalPoints: 25,
          llmInputTokens: 200,
          llmOutputTokens: 100
        },
        generationGuard: { genRunId: 'run-interactive', genEpoch: 1 },
        onGenerationConflict: onStaleConflict
      }),
      activeCheckpoint,
      answeringInterrupt
    });

    expect(onStaleConflict).toHaveBeenCalledTimes(1);
    const itemAfterStale = await findOneChatItemDoc({
      appId: testAppId,
      chatId,
      dataId,
      obj: ChatRoleEnum.AI
    });
    expect(itemAfterStale?.value).toEqual([{ interactive: pendingCard }]);
    expect(await findAppChatLogDocs({ appId: testAppId })).toHaveLength(0);

    // DAL I3：failChatRound 遇到 DbTransactionOutcomeUnknownError (6225) 必须原样透传并保留 cause，不得吞成正常返回
    const cause6225 = Object.assign(new Error('Transaction result is unknown'), { errno: 6225 });
    const unknownErr = new DbTransactionOutcomeUnknownError(cause6225);
    const txSpy = vi.spyOn(dalTransactionMod, 'runInTransaction').mockRejectedValueOnce(unknownErr);
    try {
      const caught = await failChatRound({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: testAppId,
        chatId,
        responseChatItemId: dataId,
        error: new Error('fail-with-6225'),
        generationGuard: { genRunId: 'run-interactive', genEpoch: 2 }
      }).catch((e: unknown) => e);
      expect(caught).toBe(unknownErr);
      expect((caught as DbTransactionOutcomeUnknownError).cause).toBe(cause6225);
    } finally {
      txSpy.mockRestore();
    }
  });

  it('DAL I2 D1 race: concurrent failChatRound({ onlyIfPending: true }) serializes on chats lock, aborts & rolls back when finalizeChatRound commits', async () => {
    const chatId = `i2-d1-${Date.now()}`;
    const dataId = `round-i2-d1-${Date.now()}`;
    const baseProps = buildSaveProps({
      chatId,
      userContent: {
        dataId,
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'Question D1' } }]
      },
      aiContent: {
        dataId,
        obj: ChatRoleEnum.AI,
        value: [{ text: { content: 'Committed final answer' } }]
      },
      workflowRuntimeSummary: {
        ...createWorkflowRuntimeSummary(),
        totalPoints: 7,
        llmInputTokens: 40,
        llmOutputTokens: 20
      }
    });

    const prepared = await preChatRound({
      ...baseProps,
      responseChatItemId: dataId
    });
    await prepared.releaseGenerationLease?.();

    const chatRepo = resolveRepoInstance(ChatRepoToken);
    const chatItemRepo = resolveRepoInstance(ChatItemRepoToken);
    const origFinalizeItem = chatItemRepo.finalizePreparedItem.bind(chatItemRepo);
    const origMarkRoundFailed = chatRepo.markRoundFailed.bind(chatRepo);

    const tx1LockedChats = Promise.withResolvers<void>();
    const tx2EnteredMarkFailed = Promise.withResolvers<void>();
    let finalizeItemCalls = 0;
    let markFailedCalls = 0;

    const finalizeItemSpy = vi
      .spyOn(chatItemRepo, 'finalizePreparedItem')
      .mockImplementation(async (params) => {
        finalizeItemCalls += 1;
        if (finalizeItemCalls === 1) {
          tx1LockedChats.resolve();
          await tx2EnteredMarkFailed.promise;
          await new Promise((resolve) => setTimeout(resolve, 30));
        }
        return origFinalizeItem(params);
      });
    const markFailedSpy = vi
      .spyOn(chatRepo, 'markRoundFailed')
      .mockImplementation(async (params) => {
        markFailedCalls += 1;
        if (markFailedCalls === 1) {
          tx2EnteredMarkFailed.resolve();
        }
        return origMarkRoundFailed(params);
      });

    try {
      const tx1Promise = finalizeChatRound({
        ...baseProps,
        chatId: prepared.chatId
      });
      await tx1LockedChats.promise;
      const tx2Promise = failChatRound({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: testAppId,
        chatId: prepared.chatId,
        responseChatItemId: dataId,
        error: new Error('concurrent stall'),
        onlyIfPending: true,
        metadataPatch: {
          terminationStatus: 'interrupted',
          terminationReason: 'stall'
        },
        partialAiValue: [{ text: { content: 'stale partial' } }]
      });

      const [, failOutcome] = await Promise.all([tx1Promise, tx2Promise]);
      expect(failOutcome).toMatchObject({
        status: 'already_committed',
        aiItem: expect.objectContaining({
          dataId,
          value: [{ text: { content: 'Committed final answer' } }]
        })
      });
    } finally {
      finalizeItemSpy.mockRestore();
      markFailedSpy.mockRestore();
    }

    const aiAfter = await findOneChatItemDoc({
      appId: testAppId,
      chatId: prepared.chatId,
      dataId,
      obj: ChatRoleEnum.AI
    });
    expect(aiAfter?.value).toEqual([{ text: { content: 'Committed final answer' } }]);
    expect(aiAfter?.errorMsg).toBeUndefined();

    const chatAfter = await findOneChatDoc({ appId: testAppId, chatId: prepared.chatId });
    expect(chatAfter?.metadata?.terminationStatus).toBeUndefined();
    expect(chatAfter?.metadata?.terminationReason).toBeUndefined();
    expect(await findAppChatLogDocs({ appId: testAppId })).toHaveLength(1);
  });

  it('DAL I2 D2 reverse race: unguarded finalizeChatRound({ onlyIfPending: true }) aborts & rolls back when failChatRound committed first', async () => {
    const chatId = `i2-d2-${Date.now()}`;
    const dataId = `round-i2-d2-${Date.now()}`;
    const baseProps = buildSaveProps({
      chatId,
      userContent: {
        dataId,
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'Question D2' } }]
      },
      aiContent: {
        dataId,
        obj: ChatRoleEnum.AI,
        value: [{ text: { content: 'Late zombie answer' } }]
      },
      workflowRuntimeSummary: {
        ...createWorkflowRuntimeSummary(),
        totalPoints: 15,
        llmInputTokens: 120,
        llmOutputTokens: 60
      }
    });

    const prepared = await preChatRound({
      ...baseProps,
      responseChatItemId: dataId
    });
    await prepared.releaseGenerationLease?.();

    const failOutcome = await failChatRound({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: testAppId,
      chatId: prepared.chatId,
      responseChatItemId: dataId,
      error: new Error('common:api_error.workflow_interrupted'),
      onlyIfPending: true,
      metadataPatch: {
        terminationStatus: 'interrupted',
        terminationReason: 'stall'
      }
    });
    expect(failOutcome).toEqual({ status: 'settled' });

    const onConflict = vi.fn();
    await finalizeChatRound({
      ...baseProps,
      chatId: prepared.chatId,
      onlyIfPending: true,
      onGenerationConflict: onConflict
    });
    expect(onConflict).toHaveBeenCalledTimes(1);

    const aiAfter = await findOneChatItemDoc({
      appId: testAppId,
      chatId: prepared.chatId,
      dataId,
      obj: ChatRoleEnum.AI
    });
    expect(aiAfter?.value).toEqual([]);
    expect(aiAfter?.errorMsg).toBe('common:api_error.workflow_interrupted');

    const chatAfter = await findOneChatDoc({ appId: testAppId, chatId: prepared.chatId });
    expect(chatAfter?.metadata).toMatchObject({
      terminationStatus: 'interrupted',
      terminationReason: 'stall'
    });
    expect(chatAfter?.summary?.llmInputTokens ?? 0).toBe(0);
    expect(await findAppChatLogDocs({ appId: testAppId })).toHaveLength(0);
  });

  it('DAL I2 failChatRound({ onlyIfPending: true }) rolls back chats metadata on missing/soft-deleted AI item or read error, and rethrows 6225', async () => {
    const chatId = `i2-rollback-${Date.now()}`;
    const dataId = `round-i2-rb-${Date.now()}`;
    const prepared = await preChatRound({
      ...buildSaveProps({
        chatId,
        userContent: {
          dataId,
          obj: ChatRoleEnum.Human,
          value: [{ text: { content: 'Question RB' } }]
        }
      }),
      responseChatItemId: dataId
    });
    await prepared.releaseGenerationLease?.();

    // 1. Missing AI item -> unknown + chats metadata rolled back
    const missingOutcome = await failChatRound({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: testAppId,
      chatId: prepared.chatId,
      responseChatItemId: 'non-existent-ai-id',
      error: new Error('stall'),
      onlyIfPending: true,
      metadataPatch: { terminationStatus: 'interrupted' }
    });
    expect(missingOutcome).toEqual({ status: 'unknown' });
    expect(
      (await findOneChatDoc({ appId: testAppId, chatId: prepared.chatId }))?.metadata
        ?.terminationStatus
    ).toBeUndefined();

    // 2. Non-6225 read error inside tx -> unknown + chats metadata rolled back
    const chatItemRepo = resolveRepoInstance(ChatItemRepoToken);
    const readErrSpy = vi
      .spyOn(chatItemRepo, 'findByDataId')
      .mockRejectedValueOnce(new Error('transient read error'));
    try {
      const readErrOutcome = await failChatRound({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: testAppId,
        chatId: prepared.chatId,
        responseChatItemId: dataId,
        error: new Error('stall'),
        onlyIfPending: true,
        metadataPatch: { terminationStatus: 'interrupted' }
      });
      expect(readErrOutcome).toEqual({ status: 'unknown' });
    } finally {
      readErrSpy.mockRestore();
    }
    expect(
      (await findOneChatDoc({ appId: testAppId, chatId: prepared.chatId }))?.metadata
        ?.terminationStatus
    ).toBeUndefined();

    // 3. Soft-deleted AI item -> unknown + chats metadata rolled back
    await updateOneChatItemDoc(
      { appId: testAppId, chatId: prepared.chatId, dataId, obj: ChatRoleEnum.AI },
      { $set: { deleteTime: new Date() } }
    );
    const softDeletedOutcome = await failChatRound({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: testAppId,
      chatId: prepared.chatId,
      responseChatItemId: dataId,
      error: new Error('stall'),
      onlyIfPending: true,
      metadataPatch: { terminationStatus: 'interrupted' }
    });
    expect(softDeletedOutcome).toEqual({ status: 'unknown' });
    expect(
      (await findOneChatDoc({ appId: testAppId, chatId: prepared.chatId }))?.metadata
        ?.terminationStatus
    ).toBeUndefined();

    // 4. DAL I3 6225 with onlyIfPending: true -> rethrown with cause
    const cause6225 = Object.assign(new Error('Transaction result is unknown'), { errno: 6225 });
    const unknownErr = new DbTransactionOutcomeUnknownError(cause6225);
    const txSpy = vi.spyOn(dalTransactionMod, 'runInTransaction').mockRejectedValueOnce(unknownErr);
    try {
      const caught = await failChatRound({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: testAppId,
        chatId: prepared.chatId,
        responseChatItemId: dataId,
        error: new Error('stall-6225'),
        onlyIfPending: true
      }).catch((e: unknown) => e);
      expect(caught).toBe(unknownErr);
      expect((caught as DbTransactionOutcomeUnknownError).cause).toBe(cause6225);
    } finally {
      txSpy.mockRestore();
    }
  });
});
