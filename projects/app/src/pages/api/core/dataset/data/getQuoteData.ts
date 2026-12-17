import { NextAPI } from '@/service/middleware/entry';
import {
  authChatTargetCrud,
  resolveOptionalAppApiKeyChatTarget
} from '@fastgpt/service/core/chat/auth';
import {
  authCollectionInChat,
  getCitedQuoteKeysInChatItem
} from '@/service/support/permission/auth/chat';
import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import { authDatasetData } from '@fastgpt/service/support/permission/dataset/auth';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { formatDatasetDataValue } from '@fastgpt/service/core/dataset/data/controller';
import { UserError } from '@fastgpt/global/common/error/utils';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { isValidEntityId, normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import {
  GetQuoteDataBodySchema,
  GetQuoteDataResponseSchema,
  type GetQuoteDataResponse
} from '@fastgpt/global/openapi/core/dataset/data/api';

async function handler(req: ApiRequestProps): Promise<GetQuoteDataResponse> {
  const input = parseApiInput({ req, bodySchema: GetQuoteDataBodySchema }).body;
  const body = {
    ...input,
    ...(await resolveOptionalAppApiKeyChatTarget({
      req,
      sourceType: input.sourceType,
      sourceId: input.sourceId
    }))
  };
  const dataId = normalizeEntityId(body.id);

  if (
    (body.customUid !== undefined || body.authProxy !== undefined) &&
    (!body.chatId || !body.chatItemDataId)
  )
    throw ChatErrEnum.unAuthChat;
  if (body.chatId && !body.sourceType) throw ChatErrEnum.unAuthChat;

  // Auth
  const { collection, q, a } = await (async () => {
    if (body.chatId && body.sourceType && body.chatItemDataId) {
      const { customUid, authProxy, sourceType, sourceId, chatId, outLinkAuthData } = body;
      const authRes = await authChatTargetCrud({
        customUid,
        authProxy,
        req,
        authToken: true,
        sourceType,
        sourceId,
        chatId,
        outLinkAuthData
      });
      const resolvedSourceId = authRes.sourceId;

      if (!authRes.showCite) {
        return Promise.reject(new UserError(ChatErrEnum.unAuthChat));
      }

      const citedScope = !authRes.showFullText
        ? await getCitedQuoteKeysInChatItem({
            sourceType,
            sourceId: resolvedSourceId,
            chatId,
            chatItemDataId: body.chatItemDataId
          })
        : undefined;
      if (citedScope && !citedScope.allowedDataIds.has(dataId)) {
        return Promise.reject(new UserError(ChatErrEnum.unAuthChat));
      }

      const datasetData = await injectRepo(DatasetDataRepoToken).findQuoteDetailById({
        id: dataId
      });
      if (!datasetData) {
        return Promise.reject(new UserError(i18nT('common:data_not_found')));
      }
      const normalizedCollectionId = isValidEntityId(datasetData.collectionId)
        ? normalizeEntityId(datasetData.collectionId)
        : undefined;
      if (
        citedScope &&
        (!normalizedCollectionId ||
          !citedScope.allowedKeys.has(`${normalizedCollectionId}:${dataId}`))
      ) {
        return Promise.reject(new UserError(ChatErrEnum.unAuthChat));
      }

      const resolvedCollectionId = normalizedCollectionId ?? String(datasetData.collectionId);
      const [collection] = await Promise.all([
        injectRepo(DatasetCollectionRepoToken).findById({
          id: resolvedCollectionId
        }),
        authCollectionInChat({
          sourceType,
          sourceId: resolvedSourceId,
          chatId,
          collectionIds: [resolvedCollectionId]
        })
      ]);
      if (!collection) {
        return Promise.reject(new UserError('Can not find the collection'));
      }

      return {
        collection,
        ...(await formatDatasetDataValue(
          {
            q: datasetData.q,
            a: datasetData.a,
            imageId: datasetData.imageId
          },
          // 引用文本里的图片 key 必须绑定到已鉴权 collection 所属 dataset，
          // 否则可借该接口为外库 key 签发短链。
          { datasetIds: [String(collection.datasetId)] }
        ))
      };
    } else {
      const { datasetData, collection } = await authDatasetData({
        req,
        authToken: true,
        authApiKey: true,
        dataId,
        per: ReadPermissionVal
      });
      return {
        collection,
        ...(await formatDatasetDataValue(
          {
            q: datasetData.q,
            a: datasetData.a,
            imageId: datasetData.imageId
          },
          { datasetIds: [String(collection.datasetId)] }
        ))
      };
    }
  })();

  return GetQuoteDataResponseSchema.parse({
    collection,
    q,
    a
  });
}

export default NextAPI(handler);
