import { beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  DatasetDataIndexStageEnum,
  DatasetDataIndexStatusEnum,
  type DatasetDataStoredIndexStatus
} from '@fastgpt/global/core/dataset/data/constants';
import { isApiHttpError } from '@fastgpt/service/common/http/apiError';
import { insertDatasetDataDoc } from '@test/utils/datasetDataFixture';
import { createNextHttpContext } from '@test/utils/httpFixture';
import type { getRootUser } from '@test/datas/users';
import { createDatasetCollectionFixture } from '@test/datas/dataset';

const { mockAuthDatasetData } = vi.hoisted(() => ({ mockAuthDatasetData: vi.fn() }));

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: (handler: any) => handler
}));

vi.mock('@fastgpt/service/support/permission/dataset/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/support/permission/dataset/auth')>()),
  authDatasetData: mockAuthDatasetData
}));

import type { authDatasetData as mockedAuthDatasetData } from '@fastgpt/service/support/permission/dataset/auth';
import updateHandler from '@/pages/api/core/dataset/data/update';
import deleteHandler from '@/pages/api/core/dataset/data/delete';
import indexCreateHandler from '@/pages/api/core/dataset/data/index/create';
import indexUpdateHandler from '@/pages/api/core/dataset/data/index/update';
import indexDeleteHandler from '@/pages/api/core/dataset/data/index/delete';
import detailHandler from '@/pages/api/core/dataset/data/detail';
import getQuoteDataHandler from '@/pages/api/core/dataset/data/getQuoteData';

/** 建立真实的数据行，用于验证 authDatasetData 的状态判断本身。 */
const createData = async (
  indexStatus?: DatasetDataStoredIndexStatus | string,
  indexError?: boolean
) => {
  const { root, dataset, collection } = await createDatasetCollectionFixture();
  const data = await insertDatasetDataDoc({
    teamId: root.teamId,
    tmbId: root.tmbId,
    datasetId: dataset._id,
    collectionId: collection._id,
    q: 'chunk',
    indexes: [],
    indexStatus,
    indexError
  });

  return { root, dataset, collection, data };
};

const buildAuthReq = (root: Awaited<ReturnType<typeof getRootUser>>) => ({
  req: Object.assign(createNextHttpContext({ url: '/api/core/dataset/data/update' }).req, {
    auth: root
  }),
  authToken: true
});

/** 本组用例验证真实的状态判断，因此绕过上面的模块替换取原始实现。 */
const getRealAuthDatasetData = async () => {
  const actual = await vi.importActual<
    typeof import('@fastgpt/service/support/permission/dataset/auth')
  >('@fastgpt/service/support/permission/dataset/auth');
  return actual.authDatasetData;
};

