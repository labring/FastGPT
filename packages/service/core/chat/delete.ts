import { isDeepStrictEqual } from 'node:util';
import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import { ChatItemResponseRepoToken } from '@fastgpt/dal/db/repos/chatItemResponse/repo';
import { ChatSubagentItemRepoToken } from '@fastgpt/dal/db/repos/chatSubagentItem/repo';
import { ChatCheckpointRepoToken } from '@fastgpt/dal/db/repos/chatCheckpoint/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import type {
  ChatAccessRecordDTO,
  ChatExpiredCleanupItemDTO
} from '@fastgpt/dal/db/repos/chat/repo.type';
import { getLogger, LogCategories } from '../../common/logger';
import { ChatDeletionBuffer } from '../../common/s3/sources/chat/pages';
import { snapshotChatFiles, type ChatFileScope } from '../../common/s3/sources/chat/deletion';
import { getS3ChatSource } from '../../common/s3/sources/chat';
import { getS3ToolOutputSpillSource } from '../../common/s3/sources/toolOutputSpill';
import type { ChatSourceParams } from './source';
import { assertChatAccess, type ChatAccessScope } from './auth';
import { chatCheckpointService } from '../workflow/checkpoint/service';
import { buildTailInteractiveSealPatches } from './interactiveCard';

/**
 * 软删除回滚截断消息后，定格剩余最后一条可见 AI 消息上的未闭环交互卡片为 expired：
 * - 若末尾残留 status === 'pending' 卡片（对应断点已被清空），置为 'expired' 以解锁前端输入框；
 * - 若末尾残留 query 模式（agentAsk / workflowBuilderPreview）卡片（其紧邻的 Human 回答已被回滚删除），
 *   置为 'expired' 以闭合模型 tool 响应，防止回滚后的新提问被 chats2GPTMessages 误消费为旧 Ask 的回复；
 * - 升级前无 status 的存量旧格式卡片同步归一化落盘。
 */
const expireTailOpenInteractiveOnSoftDelete = async ({
  sourceType,
  sourceId,
  chatId,
  tx
}: ChatSourceParams & { chatId: string; tx: DbSession }) => {
  const chatItemRepo = injectRepo(ChatItemRepoToken);
  const tailItem = await chatItemRepo.findLatestActiveInteractiveTail({
    sourceType,
    sourceId: String(sourceId),
    chatId,
    tx
  });
  if (!tailItem) return;

  const updates = buildTailInteractiveSealPatches({
    tailItem,
    expireOpenCards: true
  });
  if (updates.length > 0) {
    await chatItemRepo.patchValueInteractiveEntries({
      id: tailItem._id,
      updates,
      tx
    });
  }
};

/**
 * 软删除指定消息并同事务直接清理该会话活跃断点：
 * 1. 对目标 dataId 标记 deleteTime；
 * 2. 直接调用 chatCheckpointService.deleteByChat 清空该会话的活跃断点；
 * 3. 将剩余可见尾条 AI 消息上未闭环的交互卡片定格为 expired，保证输入状态与模型历史闭合。
 */
export const softDeleteChatItems = async (
  {
    sourceType,
    sourceId,
    chatId,
    contentIds
  }: ChatSourceParams & { chatId: string; contentIds: string[] },
  tx?: DbSession
) => {
  if (contentIds.length === 0) return;

  const execute = async (activeTx: DbSession) => {
    const chatItemRepo = injectRepo(ChatItemRepoToken);

    // 步骤 1：标记目标消息软删除时间；未命中任何可见消息（不存在的 dataId 或重复软删）时幂等返回。
    const modifiedCount = await chatItemRepo.softDeleteByDataIds({
      sourceType,
      sourceId: String(sourceId),
      chatId,
      dataIds: contentIds,
      tx: activeTx
    });
    if (modifiedCount === 0) return;

    // 步骤 2：清空该会话活跃断点；
    // chat_subagent_items 与 chat_item_responses 保持一致，不维护影子软删时间，由 chatitems.deleteTime 作为唯一事实源。
    await chatCheckpointService.deleteByChat({
      sourceType,
      sourceId,
      chatId,
      tx: activeTx
    });

    await expireTailOpenInteractiveOnSoftDelete({
      sourceType,
      sourceId,
      chatId,
      tx: activeTx
    });
  };

  if (tx) {
    await execute(tx);
    return;
  }

  await runInTransaction(execute, {
    repos: [ChatItemRepoToken, ChatCheckpointRepoToken]
  });
};

export type DeleteChatResourcesBySourceParams = ChatSourceParams & {
  chatIds?: string[];
  /** 用户操作传入授权范围；资源删除任务省略，继续按整个 source 清理。 */
  scope?: ChatAccessScope;
};

/** 单次会话硬删事务处理的最大会话数，避免大批次删除触发 MongoDB 60s 事务超时。 */
const CHAT_DELETE_TX_BATCH_SIZE = 100;

