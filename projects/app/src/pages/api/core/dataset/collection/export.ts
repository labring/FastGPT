import { DatasetAuditEventEnum } from '@fastgpt/global/core/dataset/audit/constants/event';
import { NextAPI } from '@/service/middleware/entry';
import { authChatTargetCrud } from '@fastgpt/service/core/chat/auth';
import { authCollectionInChat } from '@/service/support/permission/auth/chat';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { AuthUserTypeEnum, ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import {
  assertMemberRateLimit,
  MemberRateLimitPolicy
} from '@fastgpt/service/common/rateLimit/interface/member';
import { readFromSecondary } from '@fastgpt/service/common/mongo/utils';
import { responseWriteController } from '@fastgpt/service/common/response';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { getCollectionWithDataset } from '@fastgpt/service/core/dataset/controller';
import { MongoDatasetData } from '@fastgpt/service/core/dataset/data/schema';
import { authDatasetCollection } from '@fastgpt/service/support/permission/dataset/auth';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { type NextApiResponse } from 'next';
import { sanitizeCsvField } from '@fastgpt/service/common/file/csv';
import { replaceS3KeysToPreviewUrls } from '@fastgpt/service/common/s3/utils/preview';
import { createDatasetFileS3KeyFilter } from '@fastgpt/service/common/s3/sources/dataset/key';
import { getStorageFileUrlTtlMs } from '@fastgpt/service/common/s3/config/constants';
import { ExportCollectionBodySchema } from '@fastgpt/global/openapi/core/dataset/collection/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { addAuditLog } from '@fastgpt/service/support/user/audit/util';
import { buildCollectionExportAuditLog } from '@fastgpt/service/core/dataset/audit/collection';
const logger = getLogger(LogCategories.MODULE.DATASET.COLLECTION);

async function handler(req: ApiRequestProps, res: NextApiResponse) {
  const parseBody = parseApiInput({ req, bodySchema: ExportCollectionBodySchema }).body;
  const collectionId = parseBody.collectionId;

  const {
    collection,
    teamId: userTeamId,
    tmbId,
    chatTime,
    authType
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
        chatTime: undefined
      };
    }

    const { customUid, authProxy, sourceType, sourceId, chatId, outLinkAuthData, chatTime } =
      parseBody;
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
      authApiKey: true,
      sourceType,
      sourceId,
      chatId,
      outLinkAuthData
    });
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
      collection,
      chatTime
    };
  })();

  const shouldAuditExport =
    !('chatItemDataId' in parseBody) &&
    (authType === AuthUserTypeEnum.token || authType === AuthUserTypeEnum.root);

  await assertMemberRateLimit({
    policy: MemberRateLimitPolicy.ExportDataset,
    memberId: String(tmbId)
  });

  const where = {
    teamId: userTeamId,
    datasetId: collection.datasetId,
    collectionId,
    ...(chatTime
      ? {
          $or: [
            { updateTime: { $lt: new Date(chatTime) } },
            { history: { $elemMatch: { updateTime: { $lt: new Date(chatTime) } } } }
          ]
        }
      : {})
  };

  res.setHeader('Content-Type', 'text/csv; charset=utf-8;');
  res.setHeader('Content-Disposition', 'attachment; filename=data.csv; ');

  const cursor = MongoDatasetData.find(where, 'q a', {
    ...readFromSecondary,
    batchSize: 1000
  })
    .sort({ chunkIndex: 1 })
    .limit(50000)
    .cursor();

  const write = responseWriteController({
    res,
    readStream: cursor
  });
  // 流式导出没有统一完成点，用一次性开关保证成功/失败只落一条审计
  let auditFinished = false;
  const recordExportAudit = () => {
    if (auditFinished) return;

    auditFinished = true;
    if (!shouldAuditExport) return;

    void addAuditLog(
      buildCollectionExportAuditLog({
        tmbId,
        collection,
        event: DatasetAuditEventEnum.DATASET_COLLECTION_QA_EXPORT
      })
    );
  };

  write(`\uFEFFq,a`);

  cursor.on('data', async (doc) => {
    cursor.pause();

    try {
      // 先在原始 Markdown/HTML 正文上签发预览链接，再做 CSV 转义，避免引号加倍破坏 HTML <img> 或标题匹配。
      const [previewQ, previewA] = await replaceS3KeysToPreviewUrls({
        documentQuoteTexts: [doc.q || '', doc.a || ''],
        expiry: { ttlMs: getStorageFileUrlTtlMs() },
        options: {
          filter: createDatasetFileS3KeyFilter(collection.datasetId)
        }
      });

      write(`\n${sanitizeCsvField(previewQ)},${sanitizeCsvField(previewA)}`);
    } catch (error) {
      logger.error(`export usage error`, { error });
      recordExportAudit();
      cursor.destroy();
      return;
    }

    cursor.resume();
  });

  cursor.on('end', () => {
    cursor.close();
    recordExportAudit();
    res.end();
  });

  cursor.on('error', (err) => {
    logger.error(`export usage error`, { error: err });
    recordExportAudit();
    res.status(500);
    res.end();
  });
}

export default NextAPI(handler);
