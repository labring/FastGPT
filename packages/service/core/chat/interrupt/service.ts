import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatCheckpointRepoToken } from '@fastgpt/dal/db/repos/chatCheckpoint/repo';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { delay, isPlainRecord } from '@fastgpt/global/common/system/utils';
import {
  ChatGenerateStatusEnum,
  ChatRoleEnum,
  isSkipSaveChatId
} from '@fastgpt/global/core/chat/constants';
import type {
  ChatItemMiniType,
  HistoricalChatItemType,
  HistoricalChatItemWithResponsesType,
  UserChatItemType
} from '@fastgpt/global/core/chat/type';
import type {
  PendingInterruptEntry,
  WorkflowInterruptAnswerItem
} from '@fastgpt/global/core/workflow/checkpoint/type';
import { chatCheckpointService } from '../../workflow/checkpoint/service';
import { getChatGenerationLeaseState, tryStartChatGenerationLease } from '../generationLease';
import {
  formatInterruptAnswersText,
  reconcileTailPendingInteractiveCards
} from '../interactiveCard';
import type { ChatSourceParams } from '../source';
import { setAgentRuntimeStop } from '../stop';
import {
  sealLegacyTailInteractiveInTx,
  updateChatItemInteractiveCardStatus
} from '../utils/prepare';

const CANCEL_LEASE_WAIT_MAX_MS = 5_000;
const CANCEL_LEASE_WAIT_STEP_MS = 100;

/**
 * 将结构化中断回答列表格式化为标准 Human 消息体，供入口审核（Entry Guard）与外链启动 Hook 使用。
 * 单条回答保持原语义文本/JSON 序列化（对 `{ value: string }` 单选对象解包为纯文本以兼容滚动混跑期旧 Worker），
 * 多条回答按行拼接以便审核覆盖所有提交内容。
 */
export const formatInterruptAnswersAsUserContent = (
  answers: readonly (Partial<Pick<WorkflowInterruptAnswerItem, 'interruptId'>> &
    Pick<WorkflowInterruptAnswerItem, 'payload'> & {
      entry?: PendingInterruptEntry;
    })[],
  options?: { omitPasswordFields?: boolean }
): UserChatItemType => ({
  obj: ChatRoleEnum.Human,
  value: [
    {
      text: {
        content: formatInterruptAnswersText(answers, options)
      }
    }
  ]
});

/**
 * 历史读边界按活跃断点收敛尾消息僵尸 `pending` 卡片：
 * 仅在末页且尾条 AI 消息实际包含 `pending` 卡片时点查 1 次 `chat_checkpoints`，
 * 取 `pendingInterrupts ∪ activeRun.activeInterrupts` 并集（绝不误杀运行中热早推卡片），
 * 不在并集内的无断点残余 `pending` 卡片统一投影为 `expired`。
 */
export const reconcileTailPendingInterruptsWithCheckpoint = async <
  T extends ChatItemMiniType | HistoricalChatItemType | HistoricalChatItemWithResponsesType
>({
  sourceType,
  sourceId,
  chatId,
  teamId,
  histories,
  hasMoreNext
}: ChatSourceParams & {
  chatId: string;
  teamId?: string;
  histories: readonly T[];
  hasMoreNext: boolean;
}): Promise<T[]> => {
  if (hasMoreNext || histories.length === 0 || !chatId || isSkipSaveChatId(chatId)) {
    return [...histories];
  }
  const lastItem = histories[histories.length - 1];
  if (
    lastItem.obj !== ChatRoleEnum.AI ||
    !Array.isArray(lastItem.value) ||
    !lastItem.value.some((entry) => !entry.displayOnly && entry.interactive?.status === 'pending')
  ) {
    return [...histories];
  }

  const checkpoint = await chatCheckpointService
    .findByChat({
      sourceType,
      sourceId: String(sourceId),
      chatId,
      teamId
    })
    .catch(() => undefined);
  // 查询异常时 fail-open 保留原卡片状态，避免瞬时 DB 抖动误伤活跃交互。
  if (checkpoint === undefined) {
    return [...histories];
  }

  const activeInterruptIds = new Set<string>([
    ...(checkpoint?.pendingInterrupts ?? []).map((entry) => entry.interruptId),
    ...(checkpoint?.activeRun?.activeInterrupts ?? []).map((entry) => entry.interruptId)
  ]);

  return reconcileTailPendingInteractiveCards({
    histories,
    hasMoreNext,
    activeInterruptIds
  });
};