/** 资源级清理可指定没有父记录的历史孤立会话，只在事务内仍无父记录时清理。 */
export type DeleteChatBatchItem = ChatAccessRecordDTO | { chatId: string; _id?: never };

/** 统一清理指定来源下的聊天子表记录（`chat_item_responses`、`chat_subagent_items`、`chatitems`）。 */
async function deleteChatChildRecordsBySource({
  sourceType,
  sourceId,
  chatIds,
  tx
}: ChatSourceParams & {
  chatIds?: string[];
  tx?: DbSession;
}) {
  if (chatIds?.length === 0) return;

  const resolvedSourceId = String(sourceId);
  await injectRepo(ChatItemResponseRepoToken).deleteBySource({
    sourceType,
    sourceId: resolvedSourceId,
    chatIds,
    tx
  });
  await injectRepo(ChatSubagentItemRepoToken).deleteBySource({
    sourceType,
    sourceId: resolvedSourceId,
    chatIds,
    tx
  });
  await injectRepo(ChatItemRepoToken).deleteBySource({
    sourceType,
    sourceId: resolvedSourceId,
    chatIds,
    tx
  });
}

/**
 * 按来源分批硬删除。过期扫描只提供候选，每次事务重试都重新确认身份、版本和归属。
 * 主表、子表、断点与附件 Outbox 共用一个提交结果，避免活跃会话在复核前丢失消息。
 */
