import { describe, expect, it } from 'vitest';
import handler from '@/pages/api/core/dataset/folder/create';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { getFakeUsers } from '@test/datas/users';
import { Call } from '@test/utils/request';

describe('POST /api/core/dataset/folder/create ancestorIds', () => {
  it('stores the parent chain only on Dataset folders', async () => {
    const { owner } = await getFakeUsers(1);
    const createFolder = async (name: string, parentId: string | null) =>
      Call(handler, { auth: owner, body: { name, intro: '', parentId } });

    const datasetRepo = injectRepo(DatasetRepoToken);
    await expect(createFolder('Dataset root', null)).resolves.toMatchObject({ code: 200 });
    const [rootItem] = await datasetRepo.listActiveForList({
      teamId: owner.teamId,
      access: { kind: 'all' },
      parentScope: { kind: 'exact', parentId: null },
      searchKey: 'Dataset root'
    });
    expect(rootItem).toBeTruthy();
    const root = await datasetRepo.findById({ id: rootItem._id, teamId: owner.teamId });
    expect(root?.ancestorIds).toEqual([]);

    await expect(createFolder('Dataset child', root!._id)).resolves.toMatchObject({ code: 200 });
    const [child] = await datasetRepo.listByParent({ teamId: owner.teamId, parentId: root!._id });
    expect(child?.ancestorIds).toEqual([root!._id]);

    const dataset = await datasetRepo.create({
      data: {
        name: 'Leaf Dataset',
        type: DatasetTypeEnum.dataset,
        teamId: String(owner.teamId),
        tmbId: String(owner.tmbId)
      }
    });
    const storedDataset = await datasetRepo.findById({ id: dataset._id, teamId: owner.teamId });
    // 先确认记录存在，避免可选链放过查无记录；非目录物理字段缺失由 dataset 契约测试覆盖。
    expect(storedDataset).not.toBeNull();
    expect(storedDataset?.ancestorIds).toBeUndefined();
  });
});
