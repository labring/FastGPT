import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import { ChatItemResponseRepoToken } from '@fastgpt/dal/db/repos/chatItemResponse/repo';
import { WorkflowCheckpointRepoToken } from '@fastgpt/dal/db/repos/workflowCheckpoint/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import { getS3ChatSource } from '../../common/s3/sources/chat';
import { getS3ToolOutputSpillSource } from '../../common/s3/sources/toolOutputSpill';
import type { ChatSourceParams } from './source';
import { assertChatAccess, type ChatAccessScope } from './auth';
import type { ClientSession } from '../../common/mongo';
import { bridgeClientSessionToDbSession } from '../../common/mongo/sessionRun';
import { workflowCheckpointService } from '../workflow/checkpoint/service';
import { updateChatItemInteractiveCardStatus } from './utils/prepare';

/**
 * 软删除指定消息并同事务严格按 3 步联动工作流断点：
 * 1. 对目标 dataId 标记 deleteTime；
 * 2. 先删除以被删 AI 消息为宿主的断点（避免步骤 3 重开旧 consumed 断点撞单活唯一约束）；
 * 3. 若被删轮次曾回答过 query 模式 consumed 断点、且原提问仍可见且无更晚未删 AI，将其重开为 active。
 */
export const softDeleteChatItems = async (
  {
    sourceType,
    sourceId,
    chatId,
    contentIds
  }: ChatSourceParams & { chatId: string; contentIds: string[] },
  session?: ClientSession
) => {
  if (contentIds.length === 0) return;

  const execute = async (tx: DbSession) => {
    const chatItemRepo = injectRepo(ChatItemRepoToken);

    // 步骤 1：标记目标消息软删除时间
    await chatItemRepo.softDeleteByDataIds({
      sourceType,
      sourceId,
      chatId,
      dataIds: contentIds,
      tx
    });

    // 步骤 2：先清理被删 AI 承载的断点，防止与步骤 3 重开的旧断点冲突于 fg_wf_ckpt_one_active_u
    await workflowCheckpointService.deleteByAiChatItemDataIds({
      sourceType,
      sourceId,
      chatId,
      aiChatItemDataIds: contentIds,
      tx
    });

    // 步骤 3：仅在原提问仍未软删且其后已无更晚可见 AI 时，重开被删回复对应的 query consumed 断点并恢复原卡 pending 状态
    const reopenedCheckpoint = await workflowCheckpointService.reopenConsumedOnSoftDelete({
      sourceType,
      sourceId,
      chatId,
      deletedDataIds: contentIds,
      tx,
      canReopen: async (candidate) => {
        const originalAi = await chatItemRepo.findActiveRefByDataId({
          sourceType,
          sourceId,
          chatId,
          dataId: candidate.aiChatItemDataId,
          obj: ChatRoleEnum.AI,
          tx
        });
        if (!originalAi) return false;

        const newerVisibleAi = await chatItemRepo.existsInIdDirection({
          sourceType,
          sourceId,
          chatId,
          includeDeleted: false,
          obj: ChatRoleEnum.AI,
          direction: 'after',
          anchorId: originalAi._id,
          tx
        });

        return !newerVisibleAi;
      }
    });

    const reopenedHeadId = reopenedCheckpoint?.pendingInterrupts[0]?.interruptId;
    if (reopenedCheckpoint && reopenedHeadId) {
      await updateChatItemInteractiveCardStatus({
        sourceType,
        sourceId,
        chatId,
        aiChatItemDataId: reopenedCheckpoint.aiChatItemDataId,
        interruptIds: [reopenedHeadId],
        fromStatus: 'submitted',
        toStatus: 'pending',
        pendingInterruptCount: reopenedCheckpoint.pendingInterrupts.length,
        tx
      });
    }
  };

  if (session) {
    const bridgedTx = bridgeClientSessionToDbSession(session, 'main');
    if (bridgedTx) {
      await execute(bridgedTx);
      return;
    }
  }

  await runInTransaction(execute, {
    repos: [ChatItemRepoToken, WorkflowCheckpointRepoToken]
  });
};

export type DeleteChatResourcesBySourceParams = ChatSourceParams & {
  chatIds?: string[];
  /** 用户操作传入授权范围；资源删除任务省略，继续按整个 source 清理。 */
  scope?: ChatAccessScope;
};

type ChatResourceRecord = {
  chatId: string;
  teamId: string;
  tmbId?: string;
  outLinkUid?: string;
};

/** 单次会话硬删事务处理的最大会话数，避免大批次删除触发 MongoDB 60s 事务超时。 */
const CHAT_DELETE_TX_BATCH_SIZE = 100;

const getChatResourceUid = (chat: ChatResourceRecord) => {
  const uid = chat.outLinkUid || chat.tmbId;
  return uid ? String(uid) : undefined;
};

/**
 * 按统一 chat source 硬删除标准 chat 资源。
 *
 * 只处理 `chats`、`chatitems`、`chat_item_responses` 和 chat S3 文件。用户级 App
 * Sandbox 不跟单个 Chat 生命周期绑定；App logs、usage、inputGuide 也不属于本函数。
 */
