import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useApiDatasetRequest } from '@fastgpt/service/core/dataset/apiDataset/custom/api';

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  createProxyAxios: vi.fn(),
  read: vi.fn(),
  getBuffer: vi.fn(),
  addBuffer: vi.fn()
}));
vi.mock('@fastgpt/service/common/api/axios', () => ({
  createProxyAxios: (options: unknown) => {
    mocks.createProxyAxios(options);
    return { request: mocks.request };
  }
}));
vi.mock('@fastgpt/service/core/dataset/read', () => ({ readFileRawTextByUrl: mocks.read }));
vi.mock('@fastgpt/service/common/s3/sources/rawText', () => ({
  getS3RawTextSource: () => ({
    getRawTextBuffer: mocks.getBuffer,
    addRawTextBuffer: mocks.addBuffer
  })
}));
const provider = (basePath?: string) =>
  useApiDatasetRequest({
    apiServer: { baseUrl: 'https://api.example.com', authorization: 'token', basePath }
  });
const ok = (data: unknown) => ({ data: { success: true, data } });
const remoteMs = new Date('2024-11-26T03:05:24.759Z').getTime();
const contentInput = { teamId: 'team', tmbId: 'member', apiFileId: 'file', datasetId: 'dataset' };
const hierarchyCases = [
  { type: 'folder', hasChild: undefined, expected: true },
  { type: 'file', hasChild: undefined, expected: false },
  { type: 'folder', hasChild: false, expected: false },
  { type: 'file', hasChild: true, expected: true }
];
beforeEach(() => {
  Object.values(mocks).forEach((mock) => mock.mockReset());
  mocks.getBuffer.mockResolvedValue(undefined);
  mocks.read.mockResolvedValue({ rawText: 'parsed' });
});

describe('useApiDatasetRequest baseUrl normalization', () => {
  it('prepends https for legacy bare domains so they no longer throw ERR_INVALID_URL', () => {
    // 历史配置常见只填域名；不补协议时 axios/URL 解析会在发请求前抛 ERR_INVALID_URL
    useApiDatasetRequest({
      apiServer: { baseUrl: 'api.example.com', authorization: 'token' } as any
    });

    expect(mocks.createProxyAxios).toHaveBeenCalledWith(
      expect.objectContaining({ baseURL: 'https://api.example.com' })
    );
  });

  it('trims surrounding whitespace', () => {
    useApiDatasetRequest({
      apiServer: { baseUrl: '  api.example.com  ', authorization: 'token' } as any
    });

    expect(mocks.createProxyAxios).toHaveBeenCalledWith(
      expect.objectContaining({ baseURL: 'https://api.example.com' })
    );
  });

  it('keeps an explicit http prefix', () => {
    useApiDatasetRequest({
      apiServer: { baseUrl: 'http://api.example.com', authorization: 'token' } as any
    });

    expect(mocks.createProxyAxios).toHaveBeenCalledWith(
      expect.objectContaining({ baseURL: 'http://api.example.com' })
    );
  });
});

