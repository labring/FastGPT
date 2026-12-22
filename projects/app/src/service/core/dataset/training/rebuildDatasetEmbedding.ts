import { runRebuild } from '@fastgpt/service/core/dataset/training/rebuild';
import { isImageEmbeddingModel } from '@fastgpt/global/core/ai/model/utils';
import type { EmbeddingModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { DatasetAuditEventEnum } from '@fastgpt/global/core/dataset/audit/constants/event';
import { buildDatasetAuditResource } from '@fastgpt/global/support/user/audit/type';
import type { ModelHandle } from '@fastgpt/service/core/ai/model/catalog/handle';
import {
  computeDatasetModelIssues,
  createReferenceModelLookup
} from '@fastgpt/service/core/ai/model/issue';
import { getTrainingAuditModelLabel } from '@fastgpt/service/core/dataset/audit/training';
import { registerDatasetEmbeddingSwitch } from '@fastgpt/service/core/dataset/training/orchestration';
import { addAuditLog } from '@fastgpt/service/support/user/audit/util';

/** 复用索引切换的事务、训练投递和审计，目标模型由入口鉴权。 */
export const rebuildDatasetEmbedding = async ({
  teamId,
  tmbId,
  datasetId,
  vectorModel,
  modelHandle,
  expectedModelId,
  onRegistered
}: {
  teamId: string;
  tmbId: string;
  datasetId: string;
  vectorModel: EmbeddingModelDataType;
  modelHandle: Pick<ModelHandle, 'findModelData' | 'getAllModels'>;
  expectedModelId?: string;
  /** 仅在换模登记确认提交后记录批量映射，后续准备失败仍能审计已生效的变更。 */
  onRegistered?: () => void;
}) => {
  const lookup = createReferenceModelLookup(modelHandle.getAllModels());
  const { dataset, oldModelReference, task, scope } = await registerDatasetEmbeddingSwitch({
    teamId,
    tmbId,
    datasetId,
    vectorModelId: vectorModel.modelId,
    supportsImageEmbedding: isImageEmbeddingModel(vectorModel),
    expectedModelId,
    computeModelIssues: (dataset) => computeDatasetModelIssues(dataset, lookup)
  });

  onRegistered?.();

  // 沿用入口鉴权时的目录，旧模型删除后仍可使用持久化的引用展示。
  const oldModel = getTrainingAuditModelLabel({
    reference: oldModelReference,
    model: modelHandle.findModelData(oldModelReference)
  });
  const newModel = getTrainingAuditModelLabel({
    reference: { modelId: vectorModel.modelId, model: vectorModel.model },
    model: vectorModel
  });
  addAuditLog({
    tmbId,
    teamId,
    event: DatasetAuditEventEnum.DATASET_INDEX_REBUILD,
    resources: [buildDatasetAuditResource(dataset)],
    params: {
      datasetName: dataset.name,
      oldModelName: oldModel.modelName,
      newModelName: newModel.modelName,
      oldModelId: oldModel.modelId,
      newModelId: newModel.modelId
    }
  });
  // 模型已经生效，审计不依赖后续批次是否都能由本次请求完成。
  await runRebuild({ scope, task });
};
