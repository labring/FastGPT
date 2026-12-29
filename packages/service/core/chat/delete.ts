import { isDbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { ChatGenerateStatusEnum } from '@fastgpt/global/core/chat/constants';
import { ChatIdSchema } from '@fastgpt/global/core/chat/schema';
import { getChatGenerationStatuses } from './generationLease';
import { injectRepo } from '@fastgpt/dal/db/container';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import { ChatItemResponseRepoToken } from '@fastgpt/dal/db/repos/chatItemResponse/repo';
import { ChatSubagentItemRepoToken } from '@fastgpt/dal/db/repos/chatSubagentItem/repo';
import { ChatCheckpointRepoToken } from '@fastgpt/dal/db/repos/chatCheckpoint/repo';
import { ChatStepMemoRepoToken } from '@fastgpt/dal/db/repos/chatStepMemo/repo';
import { getDbRuntime } from '@fastgpt/dal/db/runtime';
import { resolveTransactionDialect, runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession, DialectAwareRepoToken } from '@fastgpt/dal/db/types';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import type {
  ChatAccessRecordDTO,
  ChatCleanupBatch,
  ChatExpiredCleanupItemDTO
} from '@fastgpt/dal/db/repos/chat/repo.type';
import type { ChatItemResponseRepository } from '@fastgpt/dal/db/repos/chatItemResponse/repo.type';
import { getLogger, LogCategories } from '../../common/logger';
import { getS3ChatSource } from '../../common/s3/sources/chat';
import { getS3ChatResponseOffloadSource } from '../../common/s3/sources/chatResponseOffload';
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
export type DeleteChatBatchItem = {
  chatId: string;
  uId?: string;
};

const getChatResourceUid = (chat: Pick<ChatAccessRecordDTO, 'outLinkUid' | 'tmbId'>) => {
  const uid = chat.outLinkUid || chat.tmbId;
  return uid ? String(uid) : undefined;
};

/** 消息、响应、子代理和步骤备忘表共用单批预算；会话和断点按最多 100 个会话收尾。 */
const DELETE_PAGE_SIZE = 2000;
const cleanupRepos = [
  ChatRepoToken,
  ChatItemResponseRepoToken,
  ChatSubagentItemRepoToken,
  ChatItemRepoToken,
  ChatCheckpointRepoToken,
  S3TtlRepoToken
];
/** 整源聊天清理收尾事务的权威依赖列表，供上游删除任务在执行外围清理前预检方言兼容性。 */
export const CHAT_WHOLE_SOURCE_CLEANUP_TX_REPOS = cleanupRepos;
type ChildPage = { table: number; afterKey?: string };

/** 统一按当前生效方言判定是否将 `chat_step_memos` 纳入分页清理（事务声明与实际注入共用同一结果）。 */
const supportsStepMemoCleanup = (tx?: DbSession): boolean =>
  ChatStepMemoRepoToken.supportsDialect(tx?.dialect ?? getDbRuntime().dialect);

const resolveChatPageCleanupTxRepos = (): readonly DialectAwareRepoToken[] =>
  supportsStepMemoCleanup() ? [...cleanupRepos, ChatStepMemoRepoToken] : cleanupRepos;

/** 从上次填满预算的表开始，绕回检查所有子表后才允许释放会话 ID，覆盖在途工作流的迟到写入。 */
async function deleteChildPage(
  source: ChatSourceParams,
  { chatIds, tx, page }: { chatIds?: string[]; tx?: DbSession; page?: ChildPage } = {}
): Promise<ChildPage | undefined> {
  const repos: Array<{
    deleteBySource: ChatItemResponseRepository['deleteBySource'];
    deleteBySourceWithOffloadKeys?: ChatItemResponseRepository['deleteBySourceWithOffloadKeys'];
  }> = [
    injectRepo(ChatItemResponseRepoToken),
    injectRepo(ChatSubagentItemRepoToken),
    injectRepo(ChatItemRepoToken),
    ...(supportsStepMemoCleanup(tx) ? [injectRepo(ChatStepMemoRepoToken)] : [])
  ];
  let remaining = DELETE_PAGE_SIZE;
  for (let offset = 0; offset < repos.length; offset++) {
    const table = ((page?.table ?? 0) + offset) % repos.length;
    const repo = repos[table];
    let deleted: number;
    // 运行时能力探测：支持带外置键返回的仓储在活跃事务内精准回收 0s Outbox，兼容未适配的 OceanBase 仓储。
    if (tx && typeof repo.deleteBySourceWithOffloadKeys === 'function') {
      const res = await repo.deleteBySourceWithOffloadKeys({
        ...source,
        chatIds,
        limit: remaining,
        tx
      });
      deleted = res.deletedCount;
      if (res.keys.length > 0) {
        await getS3ChatResponseOffloadSource().scheduleDeletionByKeys({
          keys: res.keys,
          tx
        });
      }
    } else {
      deleted = await repo.deleteBySource({ ...source, chatIds, limit: remaining, tx });
    }
    remaining -= deleted;
    if (!remaining || (!tx && deleted > 0)) {
      return { table, afterKey: page?.afterKey };
    }
  }
  if (chatIds) {
    const spills = getS3ToolOutputSpillSource();
    const { keys, nextAfterKey } = await spills.listDeletionKeysForChats({
      ...source,
      chatIds,
      afterKey: page?.afterKey,
      tx
    });
    // 快照键按哈希排序，生成结束前新增的键可能排在游标之前。首批若装不下，
    // 仅提交清理标记，等续删确认生成结束后再从头登记，避免漏键或重复登记首页。
    if (!page && nextAfterKey) return { table: 0 };
    if (keys.length) await spills.scheduleDeletionByKeys({ keys, tx });
    if (nextAfterKey) return { table: 0, afterKey: nextAfterKey };
  }
}

/** 只有最后一页才释放 chatId。普通会话的主子表、断点、文件登记仍一次提交。 */
async function deleteChatPage(
  source: ChatSourceParams,
  {
    chats,
    tx,
    scope,
    page
  }: {
    chats: readonly DeleteChatBatchItem[];
    tx: DbSession;
    scope?: ChatAccessScope;
    page?: ChildPage;
  }
) {
  const chatIds = [...new Set(chats.map((chat) => chat.chatId))];
  const next = await deleteChildPage(source, { chatIds, tx, page });
  if (next) return next;

  const deleted = await injectRepo(ChatRepoToken).deleteBySource({ ...source, chatIds, scope, tx });
  if ((scope || page) && deleted !== chatIds.length) {
    throw new Error('Chat deletion no longer matches the confirmed batch');
  }
  await chatCheckpointService.deleteByChats({ ...source, chatIds, tx });

  // 历史空键只精确匹配 Mongo 记录，不能扩大到用户级文件前缀。
  const seen = new Set<string>();
  const items = chats.flatMap(({ chatId, uId }) => {
    if (!uId || !chatId) return [];
    const key = JSON.stringify([chatId, uId]);
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ ...source, chatId, uId }];
  });
  if (items.length) await getS3ChatSource().scheduleChatFilesDeletionByPrefixes({ items, tx });
}

