import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { UsageRepoToken } from '@fastgpt/dal/db/repos/usage/repo';
import { UsageItemRepoToken } from '@fastgpt/dal/db/repos/usageItem/repo';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { formatCollectionParamsByDataset } from '@fastgpt/service/core/dataset/collection/controller';
import {
  assertDatasetNotRebuilding,
  ensureDatasetCollectionTraining
} from '@fastgpt/service/core/dataset/training/orchestration';
import {
  ChunkSettingsSchema,
  DatasetRetrainSettingsSchema
} from '@fastgpt/global/core/dataset/type';
import { enqueueDatasetTrainingBatch } from '@fastgpt/service/core/dataset/training/runtime';
import { getDatasetModelAuthContext } from '@fastgpt/service/core/dataset/model';
import { assertWritableDataset } from '@fastgpt/service/core/dataset/externalDataset/service';
import { runInTransaction, withMongoCommitTimeout } from '@fastgpt/dal/db/transaction';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { checkCollectionIsFolder } from '@fastgpt/global/core/dataset/collection/utils';
import { NextAPI } from '@/service/middleware/entry';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { authDatasetCollection } from '@fastgpt/service/support/permission/dataset/auth';
import { isMediaCollectionType } from '@fastgpt/global/core/dataset/utils';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { addAuditLog, getI18nDatasetType } from '@fastgpt/service/support/user/audit/util';
import { buildCollectionAuditResource } from '@fastgpt/global/support/user/audit/type';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import {
  ReTrainingCollectionBodySchema,
  ReTrainingCollectionResponseSchema,
  type ReTrainingCollectionResponseType
} from '@fastgpt/global/openapi/core/dataset/collection/createApi';

const logger = getLogger(LogCategories.MODULE.DATASET);

async function handler(req: ApiRequestProps): Promise<ReTrainingCollectionResponseType> {
  const { collectionId: inputCollectionId, ...data } = parseApiInput({
    req,
    bodySchema: ReTrainingCollectionBodySchema
  }).body;

  const { collection, tmbId, isRoot } = await authDatasetCollection({
    req,
    authToken: true,
    authApiKey: true,
    collectionId: inputCollectionId,
    per: WritePermissionVal
  });
  assertWritableDataset(collection.dataset);
  // 目录、图片集与音视频集合没有可供文档解析器按文本分段参数重新切分的原文。
  if (
    checkCollectionIsFolder(collection.type) ||
    collection.type === DatasetCollectionTypeEnum.images ||
    isMediaCollectionType(collection.type)
  ) {
    throw new ApiHttpError(400, i18nT('dataset:retrain_unsupported'));
  }

  // 系统管理员可能跨团队操作。模型、训练账单和审计归属文档团队，审计操作人仍取登录成员。
  const teamId = String(collection.teamId);
  await assertDatasetNotRebuilding({ teamId, datasetId: collection.datasetId });
  const modelAuthContext = await getDatasetModelAuthContext({
    dataset: collection.dataset,
    teamId,
    tmbId,
    isRoot
  });

  const collectionId = String(collection._id);
  const {
    formatCreateCollectionParams,
    trainingType,
    embeddingModelData,
    agentModelData,
    vlmModelData
  } = await formatCollectionParamsByDataset({
    dataset: collection.dataset,
    modelAuthContext,
    createCollectionParams: {
      ...ChunkSettingsSchema.parse(collection),
      ...data,
      teamId,
      tmbId: String(collection.tmbId),
      datasetId: String(collection.datasetId),
      type: collection.type
    }
  });

  // 即使正文相同也要按新策略重新切分。只保存解析配置，原集合的权属、目录、标签和源文件不变。
  const retrainSettings = DatasetRetrainSettingsSchema.parse({
    ...formatCreateCollectionParams,
    trainingType,
    metadata: data.metadata,
    customPdfParse: data.customPdfParse
  });
  await runInTransaction(
    (tx) =>
      ensureDatasetCollectionTraining(
        {
          teamId,
          datasetId: String(collection.datasetId),
          collectionId,
          tmbId: String(collection.tmbId),
          vectorModelId: embeddingModelData.modelId!,
          agentModelId: agentModelData.modelId,
          vlmModelId: vlmModelData?.modelId,
          parse: true,
          forceResume: true,
          parsePayload: { clearBeforePromote: true, retrainSettings }
        },
        tx
      ),
    withMongoCommitTimeout([
      DatasetRepoToken,
      DatasetCollectionRepoToken,
      UsageRepoToken,
      UsageItemRepoToken,
      S3TtlRepoToken
    ])
  );

  // 主库重训事务确认提交后再写独立审计日志，避免事务回滚或 WriteConflict 重试造成孤立审计记录。
  void addAuditLog({
    tmbId,
    teamId,
    event: AuditEventEnum.RETRAIN_COLLECTION,
    resources: [
      buildCollectionAuditResource({
        _id: collectionId,
        datasetId: collection.datasetId,
        name: collection.name,
        type: collection.type
      })
    ],
    params: {
      collectionName: collection.name,
      datasetName: collection.dataset?.name || '',
      datasetType: getI18nDatasetType(collection.dataset?.type || '')
    }
  }).catch((error) => {
    logger.warn('Failed to write retrain collection audit log', {
      teamId,
      collectionId,
      error
    });
  });

  await enqueueDatasetTrainingBatch({ teamId, collectionIds: [collectionId] });
  return ReTrainingCollectionResponseSchema.parse({ collectionId });
}

export default NextAPI(handler);