describe('listFiles', () => {
  it.each([undefined, 'explicit'])('父级 %s 覆盖默认 basePath 并透传搜索词', async (parentId) => {
    mocks.request.mockResolvedValueOnce(ok([]));
    await expect(provider('base').listFiles({ parentId, searchKey: 'query' })).resolves.toEqual([]);
    expect(mocks.request).toHaveBeenCalledWith({
      url: '/v1/file/list',
      method: 'POST',
      data: {
        parentId: parentId ?? 'base',
        searchKey: 'query',
        pageNum: 1,
        pageSize: 1000
      },
      params: undefined
    });
  });
  it('删除未指定的请求字段，归一化 hasChild 且保留自定义字段', async () => {
    mocks.request.mockResolvedValueOnce(
      ok(
        hierarchyCases.map(({ type, hasChild }, i) => ({
          id: String(i),
          name: `Node ${i}`,
          type,
          hasChild,
          custom: i
        }))
      )
    );
    expect(await provider().listFiles({})).toEqual(
      hierarchyCases.map(({ type, expected }, i) => ({
        id: String(i),
        rawId: String(i),
        name: `Node ${i}`,
        type,
        hasChild: expected,
        custom: i
      }))
    );
    expect(mocks.request.mock.calls[0][0].data).toEqual({ pageNum: 1, pageSize: 1000 });
  });
  it('updateTime/createTime 字符串归一化为 Date，缺失字段保持缺失', async () => {
    mocks.request.mockResolvedValueOnce(
      ok([
        {
          id: 'a',
          name: 'A',
          type: 'file',
          updateTime: '2024-11-26T03:05:24.759Z',
          createTime: '2024-11-25T00:00:00.000Z'
        },
        { id: 'b', name: 'B', type: 'file' }
      ])
    );
    const [a, b] = await provider().listFiles({});
    expect(a.updateTime).toEqual(new Date('2024-11-26T03:05:24.759Z'));
    expect(a.createTime).toEqual(new Date('2024-11-25T00:00:00.000Z'));
    expect('updateTime' in b).toBe(false);
  });
  it.each([null, undefined, '', true, false, 'abc', 1.5])(
    '非法 updateTime/createTime %j 视为缺失，不会被当成真时间',
    async (invalid) => {
      mocks.request.mockResolvedValueOnce(
        ok([{ id: 'a', name: 'A', type: 'file', updateTime: invalid, createTime: invalid }])
      );
      const [file] = await provider().listFiles({});
      expect('updateTime' in file).toBe(false);
      expect('createTime' in file).toBe(false);
    }
  );
  it('时间接受数字与带时区 ISO 字符串', async () => {
    mocks.request.mockResolvedValueOnce(
      ok([
        { id: 'a', name: 'A', type: 'file', updateTime: remoteMs, createTime: '2024-11-25' },
        { id: 'b', name: 'B', type: 'file', updateTime: '2024-11-26T03:05:24+08:00' }
      ])
    );
    const [a, b] = await provider().listFiles({});
    expect(a.updateTime).toEqual(new Date(remoteMs));
    expect(a.createTime).toEqual(new Date('2024-11-25'));
    expect(b.updateTime).toEqual(new Date('2024-11-26T03:05:24+08:00'));
  });
  it('非布尔 hasChild 拒绝整个列表', async () => {
    mocks.request.mockResolvedValueOnce(
      ok([{ id: 'a', name: 'A', type: 'file', hasChild: 'yes' }])
    );
    await expect(provider().listFiles({})).rejects.toBe('Invalid file data format');
  });
  it.each([
    ['not-array', 'Invalid file list format'],
    [[{ id: '', name: 'Doc', type: 'file' }], 'Invalid file data format'],
    [[{ id: '1', name: '', type: 'file' }], 'Invalid file data format'],
    [[{ id: '1', name: 'Doc' }], 'Invalid file data format']
  ])('拒绝无效列表 %#', async (data, message) => {
    mocks.request.mockResolvedValueOnce(ok(data));
    await expect(provider().listFiles({})).rejects.toBe(message);
  });
  it.each([
    [{ data: undefined }, { message: '服务器异常' }],
    [{ data: { success: false, message: 'failed' } }, { success: false, message: 'failed' }]
  ])('响应协议错误 %#', async (response, error) => {
    mocks.request.mockResolvedValueOnce(response);
    await expect(provider().listFiles({})).rejects.toEqual(error);
  });
  it.each([
    [null, { message: '未知错误' }],
    ['failed', { message: 'failed' }],
    [new Error('failed'), new Error('failed')],
    [{ data: 'failed' }, { data: 'failed' }],
    [{ response: { data: { reason: 'failed' } } }, { response: { data: { reason: 'failed' } } }],
    [{ code: 'ECONNRESET' }, { code: 'ECONNRESET' }]
  ])('转换请求异常 %#', async (error, expected) => {
    mocks.request.mockRejectedValueOnce(error);
    await expect(provider().listFiles({})).rejects.toEqual(expected);
  });
});