/** 永远按首次提交的清理 ID 重读，已完成或已被整源删除的批次不得再按旧 chatId 继续。 */
async function finishCleanupBatch(
  batch: ChatCleanupBatch,
  { page = { table: 0 }, assertValid }: { page?: ChildPage; assertValid?: () => void }
) {
  const source = { sourceType: batch.sourceType, sourceId: batch.sourceId };
  // 首批已提交，新的生成请求无法再绑定这批会话。事务外一次检查先前在途的工作流，
  // 待租约释放后由补偿继续。每次真正删除仍在事务内按 cleanupId 重读，不能依赖此处的旧快照。
  const rows = await injectRepo(ChatRepoToken).listCleanupBatch(batch);
  if (!rows.length) return;
  const chatIds = rows
    .map((row) => row.chatId)
    .filter((id) => id && ChatIdSchema.safeParse(id).success);
  if (chatIds.length) {
    const statuses = await getChatGenerationStatuses({
      ...source,
      chatIds,
      fallbackOnError: false
    });
    if ([...statuses.values()].includes(ChatGenerateStatusEnum.generating)) return;
  }

  let next: ChildPage | undefined = page;
  while (next) {
    assertValid?.();
    const current: ChildPage = next;
    next = await runInTransaction(
      async (tx) => {
        const rows = await injectRepo(ChatRepoToken).listCleanupBatch({ ...batch, tx });
        if (!rows.length) return;
        return deleteChatPage(source, { chats: rows.map(toDeleteItem), tx, page: current });
      },
      { repos: resolveChatPageCleanupTxRepos() }
    );
  }
}

