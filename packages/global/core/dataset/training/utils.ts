import { type EmbeddingModelDataType, type LLMModelDataType } from '../../ai/model/schema';
import {
  ChunkSettingModeEnum,
  DataChunkSplitModeEnum,
  DatasetCollectionDataProcessModeEnum,
  ParagraphChunkAIModeEnum
} from '../constants';
import {
  datasetTrainingPausedStatuses,
  type ChunkSettingsType,
  type DatasetCollectionTrainingPausedStatus
} from '../type';
import { cloneDeep } from 'lodash-es';

/** 判断集合训练状态是否处于团队额度暂停态。 */
export const isDatasetTrainingPausedStatus = (
  status: unknown
): status is DatasetCollectionTrainingPausedStatus =>
  (datasetTrainingPausedStatuses as readonly unknown[]).includes(status);

/** 提取集合的暂停状态；非暂停态返回 undefined。 */
export const getDatasetTrainingPausedStatus = (
  status: unknown
): DatasetCollectionTrainingPausedStatus | undefined =>
  isDatasetTrainingPausedStatus(status) ? status : undefined;

export const minChunkSize = 64; // min index and chunk size
export const maxPreviewChunkCount = 50_000;

type ChunkLLMModelType = Pick<LLMModelDataType, 'config'>;
type IndexEmbeddingModelType = Pick<EmbeddingModelDataType, 'config'>;

// Chunk size
export const chunkAutoChunkSize = 1000;
export const getMaxChunkSize = (model: ChunkLLMModelType) => {
  const { maxContext, maxResponse } = model.config;
  return Math.max(maxContext - maxResponse, 2000);
};

// QA
export const defaultMaxChunkSize = 8000;
export const getLLMDefaultChunkSize = (model?: ChunkLLMModelType) => {
  if (!model) return defaultMaxChunkSize;
  const { maxContext, maxResponse } = model.config;
  return Math.max(Math.min(maxContext - maxResponse, defaultMaxChunkSize), 2000);
};

export const getLLMMaxChunkSize = (model?: ChunkLLMModelType) => {
  if (!model) return 8000;
  return Math.max(model.config.maxContext, 4000);
};

// Index size
export const getMaxIndexSize = (model?: IndexEmbeddingModelType) => {
  if (!model) return 512;
  return model.config.maxToken || 512;
};
export const getAutoIndexSize = (model?: IndexEmbeddingModelType) => {
  if (!model) return 512;
  return model.config.defaultToken || 512;
};

const indexSizeSelectList = [
  {
    label: '64',
    value: 64
  },
  {
    label: '128',
    value: 128
  },
  {
    label: '256',
    value: 256
  },
  {
    label: '512',
    value: 512
  },
  {
    label: '768',
    value: 768
  },
  {
    label: '1024',
    value: 1024
  },
  {
    label: '1536',
    value: 1536
  },
  {
    label: '2048',
    value: 2048
  },
  {
    label: '3072',
    value: 3072
  },
  {
    label: '4096',
    value: 4096
  },
  {
    label: '5120',
    value: 5120
  },
  {
    label: '6144',
    value: 6144
  },
  {
    label: '7168',
    value: 7168
  },
  {
    label: '8192',
    value: 8192
  }
];
export const getIndexSizeSelectList = (max = 512) => {
  return indexSizeSelectList.filter((item) => item.value <= max);
};

// Compute
export const computedCollectionChunkSettings = <T extends ChunkSettingsType>({
  llmModel,
  vectorModel,
  ...data
}: {
  llmModel?: ChunkLLMModelType;
  vectorModel?: IndexEmbeddingModelType;
} & T): T => {
  const {
    trainingType = DatasetCollectionDataProcessModeEnum.chunk,
    chunkSettingMode = ChunkSettingModeEnum.auto,
    chunkSplitMode,
    chunkSize,
    paragraphChunkDeep = 5,
    indexSize,
    autoIndexes
  } = data;
  const cloneChunkSettings = cloneDeep(data) as T;

  if (trainingType !== DatasetCollectionDataProcessModeEnum.qa) {
    delete cloneChunkSettings.qaPrompt;
  }

  // Format training type indexSize/chunkSize
  const trainingModeSize: {
    autoChunkSize: number;
    autoIndexSize: number;
    chunkSize?: number;
    indexSize?: number;
  } = (() => {
    if (trainingType === DatasetCollectionDataProcessModeEnum.qa) {
      return {
        autoChunkSize: getLLMDefaultChunkSize(llmModel),
        autoIndexSize: getMaxIndexSize(vectorModel),
        chunkSize,
        indexSize: getMaxIndexSize(vectorModel)
      };
    } else if (autoIndexes) {
      return {
        autoChunkSize: chunkAutoChunkSize,
        autoIndexSize: getAutoIndexSize(vectorModel),
        chunkSize,
        indexSize
      };
    } else {
      return {
        autoChunkSize: chunkAutoChunkSize,
        autoIndexSize: getAutoIndexSize(vectorModel),
        chunkSize,
        indexSize
      };
    }
  })();

  if (chunkSettingMode === ChunkSettingModeEnum.auto) {
    cloneChunkSettings.chunkSplitMode = DataChunkSplitModeEnum.paragraph;
    cloneChunkSettings.paragraphChunkAIMode = ParagraphChunkAIModeEnum.forbid;
    cloneChunkSettings.paragraphChunkDeep = 5;
    cloneChunkSettings.paragraphChunkMinSize = 100;
    cloneChunkSettings.chunkSize = trainingModeSize.autoChunkSize;
    cloneChunkSettings.indexSize = trainingModeSize.autoIndexSize;

    cloneChunkSettings.chunkSplitter = undefined;
  } else {
    cloneChunkSettings.paragraphChunkDeep =
      chunkSplitMode === DataChunkSplitModeEnum.paragraph ? paragraphChunkDeep : 0;

    cloneChunkSettings.chunkSize = trainingModeSize.chunkSize
      ? Math.min(trainingModeSize.chunkSize ?? chunkAutoChunkSize, getLLMMaxChunkSize(llmModel))
      : undefined;
    cloneChunkSettings.indexSize = trainingModeSize.indexSize;
  }

  return cloneChunkSettings;
};
