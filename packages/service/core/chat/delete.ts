import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import { ChatItemResponseRepoToken } from '@fastgpt/dal/db/repos/chatItemResponse/repo';
import { ChatSubagentItemRepoToken } from '@fastgpt/dal/db/repos/chatSubagentItem/repo';
import { ChatCheckpointRepoToken } from '@fastgpt/dal/db/repos/chatCheckpoint/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { retryFn } from '@fastgpt/global/common/system/utils';
import type { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { getS3ChatSource } from '../../common/s3/sources/chat';
import { getS3ToolOutputSpillSource } from '../../common/s3/sources/toolOutputSpill';
import type { ChatSourceParams } from './source';
import { assertChatAccess, type ChatAccessScope } from './auth';
import type { ClientSession } from '../../common/mongo';
import { bridgeClientSessionToDbSession } from '../../common/mongo/sessionRun';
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
  session?: ClientSession
) => {
  if (contentIds.length === 0) return;

  const execute = async (tx: DbSession) => {
    const chatItemRepo = injectRepo(ChatItemRepoToken);

    // 步骤 1：标记目标消息软删除时间；未命中任何可见消息（不存在的 dataId 或重复软删）时幂等返回。
    const modifiedCount = await chatItemRepo.softDeleteByDataIds({
      sourceType,
      sourceId: String(sourceId),
      chatId,
      dataIds: contentIds,
      tx
    });
    if (modifiedCount === 0) return;

    // 步骤 2：清空该会话活跃断点；
    // chat_subagent_items 与 chat_item_responses 保持一致，不维护影子软删时间，由 chatitems.deleteTime 作为唯一事实源。
    await chatCheckpointService.deleteByChat({
      sourceType,
      sourceId,
      chatId,
      tx
    });

    await expireTailOpenInteractiveOnSoftDelete({
      sourceType,
      sourceId,
      chatId,
      tx
    });
  };

  if (session) {
    const bridgedTx = bridgeClientSessionToDbSession(session, 'main');
    if (bridgedTx) {
      await execute(bridgedTx);
      return;
    }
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

type ChatResourceRecord = {
  chatId: string;
  teamId: string;
  tmbId?: string;
  outLinkUid?: string;
};

/** 单次会话硬删事务处理的最大会话数，避免大批次删除触发 MongoDB 60s 事务超时。 */
const CHAT_DELETE_TX_BATCH_SIZE = 100;
/** 事务外海量历史子表清理单批会话数。 */
const CHAT_CHILD_DELETE_BATCH_SIZE = 2000;
/** 事务外海量历史子表清理单命令超时时间（毫秒）。 */
const CHAT_CHILD_DELETE_TIMEOUT_MS = 600_000;

export type DeleteChatBatchItem = {
  chatId: string;
  uId?: string;
};

const getChatResourceUid = (chat: ChatResourceRecord) => {
  const uid = chat.outLinkUid || chat.tmbId;
  return uid ? String(uid) : undefined;
};

/** 统一清理指定来源下的聊天子表记录（`chat_item_responses`、`chat_subagent_items`、`chatitems`）。 */
async function deleteChatChildRecordsBySource({
  sourceType,
  sourceId,
  chatIds,
  timeoutMs,
  tx
}: ChatSourceParams & {
  chatIds?: string[];
  timeoutMs?: number;
  tx?: DbSession;
}) {
  if (chatIds?.length === 0) return;

  const resolvedSourceId = String(sourceId);
  await injectRepo(ChatItemResponseRepoToken).deleteBySource({
    sourceType,
    sourceId: resolvedSourceId,
    chatIds,
    timeoutMs,
    tx
  });
  await injectRepo(ChatSubagentItemRepoToken).deleteBySource({
    sourceType,
    sourceId: resolvedSourceId,
    chatIds,
    timeoutMs,
    tx
  });
  await injectRepo(ChatItemRepoToken).deleteBySource({
    sourceType,
    sourceId: resolvedSourceId,
    chatIds,
    timeoutMs,
    tx
  });
}

/**
 * 按统一 `(sourceType, sourceId)` 批量硬删除一批会话及其 5 张关联表与 S3 Outbox：
 * - `deleteChildrenInTx = true`（默认，交互式单批删除）：每 100 条同事务原子删除全部 5 表并登记 S3 Outbox；
 * - `deleteChildrenInTx = false`（海量过期清理 Cron）：先按 2000 条/批在事务外带重试清理子表，
 *   再每 100 条同事务删除 `chats`、`chat_checkpoints` 并登记 S3 Outbox，防止单事务超限且不提前删 S3。
 */
export async function deleteChatBatchBySource({
  sourceType,
  sourceId,
  chats,
  scope,
  deleteChildrenInTx = true
}: ChatSourceParams & {
  chats: readonly DeleteChatBatchItem[];
  scope?: ChatAccessScope;
  deleteChildrenInTx?: boolean;
}) {
  if (chats.length === 0) return;

  const resolvedSourceId = String(sourceId);
  const chatRepo = injectRepo(ChatRepoToken);

  if (!deleteChildrenInTx) {
    const allChatIds = Array.from(new Set(chats.map((item) => item.chatId)));
    for (let i = 0; i < allChatIds.length; i += CHAT_CHILD_DELETE_BATCH_SIZE) {
      const batchChatIds = allChatIds.slice(i, i + CHAT_CHILD_DELETE_BATCH_SIZE);
      await retryFn(() =>
        deleteChatChildRecordsBySource({
          sourceType,
          sourceId: resolvedSourceId,
          chatIds: batchChatIds,
          timeoutMs: CHAT_CHILD_DELETE_TIMEOUT_MS
        })
      );
    }
  }

  for (let i = 0; i < chats.length; i += CHAT_DELETE_TX_BATCH_SIZE) {
    const batchChats = chats.slice(i, i + CHAT_DELETE_TX_BATCH_SIZE);
    const batchChatIds = Array.from(new Set(batchChats.map((item) => item.chatId)));
    const seenFileKeys = new Set<string>();
    const batchFileItems: Array<{
      sourceType: ChatSourceTypeEnum;
      sourceId: string;
      chatId: string;
      uId: string;
    }> = [];
    for (const item of batchChats) {
      // 历史空串只允许 Mongo 精确删除，不能构造用户级前缀或使整批 Outbox 校验失败。
      if (!item.uId || item.chatId === '') continue;
      const dedupeKey = `${item.chatId}:${item.uId}`;
      if (seenFileKeys.has(dedupeKey)) continue;
      seenFileKeys.add(dedupeKey);
      batchFileItems.push({
        sourceType,
        sourceId: resolvedSourceId,
        chatId: item.chatId,
        uId: item.uId
      });
    }

    // runInTransaction 已内置写冲突/瞬态重试并对 UnknownTransactionCommitResult 熔断，禁止外层再套 retryFn。
    await runInTransaction(
      async (tx) => {
        if (deleteChildrenInTx) {
          await deleteChatChildRecordsBySource({
            sourceType,
            sourceId: resolvedSourceId,
            chatIds: batchChatIds,
            tx
          });
        }
        // 子表不统一存储成员字段，使用已校验的 chatId 集合清理；主表写入仍约束授权范围。
        await chatRepo.deleteBySource({
          sourceType,
          sourceId: resolvedSourceId,
          chatIds: batchChatIds,
          scope,
          tx
        });
        await chatCheckpointService.deleteByChats({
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
    chats: targetChatIds.map((chatId) => {
      const chat = chatById.get(chatId);
      return { chatId, uId: chat ? getChatResourceUid(chat) : undefined };
    }),
    scope
  });
}
