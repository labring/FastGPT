import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { NextAPI } from '@/service/middleware/entry';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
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
import { runInTransaction, withMongoCommitTimeout } from '@fastgpt/dal/db/transaction';
import type { DialectAwareRepoToken } from '@fastgpt/dal/db/types';
import { isProVersion } from '@fastgpt/service/common/system/constants';
import { getTeamModelHandle } from '@fastgpt/service/core/ai/model/catalog/service';

import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { S3PrivateBucket } from '@fastgpt/service/common/s3/buckets/private';
import { getS3AvatarSource, S3AvatarSource } from '@fastgpt/service/common/s3/sources/avatar';
import { isAuthorizedTempFileS3Key } from '@fastgpt/service/common/s3/sources/temp/key';
import { getFileS3Key } from '@fastgpt/service/common/s3/utils';
import { checkCreateResourceParent } from '@fastgpt/service/common/parentFolder/depth';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  createCollectionAndInsertData,
  prepareCollectionInsertInput,
  resolveCreateCollectionAndInsertTxRepos
} from '@fastgpt/service/core/dataset/collection/controller';
import { buildDatasetModelFields } from '@fastgpt/service/core/dataset/model';
import { enqueueDatasetTrainingBatch } from '@fastgpt/service/core/dataset/training/runtime';
import { createResourceDefaultCollaborators } from '@fastgpt/service/support/permission/controller';
import { authDataset } from '@fastgpt/service/support/permission/dataset/auth';
import { getAuthorizedModelIds } from '@fastgpt/service/support/permission/model/auth';
import {
  checkTeamDatasetLimit,
  withTeamResourceQuotaLock
} from '@fastgpt/service/support/permission/teamLimit';
import { authUserPer } from '@fastgpt/service/support/permission/user/auth';
import {
  assertActiveMemberInTx,
  resolveMemberWriteCheckModeFromAuthType,
  withMemberResourceWriteBarrier
} from '@fastgpt/service/support/user/memberWriteBarrier';
import {
  addAuditLog,
  addAuditLogs,
  getI18nDatasetType
} from '@fastgpt/service/support/user/audit/util';
import { buildDatasetAuditResource } from '@fastgpt/global/support/user/audit/type';
import { formatCollectionCreateAuditLog } from '@fastgpt/service/core/dataset/audit/collection';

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
    audioModelId,
    videoModelId,
    sangforFileParseConfig
  } = datasetParams;

  const { teamId, tmbId, isRoot, authType } = parentId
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

  const datasetRepo = injectRepo(DatasetRepoToken);
  await checkCreateResourceParent({
    parentId,
    findResource: (id) =>
      datasetRepo.findParentLinkById({ id: String(id), teamId: String(teamId) }),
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
  const hasAudioModelInput = typeof audioModelId === 'string' && audioModelId.length > 0;
  const hasVideoModelInput = typeof videoModelId === 'string' && videoModelId.length > 0;
  if ((hasAudioModelInput || hasVideoModelInput) && !isProVersion()) {
    return Promise.reject(CommonErrEnum.unAuthFile);
  }
  const audioModelData = modelHandle.getModelData(
    { modelId: audioModelId },
    { type: 'llm', audio: true, optional: true, authorizedIds }
  );
  const videoModelData = modelHandle.getModelData(
    { modelId: videoModelId },
    { type: 'llm', video: true, optional: true, authorizedIds }
  );

  // fileId 由客户端传入，必须先绑定到当前团队，避免把其他团队的临时对象移入本团队。
  for (const file of files) {
    if (!isAuthorizedTempFileS3Key({ key: file.fileId, teamId })) {
      return Promise.reject(CommonErrEnum.unAuthFileKey);
    }
  }

  // 预生成 datasetId 并将 S3 复制移出配额锁与 Mongo 事务：
  // 目标副本带 24h temporary TTL，由事务内 createCollectionAndInsertData 原子移除转永久；
  // 原临时文件自带上传 TTL 兜底，不提前删除，避免超额或事务回滚导致原文件丢失无法重试。
  const datasetId = createEntityId();
  const preparedFiles = files.map((file) => ({
    fileId: file.fileId,
    name: file.name,
    newKey: getFileS3Key.dataset({
      datasetId: String(datasetId),
      filename: file.name
    }).fileKey
  }));
  const repos: DialectAwareRepoToken[] = [
    ...new Set<DialectAwareRepoToken>([
      TeamMemberRepoToken,
      DatasetRepoToken,
      ResourcePermissionRepoToken,
      ...preparedFiles.flatMap((file) =>
        resolveCreateCollectionAndInsertTxRepos({
          datasetId,
          fileId: file.newKey
        })
      ),
      ...(S3AvatarSource.extractManagedKey(avatar) ? [S3TtlRepoToken] : [])
    ])
  ];
  // 在 S3 copy 外部副作用之前完成方言预检，防止混合模式拒绝事务前泄漏副本。
  const txOptions = withMongoCommitTimeout(repos);

  const datasetModelFields = buildDatasetModelFields({
    agent: agentModelData,
    embedding: vectorModelData,
    vlm: vlmModelData,
    audio: audioModelData,
    video: videoModelData
  });
  const sharedCollectionTemplate = {
    datasetId,
    teamId,
    tmbId,
    type: DatasetCollectionTypeEnum.file,
    trainingType: DatasetCollectionDataProcessModeEnum.chunk,
    chunkTriggerType: ChunkTriggerConfigTypeEnum.minSize,
    chunkTriggerMinSize: 1000,
    chunkSettingMode: ChunkSettingModeEnum.auto,
    chunkSplitMode: DataChunkSplitModeEnum.paragraph,
    chunkSize: 1024,
    indexSize: 512,
    customPdfParse: false
  } as const;

  if (preparedFiles.length > 0) {
    // 锁外乐观预检：已达上限时快速拒绝，避免先做无效 S3 拷贝。
    await checkTeamDatasetLimit(teamId);
    const bucket = new S3PrivateBucket();
    for (const file of preparedFiles) {
      await bucket.copy({
        from: file.fileId,
        to: file.newKey,
        options: { temporary: true }
      });
    }
  }

  // 在进入写屏障、配额锁与事务之前完成一次模型配置与向量容量预检，避免事务内按文件重复访问外部向量统计。
  const sharedPreparedCollectionInput =
    preparedFiles.length > 0
      ? await prepareCollectionInsertInput({
          dataset: {
            _id: datasetId,
            parentId: parentId ? String(parentId) : null,
            name,
            teamId: String(teamId),
            tmbId: String(tmbId),
            ...datasetModelFields,
            avatar,
            intro: '',
            type: DatasetTypeEnum.dataset,
            updateTime: new Date(),
            inheritPermission: true
          },
          modelAuthContext: { modelHandle, authorizedIds },
          createCollectionParams: {
            ...sharedCollectionTemplate,
            name: preparedFiles[0].name,
            fileId: preparedFiles[0].newKey,
            metadata: {
              relatedImgId: preparedFiles[0].newKey
            }
          }
        })
      : undefined;

  const memberWriteCheckMode = resolveMemberWriteCheckModeFromAuthType(authType);
  // 锁顺序：成员写屏障 → 配额锁 → DB 事务；上方 S3 拷贝与向量容量统计均保持在屏障之外避免长占位。
  const { response: result, createdCollections } = await withMemberResourceWriteBarrier({
    teamId,
    tmbId,
    fn: (barrier) =>
      withTeamResourceQuotaLock({ teamId, resource: 'dataset' }, async (lease) => {
        await checkTeamDatasetLimit(teamId);

        return runInTransaction(async (tx) => {
          await assertActiveMemberInTx({
            teamId,
            tmbId,
            tx,
            mode: memberWriteCheckMode
          });

          // 1. Create dataset
          const dataset = await datasetRepo.create({
            data: {
              _id: datasetId,
              parentId: parentId ? String(parentId) : null,
              name,
              teamId: String(teamId),
              tmbId: String(tmbId),
              ...datasetModelFields,
              avatar,
              intro: '',
              type: DatasetTypeEnum.dataset,
              ...(sangforFileParseConfig && { sangforFileParseConfig })
            },
            tx
          });

          // 2. Create permission
          await createResourceDefaultCollaborators({
            resource: dataset,
            resourceType: PerResourceTypeEnum.dataset,
            tmbId,
            tx
          });

          // 3. Refresh avatar (remove temporary TTL in the same transaction)
          await getS3AvatarSource().refreshAvatar(avatar, undefined, tx);

          // 4. Create collections and atomically remove temporary TTL of copied dataset files
          const collections: Array<{ _id: string; name: string }> = [];

          for (const file of preparedFiles) {
            const collectionParams = {
              ...sharedCollectionTemplate,
              datasetId: dataset._id,
              name: file.name,
              fileId: file.newKey,
              metadata: {
                relatedImgId: file.newKey
              }
            };
            const { collectionId } = await createCollectionAndInsertData({
              dataset,
              modelAuthContext: { modelHandle, authorizedIds },
              createCollectionParams: collectionParams,
              ...(sharedPreparedCollectionInput
                ? {
                    prepared: {
                      ...sharedPreparedCollectionInput,
                      formatCreateCollectionParams: {
                        ...sharedPreparedCollectionInput.formatCreateCollectionParams,
                        datasetId: dataset._id,
                        fileId: file.newKey,
                        metadata: {
                          relatedImgId: file.newKey
                        }
                      }
                    }
                  }
                : {}),
              tx
            });
            collections.push({ _id: collectionId, name: file.name });
          }

          await barrier.verifyValid();
          lease.assertValid();

          return {
            response: {
              datasetId: String(dataset._id),
              name: dataset.name,
              avatar: dataset.avatar,
              vectorModel: {
                modelId: vectorModelData.modelId,
                model: vectorModelData.model
              }
            },
            createdCollections: collections
          };
        }, txOptions);
      })
  });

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
