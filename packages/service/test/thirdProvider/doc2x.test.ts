import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';

/**
 * providers.documentParse.customPdf.timeoutSeconds 的运行时唯一来源是实例配置快照。
 * 见 .agents/design/common/admin-instance-config-env-boundary.md 13.1：运行期 `?? serviceEnv` 兜底已废除，
 * 因此本文件直接改写快照叶子来驱动 doc2x 的整体 deadline，而不是 mock serviceEnv。
 * 每次获取当前快照，避免测试初始化替换 global 后仍修改旧对象。
 */
const setFileTimeoutSeconds = (value: number) => {
  getTestInstanceConfig().providers.documentParse.customPdf.timeoutSeconds = value;
};

const { requestMock, axiosPutMock, getImageBufferMock } = vi.hoisted(() => ({
  requestMock: vi.fn(),
  axiosPutMock: vi.fn(),
  getImageBufferMock: vi.fn()
}));

vi.mock('@fastgpt/service/common/api/axios', () => ({
  axios: {
    put: axiosPutMock
  },
  createProxyAxios: vi.fn(() => ({
    request: requestMock
  }))
}));

vi.mock('@fastgpt/service/common/file/image/utils', () => ({
  getImageBuffer: getImageBufferMock
}));

const { useDoc2xServer } = await import('@fastgpt/service/thirdProvider/doc2x');

const mockPreupload = () =>
  requestMock.mockReset().mockResolvedValueOnce({
    data: { code: 'ok', data: { uid: 'job', url: 'https://upload.example.com/file' } }
  });

const mockDoc2xSuccess = (md: string) => {
  mockPreupload().mockResolvedValueOnce({
    data: { code: 'ok', data: { status: 'success', result: { pages: [{ md }] } } }
  });
};