function toDeleteItem(chat: ChatAccessRecordDTO | ChatExpiredCleanupItemDTO) {
  return { chatId: chat.chatId, uId: getChatResourceUid(chat) };
}

/** 仅兜底进程中断的跨事务清理。正常请求直接处理完，不依赖下一次过期扫描或套餐配置。 */
export async function recoverChatCleanups(assertValid: () => void) {
  for await (const batch of injectRepo(ChatRepoToken).iteratePendingCleanups(10 * 60 * 1000)) {
    assertValid();
    try {
      await finishCleanupBatch(batch, { assertValid });
    } catch (error) {
      if (isDbTransactionOutcomeUnknownError(error)) throw error;
      assertValid();
      getLogger(LogCategories.MODULE.CHAT.HISTORY).error('Chat cleanup recovery failed', {
        ...batch,
        error
      });
    }
  }
}

/** 批量鉴权与首批事务之间，其他请求可能已开始清理。不能重新标记或提前释放这些会话。 */
async function confirmSelectedChats(
  source: ChatSourceParams,
  {
    chats,
    scope,
    tx
  }: { chats: readonly DeleteChatBatchItem[]; scope?: ChatAccessScope; tx: DbSession }
) {
  const rows = await injectRepo(ChatRepoToken).listAccessRecordsBySource({
    ...source,
    chatIds: chats.map((item) => item.chatId),
    tx
  });
  const claimed = new Set(rows.filter((row) => row.cleanupId).map((row) => row.chatId));
  if (!scope) return chats.filter((item) => !claimed.has(item.chatId));
  for (const chat of rows) assertChatAccess({ chat, scope });
  return rows.filter((row) => !claimed.has(row.chatId)).map(toDeleteItem);
}

