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

describe('chunkByIultmzh', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPost.mockResolvedValue({
      data: {
        chunks: [
          { index: 0, text: 'chunk one' },
          { index: 1, text: 'chunk two' }
        ],
        count: 2
      }
    });
  });

  it('posts markdown and maps returned chunk texts into dataset chunks', async () => {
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
    expect(mockPost).toHaveBeenCalledWith(
      url,
      { markdown: '## title\ncontent', chunk_sizes: { text: chunkSize } },
      expect.objectContaining({ headers: undefined, timeout: timeoutMs })
    );
  });

  it('keeps both char and line units in metadata when the service returns them', async () => {
    mockPost.mockResolvedValue({
      data: {
        chunks: [
          { index: 0, text: 'chunk one', start_line: 1, end_line: 3, start_char: 0, end_char: 120 },
          { index: 1, text: 'chunk two', start_line: 4, end_line: 6 }
        ],
        count: 2
      }
    });

    const result = await chunkByIultmzh({ text: 'content', chunkSize, timeoutMs, url });
    expect(result[0].metadata).toEqual({
      pageRange: { startChar: 0, endChar: 120, startLine: 1, endLine: 3 }
    });
    expect(result[1].metadata).toEqual({ pageRange: { startLine: 4, endLine: 6 } });
  });

  it('passes page_boundaries through and reads page_start/page_end into metadata', async () => {
    mockPost.mockResolvedValue({
      data: {
        chunks: [
          { index: 0, text: 'chunk one', start_line: 1, end_line: 3, page_start: 1, page_end: 2 }
        ],
        count: 1
      }
    });

    const result = await chunkByIultmzh({
      text: 'content',
      url,
      chunkSize,
      timeoutMs,
      pageBoundaries: [1, 4]
    });

    expect(mockPost).toHaveBeenCalledWith(
      url,
      { markdown: 'content', chunk_sizes: { text: chunkSize }, page_boundaries: [1, 4] },
      expect.anything()
    );
    expect(result[0].metadata).toMatchObject({
      pageRange: { startLine: 1, endLine: 3, pageStart: 1, pageEnd: 2 }
    });
  });

  it('retries without page_boundaries when the service rejects the field with 422', async () => {
    mockPost.mockRejectedValueOnce({ response: { status: 422 } }).mockResolvedValueOnce({
      data: { chunks: [{ index: 0, text: 'chunk one', start_line: 1, end_line: 2 }], count: 1 }
    });

    const result = await chunkByIultmzh({
      text: 'content',
      url,
      chunkSize,
      timeoutMs,
      pageBoundaries: [1, 3]
    });

    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(mockPost.mock.calls[0][1]).toMatchObject({ page_boundaries: [1, 3] });
    expect(mockPost.mock.calls[1][1]).toEqual({
      markdown: 'content',
      chunk_sizes: { text: chunkSize }
    });
    expect(result[0].metadata).toEqual({ pageRange: { startLine: 1, endLine: 2 } });
  });

  it('does not retry when the failure is not a 422 validation error', async () => {
    mockPost.mockRejectedValueOnce({ response: { status: 500 } });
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

    expect(mockPost).toHaveBeenCalledWith(
      url,
      expect.anything(),
      expect.objectContaining({ headers: { Authorization: 'Bearer secret' } })
    );
  });

  it('rejects with the error code when a chunk item is not a non-empty text', async () => {
    mockPost.mockResolvedValue({ data: { chunks: [{ text: '' }] } });
    await expect(chunkByIultmzh({ text: 'content', url, chunkSize, timeoutMs })).rejects.toBe(
      DatasetErrEnum.externalChunkInvalidResponse
    );
  });

  it('rejects with the error code when the response has no chunks array', async () => {
    mockPost.mockResolvedValue({ data: { count: 3 } });
    await expect(chunkByIultmzh({ text: 'content', url, chunkSize, timeoutMs })).rejects.toBe(
      DatasetErrEnum.externalChunkInvalidResponse
    );
  });

  it('rejects with the error code when the service returns no chunks', async () => {
    mockPost.mockResolvedValue({ data: { chunks: [], count: 0 } });
    await expect(chunkByIultmzh({ text: 'content', url, chunkSize, timeoutMs })).rejects.toBe(
      DatasetErrEnum.externalChunkInvalidResponse
    );
  });

  it('wraps network/timeout failures with the external chunk failed error code', async () => {
    mockPost.mockRejectedValue({ message: 'ECONNREFUSED' });
    await expect(chunkByIultmzh({ text: 'content', url, chunkSize, timeoutMs })).rejects.toBe(
      DatasetErrEnum.externalChunkFailed
    );
  });
});
