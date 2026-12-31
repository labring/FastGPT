import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { ServerConfigError } from '@fastgpt/global/common/error/utils';
import { getApiDatasetRequest } from '@fastgpt/service/core/dataset/apiDataset';
import { isApiHttpError } from '@fastgpt/service/common/http/apiError';
import { authDataset } from '@fastgpt/service/support/permission/dataset/auth';
import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import handler from '@/pages/api/core/dataset/apiDataset/list';

const mocks = vi.hoisted(() => ({
  getApiDatasetRequest: vi.fn(),
  authDataset: vi.fn()
}));

vi.mock('@/service/middleware/entry', () => ({ NextAPI: (handler: unknown) => handler }));
vi.mock('@fastgpt/service/core/dataset/apiDataset', () => ({
  getApiDatasetRequest: mocks.getApiDatasetRequest
}));
vi.mock('@fastgpt/service/support/permission/dataset/auth', () => ({
  authDataset: mocks.authDataset
}));
const datasetId = '6acb61a720031dde73883463';
const apiDatasetServer = { yuqueServer: { userId: 'group', token: 'secret' } };
const listFiles = vi.fn();
const invoke = async (body: Record<string, unknown>): Promise<unknown> =>
  Reflect.apply(handler, undefined, [{ body }, {}]);

beforeEach(() => {
  vi.resetAllMocks();
  mocks.authDataset.mockResolvedValue({ dataset: { apiDatasetServer } });
  mocks.getApiDatasetRequest.mockResolvedValue({ listFiles });
  listFiles.mockResolvedValue([]);
});

describe('第三方文件浏览列表缓存注入', () => {
  it('鉴权后使用库中凭证，跨请求注入同一 get/set 缓存对象', async () => {
    await expect(invoke({ datasetId, parentId: '100', searchKey: 'query' })).resolves.toEqual([]);
    await expect(invoke({ datasetId, parentId: '100-10-parent' })).resolves.toEqual([]);
    expect(authDataset).toHaveBeenCalledWith(
      expect.objectContaining({
        datasetId,
        per: ReadPermissionVal,
        authToken: true,
        authApiKey: true
      })
    );
    const first = vi.mocked(getApiDatasetRequest).mock.calls[0];
    const second = vi.mocked(getApiDatasetRequest).mock.calls[1];
    expect(first[0]).toBe(apiDatasetServer);
    expect(first[1]?.cache).toMatchObject({ get: expect.any(Function), set: expect.any(Function) });
    expect(second[1]?.cache).toBe(first[1]?.cache);
    expect(listFiles.mock.calls).toEqual([
      [{ parentId: '100', searchKey: 'query' }],
      [{ parentId: '100-10-parent', searchKey: '' }]
    ]);
  });

  it('鉴权失败不会触碰 Provider 或缓存', async () => {
    vi.mocked(authDataset).mockRejectedValue(new Error('denied'));
    await expect(invoke({ datasetId })).rejects.toThrow('denied');
    expect(getApiDatasetRequest).not.toHaveBeenCalled();
  });

  it('Provider 错误继续返回调用方，不能作为空列表', async () => {
    listFiles.mockRejectedValue({ response: { status: 429 }, message: 'quota exhausted' });
    await expect(invoke({ datasetId })).rejects.toMatchObject({ message: 'quota exhausted' });
  });
});

describe('上游异常归一化为 ApiHttpError', () => {
  it.each([
    {
      name: 'HTTP 401',
      upstreamError: { response: { status: 401, data: { msg: 'invalid token' } } },
      statusCode: 401,
      message: 'invalid token'
    },
    {
      name: 'HTTP 403',
      upstreamError: { response: { status: 403, data: { msg: 'drive scope missing' } } },
      statusCode: 403,
      message: 'drive scope missing'
    },
    {
      name: 'HTTP 404',
      upstreamError: { response: { status: 404, data: { msg: 'folder not found' } } },
      statusCode: 404,
      message: 'folder not found'
    },
    {
      name: 'HTTP 429',
      upstreamError: { response: { status: 429 }, message: 'quota exhausted' },
      statusCode: 429,
      message: 'quota exhausted'
    },
    {
      name: 'HTTP 400',
      upstreamError: { response: { status: 400, data: { msg: 'invalid app credentials' } } },
      statusCode: 400,
      message: 'invalid app credentials'
    },
    {
      name: '飞书 HTTP 200 鉴权业务错误',
      upstreamError: { code: 1069701, message: 'tenant token expired', status: 401 },
      statusCode: 401,
      message: 'tenant token expired'
    },
    {
      name: '结构化 INVALID_PARAMS 无状态码',
      upstreamError: { code: 'INVALID_PARAMS', message: 'bad folder token' },
      statusCode: 400,
      message: 'bad folder token'
    },
    {
      name: 'HTTP 200 文案兜底不产出 200 状态码',
      upstreamError: { status: 200, message: '文件不存在' },
      statusCode: 404,
      message: '文件不存在'
    }
  ])(
    '$name 映射为 HTTP $statusCode 的 ApiHttpError',
    async ({ upstreamError, statusCode, message }) => {
      listFiles.mockRejectedValueOnce(upstreamError);
      const rejected = await invoke({ datasetId }).catch((error: unknown) => error);
      expect(isApiHttpError(rejected)).toBe(true);
      expect(rejected).toMatchObject({ statusCode, message });
    }
  );

  it.each([
    [
      '实例代理认证失败 HTTP 407',
      { response: { status: 407, statusText: 'Proxy Authentication Required' } }
    ],
    ['HTTP 503', { response: { status: 503, data: { msg: 'upstream unavailable' } } }],
    ['网络异常 ECONNRESET', { code: 'ECONNRESET', message: 'socket hang up' }],
    ['未知无状态异常', new Error('飞书文件列表响应缺失或格式错误')],
    ['服务端配置错误', new ServerConfigError('proxy config broken')],
    ['已登记业务错误码', DatasetErrEnum.noApiServer]
  ])('%s 原样抛出，不降级为 4xx ApiHttpError', async (_, upstreamError) => {
    listFiles.mockRejectedValueOnce(upstreamError);
    const rejected = await invoke({ datasetId }).catch((error: unknown) => error);
    expect(isApiHttpError(rejected)).toBe(false);
    expect(rejected).toBe(upstreamError);
  });
});
