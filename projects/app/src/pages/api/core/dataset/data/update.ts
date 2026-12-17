import {
  assertAppDatasetIndexModelsAvailable,
  getAssertedDatasetEmbeddingModel
} from '@fastgpt/service/core/dataset/model';
import {
  updateDatasetDataByIndexes,
  updateDatasetDataSystemIndexes
} from '@/service/core/dataset/data/data';
import { NextAPI } from '@/service/middleware/entry';
import { createVectorUsageRecorder } from '@/service/support/wallet/usage/push';
import { DatasetDataIndexTypeEnum } from '@fastgpt/global/core/dataset/data/constants';
import {
  formatMediaChunkText,
  isMediaCollectionType,
  parseDatasetDataMediaMeta,
  splitMediaChunkText
} from '@fastgpt/global/core/dataset/utils';
import {
  UpdateDatasetDataBodySchema,
  UpdateDatasetDataResponseSchema,
  type UpdateDatasetDataResponse
} from '@fastgpt/global/openapi/core/dataset/data/api';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { createDatasetFileS3KeyFilter } from '@fastgpt/service/common/s3/sources/dataset/key';
import { replaceS3KeysToPreviewUrls } from '@fastgpt/service/common/s3/utils/preview';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { getTeamModelHandle } from '@fastgpt/service/core/ai/model/catalog/service';
import { getAuthorizedModelIds } from '@fastgpt/service/support/permission/model/auth';
import { authDatasetData } from '@fastgpt/service/support/permission/dataset/auth';
import { addAuditLog, getI18nDatasetType } from '@fastgpt/service/support/user/audit/util';
import { buildCollectionAuditResource } from '@fastgpt/global/support/user/audit/type';
import { normalizeDatasetDataImages } from '@fastgpt/service/core/dataset/data/inlineImages/service';

async function handler(req: ApiRequestProps): Promise<UpdateDatasetDataResponse> {
  const { dataId, q, a, indexes, title } = parseApiInput({
    req,
    bodySchema: UpdateDatasetDataBodySchema
  }).body;
  const hasIndexes = Object.hasOwn(req.body, 'indexes');

  // auth data permission
  const {
    collection: { name, indexPrefixTitle },
    teamId,
    tmbId,
    isRoot,
    collection,
    datasetData
  } = await authDatasetData({
    req,
    authToken: true,
    authApiKey: true,
    dataId,
    per: WritePermissionVal,
    assertWritable: true
  });

  const dataset = collection.dataset;
  const modelHandle = await getTeamModelHandle({ teamId });
  const authorizedIds = await getAuthorizedModelIds({
    actor: { teamId, tmbId, isRoot },
    handle: modelHandle
  });
  const embeddingModels = await assertAppDatasetIndexModelsAvailable({
    resources: [{ type: 'dataset', id: String(dataset._id) }],
    teamId,
    modelHandle,
    authorizedIds
  });
  const vectorModel = getAssertedDatasetEmbeddingModel(embeddingModels, String(dataset._id));
  // 仅转存本次提交字段；未提交字段只参与已有受管内联图计数，避免误处理未编辑的历史 Base64。
  const normalized: { data: Array<{ q?: string; a?: string }>; imageUploadKeys: string[] } =
    q !== undefined || a !== undefined
      ? await normalizeDatasetDataImages({
          teamId: String(teamId),
          datasetId: String(collection.datasetId),
          collectionId: String(collection._id),
          data: [{ ...(q !== undefined && { q }), ...(a !== undefined && { a }) }],
          existingContent: [
            {
              ...(q === undefined && { q: datasetData.q }),
              ...(a === undefined && { a: datasetData.a })
            }
          ]
        })
      : { data: [{}], imageUploadKeys: [] };
  const rawNextQ = normalized.data[0].q ?? datasetData.q ?? '';
  const nextA = normalized.data[0].a ?? datasetData.a ?? '';
  // 音视频分块时间区间由服务端锁定不可修改，仅允许更新章节标题与正文，并同步拼装规范 q。
  const existingMediaMeta = isMediaCollectionType(collection.type)
    ? parseDatasetDataMediaMeta(datasetData.metadata)
    : undefined;
  const nextTitle =
    existingMediaMeta && title !== undefined ? title.trim() : (existingMediaMeta?.title ?? '');
  const nextMetadata = existingMediaMeta
    ? {
        ...datasetData.metadata,
        startSeconds: existingMediaMeta.startSeconds,
        endSeconds: existingMediaMeta.endSeconds,
        startTime: existingMediaMeta.startTime,
        endTime: existingMediaMeta.endTime,
        title: nextTitle
      }
    : undefined;
  const nextQ = existingMediaMeta
    ? formatMediaChunkText({
        startTime: existingMediaMeta.startTime,
        endTime: existingMediaMeta.endTime,
        title: nextTitle,
        content: splitMediaChunkText(rawNextQ, existingMediaMeta).content
      })
    : rawNextQ;
  const pushUpdateDataAuditLog = () => {
    addAuditLog({
      tmbId,
      teamId,
      event: AuditEventEnum.UPDATE_DATA,
      resources: [buildCollectionAuditResource(collection)],
      params: {
        collectionName: collection.name,
        datasetName: collection.dataset?.name || '',
        datasetType: getI18nDatasetType(collection.dataset?.type || '')
      }
    });
  };

  if (hasIndexes) {
    // 兼容旧 API：调用方显式传 indexes 时仍按完整索引更新。
    // imageEmbedding 是系统索引，不能被外部 indexes 覆盖，统一由 dataIndex 根据数据内容重建。
    const manualIndexes = indexes?.filter(
      (index) => index.type !== DatasetDataIndexTypeEnum.imageEmbedding
    );
    await updateDatasetDataByIndexes({
      dataId,
      q: nextQ,
      a: nextA,
      ...(nextMetadata !== undefined && { metadata: nextMetadata }),
      ...(normalized.imageUploadKeys.length > 0 && { imageUploadKeys: normalized.imageUploadKeys }),
      imageId: datasetData.imageId,
      imageIndex: !!collection.imageIndex,
      indexes: manualIndexes || [],
      recordUsage: createVectorUsageRecorder({ teamId, tmbId, model: vectorModel }),
      model: vectorModel,
      indexSize: collection.indexSize,
      indexPrefix: indexPrefixTitle ? `# ${name}` : undefined
    });
  } else {
    await updateDatasetDataSystemIndexes({
      dataId,
      q: nextQ,
      a: nextA,
      ...(nextMetadata !== undefined && { metadata: nextMetadata }),
      ...(normalized.imageUploadKeys.length > 0 && { imageUploadKeys: normalized.imageUploadKeys }),
      imageId: datasetData.imageId,
      imageIndex: !!collection.imageIndex,
      recordUsage: createVectorUsageRecorder({ teamId, tmbId, model: vectorModel }),
      model: vectorModel,
      indexSize: collection.indexSize,
      indexPrefix: indexPrefixTitle ? `# ${name}` : undefined
    });
  }

  pushUpdateDataAuditLog();

  const [responseQ, responseA] = await replaceS3KeysToPreviewUrls({
    documentQuoteTexts: [nextQ, nextA],
    expiry: { ttlMs: 60 * 60 * 1000 },
    options: {
      filter: createDatasetFileS3KeyFilter(collection.datasetId)
    }
  });

  return UpdateDatasetDataResponseSchema.parse({
    q: responseQ,
    a: nextA ? responseA : undefined,
    ...(nextMetadata !== undefined && { metadata: nextMetadata })
  });
}

export default NextAPI(handler);
