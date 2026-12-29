import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { NextAPI } from '@/service/middleware/entry';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  CreateDatasetBodySchema,
  CreateDatasetResponseSchema,
  type CreateDatasetResponse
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
import { buildDatasetModelFields } from '@fastgpt/service/core/dataset/model';
import { prepareExternalDatasetConfigForSave } from '@fastgpt/service/core/dataset/externalDataset/plugins';

import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { getS3AvatarSource, S3AvatarSource } from '@fastgpt/service/common/s3/sources/avatar';
import { getFolderAncestorIdsFromParentId } from '@fastgpt/service/common/parentFolder/ancestorIds';
import { checkCreateResourceParent } from '@fastgpt/service/common/parentFolder/depth';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { createResourceDefaultCollaborators } from '@fastgpt/service/support/permission/controller';
import { authDataset } from '@fastgpt/service/support/permission/dataset/auth';
import { getAuthorizedModelIds } from '@fastgpt/service/support/permission/model/auth';
import {
  checkTeamDatasetFolderLimit,
  checkTeamDatasetLimit,
  withTeamResourceQuotaLock
} from '@fastgpt/service/support/permission/teamLimit';
import { authUserPer } from '@fastgpt/service/support/permission/user/auth';
import {
  assertActiveMemberInTx,
  resolveMemberWriteCheckModeFromAuthType,
  withMemberResourceWriteBarrier
} from '@fastgpt/service/support/user/memberWriteBarrier';
import { addAuditLog, getI18nDatasetType } from '@fastgpt/service/support/user/audit/util';
import { buildDatasetAuditResource } from '@fastgpt/global/support/user/audit/type';

