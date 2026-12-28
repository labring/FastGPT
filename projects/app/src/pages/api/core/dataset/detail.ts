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
import { getLocale } from '@fastgpt/service/common/middle/i18n';
import { getTeamModelHandle } from '@fastgpt/service/core/ai/model/catalog/service';
import { desensitizeModel } from '@fastgpt/service/core/ai/model/transform';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { getDatasetSyncDatasetStatus } from '@fastgpt/service/core/dataset/datasetSync';
import { getDatasetPermissionSyncStatus } from '@fastgpt/service/core/dataset/datasetPermissionSync';
import { resolveExternalDatasetRuntimeMeta } from '@fastgpt/service/core/dataset/externalDataset/service';
import { getDatasetModelReference } from '@fastgpt/service/core/dataset/model';
import { hasDatasetTrainingTask } from '@fastgpt/service/core/dataset/training/orchestration';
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

  const lang = req.headers ? getLocale(req) : undefined;
  const isExternalDataset = dataset.type === DatasetTypeEnum.externalDataset;
  const [{ status, errorMsg }, hasTrainingTask, permissionSyncStatus, externalRuntime] =
    await Promise.all([
      isExternalDataset
        ? Promise.resolve({ status: 'active' as const, errorMsg: undefined })
        : getDatasetSyncDatasetStatus(datasetId),
      isExternalDataset
        ? Promise.resolve(false)
        : hasDatasetTrainingTask({ teamId: dataset.teamId, datasetId }),
      // 只有开启同步才有状态可报；关闭时连队列都不查
      isPermissionSyncDataset(dataset.apiDatasetServer)
        ? getDatasetPermissionSyncStatus(datasetId)
        : Promise.resolve(undefined),
      isExternalDataset
        ? resolveExternalDatasetRuntimeMeta({ config: dataset.externalDatasetConfig, lang })
        : Promise.resolve(undefined)
    ]);
  const modelHandle = isExternalDataset
    ? undefined
    : await getTeamModelHandle({ teamId: String(dataset.teamId) });
  const vectorModel = modelHandle?.findModelData(getDatasetModelReference(dataset, 'embedding'), {
    type: 'embedding'
  });
  const agentModel = modelHandle?.findModelData(getDatasetModelReference(dataset, 'agent'), {
    type: 'llm'
  });
  const vlmModel = modelHandle?.findModelData(getDatasetModelReference(dataset, 'vlm'), {
    type: 'llm',
    vision: true
  });
  const audioModel = modelHandle?.findModelData(getDatasetModelReference(dataset, 'audio'), {
    type: 'llm',
    audio: true
  });
  const videoModel = modelHandle?.findModelData(getDatasetModelReference(dataset, 'video'), {
    type: 'llm',
    video: true
  });

  return GetDatasetDetailResponseSchema.parse({
    ...dataset,
    syncAll: Boolean(dataset.syncAll),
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
    audioModel: audioModel ? desensitizeModel(audioModel) : undefined,
    videoModel: videoModel ? desensitizeModel(videoModel) : undefined,
    apiDatasetServer: filterApiDatasetServerPublicData(dataset.apiDatasetServer),
    ...(isExternalDataset
      ? {
          externalDatasetConfig: externalRuntime?.sanitizedConfig,
          externalDatasetMeta: externalRuntime?.meta
        }
      : {})
  });
}

export default NextAPI(handler);
