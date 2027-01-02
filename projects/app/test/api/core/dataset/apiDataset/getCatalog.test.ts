import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getApiDatasetRequest } from '@fastgpt/service/core/dataset/apiDataset';
import { isApiHttpError } from '@fastgpt/service/common/http/apiError';
import { authCert } from '@fastgpt/service/support/permission/auth/common';
import handler from '@/pages/api/core/dataset/apiDataset/getCatalog';

const mocks = vi.hoisted(() => ({
  getApiDatasetRequest: vi.fn(),
  authCert: vi.fn()
}));

vi.mock('@/service/middleware/entry', () => ({ NextAPI: (handler: unknown) => handler }));
vi.mock('@fastgpt/service/core/dataset/apiDataset', () => ({
  getApiDatasetRequest: mocks.getApiDatasetRequest
}));
vi.mock('@fastgpt/service/support/permission/auth/common', () => ({
  authCert: mocks.authCert
}));

const listFiles = vi.fn();
const invoke = async (body: Record<string, unknown>): Promise<unknown> =>
  Reflect.apply(handler, undefined, [{ body }, {}]);

beforeEach(() => {
  vi.resetAllMocks();
  mocks.authCert.mockResolvedValue({});
  mocks.getApiDatasetRequest.mockResolvedValue({ listFiles });
  listFiles.mockResolvedValue([]);
});

describe('第三方知识库目录浏览接口', () => {
  it('剔除 basePath 后查询目录，仅保留 hasChild 为 true 的节点', async () => {
    listFiles.mockResolvedValueOnce([
      { id: 'folder-1', rawId: 'folder-1', name: 'Folder', type: 'folder', hasChild: true },
      { id: 'file-1', rawId: 'file-1', name: 'Doc', type: 'file', hasChild: false }
    ]);

    const result = await invoke({
      parentId: 'root',
      searchKey: 'Fold',
      apiDatasetServer: {
        apiServer: {
          baseUrl: 'https://api.example.com',
          authorization: 'secret',
          basePath: '/sub'
        },
        permissionSync: true
      }
    });

    expect(authCert).toHaveBeenCalledWith(expect.objectContaining({ authToken: true }));
    expect(getApiDatasetRequest).toHaveBeenCalledWith({
      apiServer: { baseUrl: 'https://api.example.com', authorization: 'secret' },
      permissionSync: true
    });
    expect(listFiles).toHaveBeenCalledWith({ parentId: 'root', searchKey: 'Fold' });
    expect(result).toEqual([
      { id: 'folder-1', rawId: 'folder-1', name: 'Folder', type: 'folder', hasChild: true }
    ]);
  });

  it('鉴权失败不会访问 Provider', async () => {
    mocks.authCert.mockRejectedValueOnce(new Error('unauth'));
    await expect(invoke({})).rejects.toThrow('unauth');
    expect(getApiDatasetRequest).not.toHaveBeenCalled();
  });

  it.each([
    [401, { response: { status: 401, data: { msg: 'unauthorized' } } }, 'unauthorized'],
    [
      403,
      { response: { status: 403, data: { msg: 'drive scope missing' } } },
      'drive scope missing'
    ],
    [404, { response: { status: 404, data: { msg: 'folder not found' } } }, 'folder not found'],
    [429, { response: { status: 429 }, message: 'rate limited' }, 'rate limited']
  ])('上游 HTTP %i 映射为对应 ApiHttpError', async (statusCode, upstreamError, message) => {
    listFiles.mockRejectedValueOnce(upstreamError);
    const rejected = await invoke({
      apiDatasetServer: {
        feishuServer: { appId: 'app', appSecret: 'secret', folderToken: 'folder' }
      }
    }).catch((error: unknown) => error);

    expect(isApiHttpError(rejected)).toBe(true);
    expect(rejected).toMatchObject({ statusCode, message });
  });

  it.each([
    [
      '实例代理认证失败 HTTP 407',
      { response: { status: 407, statusText: 'Proxy Authentication Required' } }
    ],
    ['HTTP 503', { response: { status: 503, data: { msg: 'service unavailable' } } }],
    ['网络异常', { code: 'ETIMEDOUT', message: 'timeout' }]
  ])('上游 %s 保持原样抛出', async (_, upstreamError) => {
    listFiles.mockRejectedValueOnce(upstreamError);
    const rejected = await invoke({
      apiDatasetServer: {
        feishuServer: { appId: 'app', appSecret: 'secret', folderToken: 'folder' }
      }
    }).catch((error: unknown) => error);

    expect(isApiHttpError(rejected)).toBe(false);
    expect(rejected).toBe(upstreamError);
  });
});