describe('useDoc2xServer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setFileTimeoutSeconds(600);
    vi.useFakeTimers();
    axiosPutMock.mockResolvedValue({
      status: 200,
      statusText: 'OK'
    });
    mockDoc2xSuccess('hello ![](https://img.example.com/a.png)');
    getImageBufferMock.mockResolvedValue({
      buffer: Buffer.from('image-bytes'),
      mime: 'image/png'
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    { bytes: 128, firstResponseMs: 0, expected: [1000, 3000, 5000, 10000] },
    // 首次查询 2.5 秒后才返回，跳过已过期的第 3 秒，不在第 3.5 秒立即补发。
    { bytes: 128, firstResponseMs: 2500, expected: [1000, 5000, 10000, 15000] },
    { bytes: 10 * 1024 * 1024, firstResponseMs: 0, expected: [5000, 10000, 15000, 20000] }
  ])(
    '上传 $bytes 字节 PDF 后按文件大小查询，首查耗时 $firstResponseMs ms 时跳过已过期的时点',
    async ({ bytes, firstResponseMs, expected }) => {
      const polls: number[] = [];
      const start = Date.now();
      mockPreupload().mockImplementation(async () => {
        polls.push(Date.now() - start);
        if (polls.length === 1 && firstResponseMs) {
          await new Promise((resolve) => setTimeout(resolve, firstResponseMs));
        }
        const status = ['ready', 'processing', 'processing', 'success'][polls.length - 1];
        return { data: { code: 'ok', data: { status, result: { pages: [{ md: 'done' }] } } } };
      });
      const pending = useDoc2xServer({ apiKey: 'api-key' }).parsePDF(Buffer.alloc(bytes));
      await vi.runAllTimersAsync();
      await expect(pending).resolves.toEqual({ pages: 1, text: 'done' });
      expect(polls).toEqual(expected);
    }
  );

  it('第 3 秒查询耗时 1.8 秒时仍在第 5 秒查询，在总超时前取回结果', async () => {
    const start = Date.now();
    const uploadMs = 54500;
    const polls: number[] = [];
    axiosPutMock.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, uploadMs));
      return { status: 200 };
    });
    mockPreupload().mockImplementation(async () => {
      const elapsed = Date.now() - start - uploadMs;
      polls.push(elapsed);
      if (elapsed < 5000) {
        if (polls.length === 2) await new Promise((resolve) => setTimeout(resolve, 1800));
        return { data: { code: 'ok', data: { status: 'processing' } } };
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
      return { data: { code: 'ok', data: { status: 'success', result: { pages: [] } } } };
    });

    const pending = useDoc2xServer({ apiKey: 'api-key', timeoutMs: 60000 }).parsePDF(
      Buffer.from('pdf')
    );
    await Promise.all([
      expect(pending).resolves.toEqual({ pages: 0, text: '' }),
      vi.runAllTimersAsync()
    ]);
    expect(polls).toEqual([1000, 3000, 5000]);
    expect(Date.now() - start).toBe(59550);
  });

  it('429 遵守 Retry-After，连续临时错误指数退避，只重查原任务', async () => {
    const polls: number[] = [];
    const start = Date.now();
    mockPreupload().mockImplementation(async () => {
      polls.push(Date.now() - start);
      if (polls.length === 1) {
        throw { isAxiosError: true, response: { status: 429, headers: { 'retry-after': '7' } } };
      }
      if (polls.length === 2) throw { isAxiosError: true, response: { status: 503 } };
      if (polls.length === 3) throw { isAxiosError: true, code: 'ECONNRESET' };
      return { data: { code: 'ok', data: { status: 'success', result: { pages: [] } } } };
    });
    const pending = useDoc2xServer({ apiKey: 'api-key' }).parsePDF(Buffer.from('pdf'));
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toEqual({ pages: 0, text: '' });
    expect(polls).toHaveLength(4);
    expect(polls[1] - polls[0]).toBeGreaterThanOrEqual(7000);
    expect(polls[2] - polls[1]).toBeGreaterThanOrEqual(2000);
    expect(polls[3] - polls[2]).toBeGreaterThanOrEqual(4000);
    expect(axiosPutMock).toHaveBeenCalledTimes(1);
    expect(
      requestMock.mock.calls.slice(1).every(([req]) => req.url === '/v2/parse/status?uid=job')
    ).toBe(true);
  });

  it.each([
    { status: 401, message: 'unauthorized', elapsed: 1000 },
    { status: 429, message: 'Process timeout', elapsed: 6000 }
  ])('HTTP $status 终止或等待最多到总 deadline', async ({ status, message, elapsed }) => {
    const start = Date.now();
    mockPreupload().mockRejectedValue({
      isAxiosError: true,
      response: {
        status,
        data: { msg: 'unauthorized' },
        headers: { 'retry-after': new Date(start + 60000).toUTCString() }
      }
    });
    const pending = useDoc2xServer({ apiKey: 'api-key', timeoutMs: 6000 }).parsePDF(
      Buffer.from('pdf')
    );
    await Promise.all([expect(pending).rejects.toThrow(message), vi.runAllTimersAsync()]);
    expect(Date.now() - start).toBe(elapsed);
    expect(requestMock).toHaveBeenCalledTimes(2);
  });

  it('转存 Doc2x 图片 URL 到 S3 key，不再返回 imageList', async () => {
    const uploadImage = vi.fn().mockResolvedValue({ key: 'dataset/ds1/file-parsed/image.png' });

    const resultPromise = useDoc2xServer({ apiKey: 'api-key' }).parsePDF(Buffer.from('pdf'), {
      uploadImage
    });
    await vi.runAllTimersAsync();
    const result = await resultPromise;

    expect(getImageBufferMock).toHaveBeenCalledWith('https://img.example.com/a.png', {
      timeoutMs: 180000
    });
    expect(uploadImage).toHaveBeenCalledWith({
      type: 'http',
      url: 'https://img.example.com/a.png',
      mime: 'image/png',
      buffer: Buffer.from('image-bytes'),
      signal: expect.any(AbortSignal)
    });
    expect(result).toEqual({
      pages: 1,
      text: 'hello ![](dataset/ds1/file-parsed/image.png)'
    });
  });

  it('按匹配顺序逐张转存 Doc2x 图片，不预先收集 imageList', async () => {
    mockDoc2xSuccess('a ![](https://img.example.com/a.png) b ![](https://img.example.com/b.png)');
    const uploadImage = vi
      .fn()
      .mockResolvedValueOnce({ key: 'dataset/ds1/file-parsed/a.png' })
      .mockResolvedValueOnce({ key: 'dataset/ds1/file-parsed/b.png' });

    const resultPromise = useDoc2xServer({ apiKey: 'api-key' }).parsePDF(Buffer.from('pdf'), {
      uploadImage
    });
    await vi.runAllTimersAsync();
    const result = await resultPromise;

    expect(getImageBufferMock).toHaveBeenNthCalledWith(1, 'https://img.example.com/a.png', {
      timeoutMs: 180000
    });
    expect(getImageBufferMock).toHaveBeenNthCalledWith(2, 'https://img.example.com/b.png', {
      timeoutMs: 180000
    });
    expect(uploadImage).toHaveBeenCalledTimes(2);
    expect(result.text).toBe(
      'a ![](dataset/ds1/file-parsed/a.png) b ![](dataset/ds1/file-parsed/b.png)'
    );
  });

  it('兜底处理 Doc2x markdown base64 图片并替换成上传返回 key', async () => {
    mockDoc2xSuccess('hello ![img](data:image/png;base64,iVBORw0KGgo=)');
    const uploadImage = vi.fn().mockResolvedValue({ key: 'dataset/ds1/file-parsed/base64.png' });

    const resultPromise = useDoc2xServer({ apiKey: 'api-key' }).parsePDF(Buffer.from('pdf'), {
      uploadImage
    });
    await vi.runAllTimersAsync();
    const result = await resultPromise;

    expect(getImageBufferMock).not.toHaveBeenCalled();
    expect(uploadImage).toHaveBeenCalledWith({
      type: 'base64',
      mime: 'image/png',
      base64: 'iVBORw0KGgo=',
      dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      signal: expect.any(AbortSignal)
    });
    expect(result.text).toBe('hello ![img](dataset/ds1/file-parsed/base64.png)');
  });

  it('未传 uploadImage 时删除 Doc2x markdown base64 图片', async () => {
    mockDoc2xSuccess('hello ![img](data:image/png;base64,iVBORw0KGgo=)');

    const resultPromise = useDoc2xServer({ apiKey: 'api-key' }).parsePDF(Buffer.from('pdf'));
    await vi.runAllTimersAsync();
    const result = await resultPromise;

    expect(getImageBufferMock).not.toHaveBeenCalled();
    expect(result.text).toBe('hello');
  });

  it('未传 uploadImage 时保留 Doc2x 图片 URL 且不下载图片', async () => {
    const resultPromise = useDoc2xServer({ apiKey: 'api-key' }).parsePDF(Buffer.from('pdf'));
    await vi.runAllTimersAsync();
    const result = await resultPromise;

    expect(getImageBufferMock).not.toHaveBeenCalled();
    expect(result.text).toBe('hello ![](https://img.example.com/a.png)');
  });

  it('文本清理后再转换表格，避免反斜杠清理重新破坏列结构', async () => {
    mockDoc2xSuccess(
      String.raw`<table><tr><th>选项|类型</th><th>备注</th></tr><tr><td>A\\\|B</td><td>$|x|$</td></tr></table>`
    );

    const resultPromise = useDoc2xServer({ apiKey: 'api-key' }).parsePDF(Buffer.from('pdf'));
    await vi.runAllTimersAsync();
    const result = await resultPromise;

    expect(result.text).toBe(
      [
        '| 选项&#124;类型 | 备注 |',
        '| --- | --- |',
        String.raw`| A\\&#124;B | $&#124;x&#124;$ |`
      ].join('\n')
    );
  });

  it('Doc2x 返回 failed 状态时立即失败，不继续轮询', async () => {
    requestMock.mockReset();
    requestMock
      .mockResolvedValueOnce({
        data: {
          code: 'ok',
          data: {
            uid: 'uid-failed',
            url: 'https://upload.example.com/file'
          }
        }
      })
      .mockResolvedValueOnce({
        data: {
          code: 'ok',
          msg: 'invalid pdf',
          data: {
            status: 'failed',
            result: {
              pages: []
            }
          }
        }
      });

    const resultPromise = useDoc2xServer({ apiKey: 'api-key' }).parsePDF(Buffer.from('pdf'));
    const resultAssertion = expect(resultPromise).rejects.toThrow(
      /^Failed to get result \(uid: uid-failed\): invalid pdf$/
    );
    await vi.runAllTimersAsync();

    await resultAssertion;
    expect(requestMock).toHaveBeenCalledTimes(2);
  });

  it('Doc2x 返回未知状态时立即失败，不快速自旋', async () => {
    requestMock.mockReset();
    requestMock
      .mockResolvedValueOnce({
        data: {
          code: 'ok',
          data: {
            uid: 'uid-unknown',
            url: 'https://upload.example.com/file'
          }
        }
      })
      .mockResolvedValueOnce({
        data: {
          code: 'ok',
          data: {
            status: 'queued',
            result: {
              pages: []
            }
          }
        }
      });

    const resultPromise = useDoc2xServer({ apiKey: 'api-key' }).parsePDF(Buffer.from('pdf'));
    const resultAssertion = expect(resultPromise).rejects.toThrow(
      /^Failed to get result \(uid: uid-unknown\): unknown status queued$/
    );
    await vi.runAllTimersAsync();

    await resultAssertion;
    expect(requestMock).toHaveBeenCalledTimes(2);
  });

  it('轮询总时长跟随后端有效 timeout，不受固定 120 次限制', async () => {
    setFileTimeoutSeconds(1200);
    const start = Date.now();
    let statusCalls = 0;
    mockPreupload().mockImplementation(async () => {
      statusCalls += 1;
      return {
        data: {
          code: 'ok',
          data:
            statusCalls === 123
              ? { status: 'success', result: { pages: [{ md: 'long-running result' }] } }
              : { status: 'processing' }
        }
      };
    });

    const pending = useDoc2xServer({ apiKey: 'api-key' }).parsePDF(Buffer.from('pdf'));
    await Promise.all([
      expect(pending).resolves.toEqual({ pages: 1, text: 'long-running result' }),
      vi.runAllTimersAsync()
    ]);
    expect(statusCalls).toBe(123);
    expect(Date.now() - start).toBe(605000);
  });

  it('达到整体 deadline 后停止状态轮询', async () => {
    requestMock.mockReset();
    let statusCalls = 0;
    requestMock.mockImplementation(({ url }: { url: string }) => {
      if (url === '/v2/parse/preupload') {
        return Promise.resolve({
          data: {
            code: 'ok',
            data: {
              uid: 'uid-timeout',
              url: 'https://upload.example.com/file'
            }
          }
        });
      }

      statusCalls += 1;
      return Promise.resolve({
        data: {
          code: 'ok',
          data: {
            status: 'processing',
            progress: statusCalls,
            result: {
              pages: []
            }
          }
        }
      });
    });

    const resultPromise = useDoc2xServer({ apiKey: 'api-key' }).parsePDF(Buffer.from('pdf'));
    const resultAssertion = expect(resultPromise).rejects.toThrow(
      /^Failed to get result \(uid: uid-timeout\): Process timeout$/
    );
    await vi.runAllTimersAsync();

    await resultAssertion;
    expect(statusCalls).toBe(121);
  });
});
