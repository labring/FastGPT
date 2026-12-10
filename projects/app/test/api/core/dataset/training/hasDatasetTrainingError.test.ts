import handler, {
  type hasDatasetTrainingErrorQuery,
  type hasDatasetTrainingErrorResponse
} from '@/pages/api/core/dataset/training/hasDatasetTrainingError';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import { datasetQaTrainingService } from '@fastgpt/service/core/dataset/training/qaService';
import { getRootUser } from '@test/datas/users';
import { Call } from '@test/utils/request';
import { describe, expect, it } from 'vitest';

type EmptyBody = Record<string, never>;

describe('dataset training error existence test', () => {
  it('should only report final or blocked training errors', async () => {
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

    const [qa] = await datasetQaTrainingService.createMany({
      items: [
        {
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          datasetId: String(dataset._id),
          collectionId: String(collection._id),
          q: 'a QA source',
          status: 'active'
        }
      ]
    });

    const noFinalErrorRes = await Call<
      EmptyBody,
      hasDatasetTrainingErrorQuery,
      hasDatasetTrainingErrorResponse
    >(handler, {
      auth: root,
      query: {
        datasetId: dataset._id
      }
    });

    expect(noFinalErrorRes.code).toBe(200);
    expect(noFinalErrorRes.data.hasError).toBe(false);

    await datasetQaTrainingService.markFailed({
      teamId: String(root.teamId),
      datasetId: String(dataset._id),
      collectionId: String(collection._id),
      id: qa._id,
      errorMsg: 'QA failed'
    });

    const finalErrorRes = await Call<
      EmptyBody,
      hasDatasetTrainingErrorQuery,
      hasDatasetTrainingErrorResponse
    >(handler, {
      auth: root,
      query: {
        datasetId: dataset._id
      }
    });

    expect(finalErrorRes.code).toBe(200);
    expect(finalErrorRes.data.hasError).toBe(true);
  });
});