describe('pending index data write protection', () => {
  let authDatasetData: typeof mockedAuthDatasetData;

  beforeEach(async () => {
    authDatasetData = (await getRealAuthDatasetData()) as typeof mockedAuthDatasetData;
  });

  it.each([
    DatasetDataIndexStageEnum.index,
    DatasetDataIndexStageEnum.rebuildIndexPending,
    DatasetDataIndexStatusEnum.indexing
  ])('rejects data-level writes for %s data', async (indexStatus) => {
    const { root, data } = await createData(indexStatus);

    await expect(
      authDatasetData({
        ...buildAuthReq(root),
        dataId: String(data._id),
        assertWritable: true
      })
    ).rejects.toBe('dataNotIndexed');
  });

  it('allows a failed rebuild to be edited and returns the compatible status', async () => {
    const { root, data } = await createData(DatasetDataIndexStageEnum.rebuildIndexPending, true);
    const result = await authDatasetData({
      ...buildAuthReq(root),
      dataId: String(data._id),
      assertWritable: true
    });
    expect(result.datasetData).toMatchObject({
      indexStatus: DatasetDataIndexStatusEnum.rebuildIndexFailed
    });
  });

  it.each([DatasetDataIndexStatusEnum.indexed, DatasetDataIndexStatusEnum.error, undefined])(
    'allows data-level writes for %s data',
    async (indexStatus) => {
      const { root, data } = await createData(indexStatus);

      const result = await authDatasetData({
        ...buildAuthReq(root),
        dataId: String(data._id),
        assertWritable: true
      });

      expect(String(result.datasetData.id)).toBe(String(data._id));
      // 读取路径使用的字段完整，缺失状态不回填。
      expect(result.datasetData.indexStatus).toBe(indexStatus);
    }
  );

  /** DS-13：读接口不传 assertWritable，待索引数据仍可查看。 */
  it('keeps read access for pending index data', async () => {
    const { root, data } = await createData(DatasetDataIndexStageEnum.index);

    const result = await authDatasetData({
      ...buildAuthReq(root),
      dataId: String(data._id)
    });

    expect(result.datasetData.q).toBe('chunk');
    expect(result.datasetData.indexStatus).toBe(DatasetDataIndexStatusEnum.indexing);
  });

  /** 同步原地替换窗口（clearBeforePromote=true）拦截数据级写接口返回 409，同时保持读接口可用。 */
  it('rejects data-level writes with 409 during sync clearBeforePromote window while keeping reads allowed', async () => {
    const { root, dataset, collection, data } = await createData(
      DatasetDataIndexStatusEnum.indexed
    );
    await injectRepo(DatasetCollectionRepoToken).bumpOrInitializeTraining({
      teamId: String(root.teamId),
      datasetId: String(dataset._id),
      collectionId: String(collection._id),
      mode: {
        kind: 'initialize',
        usageId: createEntityId(),
        activateParse: true,
        parsePayload: { clearBeforePromote: true }
      }
    });

    await expect(
      authDatasetData({
        ...buildAuthReq(root),
        dataId: String(data._id),
        assertWritable: true
      })
    ).rejects.toSatisfy((error: unknown) => isApiHttpError(error) && error.statusCode === 409);

    const readResult = await authDatasetData({
      ...buildAuthReq(root),
      dataId: String(data._id)
    });
    expect(readResult.datasetData.q).toBe('chunk');
  });

  it('preserves persisted explicit unknown indexStatus as unknown and blocks writes (even with indexError)', async () => {
    const { root, data } = await createData('futureStatus');
    const { root: errRoot, data: errData } = await createData('futureStatus', true);

    const readResult = await authDatasetData({
      ...buildAuthReq(root),
      dataId: String(data._id)
    });
    expect(readResult.datasetData.indexStatus).toBe(UNKNOWN_ENUM_VALUE);

    await expect(
      authDatasetData({
        ...buildAuthReq(root),
        dataId: String(data._id),
        assertWritable: true
      })
    ).rejects.toBe('dataNotIndexed');

    await expect(
      authDatasetData({
        ...buildAuthReq(errRoot),
        dataId: String(errData._id),
        assertWritable: true
      })
    ).rejects.toBe('dataNotIndexed');
  });
});

describe('data API write protection wiring', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // 断言是否传入了写保护开关：两类接口返回不同的哨兵错误。
    mockAuthDatasetData.mockImplementation(async (args: { assertWritable?: boolean }) => {
      throw new Error(args.assertWritable ? 'WRITE_PATH' : 'READ_PATH');
    });
  });

  const dataId = '68ad85a7463006c963799a05';

  it.each([
    ['update', updateHandler, { body: { dataId, q: 'next question' } }],
    ['delete', deleteHandler, { query: { id: dataId } }],
    ['index/create', indexCreateHandler, { body: { dataId, type: 'custom', text: 'index' } }],
    [
      'index/update',
      indexUpdateHandler,
      { body: { dataId, indexDataId: 'vec_1', type: 'custom', text: 'index' } }
    ],
    ['index/delete', indexDeleteHandler, { body: { dataId, indexDataId: 'vec_1' } }]
  ])('enables write protection on data/%s', async (_name, handler, req) => {
    await expect((handler as any)({ ...req })).rejects.toThrow('WRITE_PATH');
    expect(mockAuthDatasetData).toHaveBeenCalledWith(
      expect.objectContaining({ dataId, assertWritable: true })
    );
  });

  it.each([
    ['detail', detailHandler, { query: { id: dataId } }],
    ['getQuoteData', getQuoteDataHandler, { body: { id: dataId } }]
  ])('does not enable write protection on data/%s', async (_name, handler, req) => {
    await expect((handler as any)({ ...req })).rejects.toThrow('READ_PATH');
    expect(mockAuthDatasetData).toHaveBeenCalledWith(
      expect.not.objectContaining({ assertWritable: true })
    );
  });
});
