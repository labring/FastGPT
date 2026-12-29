import { describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  PerResourceTypeEnum,
  ReadRoleVal,
  WriteRoleVal
} from '@fastgpt/global/support/permission/constant';
import { ApiRequestInputParseError } from '@fastgpt/service/common/zod/requestParseError';
import { getFakeUsers } from '@test/datas/users';
import { Call } from '@test/utils/request';
import { insertResourcePermissionDocs } from '@test/utils/resourcePermissionFixture';
import validate from '@/pages/api/core/dataset/external/validate';
import listRemoteDatasets from '@/pages/api/core/dataset/external/listRemoteDatasets';

const plugin = vi.hoisted(() => ({
  validateExternalDatasetConfig: vi.fn().mockResolvedValue({ ok: true }),
  listRemoteExternalDatasetsForConfig: vi.fn().mockResolvedValue({ datasets: [] })
}));
vi.mock('@fastgpt/service/core/dataset/externalDataset/plugins', () => plugin);

describe('external dataset connection permissions', () => {
  it.each([
    { name: 'validate', handler: validate, run: plugin.validateExternalDatasetConfig },
    {
      name: 'listRemoteDatasets',
      handler: listRemoteDatasets,
      run: plugin.listRemoteExternalDatasetsForConfig
    }
  ])('$name separates creation scope from saved credentials', async ({ handler, run }) => {
    const {
      owner,
      members: [writer, reader]
    } = await getFakeUsers(2);
    const { teamId, tmbId } = owner;
    const config = { pluginId: 'dify', secrets: { apiKey: 'saved' } };
    const create = (type: DatasetTypeEnum) =>
      injectRepo(DatasetRepoToken).create({
        data: { teamId, tmbId, type, name: type, externalDatasetConfig: config }
      });
    // 即使文件夹有历史残留配置，建库时也只能用本次提交的连接信息。
    const parentId = (await create(DatasetTypeEnum.folder))._id;
    const datasetId = (await create(DatasetTypeEnum.externalDataset))._id;
    await insertResourcePermissionDocs(
      [parentId, datasetId].flatMap((resourceId) => [
        {
          resourceType: PerResourceTypeEnum.dataset,
          teamId,
          resourceId,
          tmbId: writer.tmbId,
          permission: WriteRoleVal
        },
        {
          resourceType: PerResourceTypeEnum.dataset,
          teamId,
          resourceId,
          tmbId: reader.tmbId,
          permission: ReadRoleVal
        }
      ])
    );
    const connect = (auth: typeof owner, scope: { parentId?: string; datasetId?: string } = {}) =>
      Call(handler, { auth, body: { pluginId: config.pluginId, ...scope } });

    expect((await connect(writer)).error).toBe(TeamErrEnum.unAuthTeam);
    expect((await connect(reader, { parentId })).error).toBe(DatasetErrEnum.unAuthDataset);
    expect((await connect(writer, { datasetId })).error).toBe(DatasetErrEnum.unAuthDataset);
    expect((await connect(owner, { datasetId: parentId })).error).toBe(CommonErrEnum.invalidParams);
    expect((await connect(owner, { parentId: datasetId })).error).toBe(CommonErrEnum.invalidParams);
    expect((await connect(owner, { datasetId, parentId })).error).toBeInstanceOf(
      ApiRequestInputParseError
    );
    expect(run).not.toHaveBeenCalled();

    expect((await connect(writer, { parentId })).code).toBe(200);
    expect(run.mock.lastCall?.[0]).toMatchObject({ teamId, tmbId: writer.tmbId });
    expect(run.mock.lastCall?.[0].existingConfig).toBeUndefined();
    expect((await connect(owner)).code).toBe(200);
    expect(run.mock.lastCall?.[0].existingConfig).toBeUndefined();
    expect((await connect(owner, { datasetId })).code).toBe(200);
    expect(run.mock.lastCall?.[0].existingConfig).toEqual(config);
    expect(run).toHaveBeenCalledTimes(3);
  });
});
