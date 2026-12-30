import dns from 'node:dns/promises';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { axios, createProxyAxios } from '@fastgpt/service/common/api/axios';
import {
  inferFileTypeFromUrl,
  probeHttpFileType
} from '@fastgpt/service/common/file/infer/service';
import { serviceEnv } from '@fastgpt/service/env';
import { createAnydocFixture } from '@fastgpt/service/test/worker/readFile/anydocFixtures';
import { createFastZipBuffer } from '@test/utils/fastZip';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII=',
  'base64'
);
const url = 'https://example.com/download?token=original#fragment';
const response = (
  headers: Record<string, string> = {},
  body: Buffer | string = Buffer.alloc(0),
  status = 200
) => ({
  headers,
  data: Readable.from([body]),
  status
});
const httpError = (status: number) => ({
  isAxiosError: true,
  response: response({}, Buffer.from('error'), status)
});

beforeEach(() => {
  vi.spyOn(axios, 'head').mockResolvedValue(response());
  vi.spyOn(axios, 'get').mockResolvedValue(response({}, png));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('inferFileTypeFromUrl', () => {
  it('HEAD 明确 MIME 即返回元数据，不下载正文，原始 URL 完整保留', async () => {
    const head = response({
      'content-type': 'IMAGE/PNG; charset=binary',
      'content-disposition': "attachment; filename*=UTF-8''%E5%9B%BE%E7%89%87.jpg"
    });
    vi.mocked(axios.head).mockResolvedValueOnce(head);
    expect(await inferFileTypeFromUrl({ url })).toEqual({
      url,
      filename: '图片.png',
      extension: '.png',
      contentType: 'image/png'
    });
    expect(head.data.destroyed).toBe(true);
    expect(axios.get).not.toHaveBeenCalled();
  });

  it.each([403, 405, 501])('HEAD %s 回退 GET，明确响应头无需读取流', async (status) => {
    const error = httpError(status);
    vi.mocked(axios.head).mockRejectedValueOnce(error);
    const get = response({ 'content-type': 'application/pdf' });
    vi.mocked(axios.get).mockResolvedValueOnce(get);
    const validateUrl = vi.fn(() => true);
    expect(await inferFileTypeFromUrl({ url, validateUrl })).toEqual({
      url,
      filename: 'download.pdf',
      extension: '.pdf',
      contentType: 'application/pdf'
    });
    expect(axios.get).toHaveBeenCalledWith(
      url,
      expect.objectContaining({
        responseType: 'stream',
        decompress: false,
        headers: { 'Accept-Encoding': 'identity', Range: 'bytes=0-8191' },
        __safeAxios: { validateUrl }
      })
    );
    expect(error.response.data.destroyed).toBe(true);
    expect(get.data.destroyed).toBe(true);
    expect(get.data.readableDidRead).toBe(false);
  });

  it.each(['ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET'])('HEAD %s 回退有限 GET', async (code) => {
    vi.mocked(axios.head).mockRejectedValueOnce({ isAxiosError: true, code });
    expect((await inferFileTypeFromUrl({ url })).contentType).toBe('image/png');
  });

  it.each([401, 404, 410, 500])('HEAD %s 不盲目重试', async (status) => {
    const error = httpError(status);
    vi.mocked(axios.head).mockRejectedValueOnce(error);
    await expect(inferFileTypeFromUrl({ url })).rejects.toBe(error);
    expect(error.response.data.destroyed).toBe(true);
    expect(axios.get).not.toHaveBeenCalled();
  });

  it.each(['Invalid file URL domain', 'Request to private network not allowed'])(
    '安全拒绝不回退：%s',
    async (message) => {
      vi.mocked(axios.head).mockRejectedValueOnce(new Error(message));
      await expect(inferFileTypeFromUrl({ url })).rejects.toThrow(message);
      expect(axios.get).not.toHaveBeenCalled();
    }
  );

  it.each(['', 'application/octet-stream', 'binary/octet-stream', 'application/binary'])(
    '通用 MIME %s 用真实 PNG 签名推测',
    async (mime) => {
      vi.mocked(axios.head).mockResolvedValueOnce(response({ 'content-type': mime }));
      vi.mocked(axios.get).mockResolvedValueOnce(response({ 'content-type': mime }, png));
      expect(await inferFileTypeFromUrl({ url })).toEqual({
        url,
        filename: 'download.png',
        extension: '.png',
        contentType: 'image/png'
      });
    }
  );

  it('支持合法 206，并在流分块跨签名边界时合并识别', async () => {
    vi.mocked(axios.get).mockResolvedValueOnce({
      ...response({ 'content-range': `bytes 0-${png.length - 1}/${png.length}` }, png, 206),
      data: Readable.from([png.subarray(0, 3), png.subarray(3)])
    });
    expect((await inferFileTypeFromUrl({ url })).extension).toBe('.png');
  });

  it.each(['', 'bytes 1-5/10', 'invalid'])('拒绝非文件起点的 206：%s', async (range) => {
    const get = response({ 'content-range': range }, png, 206);
    vi.mocked(axios.get).mockResolvedValueOnce(get);
    await expect(inferFileTypeFromUrl({ url })).rejects.toThrow('byte zero');
    expect(get.data.destroyed).toBe(true);
  });

  it('服务端忽略 Range 时不会扫描 8 KiB 之后的字节', async () => {
    const get = response(
      { 'content-length': '999999999' },
      Buffer.concat([Buffer.alloc(8192), png])
    );
    vi.mocked(axios.get).mockResolvedValueOnce(get);
    expect(await inferFileTypeFromUrl({ url })).toEqual({
      url,
      filename: 'download',
      extension: '',
      contentType: 'application/octet-stream'
    });
    expect(get.data.destroyed).toBe(true);
  });

  it('服务端忽略 identity 时不把压缩体误识别成原始文件', async () => {
    const get = response({ 'content-encoding': 'gzip' }, png);
    vi.mocked(axios.get).mockResolvedValueOnce(get);
    expect((await inferFileTypeFromUrl({ url })).extension).toBe('');
    expect(get.data.readableDidRead).toBe(false);
    expect(get.data.destroyed).toBe(true);
  });

  it.each([Buffer.alloc(0), png.subarray(0, 8)])('空或截断的容器签名返回未知', async (body) => {
    vi.mocked(axios.get).mockResolvedValueOnce(response({}, body));
    expect((await inferFileTypeFromUrl({ url })).contentType).toBe('application/octet-stream');
  });

  it.each([
    ['https://example.com/%E6%96%87%E6%A1%A3.txt', '文档.txt', '.txt', 'text/plain'],
    ['https://example.com/%invalid', '%invalid', '', 'application/octet-stream'],
    [
      'https://example.com/?filename=C%3A%5Cdir%5Creport.PDF',
      'report.pdf',
      '.pdf',
      'application/pdf'
    ],
    ['https://example.com/', 'file', '', 'application/octet-stream'],
    ['https://example.com/?filename=..', 'file', '', 'application/octet-stream'],
    ['https://example.com/?filename=a%2520b.txt', 'a%20b.txt', '.txt', 'text/plain'],
    ['https://example.com/report.json?filename=manual', 'report.json', '.json', 'application/json'],
    ['https://example.com/docs.site/', 'file', '', 'application/octet-stream']
  ])('签名未知时安全提取文件名 %s', async (input, filename, extension, contentType) => {
    vi.mocked(axios.get).mockResolvedValueOnce(response());
    expect(await inferFileTypeFromUrl({ url: input })).toEqual({
      url: input,
      filename,
      extension,
      contentType
    });
  });

  it('GET 文件名优先于 HEAD；等价 MIME 保留 .jpeg 而非强制 .jpg', async () => {
    vi.mocked(axios.head).mockResolvedValueOnce(
      response({ 'content-disposition': 'attachment; filename="old"' })
    );
    vi.mocked(axios.get).mockResolvedValueOnce(
      response({
        'content-disposition': 'attachment; filename="../new.JPEG"',
        'content-type': 'image/jpeg'
      })
    );
    expect((await inferFileTypeFromUrl({ url })).filename).toBe('new.jpeg');
  });

  it('GET 没有文件名时保留 HEAD 文件名', async () => {
    vi.mocked(axios.head).mockResolvedValueOnce(
      response({ 'content-disposition': 'attachment; filename="abc"' })
    );
    expect((await inferFileTypeFromUrl({ url })).filename).toBe('abc.png');
  });

  it('流异常直接抛出并释放资源', async () => {
    const data = new Readable({
      read() {
        this.destroy(new Error('connection lost'));
      }
    });
    vi.mocked(axios.get).mockResolvedValueOnce({ ...response(), data });
    await expect(inferFileTypeFromUrl({ url })).rejects.toThrow('connection lost');
    expect(data.destroyed).toBe(true);
  });

  it('调用方取消时中断 GET，并移除事件监听器', async () => {
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    vi.mocked(axios.get).mockImplementationOnce(async (_url, config) => {
      controller.abort();
      expect(config?.signal?.aborted).toBe(true);
      throw new Error('cancelled');
    });
    await expect(inferFileTypeFromUrl({ url, signal: controller.signal })).rejects.toThrow();
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  it('已经取消时不会发送请求', async () => {
    await expect(inferFileTypeFromUrl({ url, signal: AbortSignal.abort() })).rejects.toThrow();
    expect(axios.head).not.toHaveBeenCalled();
  });

  it('DNS 预检仍未返回时预算也能到期，迟到的 DNS 结果不触发 adapter', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.stubEnv('NO_PROXY', '*');
    vi.stubEnv('no_proxy', '*');
    let releaseDns!: (addresses: { address: string; family: number }[]) => void;
    const dnsResult = new Promise<{ address: string; family: number }[]>((resolve) => {
      releaseDns = resolve;
    });
    const allAddressDns: {
      lookup: (hostname: string, options: { all: true; verbatim: true }) => typeof dnsResult;
    } = dns;
    const lookup = vi.spyOn(allAddressDns, 'lookup').mockReturnValueOnce(dnsResult);
    const adapter = vi.fn();
    const client = createProxyAxios({ adapter });
    vi.mocked(axios.head).mockImplementationOnce(client.head);
    const rejected = expect(inferFileTypeFromUrl({ url, timeoutMs: 1000 })).rejects.toThrow(
      'File probe timed out'
    );
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(1000);
    await rejected;
    releaseDns([{ address: '93.184.216.34', family: 4 }]);
    await vi.mocked(axios.head).mock.results[0].value.catch(() => undefined);
    expect(adapter).not.toHaveBeenCalled();
    expect(axios.get).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('HEAD 与停滞的 GET 正文共用总预算，取消信号关闭真实流', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let body!: Readable;
    vi.mocked(axios.head).mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return response();
    });
    vi.mocked(axios.get).mockImplementationOnce(async (_url, config) => {
      // HTTP 边界模拟 adapter 将 signal 绑定到响应流，正文一直不结束。
      body = new Readable({ read() {}, signal: config?.signal as AbortSignal });
      return { ...response(), data: body };
    });
    const rejected = expect(inferFileTypeFromUrl({ url, timeoutMs: 100 })).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(40);
    expect(body.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(60);
    await rejected;
    expect(body.destroyed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('GET 的 HTTP 错误抛出并关闭错误正文', async () => {
    const error = httpError(404);
    vi.mocked(axios.get).mockRejectedValueOnce(error);
    await expect(inferFileTypeFromUrl({ url })).rejects.toBe(error);
    expect(error.response.data.destroyed).toBe(true);
  });

  it.each([
    ['head', 'resolve', 'cancel'],
    ['head', 'reject', 'timeout'],
    ['get', 'resolve', 'timeout'],
    ['get', 'reject', 'cancel']
  ] as const)('%s 迟到的 %s 响应不阻塞 %s 且仍关闭流', async (method, result, mode) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let resolveRequest!: (value: ReturnType<typeof response>) => void;
    let rejectRequest!: (error: unknown) => void;
    const request = new Promise<ReturnType<typeof response>>((resolve, reject) => {
      resolveRequest = resolve;
      rejectRequest = reject;
    });
    vi.mocked(axios[method]).mockReturnValueOnce(request);
    const controller = new AbortController();
    const reason = new Error('caller cancelled');
    const pending = inferFileTypeFromUrl({ url, signal: controller.signal, timeoutMs: 1000 });
    const rejected = expect(pending).rejects.toThrow(
      mode === 'cancel' ? reason.message : 'File probe timed out'
    );
    await vi.waitFor(() => expect(axios[method]).toHaveBeenCalled());
    if (mode === 'cancel') controller.abort(reason);
    else await vi.advanceTimersByTimeAsync(1000);
    await rejected;

    const lateResponse = response({ 'content-type': 'application/pdf' });
    if (result === 'resolve') resolveRequest(lateResponse);
    else rejectRequest({ isAxiosError: true, response: lateResponse });
    await request.catch(() => undefined);
    expect(lateResponse.data.destroyed).toBe(true);
    if (method === 'head') expect(axios.get).not.toHaveBeenCalled();
  });

  it.each([
    ['%PDF-1.7\n', 'application/pdf', '.pdf'],
    [Buffer.from('RIFF0000WAVEfmt 000000000000'), 'audio/wav', '.wav'],
    [Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex'), 'video/mp4', '.mp4']
  ])('用真实文件头识别 %s', async (body, mime, extension) => {
    vi.mocked(axios.get).mockResolvedValueOnce(response({}, body));
    expect(await inferFileTypeFromUrl({ url })).toMatchObject({ contentType: mime, extension });
  });

  it.each(['relative', 'file:///tmp/a', 'data:image/png;base64,ABC'])(
    '拒绝非 HTTP 链接 %s',
    async (input) => {
      await expect(inferFileTypeFromUrl({ url: input })).rejects.toThrow();
      expect(axios.head).not.toHaveBeenCalled();
    }
  );

  it.each([0, -1, Infinity, NaN])('拒绝无效预算 %s', async (timeoutMs) => {
    await expect(inferFileTypeFromUrl({ url, timeoutMs })).rejects.toThrow('timeout');
  });

  it('HEAD 有效后缀/302/未映射 MIME/0 字节与 416/短链脱敏/安全关流；截断容器与 CFB/文本标记', async () => {
    const oct = { 'content-type': 'application/octet-stream' };
    const headMock = vi.mocked(axios.head);
    const getMock = vi.mocked(axios.get);
    const infer = (u = url) => inferFileTypeFromUrl({ url: u });
    const cd = (f: string, mime = oct['content-type']) =>
      response({ 'content-type': mime, 'content-disposition': `attachment; filename="${f}"` });

    // 1. HEAD 有效具体后缀（CD/302 含 pdf/ofd/json/zip）→ 0 GET，安全销毁后迟到 error 不抛未捕获异常。
    const r302Pdf = {
      ...response(oct),
      config: { url: 'https://cdn.example.com/files/report.pdf' }
    };
    for (const [h, filename, ext] of [
      [cd('report.pdf'), 'report.pdf', '.pdf'],
      [r302Pdf, 'report.pdf', '.pdf'],
      [cd('invoice.ofd'), 'invoice.ofd', '.ofd'],
      [cd('config.json'), 'config.json', '.json'],
      [cd('archive.zip'), 'archive.zip', '.zip']
    ] as const) {
      headMock.mockReset().mockResolvedValueOnce(h);
      getMock.mockReset();
      const res = await infer();
      expect([res.filename, res.extension, getMock.mock.calls.length]).toEqual([filename, ext, 0]);
      expect(() => h.data.emit('error', new Error('late'))).not.toThrow();
    }
    // 2. 未映射非通用 MIME 保留有效 CD 后缀，而已知 MIME（image/png）仍覆写错误后缀。
    for (const [mime, f, filename, extension] of [
      ['application/ofd', 'invoice.ofd', 'invoice.ofd', '.ofd'],
      ['application/force-download', 'report.pdf', 'report.pdf', '.pdf'],
      ['image/png', 'fake.pdf', 'fake.png', '.png']
    ]) {
      headMock.mockResolvedValueOnce(cd(f, mime));
      expect(await infer()).toMatchObject({ filename, extension, contentType: mime });
    }
    // 3. 0 字节：HEAD Content-Length: 0 早退；HEAD 403 -> GET Range 416 (bytes */0) -> 无 Range GET 200。
    getMock.mockReset();
    headMock.mockResolvedValueOnce(response({ ...oct, 'content-length': '0' }));
    expect([await infer(), getMock.mock.calls.length]).toMatchObject([
      { extension: '', filename: 'download' },
      0
    ]);
    const err416 = {
      isAxiosError: true,
      response: response({ 'content-range': 'bytes */0' }, '', 416)
    };
    headMock.mockRejectedValueOnce(httpError(403));
    getMock.mockRejectedValueOnce(err416).mockResolvedValueOnce(cd('empty.csv'));
    expect([await infer(), err416.response.data.destroyed]).toEqual([
      { url, filename: 'empty.csv', extension: '.csv', contentType: 'text/csv' },
      true
    ]);
    // 4. HEAD 405 回退 GET，GET 头命中即安全关流早退（迟到 error 不抛未捕获异常）。
    headMock.mockRejectedValueOnce(httpError(405));
    const getByH = cd('report.pdf');
    getMock.mockResolvedValueOnce(getByH);
    expect([(await infer()).extension, getByH.data.readableDidRead, getByH.data.destroyed]).toEqual(
      ['.pdf', false, true]
    );
    expect(() => getByH.data.emit('error', new Error('late'))).not.toThrow();
    // 5. 签名短链（跨实例 v1 与本实例 v2）经魔数识别后落为 file.pdf，绝不泄露完整 HMAC Token。
    const savedPrefix = serviceEnv.FILE_DOWNLOAD_PUBLIC_URL_PREFIX;
    Object.assign(serviceEnv, { FILE_DOWNLOAD_PUBLIC_URL_PREFIX: 'https://files.example.com/d' });
    const pdfH = Buffer.from('%PDF-1.7\n');
    try {
      headMock.mockResolvedValue(response(oct));
      for (const u of [
        'https://other.example.com/d/itmq831ey0kc0xmklk1rik.hp436.0rpC9RtnHmPy_CVri9pBq8',
        'https://files.example.com/d/v2-R7mQG0Yh2kVxP9Za-200000-4k9LmN2pQrStUvWxYz12Ab'
      ]) {
        getMock.mockResolvedValueOnce(response(oct, pdfH));
        expect(await infer(u)).toMatchObject({ filename: 'file.pdf', extension: '.pdf' });
      }
    } finally {
      Object.assign(serviceEnv, { FILE_DOWNLOAD_PUBLIC_URL_PREFIX: savedPrefix });
    }
    // 6. 截断标准 XLSX/MS-XLSB 与完整小包 XLSB；CFB 保护、伪后缀、文本标记与 .bin 302 不早退。
    const zip = (es: [string, string | Buffer][]) =>
      createFastZipBuffer(es.map(([p, content]) => ({ path: p, content, compression: 'STORE' })));
    const pad = Buffer.alloc(12288, 0x61);
    const ctOf = (part: string, type: string) =>
      `<Types><Override PartName="${part}" ContentType="${type}"/></Types>`;
    const xCt = ctOf(
      '/xl/workbook.xml',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml'
    );
    const bCt = ctOf('/xl/workbook.bin', 'application/vnd.ms-excel.sheet.binary.macroEnabled.main');
    const rel: [string, string] = ['_rels/.rels', '<R/>'];
    const bin: [string, Buffer] = ['xl/workbook.bin', Buffer.from([1])];
    const stdXlsx = zip([
      ['[Content_Types].xml', xCt],
      rel,
      ['xl/workbook.xml', '<w/>'],
      ['p/b', pad]
    ]);
    const specXlsb = zip([['[Content_Types].xml', bCt], rel, ['p/b', pad], bin]);
    const smallXlsb = zip([['[Content_Types].xml', bCt], rel, bin]);
    const r206 = (cr: string, b: Buffer) => response({ ...oct, 'content-range': cr }, b, 206);
    getMock
      .mockResolvedValueOnce(r206(`bytes 0-8191/${stdXlsx.length}`, stdXlsx.subarray(0, 8192)))
      .mockResolvedValueOnce(r206('bytes 0-8191/*', specXlsb.subarray(0, 8192)))
      .mockResolvedValueOnce(
        r206(`bytes 0-${smallXlsb.length - 1}/${smallXlsb.length}`, smallXlsb)
      );
    const probe = () => probeHttpFileType({ url });
    expect([(await infer()).extension, await probe(), (await infer()).extension]).toMatchObject([
      '.xlsx',
      { extension: '', isLikelyText: false },
      '.xlsb'
    ]);
    const docCfb = (await createAnydocFixture('doc')).buffer;
    getMock
      .mockResolvedValueOnce(response(oct, docCfb))
      .mockResolvedValueOnce(response(oct, docCfb))
      .mockResolvedValueOnce(response(oct, pdfH));
    expect([
      await infer('https://e.com/r.doc'),
      (await infer()).extension,
      await infer('https://e.com/1.%20%E9%9C%80%E6%B1%82')
    ]).toMatchObject([
      { filename: 'r.doc', extension: '.doc' },
      '.cfb',
      { filename: '1. 需求.pdf', extension: '.pdf' }
    ]);
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('hello utf16', 'utf16le')]);
    const randBin = Buffer.from([0, 1, 2, 3, 255]);
    for (const [b, isLikelyText] of [
      [utf16, true],
      [Buffer.from('<?xml version="1.0"?><r/>'), true],
      [randBin, false]
    ] as const) {
      getMock.mockResolvedValueOnce(response(oct, b));
      expect(await probe()).toMatchObject({ extension: '', isLikelyText });
    }
    getMock.mockResolvedValueOnce(response(oct, utf16));
    expect('isLikelyText' in (await infer())).toBe(false);
    // 7. 无后缀 URL 302→/objects/b03d.bin + octet-stream 不早退，执行 1 次 ≤8 KiB Range GET 识别真实类型。
    const binRes = (b: Buffer | string = '') => ({
      ...response(oct, b),
      config: { url: 'https://cdn.example.com/objects/b03d.bin' }
    });
    const octCt = oct['content-type'];
    for (const [fail, b, fn, ext, ct, txt] of [
      [false, pdfH, 'b03d.pdf', '.pdf', 'application/pdf', false],
      [true, png, 'b03d.png', '.png', 'image/png', false],
      [false, Buffer.from('hello plain text\n'), 'b03d.bin', '.bin', octCt, true],
      [true, randBin, 'b03d.bin', '.bin', octCt, false]
    ] as const) {
      headMock.mockClear();
      getMock.mockClear().mockResolvedValueOnce(binRes(b));
      if (fail) headMock.mockRejectedValueOnce(httpError(405));
      else headMock.mockResolvedValueOnce(binRes());
      expect([await probe(), getMock.mock.calls.length]).toMatchObject([
        { filename: fn, extension: ext, contentType: ct, isLikelyText: txt },
        1
      ]);
    }
    // 9. HEAD 裸名仅在 GET 最终 URL 同址时沿用，异址重定向不串染文件名。
    for (const [getUrl, expectedFilename] of [
      ['https://cdn.example.com/a#frag', 'manual.pdf'],
      ['https://cdn.example.com/b', 'download.pdf']
    ] as const) {
      headMock.mockResolvedValueOnce({
        ...response({ ...oct, 'content-disposition': 'attachment; filename="manual"' }),
        config: { url: 'https://cdn.example.com/a' }
      });
      getMock.mockResolvedValueOnce({ ...response(oct, pdfH), config: { url: getUrl } });
      expect(await probe()).toMatchObject({ filename: expectedFilename, extension: '.pdf' });
    }
    // 8. 无 Content-Length 200 分块流首块收满 8192B 即 0ms 关流返回 .pdf，不因延迟第 2 块触发 3s 超时。
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pdf8k = Buffer.concat([pdfH, Buffer.alloc(8183, 0x20)]);
    let t: ReturnType<typeof setTimeout> | undefined;
    let pushed = false;
    const chunkedPdf = new Readable({
      read() {
        if (!pushed) return ((pushed = true), void this.push(pdf8k));
        if (!t) t = setTimeout(() => this.push(null), 4000);
      }
    });
    getMock.mockResolvedValueOnce({ headers: oct, status: 200, data: chunkedPdf });
    const chunkRes = await inferFileTypeFromUrl({ url, timeoutMs: 3000 });
    if (t) clearTimeout(t);
    expect([chunkRes.extension, chunkedPdf.destroyed]).toEqual(['.pdf', true]);
  });
});
