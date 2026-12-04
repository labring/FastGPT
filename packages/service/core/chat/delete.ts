import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { getS3ChatSource } from '../../common/s3/sources/chat';
import { MongoChatItemResponse } from './chatItemResponseSchema';
import { MongoChatItem } from './chatItemSchema';
import { MongoChat } from './chatSchema';
import { buildChatSourceQuery, type ChatSourceParams } from './source';
import { assertChatAccess, type ChatAccessScope } from './auth';
import type { ClientSession } from '../../common/mongo';
import { bridgeDbSessionToClientSession } from '../../common/mongo/sessionRun';
/** 软删除指定消息；交互状态由剩余消息推导，删除和重试均不回写原问题。 */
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
  await MongoChatItem.updateMany(
    { ...buildChatSourceQuery({ sourceType, sourceId }), chatId, dataId: { $in: contentIds } },
    { $set: { deleteTime: new Date() } },
    { session }
  );
};

export type DeleteChatResourcesBySourceParams = ChatSourceParams & {
  chatIds?: string[];
  /** 用户操作传入授权范围；资源删除任务省略，继续按整个 source 清理。 */
  scope?: ChatAccessScope;
};

type ChatResourceRecord = {
  chatId: string;
  teamId: string;
  tmbId: string;
  outLinkUid?: string;
};

const getChatResourceUid = (chat: ChatResourceRecord) => {
  const uid = chat.outLinkUid || chat.tmbId;
  return uid ? String(uid) : undefined;
};

const scheduleChatFilesDeletionBySourcePrefix = async ({
  sourceType,
  sourceId,
  chatId,
  uId,
  tx
}: Pick<DeleteChatResourcesBySourceParams, 'sourceType' | 'sourceId'> & {
  chatId?: string;
  uId?: string;
  tx?: DbSession;
}) => {
  await getS3ChatSource().scheduleChatFilesDeletionByPrefix({
    sourceType,
    sourceId,
    chatId,
    uId,
    tx
  });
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

  const sourceQuery = buildChatSourceQuery({
    sourceType,
    sourceId
  });
  const chatIdQuery = chatIds?.length ? { chatId: { $in: chatIds } } : {};
  const chatQuery = {
    ...sourceQuery,
    ...chatIdQuery
  };

  const rawChatList = (await MongoChat.find(chatQuery, 'chatId teamId tmbId outLinkUid').lean()) as
    | ChatResourceRecord[]
    | null;
  // 写入前校验整批归属，混入他人会话时整批拒绝。
  if (scope) {
    for (const chat of rawChatList ?? []) assertChatAccess({ chat, scope });
  }
  // 成员或使用者级授权必须先确认父会话归属；资源级授权仍可清理指定 ID 的历史孤立记录。
  if (scope?.tmbId !== undefined || scope?.outLinkUid !== undefined) {
    if (!rawChatList?.length) return;
    Object.assign(chatQuery, { chatId: { $in: rawChatList.map((chat) => chat.chatId) } });
  }
  const chatList = (() => {
    if (!chatIds?.length) return rawChatList || [];

    const chatMap = new Map((rawChatList || []).map((chat) => [chat.chatId, chat]));
    const seenChatIds = new Set<string>();

    return chatIds.flatMap((chatId) => {
      if (seenChatIds.has(chatId)) return [];
      seenChatIds.add(chatId);

      const chat = chatMap.get(chatId);
      return chat ? [chat] : [];
    });
  })();
  if (!chatIds?.length && !scope) {
    // 整源清理（如删 App / Skill）可能含海量历史子表记录：先删子表避免单事务超限，
    // 再在删除主表会话的同一事务内登记整源 prefixKey（0s）并在提交后立即冲刷。
    await MongoChatItemResponse.deleteMany(chatQuery);
    await MongoChatItem.deleteMany(chatQuery);
    await runInTransaction(
      async (tx) => {
        const session = bridgeDbSessionToClientSession(tx, 'main');
        await MongoChat.deleteMany(chatQuery, { session });
        await scheduleChatFilesDeletionBySourcePrefix({
          sourceType,
          sourceId,
          tx
        });
      },
      { dialect: 'mongo' }
    );
    return;
  }

  await runInTransaction(
    async (tx) => {
      const session = bridgeDbSessionToClientSession(tx, 'main');
      await MongoChatItemResponse.deleteMany(chatQuery, { session });
      await MongoChatItem.deleteMany(chatQuery, { session });
      // 子表不统一存储成员字段，使用已校验的 chatId 集合清理；主表写入仍约束授权范围。
      await MongoChat.deleteMany({ ...chatQuery, ...scope }, { session });

      for (const chat of chatList) {
        const uId = getChatResourceUid(chat);
        if (!uId) continue;

        await scheduleChatFilesDeletionBySourcePrefix({
          sourceType,
          sourceId,
          chatId: chat.chatId,
          uId,
          tx
        });
      }
    },
    { dialect: 'mongo' }
  );
}
