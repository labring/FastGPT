import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import { isApiHttpError } from '@fastgpt/service/common/http/apiError';

const mocks = vi.hoisted(() => ({
  authDatasetCollection: vi.fn(),
  getApiDatasetRequest: vi.fn(),
  getFilePreviewUrl: vi.fn(),
  addAuditLog: vi.fn()
}));

vi.mock('@/service/middleware/entry', () => ({ NextAPI: (handler: unknown) => handler }));
vi.mock('@fastgpt/service/support/permission/dataset/auth', () => ({
  authDatasetCollection: mocks.authDatasetCollection
}));
vi.mock('@fastgpt/service/core/dataset/apiDataset', () => ({
  getApiDatasetRequest: mocks.getApiDatasetRequest
}));
vi.mock('@fastgpt/service/support/user/audit/util', () => ({
  addAuditLog: mocks.addAuditLog
}));

import handler from '@/pages/api/core/dataset/collection/read';

const collectionId = '6acb61a720031dde73883463';
const datasetId = '6acb61a720031dde73883464';
const apiDatasetServer = {
  feishuServer: { appId: 'app', appSecret: 'secret', folderToken: 'folder' }
};
const invoke = async (body: Record<string, unknown>): Promise<unknown> =>
  Reflect.apply(handler, undefined, [{ body }, {}]);

beforeEach(() => {
  vi.resetAllMocks();
  mocks.authDatasetCollection.mockResolvedValue({
    tmbId: '6acb61a720031dde73883465',
    authType: AuthUserTypeEnum.token,
    collection: {
      _id: collectionId,
      datasetId,
      teamId: '6acb61a720031dde73883466',
      name: 'Feishu Doc',
      type: DatasetCollectionTypeEnum.apiFile,
      apiFileId: 'doc-token',
      dataset: { apiDatasetServer }
    }
  });
  mocks.getApiDatasetRequest.mockResolvedValue({
    getFilePreviewUrl: mocks.getFilePreviewUrl
  });
});

describe('collection/read 外部知识库预览上游异常归一化', () => {
  it('正常返回外部文档预览链接并记录审计日志', async () => {
    mocks.getFilePreviewUrl.mockResolvedValueOnce('https://feishu.cn/docx/doc-token');

    await expect(invoke({ collectionId })).resolves.toEqual({
      type: 'url',
      value: 'https://feishu.cn/docx/doc-token'
    });
    expect(mocks.getApiDatasetRequest).toHaveBeenCalledWith(apiDatasetServer);
    expect(mocks.getFilePreviewUrl).toHaveBeenCalledWith({ apiFileId: 'doc-token' });
    expect(mocks.addAuditLog).toHaveBeenCalledTimes(1);
  });

  it.each([
    [401, { response: { status: 401, data: { msg: 'token expired' } } }, 'token expired'],
    [
      403,
      { response: { status: 403, data: { msg: 'drive scope missing' } } },
      'drive scope missing'
    ],
    [404, { response: { status: 404, data: { msg: 'doc deleted' } } }, 'doc deleted'],
    [429, { response: { status: 429 }, message: 'too many requests' }, 'too many requests']
  ])(
    '上游 HTTP %i 映射为对应 ApiHttpError 且不写审计日志',
    async (statusCode, upstreamError, message) => {
      mocks.getFilePreviewUrl.mockRejectedValueOnce(upstreamError);
      const rejected = await invoke({ collectionId }).catch((error: unknown) => error);

      expect(isApiHttpError(rejected)).toBe(true);
      expect(rejected).toMatchObject({ statusCode, message });
      expect(mocks.addAuditLog).not.toHaveBeenCalled();
    }
  );

  it.each([
    [
      '实例代理认证失败 HTTP 407',
      { response: { status: 407, statusText: 'Proxy Authentication Required' } }
    ],
    ['HTTP 503', { response: { status: 503, data: { msg: 'upstream unavailable' } } }],
    ['网络异常', { code: 'ECONNRESET', message: 'socket hang up' }]
  ])('上游 %s 保持原样抛出', async (_, upstreamError) => {
    mocks.getFilePreviewUrl.mockRejectedValueOnce(upstreamError);
    const rejected = await invoke({ collectionId }).catch((error: unknown) => error);

    expect(isApiHttpError(rejected)).toBe(false);
    expect(rejected).toBe(upstreamError);
    expect(mocks.addAuditLog).not.toHaveBeenCalled();
  });
});