describe('listFiles pagination', () => {
  const item = (id: string) => ({ id, name: `N-${id}`, type: 'file' as const });
  const fullPage = (prefix: string) =>
    Array.from({ length: 1000 }, (_, i) => item(`${prefix}${i}`));

  it('存在 total 时逐页拉全，pageNum 从 1 递增', async () => {
    mocks.request
      .mockResolvedValueOnce(ok({ list: fullPage('a'), total: 1002 }))
      .mockResolvedValueOnce(ok({ list: [item('b0'), item('b1')], total: 1002 }));
    const files = await provider().listFiles({});
    expect(files).toHaveLength(1002);
    expect(mocks.request).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ data: expect.objectContaining({ pageNum: 2, pageSize: 1000 }) })
    );
  });

  it.each([
    ['短页', [ok({ list: [item('a0')] })]],
    ['空页', [ok({ list: fullPage('a') }), ok({ list: [] })]],
    ['null', [ok({ list: [item('a0')], total: null })]]
  ])('分页对象缺少有效 total（%s）直接 reject，不当作完整列表', async (_, responses) => {
    for (const response of responses) mocks.request.mockResolvedValueOnce(response);
    await expect(provider().listFiles({})).rejects.toBe(
      'Invalid paginated file list: invalid total'
    );
  });

  it('数组响应视为完整列表，只请求一次', async () => {
    mocks.request.mockResolvedValueOnce(ok([item('a0'), item('a1')]));
    await expect(provider().listFiles({})).resolves.toHaveLength(2);
    expect(mocks.request).toHaveBeenCalledTimes(1);
  });

  it('total 已声明时短页继续拉取（服务端自有页大小上限）', async () => {
    mocks.request
      .mockResolvedValueOnce(ok({ list: [item('a0'), item('a1')], total: 3 }))
      .mockResolvedValueOnce(ok({ list: [item('b0')], total: 3 }));
    const files = await provider().listFiles({});
    expect(files.map((file) => file.id)).toEqual(['a0', 'a1', 'b0']);
    expect(mocks.request).toHaveBeenCalledTimes(2);
  });

  it.each([
    [
      '空页未收满 total',
      'total not reached',
      [ok({ list: fullPage('a'), total: 1001 }), ok({ list: [], total: 1001 })]
    ],
    ['重复 id', 'repeated file id', [ok({ list: [item('a0'), item('a0')], total: 2 })]],
    [
      '重复页',
      'repeated file id',
      [ok({ list: fullPage('a'), total: 2000 }), ok({ list: fullPage('a'), total: 2000 })]
    ],
    [
      '中途变回数组',
      'page format changed',
      [ok({ list: fullPage('a'), total: 1001 }), ok([item('a0')])]
    ]
  ])('分页异常 %s 直接 reject', async (_, message, responses) => {
    for (const response of responses) mocks.request.mockResolvedValueOnce(response);
    await expect(provider().listFiles({})).rejects.toBe(`Invalid paginated file list: ${message}`);
  });

  it.each([
    [{ id: 'a', name: 'A', type: 'link' }],
    [{ id: 'a', name: 'A', type: 'file', parentId: 1 }],
    [{ id: 'a', name: 'A', type: 'file', hasChild: 'yes' }],
    [null],
    [42],
    ['not-an-object']
  ])('分页元素类型非法 %# 在分页边界拒绝', async (bad) => {
    mocks.request.mockResolvedValueOnce(ok({ list: [bad], total: 1 }));
    await expect(provider().listFiles({})).rejects.toBe('Invalid file data format');
  });

  it.each([
    ['缺失', undefined],
    ['负数', -1],
    ['小数', 1.5],
    ['字符串', '3'],
    ['null', null],
    ['NaN', NaN]
  ])('声明了非法 total（%s）直接 reject，不降级为完整列表', async (_, total) => {
    mocks.request.mockResolvedValueOnce(ok({ list: [], total }));
    await expect(provider().listFiles({})).rejects.toBe(
      'Invalid paginated file list: invalid total'
    );
  });

  it('后续页声明非法 total 同样 reject', async () => {
    mocks.request
      .mockResolvedValueOnce(ok({ list: fullPage('a'), total: 1001 }))
      .mockResolvedValueOnce(ok({ list: [item('b0')], total: -1 }));
    await expect(provider().listFiles({})).rejects.toBe(
      'Invalid paginated file list: invalid total'
    );
  });

  it.each([
    ['缺失', undefined],
    ['变小', 1010]
  ])('后续页 total %s 视为协议中途变化 reject，不按短页提前结束', async (_, nextTotal) => {
    mocks.request
      .mockResolvedValueOnce(ok({ list: fullPage('a'), total: 2000 }))
      .mockResolvedValueOnce(ok({ list: fullPage('b'), total: nextTotal }));
    await expect(provider().listFiles({})).rejects.toBe(
      'Invalid paginated file list: total changed'
    );
  });

  it('累计数量超过首页 total 时 reject', async () => {
    mocks.request
      .mockResolvedValueOnce(ok({ list: fullPage('a'), total: 1500 }))
      .mockResolvedValueOnce(ok({ list: fullPage('b'), total: 1500 }));
    await expect(provider().listFiles({})).rejects.toBe(
      'Invalid paginated file list: total exceeded'
    );
  });

  it('total 为 0 且空列表时视为完整空列表', async () => {
    mocks.request.mockResolvedValueOnce(ok({ list: [], total: 0 }));
    await expect(provider().listFiles({})).resolves.toEqual([]);
    expect(mocks.request).toHaveBeenCalledTimes(1);
  });

  it('超过页数上限 reject', async () => {
    mocks.request.mockImplementation(async (request: any) => {
      const pageNum = request.data.pageNum;
      return ok({
        list: Array.from({ length: 1000 }, (_, i) => item(`p${pageNum}-${i}`)),
        total: 10_000_000
      });
    });
    await expect(provider().listFiles({})).rejects.toBe(
      'Invalid paginated file list: too many pages'
    );
    expect(mocks.request).toHaveBeenCalledTimes(1000);
  });

  it.each([400, 422])('首页被 %s 拒绝时回退一次无分页请求', async (status) => {
    mocks.request
      .mockRejectedValueOnce({ response: { status } })
      .mockResolvedValueOnce(ok([item('a0')]));
    await expect(provider().listFiles({})).resolves.toHaveLength(1);
    expect(mocks.request.mock.calls[0][0].data).toEqual({ pageNum: 1, pageSize: 1000 });
    expect(mocks.request.mock.calls[1][0].data).toEqual({});
  });

  it.each([500, 401])('HTTP %s 不重试', async (status) => {
    mocks.request.mockRejectedValueOnce({ response: { status } });
    await expect(provider().listFiles({})).rejects.toEqual({ response: { status } });
    expect(mocks.request).toHaveBeenCalledTimes(1);
  });

  it.each(['failed', 42, null, { code: 'ECONNRESET' }, { response: 'not-object' }])(
    '非 400/422 的错误 %# 不误判为分页入参被拒',
    async (error) => {
      mocks.request.mockRejectedValueOnce(error);
      const expected =
        error === null
          ? { message: '未知错误' }
          : typeof error === 'string'
            ? { message: error }
            : error;
      await expect(provider().listFiles({})).rejects.toEqual(expected);
      expect(mocks.request).toHaveBeenCalledTimes(1);
    }
  );

  it('非数组且非分页对象的响应报格式错误', async () => {
    mocks.request.mockResolvedValueOnce(ok({ total: 1 }));
    await expect(provider().listFiles({})).rejects.toBe('Invalid file list format');
  });
});