export async function deleteChatBatchBySource(
  params: ChatSourceParams &
    (
      | { chats: readonly DeleteChatBatchItem[]; scope?: ChatAccessScope; retention?: never }
      | {
          chats: readonly ChatExpiredCleanupItemDTO[];
          retention: { teamId: string; before: Date };
          scope?: never;
        }
    )
) {
  if (!params.chats.length) return;
  const { sourceType, sourceId } = params;
  const resolvedSourceId = String(sourceId);
  const chatRepo = injectRepo(ChatRepoToken);
  for (let i = 0; i < params.chats.length; i += CHAT_DELETE_TX_BATCH_SIZE) {
    const end = i + CHAT_DELETE_TX_BATCH_SIZE;
    const candidates = params.retention ? params.chats.slice(i, end) : undefined;
    const batch = candidates ?? params.chats.slice(i, end);
    const fileScopes = new Map<string, ChatFileScope>();
    for (const chat of batch) {
      const { chatId } = chat;
      const uId = chat._id && (chat.outLinkUid || chat.tmbId);
      // 旧空键只在 Mongo 中精确匹配，不能扩大到用户目录。
      if (!uId || !chatId) continue;
      fileScopes.set(JSON.stringify([chatId, uId]), {
        sourceType,
        sourceId: resolvedSourceId,
        chatId,
        uId
      });
    }
    const buffer = new ChatDeletionBuffer();
    try {
      const snapshots = await snapshotChatFiles([...fileScopes.values()], buffer);
      await runInTransaction(
        async (tx) => {
          let batchChats;
          if (params.retention && candidates) {
            batchChats = await chatRepo.confirmExpiredForCleanup({
              sourceType,
              sourceId: resolvedSourceId,
              ...params.retention,
              candidates,
              tx
            });
          } else {
            // 手动删除也必须在每次事务尝试中复核，不能用旧附件清单删除已更新或同 ID 重建的会话。
            const rows = await chatRepo.listAccessRecordsBySource({
              sourceType,
              sourceId: resolvedSourceId,
              chatIds: batch.map((item) => item.chatId),
              tx
            });
            const current = new Map<string, ChatAccessRecordDTO | null>();
            for (const row of rows) current.set(row.chatId, current.has(row.chatId) ? null : row);
            batchChats = batch.filter((item) =>
              isDeepStrictEqual(current.get(item.chatId), item._id ? item : undefined)
            );
          }
          if (batchChats.length < batch.length) {
            getLogger(LogCategories.MODULE.CHAT.HISTORY).warn(
              'Skipped changed or ambiguous chats',
              {
                teamId: params.retention?.teamId ?? params.scope?.teamId,
                sourceType,
                sourceId: resolvedSourceId,
                skipped: batch.length - batchChats.length
              }
            );
          }
          if (!batchChats.length) return;
          const confirmed = new Set(batchChats.map((item) => item.chatId));
          const batchChatIds = [...confirmed];
          // 事务内已复核物理身份、版本和附件归属，跳过列举期间恢复活跃的会话。
          const batchFileItems = snapshots.filter((item) => confirmed.has(item.chatId));
          await deleteChatChildRecordsBySource({
            sourceType,
            sourceId: resolvedSourceId,
            chatIds: batchChatIds,
            tx
          });
          const deleted = await chatRepo.deleteBySource({
            sourceType,
            sourceId: resolvedSourceId,
            chatIds: batchChatIds,
            scope: params.retention ? { teamId: params.retention.teamId } : params.scope,
            tx
          });
          if (params.retention && deleted !== batchChatIds.length)
            throw new Error('Expired chat deletion no longer matches the confirmed batch');
          await chatCheckpointService.deleteByChats({
            sourceType,
            sourceId: resolvedSourceId,
            chatIds: batchChatIds,
            tx
          });
          if (batchFileItems.length > 0) {
            await getS3ChatSource().scheduleChatFilesDeletionByPrefixes({
              items: batchFileItems,
              buffer,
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
    } finally {
      await buffer.close();
    }
  }
}

/** 在单事务内将历史主表与全部子表原子改绑至新 `chatId`，并清理旧会话的工作流断点。 */
export async function rebindChatId({
  sourceType,
  sourceId,
  oldChatId,
  newChatId
}: ChatSourceParams & {
  oldChatId: string;
  newChatId: string;
}) {
  if (!oldChatId || !newChatId || oldChatId === newChatId) return;

  const resolvedSourceId = String(sourceId);
  await runInTransaction(
    async (tx) => {
      await injectRepo(ChatRepoToken).reassignChatId({
        sourceType,
        sourceId: resolvedSourceId,
        fromChatId: oldChatId,
        toChatId: newChatId,
        tx
      });
      await injectRepo(ChatItemRepoToken).reassignChatId({
        sourceType,
        sourceId: resolvedSourceId,
        fromChatId: oldChatId,
        toChatId: newChatId,
        tx
      });
      await injectRepo(ChatItemResponseRepoToken).rebindChatId({
        sourceType,
        sourceId: resolvedSourceId,
        oldChatId,
        newChatId,
        tx
      });
      await injectRepo(ChatSubagentItemRepoToken).rebindChatId({
        sourceType,
        sourceId: resolvedSourceId,
        oldChatId,
        newChatId,
        tx
      });
      await chatCheckpointService.deleteByChat({
        sourceType,
        sourceId: resolvedSourceId,
        chatId: oldChatId,
        tx
      });
    },
    {
      repos: [
        ChatRepoToken,
        ChatItemRepoToken,
        ChatItemResponseRepoToken,
        ChatSubagentItemRepoToken,
        ChatCheckpointRepoToken
      ]
    }
  );
}

/**
 * 按统一 chat source 硬删除标准 chat 资源。
 *
 * 覆盖 `chats`、`chatitems`、`chat_item_responses`、`chat_subagent_items`、`chat_checkpoints`
 * 与 chat S3 文件。用户级 App Sandbox 不跟单个 Chat 生命周期绑定；App logs、usage、inputGuide 也不属于本函数。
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

  if (!chatIds?.length && !scope) {
    // 整源清理（如删 App / Skill）可能含海量历史子表记录：直接跳过主表查询，先删子表避免单事务超限，
    // 再在删除主表会话的同一事务内登记整源 prefixKey（0s）并在提交后立即冲刷。
    await deleteChatChildRecordsBySource({ sourceType, sourceId: resolvedSourceId });
    await runInTransaction(
      async (tx) => {
        await chatRepo.deleteBySource({ sourceType, sourceId: resolvedSourceId, tx });
        await chatCheckpointService.deleteBySource({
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

  const rawChatList = await chatRepo.listAccessRecordsBySource({
    sourceType,
    sourceId: resolvedSourceId,
    chatIds
  });
  // 写入前校验整批归属，混入他人会话时整批拒绝。
  if (scope) {
    for (const chat of rawChatList) assertChatAccess({ chat, scope });
  }
  // 成员或使用者级授权必须先确认父会话归属；资源级授权仍可清理指定 ID 的历史孤立记录。
  const isMemberOrOutLinkScope = scope?.tmbId !== undefined || scope?.outLinkUid !== undefined;
  if (isMemberOrOutLinkScope && !rawChatList.length) return;

  const chatById = new Map(rawChatList.map((chat) => [chat.chatId, chat]));
  const targetChatIds =
    !isMemberOrOutLinkScope && chatIds?.length
      ? Array.from(new Set(chatIds))
      : Array.from(chatById.keys());

  if (targetChatIds.length === 0) {
    // 资源级授权下未指定 chatIds 且未命中父会话，但可能存在孤立子表记录，保持单事务按整源兜底清理。
    await runInTransaction(
      async (tx) => {
        await deleteChatChildRecordsBySource({ sourceType, sourceId: resolvedSourceId, tx });
        await chatRepo.deleteBySource({
          sourceType,
          sourceId: resolvedSourceId,
          scope,
          tx
        });
        await chatCheckpointService.deleteBySource({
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

  await deleteChatBatchBySource({
    sourceType,
    sourceId: resolvedSourceId,
    chats: targetChatIds.map((chatId) => chatById.get(chatId) ?? { chatId }),
    scope
  });
}
