import handler from '@/pages/api/core/dataset/training/getTrainingDataDetail';
import {
  DatasetCollectionTypeEnum,
  TrainingModeEnum
} from '@fastgpt/global/core/dataset/constants';
import type {
  GetTrainingDataDetailBody,
  GetTrainingDataDetailResponse
} from '@fastgpt/global/openapi/core/dataset/training/api';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import { insertDatasetDataDoc } from '@test/utils/datasetDataFixture';
import { DatasetDataIndexStageEnum } from '@fastgpt/global/core/dataset/data/constants';
import { getRootUser } from '@test/datas/users';
import { Call } from '@test/utils/request';
import { describe, expect, it, vi } from 'vitest';

const { mockCreateS3DownloadAccessUrl } = vi.hoisted(() => ({
  mockCreateS3DownloadAccessUrl: vi.fn()
}));

vi.mock('@fastgpt/service/common/s3/accessLink', () => ({
  createS3DownloadAccessUrl: mockCreateS3DownloadAccessUrl
}));

describe('get training data detail test', () => {
  it('should return training data detail', async () => {
    const root = await getRootUser();
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'test',
        teamId: String(root.teamId),
        tmbId: String(root.tmbId),
        vectorModel: 'test',
        agentModel: 'test'
      }
    });
    const [collection] = await injectRepo(DatasetCollectionRepoToken).createMany({
      items: [
        {
          name: 'test',
          nameSortKey: buildDatasetCollectionNameSortKey('test'),
          type: DatasetCollectionTypeEnum.file,
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          datasetId: String(dataset._id)
        }
      ]
    });
    const trainingData = await insertDatasetDataDoc({
      teamId: root.teamId,
      tmbId: root.tmbId,
      datasetId: dataset._id,
      collectionId: collection._id,
      indexStatus: DatasetDataIndexStageEnum.rebuildIndexPending,
      q: 'test',
      a: 'test'
    });

    const res = await Call<
      GetTrainingDataDetailBody,
      Record<string, never>,
      GetTrainingDataDetailResponse
    >(handler, {
      auth: root,
      body: {
        collectionId: collection._id,
        dataId: String(trainingData._id)
      }
    });

    expect(res.code).toBe(200);
    expect(res.data).toBeDefined();
    expect(res.data?._id).toStrictEqual(String(trainingData._id));
    expect(res.data?.datasetId).toStrictEqual(String(dataset._id));
    expect(res.data?.mode).toBe(TrainingModeEnum.rebuildIndex);
    expect(res.data?.q).toBe('test');
    expect(res.data?.a).toBe('test');
  });

  it('should sign the image preview url when imageId belongs to the authorized dataset', async () => {
    mockCreateS3DownloadAccessUrl.mockReset();
    mockCreateS3DownloadAccessUrl.mockResolvedValue('https://example.com/signed-url');

    const root = await getRootUser();
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'test',
        teamId: String(root.teamId),
        tmbId: String(root.tmbId),
        vectorModel: 'test',
        agentModel: 'test'
      }
    });
    const [collection] = await injectRepo(DatasetCollectionRepoToken).createMany({
      items: [
        {
          name: 'test',
          nameSortKey: buildDatasetCollectionNameSortKey('test'),
          type: DatasetCollectionTypeEnum.file,
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          datasetId: String(dataset._id)
        }
      ]
    });
    const ownImageId = `dataset/${dataset._id}/image.png`;
    const trainingData = await insertDatasetDataDoc({
      teamId: root.teamId,
      tmbId: root.tmbId,
      datasetId: dataset._id,
      collectionId: collection._id,
      indexStatus: DatasetDataIndexStageEnum.rebuildIndexPending,
      q: 'test',
      a: 'test',
      imageId: ownImageId
    });

    const res = await Call<
      GetTrainingDataDetailBody,
      Record<string, never>,
      GetTrainingDataDetailResponse
    >(handler, {
      auth: root,
      body: {
        collectionId: collection._id,
        dataId: String(trainingData._id)
      }
    });

    expect(res.code).toBe(200);
    expect(mockCreateS3DownloadAccessUrl).toHaveBeenCalledWith(
      expect.objectContaining({ objectKey: ownImageId })
    );
    expect(res.data?.imagePreviewUrl).toBe('https://example.com/signed-url');
  });

  it('should not sign the image preview url when imageId belongs to another dataset', async () => {
    mockCreateS3DownloadAccessUrl.mockReset();
    mockCreateS3DownloadAccessUrl.mockResolvedValue('https://example.com/signed-url');

    const root = await getRootUser();
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'test',
        teamId: String(root.teamId),
        tmbId: String(root.tmbId),
        vectorModel: 'test',
        agentModel: 'test'
      }
    });
    const [collection] = await injectRepo(DatasetCollectionRepoToken).createMany({
      items: [
        {
          name: 'test',
          nameSortKey: buildDatasetCollectionNameSortKey('test'),
          type: DatasetCollectionTypeEnum.file,
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          datasetId: String(dataset._id)
        }
      ]
    });
    const trainingData = await insertDatasetDataDoc({
      teamId: root.teamId,
      tmbId: root.tmbId,
      datasetId: dataset._id,
      collectionId: collection._id,
      indexStatus: DatasetDataIndexStageEnum.rebuildIndexPending,
      q: 'test',
      a: 'test',
      imageId: 'dataset/foreign-dataset/secret.png'
    });

    const res = await Call<
      GetTrainingDataDetailBody,
      Record<string, never>,
      GetTrainingDataDetailResponse
    >(handler, {
      auth: root,
      body: {
        collectionId: collection._id,
        dataId: String(trainingData._id)
      }
    });

    expect(res.code).toBe(200);
    expect(mockCreateS3DownloadAccessUrl).not.toHaveBeenCalled();
    expect(res.data?.imagePreviewUrl).toBeUndefined();
  });

  it('should ignore legacy datasetId and only read data from the authorized collection', async () => {
    const root = await getRootUser();
    const [dataset, foreignDataset] = await Promise.all([
      injectRepo(DatasetRepoToken).create({
        data: {
          name: 'test',
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          vectorModel: 'test',
          agentModel: 'test'
        }
      }),
      injectRepo(DatasetRepoToken).create({
        data: {
          name: 'foreign',
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          vectorModel: 'test',
          agentModel: 'test'
        }
      })
    ]);
    const [collection, foreignCollection] = await injectRepo(DatasetCollectionRepoToken).createMany(
      {
        items: [
          {
            name: 'test',
            nameSortKey: buildDatasetCollectionNameSortKey('test'),
            type: DatasetCollectionTypeEnum.file,
            teamId: String(root.teamId),
            tmbId: String(root.tmbId),
            datasetId: String(dataset._id)
          },
          {
            name: 'foreign',
            nameSortKey: buildDatasetCollectionNameSortKey('foreign'),
            type: DatasetCollectionTypeEnum.file,
            teamId: String(root.teamId),
            tmbId: String(root.tmbId),
            datasetId: String(foreignDataset._id)
          }
        ]
      }
    );
    const foreignTrainingData = await insertDatasetDataDoc({
      teamId: root.teamId,
      tmbId: root.tmbId,
      datasetId: foreignDataset._id,
      collectionId: foreignCollection._id,
      indexStatus: DatasetDataIndexStageEnum.rebuildIndexPending,
      q: 'foreign',
      a: 'foreign'
    });

    const res = await Call<
      GetTrainingDataDetailBody,
      Record<string, never>,
      GetTrainingDataDetailResponse
    >(handler, {
      auth: root,
      body: {
        datasetId: foreignDataset._id,
        collectionId: collection._id,
        dataId: foreignTrainingData._id
      } as any
    });

    expect(res.code).toBe(200);
    expect(res.data).toBeNull();
  });
});
