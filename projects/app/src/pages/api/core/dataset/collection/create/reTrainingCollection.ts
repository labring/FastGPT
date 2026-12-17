import { readChunkImagePrefixIdForRebuild } from '@fastgpt/service/core/dataset/collection/entity';
import {
  createCollectionAndInsertData,
  delCollection
} from '@fastgpt/service/core/dataset/collection/controller';
import { enqueueDatasetTrainingBatch } from '@fastgpt/service/core/dataset/training/runtime';
import { getDatasetModelAuthContext } from '@fastgpt/service/core/dataset/model';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { NextAPI } from '@/service/middleware/entry';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { authDatasetCollection } from '@fastgpt/service/support/permission/dataset/auth';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { addAuditLog, getI18nDatasetType } from '@fastgpt/service/support/user/audit/util';
import { buildCollectionAuditResource } from '@fastgpt/global/support/user/audit/type';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { collectionTagsToTagLabel } from '@fastgpt/service/core/dataset/collection/utils';
import { getCollectionCollaborators } from '@fastgpt/service/support/permission/collection/collaborator';
import { carryOverCollectionPermission } from '@fastgpt/service/support/permission/collection/controller';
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

  const { collection, teamId, tmbId, isRoot } = await authDatasetCollection({
    req,
    authToken: true,
    authApiKey: true,
    collectionId: inputCollectionId,
    per: WritePermissionVal
  });
  const modelAuthContext = await getDatasetModelAuthContext({
    dataset: collection.dataset,
    teamId,
    tmbId,
    isRoot
  });

  const result = await runInTransaction(
    async (tx) => {
      const chunkImagePrefixId = await readChunkImagePrefixIdForRebuild({
        teamId: String(collection.teamId),
        datasetId: String(collection.datasetId),
        collectionId: String(collection._id),
        tx
      });
      // 重训会以新 _id 重建 collection，而创建流程只写入默认快照（独立态仅 owner）：
      // 必须在删除原集合前留存其权限快照，并在新集合创建后写回，否则协作者配置会丢失。
      const collaborators = await getCollectionCollaborators({
        teamId,
        collectionId: inputCollectionId,
        tx
      });

      await delCollection({
        collections: [collection],
        tx,
        delImg: false,
        delFile: false
      });

      const { collectionId } = await createCollectionAndInsertData({
        dataset: collection.dataset,
        tx,
        modelAuthContext,
        createCollectionParams: {
          ...collection,
          ...data,
          chunkImagePrefixId,
          datasetId: collection.datasetId,
          teamId: collection.teamId,
          tmbId: collection.tmbId,
          parentId: collection.parentId ?? undefined,
          updateTime: new Date(),
          tags: await collectionTagsToTagLabel({
            datasetId: collection.datasetId,
            tags: collection.tags,
            tx
          })
        }
      });

      await carryOverCollectionPermission({
        teamId,
        collectionId,
        collaborators,
        tx
      });

      return { collectionId };
    },
    { dialect: 'mongo', timeoutScope: 'commit' }
  );

  // 主库重训事务确认提交后再写独立审计日志，避免事务回滚或 WriteConflict 重试造成孤立审计记录。
  void addAuditLog({
    tmbId,
    teamId,
    event: AuditEventEnum.RETRAIN_COLLECTION,
    resources: [
      buildCollectionAuditResource({
        _id: result.collectionId,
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
      collectionId: result.collectionId,
      error
    });
  });

  await enqueueDatasetTrainingBatch({ teamId, collectionIds: [result.collectionId] });
  return ReTrainingCollectionResponseSchema.parse({ collectionId: result.collectionId });
}

export default NextAPI(handler);