export async function deleteChatResourcesBySource({
  sourceType,
  sourceId,
  chatIds,
  scope
}: DeleteChatResourcesBySourceParams) {
  if (chatIds && chatIds.length === 0) {
    // 显式传空数组表示没有目标 chat，不能退化为整 source 删除。
    return;
  }

  const chatRepo = injectRepo(ChatRepoToken);
  const resolvedSourceId = String(sourceId);
  const chatItemRepo = injectRepo(ChatItemRepoToken);
  const chatItemResponseRepo = injectRepo(ChatItemResponseRepoToken);

  if (!chatIds?.length && !scope) {
    // 整源清理（如删 App / Skill）可能含海量历史子表记录：先删子表避免单事务超限，
    // 再在删除主表会话的同一事务内登记整源 prefixKey（0s）并在提交后立即冲刷。
    await chatItemResponseRepo.deleteBySource({ sourceType, sourceId: resolvedSourceId });
    await chatItemRepo.deleteBySource({ sourceType, sourceId: resolvedSourceId });
    await runInTransaction(
      async (tx) => {
        await chatRepo.deleteBySource({ sourceType, sourceId: resolvedSourceId, tx });
        await workflowCheckpointService.deleteBySource({
          sourceType,
          sourceId: resolvedSourceId,
          tx
        });
        await getS3ChatSource().scheduleChatFilesDeletionByPrefix({
          sourceType,
          sourceId: resolvedSourceId,
          tx
        });
        await getS3ToolOutputSpillSource().scheduleDeletionByPrefix({
          sourceType,
          sourceId: resolvedSourceId,
          tx
        });
      },
      { dialect: 'mongo' }
    );
    return;
  }

  const rawChatList: ChatResourceRecord[] = await chatRepo.listAccessRecordsBySource({
    sourceType,
    sourceId: resolvedSourceId,
    chatIds
  });
  // 写入前校验整批归属，混入他人会话时整批拒绝。
  if (scope) {
    for (const chat of rawChatList) assertChatAccess({ chat, scope });
  }
  // 成员或使用者级授权必须先确认父会话归属；资源级授权仍可清理指定 ID 的历史孤立记录。
  if (scope?.tmbId !== undefined || scope?.outLinkUid !== undefined) {
    if (!rawChatList.length) return;
  }
  const chatList = (() => {
    if (!chatIds?.length) return rawChatList;

    const chatMap = new Map(rawChatList.map((chat) => [chat.chatId, chat]));
    const seenChatIds = new Set<string>();

    return chatIds.flatMap((chatId) => {
      if (seenChatIds.has(chatId)) return [];
      seenChatIds.add(chatId);

      const chat = chatMap.get(chatId);
      return chat ? [chat] : [];
    });
  })();

  const chatById = new Map(chatList.map((chat) => [chat.chatId, chat]));
  const isMemberOrOutLinkScope = scope?.tmbId !== undefined || scope?.outLinkUid !== undefined;
  const targetChatIds =
    !isMemberOrOutLinkScope && chatIds?.length
      ? Array.from(new Set(chatIds))
      : chatList.map((chat) => chat.chatId);

  if (targetChatIds.length === 0) {
    // 资源级授权下未命中父会话但可能存在孤立子表记录，保持单事务按原条件兜底清理。
    await runInTransaction(
      async (tx) => {
        await chatItemResponseRepo.deleteBySource({
          sourceType,
          sourceId: resolvedSourceId,
          chatIds,
          tx
        });
        await chatItemRepo.deleteBySource({ sourceType, sourceId: resolvedSourceId, chatIds, tx });
        await chatRepo.deleteBySource({
          sourceType,
          sourceId: resolvedSourceId,
          chatIds,
          scope,
          tx
        });
        if (chatIds?.length) {
          await workflowCheckpointService.deleteByChats({
            sourceType,
            sourceId: resolvedSourceId,
            chatIds,
            tx
          });
          await getS3ToolOutputSpillSource().scheduleDeletionForChats({
            sourceType,
            sourceId: resolvedSourceId,
            chatIds,
            tx
          });
        } else {
          await workflowCheckpointService.deleteBySource({
            sourceType,
            sourceId: resolvedSourceId,
            tx
          });
          await getS3ToolOutputSpillSource().scheduleDeletionByPrefix({
            sourceType,
            sourceId: resolvedSourceId,
            tx
          });
        }
      },
      { dialect: 'mongo' }
    );
    return;
  }

  for (let i = 0; i < targetChatIds.length; i += CHAT_DELETE_TX_BATCH_SIZE) {
    const batchChatIds = targetChatIds.slice(i, i + CHAT_DELETE_TX_BATCH_SIZE);
    const batchFileItems = batchChatIds.flatMap((chatId) => {
      const chat = chatById.get(chatId);
      const uId = chat ? getChatResourceUid(chat) : undefined;
      return uId ? [{ sourceType, sourceId: resolvedSourceId, chatId, uId }] : [];
    });

    await runInTransaction(
      async (tx) => {
        await chatItemResponseRepo.deleteBySource({
          sourceType,
          sourceId: resolvedSourceId,
          chatIds: batchChatIds,
          tx
        });
        await chatItemRepo.deleteBySource({
          sourceType,
          sourceId: resolvedSourceId,
          chatIds: batchChatIds,
          tx
        });
        // 子表不统一存储成员字段，使用已校验的 chatId 集合清理；主表写入仍约束授权范围。
        await chatRepo.deleteBySource({
          sourceType,
          sourceId: resolvedSourceId,
          chatIds: batchChatIds,
          scope,
          tx
        });
        await workflowCheckpointService.deleteByChats({
          sourceType,
          sourceId: resolvedSourceId,
          chatIds: batchChatIds,
          tx
        });

        if (batchFileItems.length > 0) {
          await getS3ChatSource().scheduleChatFilesDeletionByPrefixes({
            items: batchFileItems,
            tx
          });
        }
        // 单会话快照清理通过 s3_ttls 覆盖索引分页按确切对象 key 登记 Outbox，
        // 既不加载 chatitems.value，也避免复用 chatId（如微信入口）重建后被延迟前缀删除误伤。
        await getS3ToolOutputSpillSource().scheduleDeletionForChats({
          sourceType,
          sourceId: resolvedSourceId,
          chatIds: batchChatIds,
          tx
        });
      },
      { dialect: 'mongo' }
    );
  }
}
