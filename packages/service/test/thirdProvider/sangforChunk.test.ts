import { Readable } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockPost } = vi.hoisted(() => ({
  mockPost: vi.fn()
}));

vi.mock('../../common/api/axios', () => ({ axiosWithoutSSRF: { post: mockPost } }));

import { chunkByIultmzh } from '@fastgpt/service/thirdProvider/sangfor/chunk';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';

const url = 'http://chunk-service.example/v1/chunk';
const chunkSize = 512;
const timeoutMs = 60 * 60 * 1000;

const ndjsonBody = (frames: unknown[]) =>
  frames.map((frame) => JSON.stringify(frame)).join('\n') + '\n';

const createStream = (pieces: (string | Buffer)[]) =>
  Readable.from(pieces.map((piece) => (Buffer.isBuffer(piece) ? piece : Buffer.from(piece))));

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
  beforeEach(() => {
    vi.clearAllMocks();
    mockStreamResponse(ndjsonBody(successFrames), 'application/x-ndjson');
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
      { q: 'chunk one', a: '', indexes: [], imageIdList },
      { q: 'chunk two', a: '', indexes: [], imageIdList }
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
    mockStreamResponse(
      ndjsonBody([
        { event: 'chunk', text: 'chunk one' },
        { event: 'error', request_id: 'chunk-err', status: 'failed', detail: 'Chunking failed' }
      ]),
      'application/x-ndjson'
    );
    await expect(chunkByIultmzh({ text: 'content', url, chunkSize, timeoutMs })).rejects.toBe(
      DatasetErrEnum.externalChunkFailed
    );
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
    mockPost.mockImplementation(
      (_url: string, _body: unknown, config: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          config.signal.addEventListener('abort', () => reject(new Error('canceled')));
        })
    );
    await expect(chunkByIultmzh({ text: 'content', url, chunkSize, timeoutMs: 20 })).rejects.toBe(
      DatasetErrEnum.externalChunkFailed
    );
  });

  it('reads and destroys the error response body before failing on 422', async () => {
    const errorBody = createStream([
      '{"detail":[{"loc":["body","markdown"],"msg":"Field required"}]}'
    ]);
    mockPost.mockRejectedValue({ response: { status: 422, data: errorBody } });

    await expect(chunkByIultmzh({ text: 'content', url, chunkSize, timeoutMs })).rejects.toBe(
      DatasetErrEnum.externalChunkFailed
    );
    expect(errorBody.destroyed).toBe(true);
  });
});