/**
 * 放弃当前会话全部活跃交互（"放弃交互"逃生通道）：
 * 1. 若会话正处于运行态，先只读采样目标 AI 消息上停止前已过期卡片基线，再写入主动停止信号并按 runId 清理 DB `activeRun`
 *    （秒级阻断新热提交），有界等待在途 Worker 释放生成租约；
 * 2. 尝试获取短生成租约与并发冷提交/收尾 Worker 互斥后，同事务物理删除 `chat_checkpoints`，
 *    并将承载 AI 消息上全部 `pending` 卡片置为 `expired`（同步递增 `__v` 防滞后覆写）；
 * 3. 若在途 Worker 已在停机收尾中自删断点并落库 `expired` 卡片，按 DB 终态剔除停止前基线汇总本次实际过期 ID；
 *    无活跃断点或仅存空外壳时仍幂等清理末尾残余 `pending` 卡片，避免用户被卡死在过期交互状态。
 */
export const cancelChatActiveInterrupts = async ({
  sourceType,
  sourceId,
  chatId,
  teamId
}: ChatSourceParams & {
  chatId: string;
  teamId?: string;
}): Promise<{ cancelled: boolean; expiredInterruptIds: string[] }> => {
  const chatSource = {
    sourceType,
    sourceId: String(sourceId)
  };

  /** 提取单条 AI 消息上非 displayOnly 交互卡的终态分布（已提交卡片绝不计入 expired）。 */
  const inspectAiInteractiveCards = (
    item?: { obj?: ChatRoleEnum; value?: readonly unknown[] } | null
  ): {
    expiredIds: Set<string>;
    hasValueEntries: boolean;
  } => {
    const expiredIds = new Set<string>();
    const submittedIds = new Set<string>();
    const hasValueEntries =
      item?.obj === ChatRoleEnum.AI && Array.isArray(item.value) && item.value.length > 0;
    if (!hasValueEntries || !Array.isArray(item.value)) {
      return { expiredIds, hasValueEntries };
    }
    for (const entry of item.value) {
      if (!isPlainRecord(entry) || entry.displayOnly) continue;
      const card = entry.interactive;
      if (
        !isPlainRecord(card) ||
        typeof card.interruptId !== 'string' ||
        card.interruptId.length === 0 ||
        typeof card.status !== 'string'
      ) {
        continue;
      }
      if (card.status === 'submitted') {
        submittedIds.add(card.interruptId);
      } else if (card.status === 'expired') {
        expiredIds.add(card.interruptId);
      }
    }
    for (const id of submittedIds) {
      expiredIds.delete(id);
    }
    return { expiredIds, hasValueEntries };
  };

  let triggeredStop = false;
  let preStopSnapshot:
    | {
        targetAiDataId?: string;
        tailItemId?: string;
        alreadyExpiredIds: Set<string>;
        unconsumedActiveRunInterruptIds: string[];
      }
    | undefined;

  const readStrictLeaseState = async () => {
    try {
      return await getChatGenerationLeaseState({
        ...chatSource,
        chatId,
        fallbackOnError: false
      });
    } catch {
      // 取消属于破坏性清理：Redis 异常时严禁降级为空闲并绕过租约删除断点。
      throw ChatErrEnum.chatIsGenerating;
    }
  };

  const leaseState = await readStrictLeaseState();
  if (leaseState.status === ChatGenerateStatusEnum.generating) {
    // 发停止信号前只读采样基线：锁定目标 AI 消息与停止前已过期的卡片集合，
    // 防止在途 Worker 停机收尾自删断点后漏报本轮过期卡，也避免多轮续跑复用同一 AI 消息时误计前序历史过期卡。
    const preStopCheckpoint = await chatCheckpointService.findByChat({
      ...chatSource,
      chatId,
      teamId
    });
    const chatItemRepo = injectRepo(ChatItemRepoToken);
    const preStopAiItem = preStopCheckpoint?.aiChatItemDataId
      ? await chatItemRepo.findByDataId({
          ...chatSource,
          chatId,
          dataId: preStopCheckpoint.aiChatItemDataId,
          obj: ChatRoleEnum.AI,
          includeDeleted: false,
          fields: ['dataId', 'obj', 'value']
        })
      : await chatItemRepo.findLatestActiveInteractiveTail({
          ...chatSource,
          chatId
        });

    const unconsumedActiveRunInterruptIds = (() => {
      const activeRun = preStopCheckpoint?.activeRun;
      if (!activeRun || (leaseState.runId && activeRun.runId !== leaseState.runId)) {
        return [];
      }
      const answeredOrConsumedIds = new Set<string>([
        ...activeRun.consumedInterruptIds,
        ...activeRun.queuedAnswers.map((item) => item.interruptId)
      ]);
      const ids = new Set<string>();
      for (const entry of activeRun.activeInterrupts) {
        if (!answeredOrConsumedIds.has(entry.interruptId)) {
          ids.add(entry.interruptId);
        }
      }
      return Array.from(ids);
    })();

    preStopSnapshot = {
      targetAiDataId: preStopCheckpoint?.aiChatItemDataId,
      tailItemId: preStopCheckpoint?.aiChatItemDataId ? undefined : preStopAiItem?._id,
      alreadyExpiredIds: inspectAiInteractiveCards(preStopAiItem).expiredIds,
      unconsumedActiveRunInterruptIds
    };

    await setAgentRuntimeStop({
      ...chatSource,
      chatId,
      ...(leaseState.runId ? { runId: leaseState.runId } : {})
    });
    triggeredStop = true;
    if (leaseState.runId) {
      await injectRepo(ChatCheckpointRepoToken)
        .clearActiveRun?.({
          ...chatSource,
          chatId,
          runId: leaseState.runId
        })
        .catch(() => undefined);
    }

    let workerSettled = false;
    const deadline = Date.now() + CANCEL_LEASE_WAIT_MAX_MS;
    while (Date.now() < deadline) {
      await delay(CANCEL_LEASE_WAIT_STEP_MS);
      const currentLease = await getChatGenerationLeaseState({
        ...chatSource,
        chatId,
        fallbackOnError: false
      }).catch(() => undefined);
      if (currentLease && currentLease.status !== ChatGenerateStatusEnum.generating) {
        workerSettled = true;
        break;
      }
    }
    if (!workerSettled) {
      // 在途 Worker 尚未释租或 Redis 持续不可确认时，严禁绕过租约删断点。
      throw ChatErrEnum.chatIsGenerating;
    }
  }

  /** 热停机后在事务内以 DB 终态汇总本次实际过期的交互卡 ID，剔除停止前已过期的历史卡。 */
  const collectNewlyExpiredIdsAfterStop = async ({
    tx,
    targetAiDataIdOverride
  }: {
    tx: DbSession;
    targetAiDataIdOverride?: string;
  }): Promise<string[]> => {
    const alreadyExpiredIds = preStopSnapshot?.alreadyExpiredIds ?? new Set<string>();
    const targetAiDataId = targetAiDataIdOverride ?? preStopSnapshot?.targetAiDataId;
    const chatItemRepo = injectRepo(ChatItemRepoToken);

    const postStopAiItem = targetAiDataId
      ? await chatItemRepo.findByDataId({
          ...chatSource,
          chatId,
          dataId: targetAiDataId,
          obj: ChatRoleEnum.AI,
          includeDeleted: false,
          fields: ['dataId', 'obj', 'value'],
          tx
        })
      : await chatItemRepo.findLatestActiveInteractiveTail({
          ...chatSource,
          chatId,
          tx
        });

    // 无断点快照时若最新消息 `_id` 早于停止前基线（如预创建占位被软删回滚），绝不把历史轮旧 AI 消息当成本轮。
    if (
      !targetAiDataId &&
      preStopSnapshot?.tailItemId &&
      postStopAiItem &&
      postStopAiItem._id < preStopSnapshot.tailItemId
    ) {
      return [];
    }

    const postStopInspect = inspectAiInteractiveCards(postStopAiItem);
    const newlyExpiredIds = new Set<string>();
    for (const id of postStopInspect.expiredIds) {
      if (!alreadyExpiredIds.has(id)) {
        newlyExpiredIds.add(id);
      }
    }

    // 极端兜底：在途 Worker 未落盘任何消息内容/卡片即异常退出时，回退停止前未消费的活跃热中断（已剔除已消费/已入队答卷）。
    if (
      !postStopInspect.hasValueEntries &&
      preStopSnapshot &&
      preStopSnapshot.unconsumedActiveRunInterruptIds.length > 0
    ) {
      for (const id of preStopSnapshot.unconsumedActiveRunInterruptIds) {
        if (!alreadyExpiredIds.has(id)) {
          newlyExpiredIds.add(id);
        }
      }
    }

    return Array.from(newlyExpiredIds);
  };

  // 必须实际持有有效非空生成租约后才进入断点清理事务，彻底杜绝降级空句柄或并发冲突绕过。
  let cancelLease: Awaited<ReturnType<typeof tryStartChatGenerationLease>>;
  try {
    cancelLease = await tryStartChatGenerationLease({
      ...chatSource,
      chatId,
      streamResumeEnabled: false,
      fallbackOnError: false
    });
  } catch {
    throw ChatErrEnum.chatIsGenerating;
  }
  if (!cancelLease || !cancelLease.getLeaseValue() || cancelLease.leaseLostSignal.aborted) {
    await cancelLease?.releaseIfOwned().catch(() => undefined);
    throw ChatErrEnum.chatIsGenerating;
  }

  let txResult: { deletedCheckpoint: boolean; expiredInterruptIds: string[] };

  try {
    txResult = await runInTransaction(
      async (tx) => {
        if (cancelLease.leaseLostSignal.aborted) {
          throw ChatErrEnum.chatIsGenerating;
        }
        const checkpoint = await chatCheckpointService.findByChat({
          ...chatSource,
          chatId,
          teamId,
          tx
        });

        if (cancelLease.leaseLostSignal.aborted) {
          throw ChatErrEnum.chatIsGenerating;
        }

        if (checkpoint) {
          const checkpointPendingIds = checkpoint.pendingInterrupts.map(
            (entry) => entry.interruptId
          );
          await chatCheckpointService.deleteByChat({
            ...chatSource,
            chatId,
            aiChatItemDataId: checkpoint.aiChatItemDataId,
            tx
          });
          if (checkpointPendingIds.length > 0) {
            await updateChatItemInteractiveCardStatus({
              ...chatSource,
              chatId,
              aiChatItemDataId: checkpoint.aiChatItemDataId,
              interruptIds: checkpointPendingIds,
              fromStatus: 'pending',
              toStatus: 'expired',
              tx
            });
            return { deletedCheckpoint: true, expiredInterruptIds: checkpointPendingIds };
          }
          const sealedIds = await sealLegacyTailInteractiveInTx({
            ...chatSource,
            chatId,
            tx,
            expirePendingCards: true
          });
          const stoppedExpiredIds = triggeredStop
            ? await collectNewlyExpiredIdsAfterStop({
                tx,
                targetAiDataIdOverride: checkpoint.aiChatItemDataId
              })
            : [];
          return {
            deletedCheckpoint: true,
            expiredInterruptIds: Array.from(new Set([...sealedIds, ...stoppedExpiredIds]))
          };
        }

        const sealedIds = await sealLegacyTailInteractiveInTx({
          ...chatSource,
          chatId,
          tx,
          expirePendingCards: true
        });
        const stoppedExpiredIds = triggeredStop
          ? await collectNewlyExpiredIdsAfterStop({ tx })
          : [];
        return {
          deletedCheckpoint: false,
          expiredInterruptIds: Array.from(new Set([...sealedIds, ...stoppedExpiredIds]))
        };
      },
      { repos: [ChatCheckpointRepoToken, ChatItemRepoToken] }
    );
  } finally {
    await cancelLease?.releaseIfOwned().catch(() => undefined);
  }

  return {
    cancelled:
      triggeredStop || txResult.deletedCheckpoint || txResult.expiredInterruptIds.length > 0,
    expiredInterruptIds: txResult.expiredInterruptIds
  };
};
