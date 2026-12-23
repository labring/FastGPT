import { getTeamModelHandle } from '@fastgpt/service/core/ai/model/catalog/service';
import {
  assertAppDatasetIndexModelsAvailable,
  getAssertedDatasetEmbeddingModel
} from '@fastgpt/service/core/dataset/model';
/*
  insert one data to dataset (immediately insert)
  manual input or mark data
*/
import { createDatasetData } from '@/service/core/dataset/data/data';
import { hasSameValue } from '@/service/core/dataset/data/utils';
import { NextAPI } from '@/service/middleware/entry';
import { createVectorUsageRecorder } from '@/service/support/wallet/usage/push';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { isMediaCollectionType } from '@fastgpt/global/core/dataset/utils';
import { simpleText } from '@fastgpt/global/common/string/tools';
import {
  InsertDataBodySchema,
  InsertDataResponseSchema,
  type InsertDataResponse
} from '@fastgpt/global/openapi/core/dataset/data/api';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { getCollectionWithDataset } from '@fastgpt/service/core/dataset/controller';
import { assertDatasetCollectionWritableDuringSync } from '@fastgpt/service/core/dataset/training/orchestration';
import { getAuthorizedModelIds } from '@fastgpt/service/support/permission/model/auth';
import { authDatasetCollection } from '@fastgpt/service/support/permission/dataset/auth';
import { checkDatasetIndexLimit } from '@fastgpt/service/support/permission/teamLimit';
import { addAuditLog, getI18nDatasetType } from '@fastgpt/service/support/user/audit/util';
import { buildCollectionAuditResource } from '@fastgpt/global/support/user/audit/type';
import { normalizeDatasetDataImages } from '@fastgpt/service/core/dataset/data/inlineImages/service';

async function handler(req: ApiRequestProps): Promise<InsertDataResponse> {
  const { collectionId, q, a, indexes, metadata } = parseApiInput({
    req,
    bodySchema: InsertDataBodySchema
  }).body;

  // 凭证校验
  const { teamId, tmbId, isRoot, collection } = await authDatasetCollection({
    req,
    authToken: true,
    authApiKey: true,
    collectionId,
    per: WritePermissionVal
  });
  // 音视频集合分块严格来自多模态时间轴解析，不支持手动插入纯文本分块。
  if (isMediaCollectionType(collection.type)) {
    return Promise.reject(CommonErrEnum.invalidParams);
  }
  await assertDatasetCollectionWritableDuringSync({
    teamId,
    datasetId: String(collection.datasetId),
    collectionId
  });

  await checkDatasetIndexLimit({
    teamId,
    insertLen: 1 + (indexes?.length || 0)
  });

  const [{ dataset, indexPrefixTitle, imageIndex, indexSize, name }] = await Promise.all([
    getCollectionWithDataset(collectionId)
  ]);
  if (!dataset) {
    return Promise.reject(DatasetErrEnum.unExist);
  }
  const datasetId = dataset._id;

  const formatIndexes = indexes?.map((item) => ({
    ...item,
    text: simpleText(item.text)
  }));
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
  const vectorModelData = getAssertedDatasetEmbeddingModel(embeddingModels, String(dataset._id));

  // 在权限、配额与模型可用性校验通过后再上传图片，避免无效请求产生临时对象。
  const normalized = await normalizeDatasetDataImages({
    teamId: String(teamId),
    datasetId: String(datasetId),
    collectionId,
    data: [{ q: simpleText(q), a: simpleText(a) }]
  });
  const formatQ = normalized.data[0].q;
  const formatA = normalized.data[0].a;

  await hasSameValue({
    teamId,
    datasetId,
    collectionId,
    q: formatQ,
    a: formatA
  });

  // 向量写入在重试范围外，由创建服务在同一事务内保存引用并关闭写入登记。
  const { insertId } = await createDatasetData({
    teamId,
    tmbId,
    datasetId,
    collectionId,
    q: formatQ,
    a: formatA,
    chunkIndex: 0,
    indexSize,
    indexPrefix: indexPrefixTitle ? `# ${name}` : undefined,
    recordUsage: createVectorUsageRecorder({
      datasetId: String(collection.datasetId),
      teamId,
      tmbId,
      model: vectorModelData,
      includeZero: true
    }),
    embeddingModel: vectorModelData,
    imageIndex: !!imageIndex,
    indexes: formatIndexes,
    metadata,
    ...(normalized.imageUploadKeys.length > 0 && {
      imageUploadKeys: normalized.imageUploadKeys
    })
  });

  (() => {
    addAuditLog({
      tmbId,
      teamId,
      event: AuditEventEnum.CREATE_DATA,
      resources: [buildCollectionAuditResource(collection)],
      params: {
        collectionName: collection.name,
        datasetName: collection.dataset?.name || '',
        datasetType: getI18nDatasetType(collection.dataset?.type || '')
      }
    });
  })();

  return InsertDataResponseSchema.parse({ dataIds: [insertId] });
}

export default NextAPI(handler);
