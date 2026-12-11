import { NextAPI } from '@/service/middleware/entry';
import {
  filterApiDatasetServerPublicData,
  isPermissionSyncDataset
} from '@fastgpt/global/core/dataset/apiDataset/utils';
import {
  GetDatasetDetailQuerySchema,
  GetDatasetDetailResponseSchema,
  type GetDatasetDetailResponse
} from '@fastgpt/global/openapi/core/dataset/api';
import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { getTeamModelHandle } from '@fastgpt/service/core/ai/model/catalog/service';
import { desensitizeModel } from '@fastgpt/service/core/ai/model/transform';
import { getDatasetSyncDatasetStatus } from '@fastgpt/service/core/dataset/datasetSync';
import { getDatasetPermissionSyncStatus } from '@fastgpt/service/core/dataset/datasetPermissionSync';
import { getDatasetModelReference } from '@fastgpt/service/core/dataset/model';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { hasDatasetTrainingTask } from '@fastgpt/service/core/dataset/training/orchestration';
import { LEGACY_SYSTEM_ROOT_API_FILE_ID } from '@fastgpt/service/core/dataset/apiDataset/utils';
import { authDataset } from '@fastgpt/service/support/permission/dataset/auth';

async function handler(req: ApiRequestProps): Promise<GetDatasetDetailResponse> {
  const { id: datasetId } = parseApiInput({ req, querySchema: GetDatasetDetailQuerySchema }).query;

  // 凭证校验
  const { dataset, permission } = await authDataset({
    req,
    authToken: true,
    authApiKey: true,
    datasetId,
    per: ReadPermissionVal
  });

  const [{ status, errorMsg }, hasTrainingTask, hasLegacySystemRoot, permissionSyncStatus] =
    await Promise.all([
      getDatasetSyncDatasetStatus(datasetId),
      hasDatasetTrainingTask({ teamId: dataset.teamId, datasetId }),
      // 升级过渡期兼容：未执行手动清理迁移前，存量 SYSTEM_ROOT 哨兵等价于 syncAll = true。
      dataset.apiDatasetServer && !dataset.syncAll
        ? injectRepo(DatasetCollectionRepoToken).findIdByApiFileId({
            teamId: String(dataset.teamId),
            datasetId: String(dataset._id),
            apiFileId: LEGACY_SYSTEM_ROOT_API_FILE_ID
          })
        : null,
      // 只有开启同步才有状态可报；关闭时连队列都不查
      isPermissionSyncDataset(dataset.apiDatasetServer)
        ? getDatasetPermissionSyncStatus(datasetId)
        : Promise.resolve(undefined)
    ]);
  const modelHandle = await getTeamModelHandle({ teamId: String(dataset.teamId) });
  const vectorModel = modelHandle.findModelData(getDatasetModelReference(dataset, 'embedding'), {
    type: 'embedding'
  });
  const agentModel = modelHandle.findModelData(getDatasetModelReference(dataset, 'agent'), {
    type: 'llm'
  });
  const vlmModel = modelHandle.findModelData(getDatasetModelReference(dataset, 'vlm'), {
    type: 'llm',
    vision: true
  });

  return GetDatasetDetailResponseSchema.parse({
    ...dataset,
    syncAll: Boolean(dataset.syncAll) || Boolean(hasLegacySystemRoot),
    status,
    hasTrainingTask,
    errorMsg,
    permission,
    ...(permissionSyncStatus
      ? {
          permissionSyncStatus: permissionSyncStatus.status,
          permissionSyncErrorMsg: permissionSyncStatus.errorMsg
        }
      : {}),
    vectorModel: vectorModel ? desensitizeModel(vectorModel) : undefined,
    agentModel: agentModel ? desensitizeModel(agentModel) : undefined,
    vlmModel: vlmModel ? desensitizeModel(vlmModel) : undefined,
    apiDatasetServer: filterApiDatasetServerPublicData(dataset.apiDatasetServer)
  });
}

export default NextAPI(handler);
