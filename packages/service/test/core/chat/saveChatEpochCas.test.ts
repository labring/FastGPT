import { beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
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
import { insertChatDoc } from '@test/utils/chatFixture';
import { findOneChatItemDoc, insertChatItemDoc } from '@test/utils/chatItemFixture';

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

    const chatRepo = injectRepo(ChatRepoToken);
    await expect(
      chatRepo.claimGenerationEpoch({
        data: {
          sourceType: ChatSourceTypeEnum.app,
          sourceId: testAppId,
          chatId: prepared.chatId,
          genRunId: 'run-epoch-test',
          genEpoch: 1
        }
      })
    ).resolves.toBe(true);
    await expect(
      chatRepo.claimGenerationEpoch({
        data: {
          sourceType: ChatSourceTypeEnum.app,
          sourceId: testAppId,
          chatId: prepared.chatId,
          genRunId: 'run-epoch-test',
          genEpoch: 2
        }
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
    await chatRepo.claimGenerationEpoch({
      data: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: testAppId,
        chatId,
        genRunId: 'run-interactive',
        genEpoch: 1,
        allowUnarmedEpoch1: true
      }
    });
    await chatRepo.claimGenerationEpoch({
      data: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: testAppId,
        chatId,
        genRunId: 'run-interactive',
        genEpoch: 2
      }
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
  });
});
