import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import { createNextHttpContext } from '@test/utils/httpFixture';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// 保留真实 HTTP 入口与错误响应链路，验证路由最终返回的 HTTP 状态码与业务码。
vi.unmock('@fastgpt/service/common/http/entry');
vi.unmock('@fastgpt/service/common/response');
vi.unmock('@fastgpt/service/common/logger');

const { mockFindDatasetDataById } = vi.hoisted(() => ({
  mockFindDatasetDataById: vi.fn()
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'DatasetDataRepository',
    overrides: {
      findById: mockFindDatasetDataById
    }
  });
});

import detailHandler from '@/pages/api/core/dataset/data/detail';

const MISSING_DATA_ID = '690000000000000000000000';

const authenticatedActor = {
  userId: '68ad85a7463006c963799a01',
  teamId: '68ad85a7463006c963799a02',
  tmbId: '68ad85a7463006c963799a03',
  appId: '',
  authType: AuthUserTypeEnum.token,
  sourceName: undefined,
  apikey: '',
  isRoot: false,
  sessionId: 'session-1'
};

describe('GET /api/core/dataset/data/detail', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindDatasetDataById.mockResolvedValue(null);
  });

  it('returns HTTP 404 with DatasetErrEnum.unExistData when dataset data does not exist', async () => {
    const { req, res } = createNextHttpContext({
      method: 'GET',
      url: `/api/core/dataset/data/detail?id=${MISSING_DATA_ID}`,
      query: { id: MISSING_DATA_ID }
    });

    await detailHandler(Object.assign(req, { auth: authenticatedActor }), res);

    expect(mockFindDatasetDataById).toHaveBeenCalledWith({ id: MISSING_DATA_ID });
    expect(res.statusCode).toBe(404);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 501034,
        statusText: DatasetErrEnum.unExistData,
        message: 'Data Not Found or Deleted',
        data: null
      })
    );
  });

  it('returns HTTP 401 before querying dataset data when request is unauthenticated', async () => {
    const { req, res } = createNextHttpContext({
      method: 'GET',
      url: `/api/core/dataset/data/detail?id=${MISSING_DATA_ID}`,
      query: { id: MISSING_DATA_ID }
    });

    await detailHandler(req, res);

    expect(res.statusCode).toBe(401);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 401,
        statusText: ERROR_ENUM.unAuthorization
      })
    );
    expect(mockFindDatasetDataById).not.toHaveBeenCalled();
  });
});
