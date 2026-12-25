import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';

type DatasetCollectionFileInput =
  | { fileId?: string; fileName?: never }
  | { fileName?: string; fileId?: never };

/** 创建测试知识库与单条集合；传 fileName 时基于新知识库 ID 生成本库路径，传 fileId 时原样写入（支持外库负例）。 */
export const createDatasetCollectionSource = async ({
  teamId,
  tmbId,
  datasetName,
  type = DatasetCollectionTypeEnum.file,
  fileId,
  fileName,
  apiFileParentId
}: {
  teamId: string;
  tmbId: string;
  datasetName: string;
  type?: DatasetCollectionTypeEnum;
  apiFileParentId?: string;
} & DatasetCollectionFileInput) => {
  const dataset = await injectRepo(DatasetRepoToken).create({
    data: {
      name: datasetName,
      teamId,
      tmbId,
      vectorModel: 'test',
      agentModel: 'test'
    }
  });
  const resolvedFileId =
    fileId ?? (fileName !== undefined ? `dataset/${dataset._id}/${fileName}` : undefined);
  const [collection] = await injectRepo(DatasetCollectionRepoToken).createMany({
    items: [
      {
        name: 'file',
        nameSortKey: buildDatasetCollectionNameSortKey('file'),
        type,
        teamId,
        tmbId,
        datasetId: dataset._id,
        ...(resolvedFileId !== undefined ? { fileId: resolvedFileId } : {}),
        ...(apiFileParentId !== undefined ? { apiFileParentId } : {})
      }
    ]
  });

  return { dataset, collection };
};
