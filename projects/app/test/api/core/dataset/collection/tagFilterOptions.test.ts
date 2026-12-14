import listHandler from '@/pages/api/core/dataset/collection/listV2';
import tagFilterOptionsHandler from '@/pages/api/core/dataset/collection/tagFilterOptions';
import {
  DatasetCollectionTagTypeEnum,
  DatasetCollectionTypeEnum
} from '@fastgpt/global/core/dataset/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetCollectionTagV2RepoToken } from '@fastgpt/dal/db/repos/datasetCollectionTagV2/repo';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import { getRootUser } from '@test/datas/users';
import { Call } from '@test/utils/request';
import { describe, expect, it } from 'vitest';

describe('collection tag filter options and listV2 tagFilters', () => {
  it('returns used values and filters collections by tag values', async () => {
    const root = await getRootUser();
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'tag-filter-dataset',
        teamId: String(root.teamId),
        tmbId: String(root.tmbId),
        vectorModel: 'test',
        agentModel: 'test'
      }
    });

    const tagV2Repo = injectRepo(DatasetCollectionTagV2RepoToken);
    const docType = await tagV2Repo.create({
      teamId: root.teamId,
      datasetId: String(dataset._id),
      tag: '文档类型',
      tagType: DatasetCollectionTagTypeEnum.array,
      options: ['PRD', 'unused']
    });
    const version = await tagV2Repo.create({
      teamId: root.teamId,
      datasetId: String(dataset._id),
      tag: '版本',
      tagType: DatasetCollectionTagTypeEnum.number
    });

    await injectRepo(DatasetCollectionRepoToken).createMany({
      items: [
        {
          name: 'prd-file',
          nameSortKey: buildDatasetCollectionNameSortKey('prd-file'),
          type: DatasetCollectionTypeEnum.file,
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          datasetId: dataset._id,
          tags: [
            { tagId: String(docType._id), value: ['PRD'] },
            { tagId: String(version._id), value: 2 }
          ]
        },
        {
          name: 'spec-file',
          nameSortKey: buildDatasetCollectionNameSortKey('spec-file'),
          type: DatasetCollectionTypeEnum.file,
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          datasetId: dataset._id,
          tags: [{ tagId: String(docType._id), value: ['spec'] }]
        },
        {
          name: 'noise-file',
          nameSortKey: buildDatasetCollectionNameSortKey('noise-file'),
          type: DatasetCollectionTypeEnum.file,
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          datasetId: dataset._id,
          tags: [
            { tagId: String(docType._id), value: [''] },
            { tagId: String(version._id), value: 0 },
            'legacy-id'
          ]
        }
      ]
    });

    const optionsRes = await Call(tagFilterOptionsHandler, {
      auth: root,
      query: { datasetId: String(dataset._id) }
    });

    expect(optionsRes.code).toBe(200);
    const docTypeOption = optionsRes.data.list.find((item) => item.tagId === String(docType._id));
    const versionOption = optionsRes.data.list.find((item) => item.tagId === String(version._id));
    expect(docTypeOption?.values).toEqual(['PRD', 'spec']);
    expect(versionOption?.values).toEqual([0, 2]);

    const listRes = await Call(listHandler, {
      auth: root,
      body: {
        datasetId: String(dataset._id),
        pageSize: 10,
        offset: 0,
        tagFilters: [{ tagId: String(docType._id), values: ['PRD'] }]
      }
    });

    expect(listRes.code).toBe(200);
    expect(listRes.data.list.map((item) => item.name)).toEqual(['prd-file']);
  });
});