/** 过期扫描只提供候选。首次事务每次重试都重新确认身份、版本和归属。 */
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
  const source = { sourceType, sourceId: String(sourceId) };
  const chatRepo = injectRepo(ChatRepoToken);
  for (let i = 0; i < params.chats.length; i += CHAT_DELETE_TX_BATCH_SIZE) {
    const slice = params.chats.slice(i, i + CHAT_DELETE_TX_BATCH_SIZE);
    const pending = await runInTransaction(
      async (tx) => {
        const batchChats: readonly DeleteChatBatchItem[] = params.retention
          ? (
              await chatRepo.confirmExpiredForCleanup({
                sourceType,
                sourceId: source.sourceId,
                ...params.retention,
                candidates: params.chats.slice(i, i + CHAT_DELETE_TX_BATCH_SIZE),
                tx
              })
            ).map(toDeleteItem)
          : await confirmSelectedChats(source, { chats: slice, scope: params.scope, tx });
        if (params.retention && batchChats.length < slice.length) {
          getLogger(LogCategories.MODULE.CHAT.HISTORY).warn(
            'Skipped changed or ambiguous expired chats',
            {
              teamId: params.retention.teamId,
              sourceType,
              sourceId: source.sourceId,
              skipped: slice.length - batchChats.length
            }
          );
        }
        if (!batchChats.length) return;
        const scope = params.retention ? { teamId: params.retention.teamId } : params.scope;
        const next = await deleteChatPage(source, { chats: batchChats, tx, scope });
        if (!next) return;

        // 第一页和标记原子提交。并发续聊更新父行会触发事务重试，避免活跃会话被部分删除。
        const batch = { ...source, cleanupId: createEntityId() };
        const chatIds = [...new Set(batchChats.map((chat) => chat.chatId))];
        const matched = await chatRepo.markCleanupBatch({ ...batch, chatIds, scope, tx });
        if (matched !== chatIds.length) throw new Error('Chat cleanup ownership changed');
        return { batch, next };
      },
      { repos: resolveChatPageCleanupTxRepos() }
    );
    if (pending) await finishCleanupBatch(pending.batch, { page: pending.next });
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
      const chat = await injectRepo(ChatRepoToken).findPublishSourceGuardBySourceChatId({
        sourceType,
        sourceId: resolvedSourceId,
        chatId: oldChatId,
        tx
      });
      if (chat?.cleanupId) throw ChatErrEnum.chatIsGenerating;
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

/** 整源删除的父资源已标删。先在事务外逐页清消息，断点和会话分批提交，最后登记整源前缀。 */
async function deleteWholeSource(source: ChatSourceParams) {
  // 在事务外分批删除聊天子表前先核验收尾事务的方言兼容性，防止混合模式下删空子表却无法同库登记 S3 清理。
  resolveTransactionDialect(cleanupRepos);
  let page = await deleteChildPage(source);
  while (page) page = await deleteChildPage(source, { page });

  const params = { ...source, limit: DELETE_PAGE_SIZE };
  let more: boolean;
  do {
    more = await runInTransaction(
      async (tx) => {
        const checkpoints = await chatCheckpointService.deleteBySource({ ...params, tx });
        const remaining = DELETE_PAGE_SIZE - checkpoints;
        if (!remaining) return true;
        const deleted = await injectRepo(ChatRepoToken).deleteBySource({
          ...source,
          limit: remaining,
          tx
        });
        if (deleted === remaining) return true;
        await getS3ChatSource().scheduleChatFilesDeletionByPrefix({ ...source, tx });
        await getS3ToolOutputSpillSource().scheduleDeletionByPrefix({ ...source, tx });
        await getS3ChatResponseOffloadSource().scheduleDeletionByPrefix({ ...source, tx });
        return false;
      },
      { repos: cleanupRepos }
    );
  } while (more);
}

/** 仅资源级授权可走孤儿兜底。每页复查有无新父会话，不能把孤儿删除扩大到新会话。 */
async function deleteOrphans(source: ChatSourceParams, chatIds?: string[]) {
  type OrphanPage = { page: ChildPage; chatIds?: string[] };
  let next: OrphanPage | undefined = { page: { table: 0 }, chatIds };
  while (next) {
    const current: OrphanPage = next;
    next = await runInTransaction(
      async (tx): Promise<OrphanPage | undefined> => {
        const parents = await injectRepo(ChatRepoToken).listAccessRecordsBySource({
          ...source,
          chatIds: current.chatIds,
          tx
        });
        // 只排除已重建的会话。提交后不再把它加入后续批次，即使新会话又被删掉。
        const live = new Set(parents.map((row) => row.chatId));
        const remaining = current.chatIds?.filter((id) => !live.has(id));
        if (remaining ? !remaining.length : live.size > 0) return;
        const page = await deleteChildPage(source, { chatIds: remaining, tx, page: current.page });
        if (page) return { page, chatIds: remaining };
        if (remaining) {
          await chatCheckpointService.deleteByChats({ ...source, chatIds: remaining, tx });
        } else {
          const deleted = await chatCheckpointService.deleteBySource({
            ...source,
            limit: DELETE_PAGE_SIZE,
            tx
          });
          if (deleted === DELETE_PAGE_SIZE) return current;
          await getS3ToolOutputSpillSource().scheduleDeletionByPrefix({ ...source, tx });
        }
      },
      { repos: resolveChatPageCleanupTxRepos() }
    );
  }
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

  const source = { sourceType, sourceId: resolvedSourceId };
  if (!chatIds && !scope) return deleteWholeSource(source);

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

  if (!chatIds && !rawChatList.length) return deleteOrphans(source);

  const chatById = new Map(rawChatList.map((chat) => [chat.chatId, chat]));
  if (!isMemberOrOutLinkScope && chatIds) {
    const missing = [...new Set(chatIds)].filter((id) => !chatById.has(id));
    for (let i = 0; i < missing.length; i += CHAT_DELETE_TX_BATCH_SIZE) {
      await deleteOrphans(source, missing.slice(i, i + CHAT_DELETE_TX_BATCH_SIZE));
    }
  }
  await deleteChatBatchBySource({
    ...source,
    chats: [...chatById.values()].filter((chat) => !chat.cleanupId).map(toDeleteItem),
    scope
  });
}