async function handler(req: ApiRequestProps): Promise<CreateDatasetResponse> {
  const {
    parentId,
    name,
    intro,
    type = DatasetTypeEnum.dataset,
    avatar,
    vectorModelId,
    vectorModel,
    agentModelId,
    agentModel,
    vlmModelId,
    vlmModel,
    audioModelId,
    videoModelId,
    apiDatasetServer,
    externalDatasetConfig: incomingExternalDatasetConfig,
    sangforFileParseConfig,
    inheritPermission
  } = parseApiInput({ req, bodySchema: CreateDatasetBodySchema }).body;

  // auth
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
    isFolder: type === DatasetTypeEnum.folder,
    isFolderType: (parentType) => parentType === DatasetTypeEnum.folder
  });

  const isExternalDataset = type === DatasetTypeEnum.externalDataset;
  // 音频/视频理解模型仅商业版通用知识库可用且默认为空，仅显式传入非空 ID 时校验商业版、库类型、能力与权限。
  const hasAudioModelInput = typeof audioModelId === 'string' && audioModelId.length > 0;
  const hasVideoModelInput = typeof videoModelId === 'string' && videoModelId.length > 0;
  if (hasAudioModelInput || hasVideoModelInput) {
    if (!isProVersion()) {
      return Promise.reject(CommonErrEnum.unAuthFile);
    }
    if (type !== DatasetTypeEnum.dataset) {
      return Promise.reject(CommonErrEnum.invalidParams);
    }
  }
  if (
    isExternalDataset &&
    (!incomingExternalDatasetConfig || apiDatasetServer || sangforFileParseConfig)
  ) {
    return Promise.reject(CommonErrEnum.invalidParams);
  }
  const preparedExternalDataset = isExternalDataset
    ? await prepareExternalDatasetConfigForSave({
        incoming: incomingExternalDatasetConfig!
      })
    : undefined;

  const isFolder = type === DatasetTypeEnum.folder;
  // check model valid & permission (第三方只读知识库不依赖本地向量/文本/视觉/音视频模型)
  const datasetModelFields = isExternalDataset
    ? {}
    : await (async () => {
        const modelHandle = await getTeamModelHandle({ teamId });
        const authorizedIds = await getAuthorizedModelIds({
          actor: { teamId, tmbId, isRoot },
          handle: modelHandle
        });
        const vectorModelStore =
          modelHandle.getModelData(
            { modelId: vectorModelId, model: vectorModel },
            { type: 'embedding', optional: true, authorizedIds }
          ) ?? modelHandle.getDefaultModelData('embedding', { authorizedIds });
        const agentModelStore =
          modelHandle.getModelData(
            { modelId: agentModelId, model: agentModel },
            { type: 'llm', optional: true, authorizedIds }
          ) ?? modelHandle.getDefaultModelData('llm', { authorizedIds });
        // 显式空值表示“不设置”，不能再补系统默认或按旧名称恢复；仅未传引用时沿用默认（无权限默认 VLM 自动降级为 undefined）。
        const vlmModelStore = (() => {
          if (vlmModelId !== undefined)
            return modelHandle.getModelData(
              { modelId: vlmModelId },
              { type: 'llm', vision: true, optional: true, authorizedIds }
            );
          if (vlmModel !== undefined)
            return modelHandle.getModelData(
              { model: vlmModel },
              { type: 'llm', vision: true, optional: true, authorizedIds }
            );
          return modelHandle.getDefaultModelData('datasetImageLLM', { authorizedIds });
        })();
        const audioModelStore = modelHandle.getModelData(
          { modelId: audioModelId },
          { type: 'llm', audio: true, optional: true, authorizedIds }
        );
        const videoModelStore = modelHandle.getModelData(
          { modelId: videoModelId },
          { type: 'llm', video: true, optional: true, authorizedIds }
        );

        return buildDatasetModelFields({
          agent: agentModelStore,
          embedding: vectorModelStore,
          vlm: vlmModelStore,
          audio: audioModelStore,
          video: videoModelStore,
          isFolder
        });
      })();

  const memberWriteCheckMode = resolveMemberWriteCheckModeFromAuthType(authType);
  const datasetId = await withMemberResourceWriteBarrier({
    teamId,
    tmbId,
    fn: (barrier) =>
      withTeamResourceQuotaLock(
        { teamId, resource: isFolder ? 'datasetFolder' : 'dataset' },
        async (lease) => {
          // 目录和知识库分别计入不同配额，在配额锁内校验并持续持有至事务提交完成。
          if (isFolder) {
            await checkTeamDatasetFolderLimit({ teamId });
          } else {
            await checkTeamDatasetLimit(teamId);
          }

          const repos: DialectAwareRepoToken[] = [
            TeamMemberRepoToken,
            DatasetRepoToken,
            ResourcePermissionRepoToken,
            ...(S3AvatarSource.extractManagedKey(avatar) ? [S3TtlRepoToken] : [])
          ];

          return runInTransaction(async (tx) => {
            await assertActiveMemberInTx({
              teamId,
              tmbId,
              tx,
              mode: memberWriteCheckMode
            });

            const ancestorIds = isFolder
              ? await getFolderAncestorIdsFromParentId({
                  parentId: parentId ? String(parentId) : null,
                  findFolder: (id) =>
                    datasetRepo.findParentLinkById({
                      id: String(id),
                      teamId: String(teamId),
                      folderOnly: true,
                      tx
                    })
                })
              : undefined;
            const dataset = await datasetRepo.create({
              data: {
                parentId: parentId ? String(parentId) : null,
                ...(ancestorIds ? { ancestorIds } : {}),
                name,
                intro,
                teamId: String(teamId),
                tmbId: String(tmbId),
                ...datasetModelFields,
                avatar: avatar ?? preparedExternalDataset?.pluginDetail.icon,
                type,
                ...(!isExternalDataset && apiDatasetServer ? { apiDatasetServer } : {}),
                ...(preparedExternalDataset && {
                  externalDatasetConfig: preparedExternalDataset.config
                }),
                // 创建即开启同步时，collection 权限同步置位，避免「同步已开但读路径未启用」；
                // folder 与 externalDataset 不开启 collection 权限。
                ...(!isExternalDataset &&
                  apiDatasetServer?.permissionSync === true &&
                  !isFolder && { collectionPermissionEnabled: true }),
                ...(!isExternalDataset && sangforFileParseConfig && { sangforFileParseConfig }),
                // folder 与普通知识库均支持独立态创建；未传时 schema 已按继承态解析。
                inheritPermission
              },
              tx
            });

            await createResourceDefaultCollaborators({
              resource: dataset,
              resourceType: PerResourceTypeEnum.dataset,
              tmbId,
              tx
            });

            await getS3AvatarSource().refreshAvatar(avatar, undefined, tx);
            await barrier.verifyValid();
            lease.assertValid();

            return dataset._id;
          }, withMongoCommitTimeout(repos));
        }
      )
  });

  pushTrack.createDataset({
    type,
    teamId,
    tmbId
  });

  (async () => {
    addAuditLog({
      tmbId,
      teamId,
      event: AuditEventEnum.CREATE_DATASET,
      resources: [buildDatasetAuditResource({ _id: datasetId, name, avatar, type })],
      params: {
        datasetName: name,
        datasetType: getI18nDatasetType(type)
      }
    });
  })();

  return CreateDatasetResponseSchema.parse(datasetId);
}
export default NextAPI(handler);