describe('getFileDetail', () => {
  it.each(hierarchyCases)(
    '$type / hasChild=$hasChild 使用与列表一致的层级语义',
    async ({ type, hasChild, expected }) => {
      mocks.request.mockResolvedValueOnce(
        ok({
          id: 'remote',
          name: 'Doc',
          parentId: null,
          type,
          hasChild,
          updateTime: '2024-11-26T03:05:24.759Z',
          createTime: '2024-11-25T00:00:00.000Z'
        })
      );
      expect(await provider().getFileDetail({ apiFileId: 'file' })).toEqual({
        success: true,
        data: {
          id: 'remote',
          rawId: 'file',
          name: 'Doc',
          parentId: '',
          type,
          hasChild: expected,
          updateTime: new Date('2024-11-26T03:05:24.759Z'),
          createTime: new Date('2024-11-25T00:00:00.000Z')
        }
      });
    }
  );
  it('保留有效父级 ID', async () => {
    mocks.request.mockResolvedValueOnce(
      ok({ id: 'file', name: 'Doc', parentId: 'parent', type: 'file' })
    );
    expect(await provider().getFileDetail({ apiFileId: 'file' })).toMatchObject({
      success: true,
      data: { parentId: 'parent' }
    });
  });
  it('详情非法时间省略，非布尔 hasChild 回退 type', async () => {
    mocks.request.mockResolvedValueOnce(
      ok({
        id: 'file',
        name: 'Doc',
        parentId: null,
        type: 'folder',
        hasChild: 'yes',
        updateTime: 'abc',
        createTime: true
      })
    );
    const result = await provider().getFileDetail({ apiFileId: 'file' });
    expect(result).toEqual({
      success: true,
      data: {
        id: 'file',
        rawId: 'file',
        name: 'Doc',
        parentId: '',
        type: 'folder',
        hasChild: true
      }
    });
  });
  it.each([null, undefined])('空详情 %j resolve NOT_FOUND', async (data) => {
    mocks.request.mockResolvedValueOnce(ok(data));
    expect(await provider().getFileDetail({ apiFileId: 'file' })).toEqual({
      success: false,
      code: 'NOT_FOUND',
      message: 'File not found',
      status: 404
    });
  });
  it('网络错误 resolve 失败', async () => {
    mocks.request.mockRejectedValueOnce({ code: 'ECONNRESET' });
    expect(await provider().getFileDetail({ apiFileId: 'file' })).toMatchObject({
      success: false,
      code: 'NETWORK_ERROR'
    });
  });
  it.each([
    [404, 'NOT_FOUND'],
    [403, 'UNAUTHORIZED'],
    [429, 'RATE_LIMIT'],
    [503, 'SERVER_ERROR']
  ])('真实 HTTP %s 状态穿过错误转换后仍可分类', async (status, code) => {
    mocks.request.mockRejectedValueOnce({
      message: 'Request failed',
      response: { status, data: { message: 'upstream resource not found' } }
    });
    expect(await provider().getFileDetail({ apiFileId: 'file' })).toMatchObject({
      success: false,
      code,
      status,
      message: 'upstream resource not found'
    });
  });
});

