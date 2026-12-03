import { NextAPI } from '@/service/middleware/entry';
import { parseParentIdInMongo } from '@fastgpt/global/common/parentFolder/utils';
import {
  ChunkSettingModeEnum,
  ChunkTriggerConfigTypeEnum,
  DataChunkSplitModeEnum,
  DatasetCollectionDataProcessModeEnum,
  DatasetCollectionTypeEnum,
  DatasetTypeEnum
} from '@fastgpt/global/core/dataset/constants';
import {
  CreateDatasetWithFilesBodySchema,
  CreateDatasetWithFilesResponseSchema,
  type CreateDatasetWithFilesResponse
} from '@fastgpt/global/openapi/core/dataset/api';
import {
  PerResourceTypeEnum,
  WritePermissionVal
} from '@fastgpt/global/support/permission/constant';
import { TeamDatasetCreatePermissionVal } from '@fastgpt/global/support/permission/user/constant';
import { pushTrack } from '@fastgpt/service/common/middle/tracks/utils';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { Types } from '@fastgpt/service/common/mongo';
import { mongoSessionRun } from '@fastgpt/service/common/mongo/sessionRun';
import { getTeamModelHandle } from '@fastgpt/service/core/ai/model/catalog/service';

import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { S3PrivateBucket } from '@fastgpt/service/common/s3/buckets/private';
import { getS3AvatarSource } from '@fastgpt/service/common/s3/sources/avatar';
import { isAuthorizedTempFileS3Key } from '@fastgpt/service/common/s3/sources/temp/key';
import { getFileS3Key } from '@fastgpt/service/common/s3/utils';
import { checkCreateResourceParent } from '@fastgpt/service/common/parentFolder/depth';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { createCollectionAndInsertData } from '@fastgpt/service/core/dataset/collection/controller';
import { enqueueDatasetTrainingBatch } from '@fastgpt/service/core/dataset/training/runtime';
import { MongoDataset } from '@fastgpt/service/core/dataset/schema';
import { createResourceDefaultCollaborators } from '@fastgpt/service/support/permission/controller';
import { authDataset } from '@fastgpt/service/support/permission/dataset/auth';
import { getAuthorizedModelIds } from '@fastgpt/service/support/permission/model/auth';
import {
  checkTeamDatasetLimit,
  withTeamResourceQuotaLock
} from '@fastgpt/service/support/permission/teamLimit';
import { authUserPer } from '@fastgpt/service/support/permission/user/auth';
import {
  addAuditLog,
  addAuditLogs,
  getI18nDatasetType
} from '@fastgpt/service/support/user/audit/util';
import { buildDatasetAuditResource } from '@fastgpt/global/support/user/audit/type';
import { formatCollectionCreateAuditLog } from '@fastgpt/service/core/dataset/audit/collection';

const logger = getLogger(LogCategories.MODULE.DATASET.FILE);

