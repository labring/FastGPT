import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { workflowInterruptControlStore } from '@fastgpt/dal/redis/workflow/interruptControl';
import { ChatGenerateStatusEnum, ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import type { UserChatItemType } from '@fastgpt/global/core/chat/type';
import type {
  PendingInterruptEntry,
  WorkflowInterruptAnswerItem
} from '@fastgpt/global/core/workflow/checkpoint/type';
import type { ClientInteractiveCard } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import { chatCheckpointService } from '../../workflow/checkpoint/service';
import { getChatGenerationLeaseState } from '../generationLease';
import { buildClientInteractiveCardFromInterrupt } from '../interactiveCard';
import type { ChatSourceParams } from '../source';
import { setAgentRuntimeStop } from '../stop';
import {
  sealLegacyTailInteractiveInTx,
  updateChatItemInteractiveCardStatus
} from '../utils/prepare';

/**
 * 将结构化中断回答列表格式化为标准 Human 消息体，供入口审核（Entry Guard）与外链启动 Hook 使用。
 * 单条回答保持原语义文本/JSON 序列化，多条回答按行拼接以便审核覆盖所有提交内容。
 */
export const formatInterruptAnswersAsUserContent = (
  answers: readonly WorkflowInterruptAnswerItem[]
): UserChatItemType => {
  const parts = answers
    .map((item) => {
      if (item.payload === undefined || item.payload === null) return '';
      if (typeof item.payload === 'string') return item.payload;
      try {
        return JSON.stringify(item.payload);
      } catch {
        return String(item.payload);
      }
    })
    .filter((part) => part.length > 0);

  return {
    obj: ChatRoleEnum.Human,
    value: [
      {
        text: {
          content: parts.join('\n')
        }
      }
    ]
  };
};

/**
 * 将待处理中断列表按 priority=0 独占规则投影为前端可直接消费的公开交互卡片列表。
 */
export const projectPendingInterruptsToClientCards = (
  pendingInterrupts: readonly PendingInterruptEntry[]
): ClientInteractiveCard[] => {
  if (pendingInterrupts.length === 0) return [];
  const paymentPause = pendingInterrupts.find((entry) => entry.prompt.type === 'paymentPause');
  const visibleEntries = paymentPause ? [paymentPause] : pendingInterrupts;
  return visibleEntries.map((entry) =>
    buildClientInteractiveCardFromInterrupt({
      entry,
      status: 'pending'
    })
  );
};

/**
 * 查询会话当前所有活跃待处理交互卡片（供 `/api/core/chat/init` 与 `/api/core/chat/outLink/init` 注入 `activeInterrupts`）：
 * - 当会话正处于活跃运行态且持有 `runId` 时，优先读取 Redis 运行期热中断控制面中的即时推卡列表；
 * - 否则（或 Redis 不可用/无热卡时）回读 MongoDB `chat_checkpoints` 持久化待处理中断。
 */
export const getActiveChatInterruptCards = async ({
  sourceType,
  sourceId,
  chatId,
  teamId
}: ChatSourceParams & {
  chatId: string;
  teamId?: string;
}): Promise<ClientInteractiveCard[]> => {
  if (!chatId) return [];

  const chatSource = {
    sourceType,
    sourceId: String(sourceId)
  };
  const leaseState = await getChatGenerationLeaseState({
    ...chatSource,
    chatId,
    fallbackOnError: true
  });

  if (leaseState.status === ChatGenerateStatusEnum.generating && leaseState.runId) {
    try {
      const liveEntries = await workflowInterruptControlStore.listActiveInterrupts({
        runId: leaseState.runId
      });
      if (liveEntries.length > 0) {
        return projectPendingInterruptsToClientCards(liveEntries);
      }
    } catch {
      // Redis 不可用时静默回退读取持久化断点
    }
  }

  const checkpoint = await chatCheckpointService.findByChat({
    ...chatSource,
    chatId,
    teamId
  });
  if (!checkpoint || checkpoint.pendingInterrupts.length === 0) {
    return [];
  }
  return projectPendingInterruptsToClientCards(checkpoint.pendingInterrupts);
};

/**
 * 放弃当前会话全部活跃交互（"放弃交互"逃生通道）：
 * 1. 若会话正处于运行态（含热等待窗口），先写入主动停止信号通知 Worker 收敛退出；
 * 2. 同事务物理删除 `chat_checkpoints`，并将承载 AI 消息上全部 `pending` 卡片置为 `expired`；
 * 3. 无活跃断点时仍幂等清理末尾残余 `pending` 卡片，避免用户被卡死在过期交互状态。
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
  const leaseState = await getChatGenerationLeaseState({
    ...chatSource,
    chatId,
    fallbackOnError: true
  });
  if (leaseState.status === ChatGenerateStatusEnum.generating) {
    await setAgentRuntimeStop({
      ...chatSource,
      chatId
    });
    triggeredStop = true;
  }

  let expiredInterruptIds: string[] = [];
  let deletedCheckpoint = false;

  await runInTransaction(
    async (tx) => {
      const checkpoint = await chatCheckpointService.findByChat({
        ...chatSource,
        chatId,
        teamId,
        tx
      });

      if (checkpoint) {
        deletedCheckpoint = true;
        expiredInterruptIds = checkpoint.pendingInterrupts.map((entry) => entry.interruptId);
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
        }
        return;
      }

      await sealLegacyTailInteractiveInTx({
        ...chatSource,
        chatId,
        tx,
        expirePendingCards: true
      });
    },
    { dialect: 'mongo' }
  );

  return {
    cancelled: triggeredStop || deletedCheckpoint || expiredInterruptIds.length > 0,
    expiredInterruptIds
  };
};
