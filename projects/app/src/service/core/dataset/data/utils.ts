import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';

/**
 * Same value judgment
 */
export async function hasSameValue({
  teamId,
  datasetId,
  collectionId,
  q,
  a = ''
}: {
  teamId: string;
  datasetId: string;
  collectionId: string;
  q: string;
  a?: string;
}) {
  const exists = await injectRepo(DatasetDataRepoToken).existsExactContent({
    teamId: String(teamId),
    datasetId: String(datasetId),
    collectionId: String(collectionId),
    q,
    a
  });

  if (exists) {
    return Promise.reject('已经存在完全一致的数据');
  }
}
