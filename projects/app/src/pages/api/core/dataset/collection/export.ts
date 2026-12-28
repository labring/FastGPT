import {
  assertExportScope,
  createExportTicket,
  type ExportDownloadContext,
  nativeDownloadOptions
} from '@fastgpt/service/common/http/exportTicket';
import { exportPaths } from '@fastgpt/global/openapi/download';
import { z } from 'zod';
import { DatasetAuditEventEnum } from '@fastgpt/global/core/dataset/audit/constants/event';
import { NextAPI } from '@/service/middleware/entry';
import { authChatTargetCrud } from '@fastgpt/service/core/chat/auth';
import { authCollectionInChat } from '@/service/support/permission/auth/chat';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { isMediaCollectionType } from '@fastgpt/global/core/dataset/utils';
import { AuthUserTypeEnum, ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import {
  assertMemberRateLimit,
  MemberRateLimitPolicy
} from '@fastgpt/service/common/rateLimit/interface/member';
import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import { EntityIdStringSchema, normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import { getCollectionWithDataset } from '@fastgpt/service/core/dataset/controller';
import { authDatasetCollection } from '@fastgpt/service/support/permission/dataset/auth';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { type NextApiResponse } from 'next';
import { writeXlsxResponse } from '@fastgpt/service/common/file/xlsx/response';
import { replaceS3KeysToPreviewUrls } from '@fastgpt/service/common/s3/utils/preview';
import { createDatasetFileS3KeyFilter } from '@fastgpt/service/common/s3/sources/dataset/key';
import { getStorageFileUrlTtlMs } from '@fastgpt/service/common/s3/config/constants';
import { ExportCollectionBodySchema } from '@fastgpt/global/openapi/core/dataset/collection/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { addAuditLog } from '@fastgpt/service/support/user/audit/util';
import { buildCollectionExportAuditLog } from '@fastgpt/service/core/dataset/audit/collection';
import { ExportChatTargetSchema, getExportSessionScope } from '@/service/core/chat/export';
import type { ExportCollectionRuntimeBodyType } from '@fastgpt/global/openapi/core/dataset/collection/api';

// 用判别字段区分两类票据，损坏的聊天参数不能被解析成普通集合导出。
const schema = z.discriminatedUnion('entry', [
  ExportChatTargetSchema.extend({
    entry: z.literal('quote'),
    collectionId: EntityIdStringSchema,
    chatTime: z.coerce.date(),
    chatItemDataId: z.string().min(1)
  }),
  z.object({ entry: z.literal('collection'), collectionId: EntityIdStringSchema })
]);
const ticket = createExportTicket({ path: exportPaths.collection, schema });
async function authorize(
  req: ApiRequestProps,
  parseBody: ExportCollectionRuntimeBodyType | z.output<typeof schema>
) {
  const { collectionId } = parseBody;
  const { collection, tmbId, chatTime, authType, scope, data } = await (async () => {
    if (!('chatItemDataId' in parseBody)) {
      const result = await authDatasetCollection({
        req,
        authToken: true,
        authApiKey: true,
        collectionId,
        per: ReadPermissionVal
      });
      return {
        ...result,
        scope: [
          result.teamId,
          result.tmbId,
          result.collection.teamId,
          String(result.collection.datasetId)
        ],
        data: { entry: 'collection' as const, collectionId },
        chatTime: undefined
      };
    }

    const { customUid, authProxy, sourceType, sourceId, chatId, chatItemDataId } = parseBody;
    const outLinkAuthData = 'outLinkAuthData' in parseBody ? parseBody.outLinkAuthData : undefined;
    const verifiedShare = 'verifiedShare' in parseBody ? parseBody.verifiedShare : undefined;
    /*
      1. auth chat read permission
      2. auth collection quote in chat
      3. auth outlink open show quote
    */
    const authRes = await authChatTargetCrud(
      {
        customUid,
        authProxy,
        req,
        authToken: true,
        authApiKey: true,
        sourceType,
        sourceId,
        chatId,
        outLinkAuthData
      },
      { verifiedShare }
    );
    if (!authRes.chat || !authRes.canDownloadSource) throw DatasetErrEnum.unAuthDatasetFile;
    let share = verifiedShare;
    if (outLinkAuthData) {
      if (!authRes.uid) throw DatasetErrEnum.unAuthDatasetFile;
      share = { shareId: outLinkAuthData.shareId, uid: authRes.uid };
    }
    const resolvedSourceId = authRes.sourceId;

    const [collection, item] = await Promise.all([
      getCollectionWithDataset(collectionId),
      injectRepo(ChatItemRepoToken).findByDataId({
        sourceType,
        sourceId: resolvedSourceId,
        chatId,
        dataId: chatItemDataId,
        obj: ChatRoleEnum.AI,
        fields: ['time', 'citeCollectionIds']
      }),
      authCollectionInChat({
        sourceType,
        sourceId: resolvedSourceId,
        chatId,
        collectionIds: [collectionId]
      })
    ]);

    // 会话级引用窗口不能证明当前消息仍引用该集合。客户端时间只能进一步缩小范围。
    if (
      collection.teamId !== authRes.teamId ||
      !item?.time ||
      !item.citeCollectionIds?.some((id) => normalizeEntityId(id) === collectionId)
    ) {
      throw DatasetErrEnum.unAuthDatasetFile;
    }
    const chatTime =
      parseBody.chatTime && parseBody.chatTime < item.time ? parseBody.chatTime : item.time;

    return {
      ...authRes,
      scope: [
        authRes.teamId,
        authRes.tmbId,
        authRes.sourceId,
        authRes.uid ?? authRes.tmbId,
        String(collection.datasetId),
        ...(authRes.publishSource?.id ? [authRes.publishSource.id] : []),
        ...(authRes.authType === AuthUserTypeEnum.outLink ? await getExportSessionScope(req) : [])
      ],
      data: {
        entry: 'quote' as const,
        collectionId,
        sourceType,
        sourceId: resolvedSourceId,
        chatId,
        chatItemDataId,
        chatTime,
        customUid,
        authProxy,
        verifiedShare: share
      },
      collection,
      chatTime
    };
  })();

  if (isMediaCollectionType(collection.type)) {
    return Promise.reject(CommonErrEnum.invalidParams);
  }

  return { scope, data, collection, tmbId, chatTime, authType };
}
export const getDownloadTicket = ticket.sign(async (req: ApiRequestProps) => {
  const { body } = parseApiInput({ req, bodySchema: ExportCollectionBodySchema });
  const { scope, data, tmbId } = await authorize(req, body);
  await assertMemberRateLimit({
    policy: MemberRateLimitPolicy.ExportDataset,
    memberId: String(tmbId)
  });
  return { scope, data };
});
async function handler({
  req,
  res,
  scope,
  data: parseBody
}: ExportDownloadContext<ApiRequestProps, NextApiResponse, z.output<typeof schema>>) {
  const { collectionId } = parseBody;
  const current = await authorize(req, parseBody);
  assertExportScope(scope, current.scope);
  const { collection, tmbId, chatTime, authType } = current;
  const shouldAuditExport =
    !('chatItemDataId' in parseBody) &&
    (authType === AuthUserTypeEnum.token || authType === AuthUserTypeEnum.root);

  async function* rows(signal: AbortSignal) {
    yield ['q', 'a'];
    const iterator = injectRepo(DatasetDataRepoToken).iterateCollectionExportRows({
      teamId: collection.teamId,
      datasetId: String(collection.datasetId),
      collectionId: String(collectionId),
      beforeUpdateTime: chatTime ? new Date(chatTime) : undefined,
      limit: 50000,
      batchSize: 1000,
      signal,
      useReadReplica: true
    });
    for await (const doc of iterator) {
      yield await replaceS3KeysToPreviewUrls({
        documentQuoteTexts: [doc.q || '', doc.a || ''],
        expiry: { ttlMs: getStorageFileUrlTtlMs() },
        options: { filter: createDatasetFileS3KeyFilter(collection.datasetId) }
      });
    }
  }

  try {
    await writeXlsxResponse({
      res,
      filename: 'chatItemDataId' in parseBody ? 'data.xlsx' : `${collection.name}.xlsx`,
      sheet: { name: 'Data', rows }
    });
  } finally {
    if (shouldAuditExport) {
      void addAuditLog(
        buildCollectionExportAuditLog({
          tmbId,
          collection,
          event: DatasetAuditEventEnum.DATASET_COLLECTION_QA_EXPORT
        })
      );
    }
  }
}

export const config = { api: { responseLimit: false } };
export default NextAPI(ticket.download(handler), nativeDownloadOptions);
