import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import type { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';

/**
 * 校验文档是否来自当前会话引用。
 *
 * 只依赖 ChatItem 上的 citeCollectionIds 判断 collection 是否在当前会话中被引用，
 * 避免读取和解析完整 responseData。
 */
export const authCollectionInChat = async ({
  collectionIds,
  sourceType,
  sourceId,
  chatId
}: {
  collectionIds: string[];
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  chatId: string;
}) => {
  const isAuthorized = await injectRepo(ChatItemRepoToken).areCollectionsCitedInLatestAiItems({
    sourceType,
    sourceId: String(sourceId),
    chatId,
    collectionIds: collectionIds.map(String)
  });

  if (isAuthorized) {
    return;
  }
  return Promise.reject(DatasetErrEnum.unAuthDatasetFile);
};
