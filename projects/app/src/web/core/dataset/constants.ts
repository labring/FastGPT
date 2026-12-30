import { defaultQAModels, defaultVectorModels } from '@fastgpt/global/core/ai/constants';
import {
  CollectionTrainingStatusEnum,
  DatasetCollectionDataProcessModeEnum,
  DatasetCollectionTypeEnum,
  DatasetTypeEnum,
  DatasetTypeMap,
  DatasetStatusEnum
} from '@fastgpt/global/core/dataset/constants';
import type { DatasetCollectionItemType, DatasetItemType } from '@fastgpt/global/core/dataset/type';
import { DatasetPermission } from '@fastgpt/global/support/permission/dataset/controller';
import { i18nT } from '@fastgpt/global/common/i18n/utils';

export const defaultDatasetDetail: DatasetItemType = {
  _id: '',
  parentId: '',
  userId: '',
  teamId: '',
  tmbId: '',
  updateTime: new Date(),
  type: DatasetTypeEnum.dataset,
  avatar: '/icon/logo.svg',
  name: '',
  intro: '',
  status: DatasetStatusEnum.active,
  hasTrainingTask: false,
  permission: new DatasetPermission(),
  vectorModel: defaultVectorModels[0],
  agentModel: defaultQAModels[0],
  inheritPermission: true
};

export const defaultCollectionDetail: DatasetCollectionItemType = {
  _id: '',
  teamId: '',
  tmbId: '',
  datasetId: '',
  dataset: {
    _id: '',
    parentId: '',
    userId: '',
    teamId: '',
    tmbId: '',
    createTime: new Date(),
    updateTime: new Date(),
    type: DatasetTypeEnum.dataset,
    avatar: '/icon/logo.svg',
    name: '',
    intro: '',
    vectorModel: defaultVectorModels[0].model,
    agentModel: defaultQAModels[0].model,
    inheritPermission: true
  },
  tags: [],
  parentId: '',
  name: '',
  type: DatasetCollectionTypeEnum.file,
  updateTime: new Date(),
  sourceName: '',
  sourceId: '',
  createTime: new Date(),
  trainingType: DatasetCollectionDataProcessModeEnum.chunk,
  chunkSize: 0,
  indexSize: 512,
  permission: new DatasetPermission(),
  indexAmount: 0,
  trainingAmount: 0,
  activeTrainingAmount: 0,
  finalErrorAmount: 0,
  hasError: false,
  slowestTrainingStatus: CollectionTrainingStatusEnum.ready
};

export const TrainingProcess = {
  waiting: {
    label: i18nT('dataset:process.Waiting'),
    value: 'waiting'
  },
  parsing: {
    label: i18nT('dataset:process.Parsing'),
    value: 'parsing'
  },
  parseImage: {
    label: i18nT('dataset:process.Parse_Image'),
    value: 'parseImage'
  },
  getQA: {
    label: i18nT('dataset:process.Get QA'),
    value: 'getQA'
  },
  imageIndex: {
    label: i18nT('dataset:process.Image_Index'),
    value: 'imageIndex'
  },
  autoIndex: {
    label: i18nT('dataset:process.Auto_Index'),
    value: 'autoIndex'
  },
  vectorizing: {
    label: i18nT('dataset:process.Vectorizing'),
    value: 'vectorizing'
  },
  isReady: {
    label: i18nT('dataset:process.Is_Ready'),
    value: 'isReady'
  }
};

const ExternalDatasetDocPathMap: Record<string, string> = {
  'dify-dataset': '/guide/dataset/external-dataset/dify',
  'ragflow-dataset': '/guide/dataset/external-dataset/ragflow',
  'maxkb-dataset': '/guide/dataset/external-dataset/maxkb',
  'custom-http-dataset': '/guide/dataset/external-dataset/custom-http'
};

export const getExternalDatasetCourseUrl = (pluginId?: string) => {
  const normalized = pluginId?.trim();
  return (
    (normalized ? ExternalDatasetDocPathMap[normalized] : undefined) ??
    DatasetTypeMap[DatasetTypeEnum.externalDataset].courseUrl
  );
};
