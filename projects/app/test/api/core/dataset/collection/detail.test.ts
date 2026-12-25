import detailHandler from '@/pages/api/core/dataset/collection/detail';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { createDatasetCollectionSource } from '#fastgpt/app/test/utils/datasetCollectionSourceFixture';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { insertActiveTestRawRow } from '@fastgpt/dal/testing';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import { Types } from '@fastgpt/service/common/mongo';
import { getFakeUsers } from '@test/datas/users';
import { Call } from '@test/utils/request';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockGetFileMetadata } = vi.hoisted(() => ({
  mockGetFileMetadata: vi.fn()
}));

vi.mock('@fastgpt/service/common/s3/sources/dataset', () => ({
  getS3DatasetSource: () => ({
    getFileMetadata: mockGetFileMetadata
  })
}));

describe('collection detail S3 metadata binding', () => {
  beforeEach(() => {
    mockGetFileMetadata.mockReset();
    mockGetFileMetadata.mockResolvedValue({
      filename: 'own.pdf',
      contentType: 'application/pdf',
      contentLength: 10
    });
  });

  it.each([null, undefined, 'remote-parent'])(
    '兼容 API 文件旧父级字段：%s',
    async (apiFileParentId) => {
      const users = await getFakeUsers(1);
      const member = users.members[0];
      const collectionId = await (async () => {
        if (apiFileParentId === null) {
          const dataset = await injectRepo(DatasetRepoToken).create({
            data: {
              name: 'detail-source',
              teamId: String(users.owner.teamId),
              tmbId: String(member.tmbId),
              vectorModel: 'test',
              agentModel: 'test'
            }
          });
          const rawId = createEntityId();
          const nameSortKey = buildDatasetCollectionNameSortKey('file');
          // 直接写原始记录，包含历史版本可能持久化的 null。
          await insertActiveTestRawRow({
            mongo: {
              collection: 'dataset_collections',
              doc: {
                _id: new Types.ObjectId(rawId),
                parentId: null,
                teamId: new Types.ObjectId(users.owner.teamId),
                tmbId: new Types.ObjectId(member.tmbId),
                datasetId: new Types.ObjectId(dataset._id),
                type: DatasetCollectionTypeEnum.apiFile,
                name: 'file',
                nameSortKey,
                apiFileParentId: null
              }
            },
            oceanbase: {
              table: 'dataset_collections',
              row: {
                _id: rawId,
                parent_id: null,
                team_id: users.owner.teamId,
                tmb_id: member.tmbId,
                dataset_id: dataset._id,
                type: DatasetCollectionTypeEnum.apiFile,
                name: 'file',
                name_sort_key: Buffer.from(nameSortKey, 'utf8'),
                api_file_parent_id: null
              }
            }
          });
          return rawId;
        }
        const { collection } = await createDatasetCollectionSource({
          teamId: users.owner.teamId,
          tmbId: member.tmbId,
          datasetName: 'detail-source',
          type: DatasetCollectionTypeEnum.apiFile,
          ...(apiFileParentId !== undefined ? { apiFileParentId } : {})
        });
        return collection._id;
      })();

      const response = await Call(detailHandler, {
        auth: member,
        query: { id: collectionId }
      });

      expect(response.code).toBe(200);
      expect(response.data.apiFileParentId).toBe(apiFileParentId ?? undefined);
    }
  );

  it('reads metadata when the fileId belongs to the collection dataset', async () => {
    const users = await getFakeUsers(1);
    const member = users.members[0];
    const { dataset, collection } = await createDatasetCollectionSource({
      teamId: users.owner.teamId,
      tmbId: member.tmbId,
      datasetName: 'detail-source',
      fileName: 'own.pdf'
    });
    const ownFileId = `dataset/${dataset._id}/own.pdf`;

    const response = await Call(detailHandler, {
      auth: member,
      query: { id: collection._id }
    });

    expect(response.code).toBe(200);
    expect(mockGetFileMetadata).toHaveBeenCalledWith(ownFileId);
  });

  it('rejects a fileId that belongs to another dataset without reading metadata', async () => {
    const users = await getFakeUsers(1);
    const member = users.members[0];
    const { collection } = await createDatasetCollectionSource({
      teamId: users.owner.teamId,
      tmbId: member.tmbId,
      datasetName: 'detail-source',
      fileId: 'dataset/507f1f77bcf86cd799439099/foreign.pdf'
    });

    const response = await Call(detailHandler, {
      auth: member,
      query: { id: collection._id }
    });

    expect(response.code).not.toBe(200);
    expect(mockGetFileMetadata).not.toHaveBeenCalled();
  });
});
