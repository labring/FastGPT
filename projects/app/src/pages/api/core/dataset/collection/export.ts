import {
  assertExportScope,
  createExportTicket,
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
const schema = z.union([
  ExportChatTargetSchema.extend({
    collectionId: z.string(),
    chatTime: z.coerce.date().optional(),
    chatItemDataId: z.string()
  }),
  z.object({ collectionId: z.string() })
]);
const ticket = createExportTicket({ path: exportPaths.collection, schema });
async function authorize(
  req: ApiRequestProps,
  parseBody: ExportCollectionRuntimeBodyType | z.output<typeof schema>
) {
  const { collectionId } = parseBody;
  const {
    collection,
    teamId: userTeamId,
    tmbId,
    chatTime,
    authType,
    scope,
    data
  } = await (async () => {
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
        scope: [result.teamId, result.tmbId, String(result.collection.datasetId)],
        data: { collectionId },
        chatTime: undefined
      };
    }

    const { customUid, authProxy, sourceType, sourceId, chatId, chatTime } = parseBody;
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
      verifiedShare
    );
    if (!authRes.chat) throw DatasetErrEnum.unAuthDatasetFile;
    const resolvedSourceId = authRes.sourceId;

    const [collection] = await Promise.all([
      getCollectionWithDataset(collectionId),
      authCollectionInChat({
        sourceType,
        sourceId: resolvedSourceId,
        chatId,
        collectionIds: [collectionId]
      })
    ]);

    if (!authRes.canDownloadSource) {
      return Promise.reject(DatasetErrEnum.unAuthDatasetFile);
    }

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
        collectionId,
        sourceType,
        sourceId: resolvedSourceId,
        chatId,
        chatItemDataId: parseBody.chatItemDataId,
        chatTime,
        customUid,
        authProxy,
        verifiedShare: outLinkAuthData
          ? { shareId: outLinkAuthData.shareId, uid: authRes.uid }
          : verifiedShare
      },
      collection,
      chatTime
    };
  })();

  if (isMediaCollectionType(collection.type)) {
    return Promise.reject(CommonErrEnum.invalidParams);
  }

  return { scope, data, collection, userTeamId, tmbId, chatTime, authType };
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
async function handler(
  req: ApiRequestProps,
  res: NextApiResponse,
  { scope, data: parseBody }: { scope: string[]; data: z.output<typeof schema> }
) {
  const { collectionId } = parseBody;
  const current = await authorize(req, parseBody);
  assertExportScope(scope, current.scope);
  const { collection, userTeamId, tmbId, chatTime, authType } = current;
  const shouldAuditExport =
    !('chatItemDataId' in parseBody) &&
    (authType === AuthUserTypeEnum.token || authType === AuthUserTypeEnum.root);

  async function* rows(signal: AbortSignal) {
    yield ['q', 'a'];
    const iterator = injectRepo(DatasetDataRepoToken).iterateCollectionExportRows({
      teamId: String(userTeamId),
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
