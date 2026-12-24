import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';

const { mockPost, mockLogger } = vi.hoisted(() => ({
  mockPost: vi.fn(),
  mockLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

vi.mock('../../common/api/axios', () => ({ axiosWithoutSSRF: { post: mockPost } }));
// 只替换 getLogger；LogCategories 沿用真实模块，避免间接依赖在加载期读枚举时报错。
vi.mock('@fastgpt/service/common/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/common/logger')>();
  return { ...actual, getLogger: () => mockLogger };
});

import { chunkByIultmzh } from '@fastgpt/service/thirdProvider/sangfor/chunk';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';

const url = 'http://chunk-service.example/v1/chunk';
const chunkSize = 512;
const timeoutMs = 60 * 60 * 1000;

const ndjsonBody = (frames: unknown[]) =>
  frames.map((frame) => JSON.stringify(frame)).join('\n') + '\n';

const createStream = (pieces: (string | Buffer)[]) =>
  Readable.from(pieces.map((piece) => (Buffer.isBuffer(piece) ? piece : Buffer.from(piece))));

const axiosResponseError = (status: number) =>
  Object.assign(new Error(`Request failed with status code ${status}`), {
    isAxiosError: true,
    status,
    response: { status }
  });

const readRequestBody = async (body: unknown): Promise<unknown> => {
  const pieces: Buffer[] = [];
  for await (const piece of body as Readable) pieces.push(Buffer.from(piece));
  return JSON.parse(Buffer.concat(pieces).toString('utf8'));
};

const mockStreamResponse = (body: string | (string | Buffer)[], contentType?: string) => {
  const stream = createStream(Array.isArray(body) ? body : [body]);
  mockPost.mockResolvedValue({
    data: stream,
    headers: contentType ? { 'content-type': contentType } : {}
  });
  return stream;
};

const successFrames = [
  { event: 'chunk', index: 0, text: 'chunk one', start_line: 1, end_line: 2, type: 'text' },
  { event: 'chunk', index: 1, text: 'chunk two', start_line: 3, end_line: 4, type: 'text' },
  { event: 'done', request_id: 'chunk-1', status: 'success', count: 2 }
];

describe('chunkByIultmzh', () => {
  const originalResponseLimit = getTestInstanceConfig().resource.serviceAxiosMaxContentLength;

  beforeEach(() => {
    vi.clearAllMocks();
    mockPost.mockReset();
    mockStreamResponse(ndjsonBody(successFrames), 'application/x-ndjson');
  });

  afterEach(() => {
    vi.useRealTimers();
    getTestInstanceConfig().resource.serviceAxiosMaxContentLength = originalResponseLimit;
  });

  it('streams markdown as a JSON body and maps ndjson chunk events into dataset chunks', async () => {
    const imageIdList = ['img-1'];
    const result = await chunkByIultmzh({
      text: '## title\ncontent',
      imageIdList,
      url,
      chunkSize,
      timeoutMs
    });

    expect(result).toEqual([
      {
        q: 'chunk one',
        a: '',
        indexes: [],
        imageIdList,
        systemPageRange: { startLine: 1, endLine: 2 }
      },
      {
        q: 'chunk two',
        a: '',
        indexes: [],
        imageIdList,
        systemPageRange: { startLine: 3, endLine: 4 }
      }
    ]);

    const [reqUrl, reqBody, reqConfig] = mockPost.mock.calls[0];
    expect(reqUrl).toBe(url);
    expect(reqBody).toBeInstanceOf(Readable);
    expect(reqConfig).toEqual(
      expect.objectContaining({
        responseType: 'stream',
        timeout: timeoutMs,
        headers: expect.objectContaining({
          'Content-Type': 'application/json',
          Accept: 'application/x-ndjson, application/json'
        })
      })
    );
    expect(reqConfig.signal).toBeInstanceOf(AbortSignal);
    expect(reqConfig.headers.Authorization).toBeUndefined();

    const bodyPieces: Buffer[] = [];
    for await (const piece of reqBody as Readable) bodyPieces.push(Buffer.from(piece));
    expect(JSON.parse(Buffer.concat(bodyPieces).toString('utf8'))).toEqual({
      markdown: '## title\ncontent',
      chunk_sizes: { text: chunkSize }
    });
  });

  it('splits large markdown into multiple body slices without breaking surrogate pairs', async () => {
    const markdown = `${'a'.repeat(65535)}\u{1f600}b`;
    await chunkByIultmzh({ text: markdown, url, chunkSize, timeoutMs });

    const bodyPieces: Buffer[] = [];
    for await (const piece of mockPost.mock.calls[0][1] as Readable) {
      bodyPieces.push(Buffer.from(piece));
    }
    expect(bodyPieces.length).toBeGreaterThan(2);
    expect(JSON.parse(Buffer.concat(bodyPieces).toString('utf8'))).toEqual({
      markdown,
      chunk_sizes: { text: chunkSize }
    });
  });

  it('accepts ndjson content type with charset parameter', async () => {
    mockStreamResponse(ndjsonBody(successFrames), 'application/x-ndjson; charset=utf-8');
    const result = await chunkByIultmzh({ text: 'content', url, chunkSize, timeoutMs });
    expect(result.map((item) => item.q)).toEqual(['chunk one', 'chunk two']);
  });

  it('falls back to the legacy json response branch when content type is application/json', async () => {
    mockStreamResponse(
      JSON.stringify({ chunks: [{ text: 'chunk one' }, { text: 'chunk two' }], count: 2 }),
      'application/json'
    );
    const result = await chunkByIultmzh({ text: 'content', url, chunkSize, timeoutMs });
    expect(result).toEqual([
      { q: 'chunk one', a: '', indexes: [] },
      { q: 'chunk two', a: '', indexes: [] }
    ]);
  });

  it('空串/非法坐标不打断整批：旧 JSON 与 NDJSON 同一容错口径，只保留正文', async () => {
    mockStreamResponse(
      JSON.stringify({ chunks: [{ text: 'second', start_char: '', end_char: '' }], count: 1 }),
      'application/json'
    );
    const legacy = await chunkByIultmzh({ text: 'content', url, chunkSize, timeoutMs });
    expect(legacy.map((item) => item.q)).toEqual(['second']);
    expect(legacy[0].systemPageRange).toBeUndefined();

    mockStreamResponse(
      ndjsonBody([
        { event: 'chunk', text: 'second', start_char: '', end_char: '' },
        { event: 'done', count: 1 }
      ]),
      'application/x-ndjson'
    );
    const ndjson = await chunkByIultmzh({ text: 'content', url, chunkSize, timeoutMs });
    expect(ndjson.map((item) => item.q)).toEqual(['second']);
    expect(ndjson[0].systemPageRange).toBeUndefined();
  });

  it('reassembles ndjson frames split across byte chunks and multibyte characters', async () => {
    const bytes = Buffer.from(
      ndjsonBody([
        { event: 'chunk', text: '中文分片一' },
        { event: 'chunk', text: '分片二 😀' },
        { event: 'done', count: 2 }
      ]),
      'utf8'
    );
    const pieces: Buffer[] = [];
    for (let i = 0; i < bytes.length; i += 5) pieces.push(bytes.subarray(i, i + 5));
    mockStreamResponse(pieces, 'application/x-ndjson');

    const result = await chunkByIultmzh({ text: 'content', url, chunkSize, timeoutMs });
    expect(result.map((item) => item.q)).toEqual(['中文分片一', '分片二 😀']);
  });

  it('sniffs ndjson when content type is missing', async () => {
    mockStreamResponse(ndjsonBody(successFrames));
    const result = await chunkByIultmzh({ text: 'content', url, chunkSize, timeoutMs });
    expect(result.map((item) => item.q)).toEqual(['chunk one', 'chunk two']);
  });

  it('sniffs legacy json when content type is missing or unknown', async () => {
    mockStreamResponse(
      JSON.stringify({ chunks: [{ text: 'chunk one' }], count: 1 }, null, 2),
      'text/plain'
    );
    const pretty = await chunkByIultmzh({ text: 'content', url, chunkSize, timeoutMs });
    expect(pretty.map((item) => item.q)).toEqual(['chunk one']);

    mockStreamResponse(JSON.stringify({ chunks: [{ text: 'chunk two' }], count: 1 }));
    const minified = await chunkByIultmzh({ text: 'content', url, chunkSize, timeoutMs });
    expect(minified.map((item) => item.q)).toEqual(['chunk two']);
  });

  it('rejects with the invalid response code when unsniffable content is returned without a content type', async () => {
    mockStreamResponse('not json', 'text/plain');
    await expect(chunkByIultmzh({ text: 'content', url, chunkSize, timeoutMs })).rejects.toBe(
      DatasetErrEnum.externalChunkInvalidResponse
    );
  });

  it('rejects with the invalid response code when done count does not match received chunks', async () => {
    mockStreamResponse(
      ndjsonBody([
        { event: 'chunk', text: 'chunk one' },
        { event: 'done', count: 2 }
      ]),
      'application/x-ndjson'
    );
    await expect(chunkByIultmzh({ text: 'content', url, chunkSize, timeoutMs })).rejects.toBe(
      DatasetErrEnum.externalChunkInvalidResponse
    );
  });

  it('rejects with the invalid response code when the stream ends without a done event', async () => {
    mockStreamResponse(ndjsonBody([{ event: 'chunk', text: 'chunk one' }]), 'application/x-ndjson');
    await expect(chunkByIultmzh({ text: 'content', url, chunkSize, timeoutMs })).rejects.toBe(
      DatasetErrEnum.externalChunkInvalidResponse
    );
  });

  it('rejects with the invalid response code on unknown events and malformed lines', async () => {
    mockStreamResponse(ndjsonBody([{ event: 'heartbeat' }]), 'application/x-ndjson');
    await expect(chunkByIultmzh({ text: 'content', url, chunkSize, timeoutMs })).rejects.toBe(
      DatasetErrEnum.externalChunkInvalidResponse
    );

    mockStreamResponse('{broken\n', 'application/x-ndjson');
    await expect(chunkByIultmzh({ text: 'content', url, chunkSize, timeoutMs })).rejects.toBe(
      DatasetErrEnum.externalChunkInvalidResponse
    );
  });

  it('rejects with the failed code when the stream emits an error event', async () => {
    const marker = 'SENSITIVE-STREAM-DETAIL';
    mockStreamResponse(
      ndjsonBody([
        { event: 'chunk', text: 'chunk one' },
        { event: 'error', request_id: 'chunk-err', status: 'failed', detail: marker }
      ]),
      'application/x-ndjson'
    );
    await expect(chunkByIultmzh({ text: 'content', url, chunkSize, timeoutMs })).rejects.toBe(
      DatasetErrEnum.externalChunkFailed
    );
    const logged = JSON.stringify(mockLogger.error.mock.calls);
    expect(logged).not.toContain(marker);
    expect(logged).not.toContain('"detail"');
  });

  it('rejects with the invalid response code and destroys the stream on an empty chunk text', async () => {
    const stream = mockStreamResponse(
      ndjsonBody([
        { event: 'chunk', text: '   ' },
        { event: 'done', count: 1 }
      ]),
      'application/x-ndjson'
    );
    await expect(chunkByIultmzh({ text: 'content', url, chunkSize, timeoutMs })).rejects.toBe(
      DatasetErrEnum.externalChunkInvalidResponse
    );
    expect(stream.destroyed).toBe(true);
  });

  it('rejects with the invalid response code when the legacy response has an empty chunk item', async () => {
    mockStreamResponse(JSON.stringify({ chunks: [{ text: '' }] }), 'application/json');
    await expect(chunkByIultmzh({ text: 'content', url, chunkSize, timeoutMs })).rejects.toBe(
      DatasetErrEnum.externalChunkInvalidResponse
    );
  });

  it('rejects with the invalid response code when the legacy response has no chunks array', async () => {
    mockStreamResponse(JSON.stringify({ count: 3 }), 'application/json');
    await expect(chunkByIultmzh({ text: 'content', url, chunkSize, timeoutMs })).rejects.toBe(
      DatasetErrEnum.externalChunkInvalidResponse
    );
  });

  it('rejects with the invalid response code when the service returns no chunks', async () => {
    mockStreamResponse(JSON.stringify({ chunks: [], count: 0 }), 'application/json');
    await expect(chunkByIultmzh({ text: 'content', url, chunkSize, timeoutMs })).rejects.toBe(
      DatasetErrEnum.externalChunkInvalidResponse
    );

    mockStreamResponse(ndjsonBody([{ event: 'done', count: 0 }]), 'application/x-ndjson');
    await expect(chunkByIultmzh({ text: 'content', url, chunkSize, timeoutMs })).rejects.toBe(
      DatasetErrEnum.externalChunkInvalidResponse
    );
  });

  it('keeps both char and line units in metadata when the service returns them', async () => {
    mockStreamResponse(
      JSON.stringify({
        chunks: [
          { index: 0, text: 'chunk one', start_line: 1, end_line: 3, start_char: 0, end_char: 120 },
          { index: 1, text: 'chunk two', start_line: 4, end_line: 6 }
        ],
        count: 2
      }),
      'application/json'
    );

    const result = await chunkByIultmzh({ text: 'content', chunkSize, timeoutMs, url });
    expect(result[0].systemPageRange).toEqual({
      startChar: 0,
      endChar: 120,
      startLine: 1,
      endLine: 3
    });
    expect(result[1].systemPageRange).toEqual({ startLine: 4, endLine: 6 });
  });

  it('passes page_boundaries through and reads page_start/page_end into metadata', async () => {
    mockStreamResponse(
      JSON.stringify({
        chunks: [
          { index: 0, text: 'chunk one', start_line: 1, end_line: 3, page_start: 1, page_end: 2 }
        ],
        count: 1
      }),
      'application/json'
    );

    const result = await chunkByIultmzh({
      text: 'content',
      url,
      chunkSize,
      timeoutMs,
      pageBoundaries: [1, 4]
    });

    const [reqUrl, reqBody] = mockPost.mock.calls[0];
    expect(reqUrl).toBe(url);
    expect(await readRequestBody(reqBody)).toEqual({
      markdown: 'content',
      chunk_sizes: { text: chunkSize },
      page_boundaries: [1, 4]
    });
    expect(result[0].systemPageRange).toMatchObject({
      startLine: 1,
      endLine: 3,
      pageStart: 1,
      pageEnd: 2
    });
  });

  it('retries without page_boundaries when the service rejects the field with 422', async () => {
    mockPost.mockRejectedValueOnce(axiosResponseError(422)).mockResolvedValueOnce({
      data: JSON.stringify({
        chunks: [{ index: 0, text: 'chunk one', start_line: 1, end_line: 2 }],
        count: 1
      }),
      headers: { 'content-type': 'application/json' }
    });

    const result = await chunkByIultmzh({
      text: 'content',
      url,
      chunkSize,
      timeoutMs,
      pageBoundaries: [1, 3]
    });

    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(await readRequestBody(mockPost.mock.calls[0][1])).toMatchObject({
      page_boundaries: [1, 3]
    });
    expect(await readRequestBody(mockPost.mock.calls[1][1])).toEqual({
      markdown: 'content',
      chunk_sizes: { text: chunkSize }
    });
    // 降级重试用的是 trim 后文本，坐标基准与 page_boundaries 不同：位置字段需整体丢弃，
    // 不能拿旧 boundaries 反算页码。
    expect(result[0].systemPageRange).toBeUndefined();
  });

  it('does not retry when the failure is not a 422 validation error', async () => {
    mockPost.mockRejectedValueOnce(axiosResponseError(500));
    await expect(
      chunkByIultmzh({ text: 'content', url, chunkSize, timeoutMs, pageBoundaries: [1, 3] })
    ).rejects.toBe(DatasetErrEnum.externalChunkFailed);
    expect(mockPost).toHaveBeenCalledTimes(1);
  });

  it('rejects with externalChunkNotConfigured when no url is configured', async () => {
    await expect(chunkByIultmzh({ text: 'content', chunkSize, timeoutMs })).rejects.toBe(
      DatasetErrEnum.externalChunkNotConfigured
    );
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('checks the url before the blank-text short circuit', async () => {
    await expect(chunkByIultmzh({ text: '   ', chunkSize, timeoutMs })).rejects.toBe(
      DatasetErrEnum.externalChunkNotConfigured
    );
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('returns empty without calling the service for blank text', async () => {
    await expect(chunkByIultmzh({ text: '   ', url, chunkSize, timeoutMs })).resolves.toEqual([]);
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('adds Bearer authorization header only when a key is provided', async () => {
    await chunkByIultmzh({
      text: 'content',
      url,
      key: 'secret',
      chunkSize,
      timeoutMs
    });

    expect(mockPost.mock.calls[0][2].headers).toEqual(
      expect.objectContaining({ Authorization: 'Bearer secret' })
    );
  });

  it('wraps network failures with the external chunk failed error code', async () => {
    mockPost.mockRejectedValue({ message: 'ECONNREFUSED' });
    await expect(chunkByIultmzh({ text: 'content', url, chunkSize, timeoutMs })).rejects.toBe(
      DatasetErrEnum.externalChunkFailed
    );
  });

  it('aborts the request when the overall timeout elapses', async () => {
    vi.useFakeTimers();
    mockPost.mockImplementation(
      (_url: string, _body: unknown, config: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          config.signal.addEventListener('abort', () => reject(new Error('canceled')));
        })
    );
    const promise = chunkByIultmzh({ text: 'content', url, chunkSize, timeoutMs: 20 });
    const assertion = expect(promise).rejects.toBe(DatasetErrEnum.externalChunkFailed);
    await vi.advanceTimersByTimeAsync(20);
    await assertion;
  });

  it('destroys an unfinished response stream when the overall timeout elapses', async () => {
    vi.useFakeTimers();
    const responseStream = new Readable({ read() {} });
    mockPost.mockResolvedValue({
      data: responseStream,
      headers: { 'content-type': 'application/x-ndjson' }
    });

    const promise = chunkByIultmzh({ text: 'content', url, chunkSize, timeoutMs: 20 });
    const assertion = expect(promise).rejects.toBe(DatasetErrEnum.externalChunkFailed);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(20);
    await assertion;
    expect(responseStream.destroyed).toBe(true);
  });

  it('destroys a never-ending error stream immediately without logging its body', async () => {
    vi.useFakeTimers();
    const marker = 'SENSITIVE-422-BODY';
    const errorBody = new Readable({ read() {} });
    mockPost.mockRejectedValue({
      isAxiosError: true,
      response: { status: 422, data: errorBody }
    });

    await expect(chunkByIultmzh({ text: 'content', url, chunkSize, timeoutMs })).rejects.toBe(
      DatasetErrEnum.externalChunkFailed
    );
    expect(errorBody.destroyed).toBe(true);
    const logged = JSON.stringify(mockLogger.error.mock.calls);
    expect(logged).not.toContain(marker);
    expect(logged).not.toContain('"detail"');
  });

  it('keeps the legacy json quota for utf-8 and unicode-escaped responses', async () => {
    const chunkText = '中'.repeat(512);
    const chunks = Array.from({ length: 3000 }, () => ({ text: chunkText }));
    const utf8Body = JSON.stringify({ chunks, count: chunks.length });
    const escapedBody = utf8Body.replace(
      /[\u0080-\uffff]/g,
      (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`
    );
    // 转义后超过 NDJSON 的 8 MiB 下限，但仍在默认 20 MiB 配额内。
    expect(Buffer.byteLength(utf8Body)).toBeLessThan(8 * 1024 * 1024);
    expect(Buffer.byteLength(escapedBody)).toBeGreaterThan(8 * 1024 * 1024);
    expect(Buffer.byteLength(escapedBody)).toBeLessThan(
      getTestInstanceConfig().resource.serviceAxiosMaxContentLength * 1024 * 1024
    );

    mockStreamResponse(utf8Body, 'application/json');
    const utf8Result = await chunkByIultmzh({ text: 'content', url, chunkSize, timeoutMs });
    mockStreamResponse(escapedBody, 'application/json');
    const escapedResult = await chunkByIultmzh({ text: 'content', url, chunkSize, timeoutMs });

    expect(utf8Result).toHaveLength(3000);
    expect(escapedResult).toHaveLength(3000);
    expect(escapedResult[0].q).toBe(chunkText);
  });

  it('bounds legacy json by the configured service content limit including the sniff path', async () => {
    getTestInstanceConfig().resource.serviceAxiosMaxContentLength = 1;
    const oversizeBody = JSON.stringify({
      chunks: [{ text: 'a'.repeat(1024 * 1024) }],
      count: 1
    });
    expect(Buffer.byteLength(oversizeBody)).toBeGreaterThan(1024 * 1024);

    mockStreamResponse(oversizeBody, 'application/json');
    await expect(chunkByIultmzh({ text: 'content', url, chunkSize, timeoutMs })).rejects.toBe(
      DatasetErrEnum.externalChunkInvalidResponse
    );

    mockStreamResponse(oversizeBody);
    await expect(chunkByIultmzh({ text: 'content', url, chunkSize, timeoutMs })).rejects.toBe(
      DatasetErrEnum.externalChunkInvalidResponse
    );
  });

  it('keeps the ndjson stream quota independent of the configured legacy json limit', async () => {
    getTestInstanceConfig().resource.serviceAxiosMaxContentLength = 1;
    const frameText = 'b'.repeat(8 * 1024);
    const frameCount = 200;
    const frames: unknown[] = Array.from({ length: frameCount }, () => ({
      event: 'chunk',
      text: frameText
    }));
    frames.push({ event: 'done', count: frameCount });
    // 每行一个请求片：首行远小于旧 JSON 上限，嗅探判定为 NDJSON 后按流式配额继续读取。
    const pieces = ndjsonBody(frames)
      .split('\n')
      .filter(Boolean)
      .map((line) => Buffer.from(`${line}\n`, 'utf8'));
    const totalBytes = pieces.reduce((sum, piece) => sum + piece.length, 0);
    expect(totalBytes).toBeGreaterThan(1024 * 1024);
    mockStreamResponse(pieces);

    const result = await chunkByIultmzh({ text: 'content', url, chunkSize, timeoutMs });
    expect(result).toHaveLength(frameCount);
  });
});
