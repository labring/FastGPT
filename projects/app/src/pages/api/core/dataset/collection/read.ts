import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { authDatasetCollection } from '@fastgpt/service/support/permission/dataset/auth';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { DatasetAuditEventEnum } from '@fastgpt/global/core/dataset/audit/constants/event';
import { AuthUserTypeEnum, ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import {
  authChatTargetCrud,
  resolveOptionalAppApiKeyChatTarget
} from '@fastgpt/service/core/chat/auth';
import { authCollectionInChat } from '@/service/support/permission/auth/chat';
import { getCollectionWithDataset } from '@fastgpt/service/core/dataset/controller';
import { getApiDatasetRequest } from '@fastgpt/service/core/dataset/apiDataset';
import { runApiDatasetHttpRequest } from '@fastgpt/service/core/dataset/apiDataset/httpError';
import { isS3ObjectKey } from '@fastgpt/service/common/s3/utils';
import { getS3DatasetSource } from '@fastgpt/service/common/s3/sources/dataset';
import { isAuthorizedDatasetFileS3Key } from '@fastgpt/service/common/s3/sources/dataset/key';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { addAuditLog } from '@fastgpt/service/support/user/audit/util';
import { buildCollectionExportAuditLog } from '@fastgpt/service/core/dataset/audit/collection';
import {
  ReadCollectionSourceBodySchema,
  ReadCollectionSourceResponseSchema,
  type ReadCollectionSourceResponseType
} from '@fastgpt/global/openapi/core/dataset/collection/api';

async function handler(req: ApiRequestProps): Promise<ReadCollectionSourceResponseType> {
  const {
    customUid,
    authProxy,
    collectionId,
    sourceType: requestedSourceType,
    sourceId: requestedSourceId,
    chatId,
    chatItemDataId,
    outLinkAuthData
  } = parseApiInput({
    req,
    bodySchema: ReadCollectionSourceBodySchema
  }).body;
  const { sourceType, sourceId } = await resolveOptionalAppApiKeyChatTarget({
    req,
    sourceType: requestedSourceType,
    sourceId: requestedSourceId
  });

  if ((customUid !== undefined || authProxy !== undefined) && (!chatId || !chatItemDataId))
    throw ChatErrEnum.unAuthChat;
  if (chatId && chatItemDataId && !sourceType) throw ChatErrEnum.unAuthChat;

  // 聊天上下文不完整时回退到集合鉴权，审计必须复用同一分支判断。
  const isCollectionPageRequest = !sourceType || !chatId || !chatItemDataId;
  const { collection, tmbId, authType } = await (async () => {
    if (isCollectionPageRequest) {
      return authDatasetCollection({
        req,
        authToken: true,
        authApiKey: true,
        collectionId,
        per: ReadPermissionVal
      });
    }

    /*
      1. auth chat read permission
      2. auth collection quote in chat
      3. auth outlink open show quote
    */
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

    const collection = await getCollectionWithDataset(collectionId);
    await authCollectionInChat({
      sourceType,
      sourceId: resolvedSourceId,
      chatId,
      collectionIds: [collectionId]
    });

    if (!authRes.canDownloadSource) {
      return Promise.reject(DatasetErrEnum.unAuthDatasetFile);
    }

    return {
      ...authRes,
      collection
    };
  })();

  const sourceUrl = await (async () => {
    if (
      (collection.type === DatasetCollectionTypeEnum.file ||
        collection.type === DatasetCollectionTypeEnum.audio ||
        collection.type === DatasetCollectionTypeEnum.video) &&
      collection.fileId &&
      isS3ObjectKey(collection.fileId, 'dataset') &&
      // fileId 必须属于集合所属 dataset，避免外库文件被签发下载直链。
      isAuthorizedDatasetFileS3Key({
        key: collection.fileId,
        datasetId: collection.datasetId
      })
    ) {
      return (
        await getS3DatasetSource().createGetDatasetFileURL({
          key: collection.fileId,
          datasetId: collection.datasetId,
          expiredHours: 1,
          external: true
        })
      ).url;
    }
    if (collection.type === DatasetCollectionTypeEnum.link && collection.rawLink) {
      return collection.rawLink;
    }
    if (collection.type === DatasetCollectionTypeEnum.apiFile && collection.apiFileId) {
      const apiFileId = collection.apiFileId;
      return runApiDatasetHttpRequest(async () =>
        (await getApiDatasetRequest(collection.dataset?.apiDatasetServer)).getFilePreviewUrl({
          apiFileId
        })
      );
    }
    if (collection.type === DatasetCollectionTypeEnum.externalFile) {
      if (collection.externalFileId && collection.dataset?.externalReadUrl) {
        return collection.dataset.externalReadUrl.replace('{{fileId}}', collection.externalFileId);
      }
      if (collection.externalFileUrl) {
        return collection.externalFileUrl;
      }
    }

    return '';
  })();

  if (
    sourceUrl &&
    isCollectionPageRequest &&
    (authType === AuthUserTypeEnum.token || authType === AuthUserTypeEnum.root)
  ) {
    void addAuditLog(
      buildCollectionExportAuditLog({
        tmbId,
        collection,
        event: DatasetAuditEventEnum.DATASET_COLLECTION_SOURCE_READ
      })
    );
  }

  return ReadCollectionSourceResponseSchema.parse({ type: 'url', value: sourceUrl });
}

export default NextAPI(handler);