async function handler(req: ApiRequestProps): Promise<CreateDatasetWithFilesResponse> {
  const { datasetParams, files } = parseApiInput({
    req,
    bodySchema: CreateDatasetWithFilesBodySchema
  }).body;
  const {
    parentId,
    name,
    avatar,
    vectorModelId,
    agentModelId,
    vlmModelId,
    sangforFileParseConfig
  } = datasetParams;

  const { teamId, tmbId, isRoot } = parentId
    ? await authDataset({
        req,
        datasetId: parentId,
        authToken: true,
        authApiKey: true,
        per: WritePermissionVal
      })
    : await authUserPer({
        req,
        authToken: true,
        authApiKey: true,
        per: TeamDatasetCreatePermissionVal
      });

  await checkCreateResourceParent({
    parentId,
    findResource: (id) => MongoDataset.findOne({ _id: id, teamId }, '_id parentId type').lean(),
    isFolder: false,
    isFolderType: (type) => type === DatasetTypeEnum.folder
  });

  const modelHandle = await getTeamModelHandle({ teamId });
  const authorizedIds = await getAuthorizedModelIds({
    actor: { teamId, tmbId, isRoot },
    handle: modelHandle
  });
  const vectorModelData =
    modelHandle.getModelData(
      { modelId: vectorModelId },
      { type: 'embedding', optional: true, authorizedIds }
    ) ?? modelHandle.getDefaultModelData('embedding', { authorizedIds });
  const agentModelData =
    modelHandle.getModelData(
      { modelId: agentModelId },
      { type: 'llm', optional: true, authorizedIds }
    ) ?? modelHandle.getDefaultModelData('llm', { authorizedIds });
  // 与普通创建入口一致：显式“不设置”必须保持禁用，只有省略参数才继承系统默认（无权限默认 VLM 自动降级为 undefined）。
  const vlmModelData =
    vlmModelId === undefined
      ? modelHandle.getDefaultModelData('datasetImageLLM', { authorizedIds })
      : modelHandle.getModelData(
          { modelId: vlmModelId },
          { type: 'llm', vision: true, optional: true, authorizedIds }
        );

  // fileId 由客户端传入，必须先绑定到当前团队，避免把其他团队的临时对象移入本团队。
  for (const file of files) {
    if (!isAuthorizedTempFileS3Key({ key: file.fileId, teamId })) {
      return Promise.reject(CommonErrEnum.unAuthFileKey);
    }
  }

  // 预生成 datasetId 并将 S3 复制移出配额锁与 Mongo 事务：
  // 1. 避免大批量文件复制占满实例级锁 15s 等待预算，锁内仅保留纯 DB 校验与提交；
  // 2. 目标对象带 temporary:true（由 createOneCollection 在事务内原子去 TTL 转永久），源文件保留至确认提交后再清理，
  //    任意回滚或失租后原 fileId 仍可安全重试，已复制目标副本由删除队列及 TTL 兜底回收。
  const datasetId = new Types.ObjectId();
  const preparedFiles: Array<{ fileId: string; name: string; newKey: string }> = [];
  let bucket: S3PrivateBucket | undefined;

  if (files.length > 0) {
    // 锁外乐观预检：已达上限时快速拒绝，避免先执行无效的 S3 复制。
    await checkTeamDatasetLimit(teamId);
    bucket = new S3PrivateBucket();
  }

  let result: CreateDatasetWithFilesResponse;
  let createdCollections: Array<{ _id: string; name: string }>;

  try {
    if (bucket) {
      for (const file of files) {
        const { fileKey: newKey } = getFileS3Key.dataset({
          datasetId: String(datasetId),
          filename: file.name
        });

        await bucket.copy({
          from: file.fileId,
          to: newKey,
          options: { temporary: true }
        });

        preparedFiles.push({
          fileId: file.fileId,
          name: file.name,
          newKey
        });
      }
    }

    const committed = await withTeamResourceQuotaLock(
      { teamId, resource: 'dataset' },
      async (lease) => {
        await checkTeamDatasetLimit(teamId);
        lease.assertValid();

        return await mongoSessionRun(async (session) => {
          lease.assertValid();
          // 1. Create dataset
          const [dataset] = await MongoDataset.create(
            [
              {
                _id: datasetId,
                ...parseParentIdInMongo(parentId),
                name,
                teamId,
                tmbId,
                vectorModelId: vectorModelData.modelId,
                agentModelId: agentModelData.modelId,
                ...(vlmModelData?.modelId && { vlmModelId: vlmModelData.modelId }),
                avatar,
                intro: '',
                type: DatasetTypeEnum.dataset,
                ...(sangforFileParseConfig && { sangforFileParseConfig })
              }
            ],
            { session, ordered: true }
          );

          // 2. Create permission
          await createResourceDefaultCollaborators({
            resource: dataset,
            resourceType: PerResourceTypeEnum.dataset,
            tmbId,
            session
          });

          // 3. Refresh avatar
          await getS3AvatarSource().refreshAvatar(avatar, undefined, session);

          // 4. Create collections referencing the pre-copied dataset files
          const collections: Array<{ _id: string; name: string }> = [];

          for (const file of preparedFiles) {
            const { collectionId } = await createCollectionAndInsertData({
              dataset,
              modelAuthContext: { modelHandle, authorizedIds },
              createCollectionParams: {
                datasetId: dataset._id,
                teamId,
                tmbId,
                type: DatasetCollectionTypeEnum.file,
                name: file.name,
                fileId: file.newKey,
                metadata: {
                  relatedImgId: file.newKey
                },
                trainingType: DatasetCollectionDataProcessModeEnum.chunk,
                chunkTriggerType: ChunkTriggerConfigTypeEnum.minSize,
                chunkTriggerMinSize: 1000,
                chunkSettingMode: ChunkSettingModeEnum.auto,
                chunkSplitMode: DataChunkSplitModeEnum.paragraph,
                chunkSize: 1024,
                indexSize: 512,
                customPdfParse: false
              },
              session
            });
            collections.push({ _id: collectionId, name: file.name });
          }

          lease.assertValid();

          return {
            response: {
              datasetId: String(dataset._id),
              name: dataset.name,
              avatar: dataset.avatar,
              vectorModel: {
                model: vectorModelData.model
              }
            },
            createdCollections: collections
          };
        });
      }
    );

    result = committed.response;
    createdCollections = committed.createdCollections;
  } catch (error) {
    if (bucket && preparedFiles.length > 0) {
      await bucket
        .addDeleteJob({ keys: preparedFiles.map((file) => file.newKey) })
        .catch((cleanupError) => {
          logger.warn('Failed to enqueue rollback S3 cleanup for createWithFiles', {
            teamId,
            datasetId: String(datasetId),
            count: preparedFiles.length,
            error: cleanupError
          });
        });
    }
    return Promise.reject(error);
  }

  // Mongo 已确认提交后清理源临时对象；失败不阻断成功响应，由临时上传 TTL 兜底。
  if (bucket && preparedFiles.length > 0) {
    const sourceKeys = Array.from(new Set(preparedFiles.map((file) => file.fileId)));
    await bucket.addDeleteJob({ keys: sourceKeys }).catch((cleanupError) => {
      logger.warn('Failed to enqueue source temp file cleanup after createWithFiles commit', {
        teamId,
        datasetId: String(datasetId),
        count: sourceKeys.length,
        error: cleanupError
      });
    });
  }

  await enqueueDatasetTrainingBatch({
    teamId,
    collectionIds: createdCollections.map(({ _id }) => _id)
  });

  // Track and audit log
  pushTrack.createDataset({
    type: DatasetTypeEnum.dataset,
    teamId,
    tmbId
  });

  (async () => {
    addAuditLog({
      tmbId,
      teamId,
      event: AuditEventEnum.CREATE_DATASET,
      resources: [
        buildDatasetAuditResource({
          _id: result.datasetId,
          name,
          avatar,
          type: DatasetTypeEnum.dataset
        })
      ],
      params: {
        datasetName: name,
        datasetType: getI18nDatasetType(DatasetTypeEnum.dataset)
      }
    });
  })();

  // 新知识库下每个文件都是一条集合，按「一个文件一条日志」逐条记录
  if (createdCollections.length > 0) {
    void addAuditLogs(
      createdCollections.map((file) =>
        formatCollectionCreateAuditLog({
          teamId,
          tmbId,
          datasetId: result.datasetId,
          collection: {
            _id: file._id,
            name: file.name,
            type: DatasetCollectionTypeEnum.file
          },
          // 新建知识库的集合都落在根目录，没有父级路径需要展开
          location: name
        })
      )
    );
  }

  return CreateDatasetWithFilesResponseSchema.parse(result);
}

export default NextAPI(handler);
