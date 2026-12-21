import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatCheckpointRepoToken } from '@fastgpt/dal/db/repos/chatCheckpoint/repo';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { delay } from '@fastgpt/global/common/system/utils';
import { ChatGenerateStatusEnum, ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import type { UserChatItemType } from '@fastgpt/global/core/chat/type';
import type { WorkflowInterruptAnswerItem } from '@fastgpt/global/core/workflow/checkpoint/type';
import { chatCheckpointService } from '../../workflow/checkpoint/service';
import { getChatGenerationLeaseState, tryStartChatGenerationLease } from '../generationLease';
import { formatInterruptAnswersText } from '../interactiveCard';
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
  answers: readonly WorkflowInterruptAnswerItem[]
): UserChatItemType => ({
  obj: ChatRoleEnum.Human,
  value: [
    {
      text: {
        content: formatInterruptAnswersText(answers)
      }
    }
  ]
});

/**
 * 放弃当前会话全部活跃交互（"放弃交互"逃生通道）：
 * 1. 若会话正处于运行态，先写入主动停止信号并按 runId 清理 DB `activeRun`（秒级阻断新热提交），
 *    再有界等待在途 Worker 释放生成租约；
 * 2. 尝试获取短生成租约与并发冷提交/收尾 Worker 互斥后，同事务物理删除 `chat_checkpoints`，
 *    并将承载 AI 消息上全部 `pending` 卡片置为 `expired`（同步递增 `__v` 防滞后覆写）；
 * 3. 无活跃断点或仅存空外壳时仍幂等清理末尾残余 `pending` 卡片，避免用户被卡死在过期交互状态。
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

  let triggeredStop = false;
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
    await setAgentRuntimeStop({
      ...chatSource,
      chatId
    });
    triggeredStop = true;
    if (leaseState.runId) {
      await injectRepo(ChatCheckpointRepoToken)
        .clearActiveRun({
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
          const expiredInterruptIds = checkpoint.pendingInterrupts.map(
            (entry) => entry.interruptId
          );
          await chatCheckpointService.deleteByChat({
            ...chatSource,
            chatId,
            aiChatItemDataId: checkpoint.aiChatItemDataId,
            tx
          });
          if (expiredInterruptIds.length > 0) {
            await updateChatItemInteractiveCardStatus({
              ...chatSource,
              chatId,
              aiChatItemDataId: checkpoint.aiChatItemDataId,
              interruptIds: expiredInterruptIds,
              fromStatus: 'pending',
              toStatus: 'expired',
              tx
            });
            return { deletedCheckpoint: true, expiredInterruptIds };
          }
          await sealLegacyTailInteractiveInTx({
            ...chatSource,
            chatId,
            tx,
            expirePendingCards: true
          });
          return { deletedCheckpoint: true, expiredInterruptIds: [] };
        }

        await sealLegacyTailInteractiveInTx({
          ...chatSource,
          chatId,
          tx,
          expirePendingCards: true
        });
        return { deletedCheckpoint: false, expiredInterruptIds: [] };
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