describe('getFileContent', () => {
  it('内联正文直接返回，不访问缓存或下载', async () => {
    mocks.request.mockResolvedValueOnce(ok({ title: 'Doc', content: 'inline' }));
    await expect(provider().getFileContent(contentInput)).resolves.toEqual({
      title: 'Doc',
      rawText: 'inline'
    });
    expect(mocks.getBuffer).not.toHaveBeenCalled();
    expect(mocks.read).not.toHaveBeenCalled();
  });
  it('下载透传计费与解析参数，并以最终标题写入缓存', async () => {
    const previewUrl = 'https://example.com/report.pdf';
    mocks.request.mockResolvedValueOnce(ok({ title: 'Report', previewUrl }));
    await expect(
      provider().getFileContent({ ...contentInput, customPdfParse: true, usageId: 'usage' })
    ).resolves.toEqual({ title: 'Report', rawText: 'parsed' });
    expect(mocks.read).toHaveBeenCalledWith({
      teamId: 'team',
      tmbId: 'member',
      relatedId: 'file',
      datasetId: 'dataset',
      url: previewUrl,
      customPdfParse: true,
      sangforFileParseConfig: undefined,
      usageId: 'usage',
      getFormatText: true
    });
    expect(mocks.addBuffer).toHaveBeenCalledWith({
      sourceId: previewUrl,
      sourceName: 'Report',
      text: 'parsed',
      customPdfParse: true,
      sangforFileParseConfig: undefined
    });
    expect(mocks.request).toHaveBeenCalledTimes(1);
  });
  it.each([
    { title: 'Response', filename: 'cached.pdf', expected: 'Response' },
    { title: undefined, filename: 'cached.pdf', expected: 'cached.pdf' },
    { title: undefined, filename: '', expected: 'Detail' }
  ])('缓存命中标题优先级：$expected', async ({ title, filename, expected }) => {
    mocks.request
      .mockResolvedValueOnce(ok({ title, previewUrl: 'https://example.com/doc.pdf' }))
      .mockResolvedValueOnce(ok({ name: 'Detail', type: 'file' }));
    mocks.getBuffer.mockResolvedValueOnce({ filename, text: 'cached' });
    await expect(provider().getFileContent(contentInput)).resolves.toEqual({
      title: expected,
      rawText: 'cached'
    });
    expect(mocks.read).not.toHaveBeenCalled();
    expect(mocks.addBuffer).not.toHaveBeenCalled();
  });
  it('allowRawTextCache=false 时跳过旧缓存，重新解析并覆盖缓存', async () => {
    const previewUrl = 'https://example.com/doc.pdf';
    mocks.request.mockResolvedValueOnce(ok({ title: 'Doc', previewUrl }));
    mocks.getBuffer.mockResolvedValueOnce({ filename: 'doc.pdf', text: 'stale' });
    await expect(
      provider().getFileContent({ ...contentInput, allowRawTextCache: false })
    ).resolves.toEqual({ title: 'Doc', rawText: 'parsed' });
    expect(mocks.getBuffer).not.toHaveBeenCalled();
    expect(mocks.read).toHaveBeenCalledTimes(1);
    expect(mocks.addBuffer).toHaveBeenCalledWith(
      expect.objectContaining({ sourceId: previewUrl, text: 'parsed' })
    );
  });
  it.each([
    ['https://example.com/a%20b.pdf?token=x#page=1', 'a b.pdf'],
    ['relative/file.pdf?token=x#page=1', 'file.pdf'],
    ['https://example.com/%ZZ.pdf', '%ZZ.pdf'],
    ['https://example.com/', undefined]
  ])('详情不可用时从 URL %s 回退标题', async (previewUrl, expected) => {
    mocks.request
      .mockResolvedValueOnce(ok({ previewUrl }))
      .mockRejectedValueOnce(new Error('detail unavailable'));
    const content = await provider().getFileContent(contentInput);
    expect(content.rawText).toBe('parsed');
    if (expected) expect(content.title).toBe(expected);
    else expect(content.title).toEqual(expect.stringMatching(/\S+/));
  });
  it('拒绝缺少正文和下载地址的响应', async () => {
    mocks.request.mockResolvedValueOnce(ok({}));
    await expect(provider().getFileContent(contentInput)).rejects.toBe(
      'Invalid content type: content or previewUrl is required'
    );
  });
});

describe('getFilePreviewUrl', () => {
  it('返回预览 URL', async () => {
    mocks.request.mockResolvedValueOnce(ok({ url: 'https://example.com/preview' }));
    await expect(provider().getFilePreviewUrl({ apiFileId: 'file' })).resolves.toBe(
      'https://example.com/preview'
    );
    expect(mocks.request.mock.calls[0][0]).toMatchObject({
      url: '/v1/file/read',
      method: 'GET',
      params: { id: 'file' }
    });
  });
  it.each(['', 123])('拒绝非法 URL %j', async (url) => {
    mocks.request.mockResolvedValueOnce(ok({ url }));
    await expect(provider().getFilePreviewUrl({ apiFileId: 'file' })).rejects.toBe(
      'Invalid response url'
    );
  });
});

describe('getFileRawId', () => {
  it('保留原始 ID', () => expect(provider().getFileRawId('file')).toBe('file'));
});
