import { describe, expect, it } from 'vitest';
import handler from '@/pages/api/core/dataset/folder/create';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { getFakeUsers } from '@test/datas/users';
import { Call } from '@test/utils/request';

describe('POST /api/core/dataset/folder/create ancestorIds', () => {
  it('stores the parent chain only on Dataset folders', async () => {
    const { owner } = await getFakeUsers(1);
    const createFolder = async (name: string, parentId: string | null) =>
      Call(handler, { auth: owner, body: { name, intro: '', parentId } });

    await expect(createFolder('Dataset root', null)).resolves.toMatchObject({ code: 200 });
    const root = await connectionMongo.connection
      .collection('datasets')
      .findOne({ teamId: new Types.ObjectId(owner.teamId), name: 'Dataset root' });
    expect(root?.ancestorIds?.map(String)).toEqual([]);

    await expect(createFolder('Dataset child', String(root?._id))).resolves.toMatchObject({
      code: 200
    });
    const child = await connectionMongo.connection
      .collection('datasets')
      .findOne({ teamId: new Types.ObjectId(owner.teamId), name: 'Dataset child' });
    expect(child?.ancestorIds?.map(String)).toEqual([String(root?._id)]);

    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'Leaf Dataset',
        type: DatasetTypeEnum.dataset,
        teamId: String(owner.teamId),
        tmbId: String(owner.tmbId)
      }
    });
    expect(
      await connectionMongo.connection
        .collection('datasets')
        .findOne({ _id: new Types.ObjectId(dataset._id) })
    ).not.toHaveProperty('ancestorIds');
  });
});
