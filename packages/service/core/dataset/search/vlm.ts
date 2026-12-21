import type { ModelHandle } from '../../ai/model/catalog/handle';
import { getDatasetModelReference } from '../model';

/**
 * 搜索的视觉能力是可选增强：按知识库顺序选择第一个启用且支持视觉的模型。
 * 缺失、停用、类型不符和空配置均跳过，全部不可用时返回 undefined；不影响训练的严格校验。
 */
export const findFirstDatasetSearchVlmModel = (
  datasets: Parameters<typeof getDatasetModelReference>[0][],
  modelHandle: ModelHandle
) => {
  for (const dataset of datasets) {
    const model = modelHandle.findModelData(getDatasetModelReference(dataset, 'vlm'), {
      type: 'llm',
      vision: true
    });
    if (model?.isActive) return model;
  }
};

