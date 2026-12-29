import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeleteObjectCommand, DeleteObjectsCommand, NotFound } from '@aws-sdk/client-s3';
import { MinioStorageAdapter } from '../../../src/adapters/minio.adapter';

const createAdapter = () =>
  new MinioStorageAdapter({
    vendor: 'minio',
    bucket: 'fastgpt-private',
    endpoint: 'http://localhost:9000',
    region: 'us-east-1',
    forcePathStyle: true,
    maxRetries: 1,
    credentials: {
      accessKeyId: 'access-key',
      secretAccessKey: 'secret-key'
    }
  });

describe('MinioStorageAdapter.constructor', () => {
  it('rejects a non-MinIO vendor', () => {
    expect(() =>
      Reflect.construct(MinioStorageAdapter, [
        {
          vendor: 'aws-s3',
          bucket: 'fastgpt-private',
          endpoint: 'http://localhost',
          region: 'us-east-1',
          credentials: {
            accessKeyId: 'access-key',
            secretAccessKey: 'secret-key'
          }
        }
      ])
    ).toThrow('Invalid storage vendor: expected "minio"');
  });

  it.each(['http://localhost', 'https://localhost'])(
    'accepts an endpoint without an explicit port: %s',
    (endpoint) => {
      expect(
        new MinioStorageAdapter({
          vendor: 'minio',
          bucket: 'fastgpt-private',
          endpoint,
          region: 'us-east-1',
          credentials: {
            accessKeyId: 'access-key',
            secretAccessKey: 'secret-key'
          }
        })
      ).toBeInstanceOf(MinioStorageAdapter);
    }
  );
});

describe('MinioStorageAdapter deletion', () => {
  it('deletes one object using the configured bucket', async () => {
    const adapter = createAdapter();
    const send = vi.fn().mockResolvedValue({});
    adapter['client'].send = send;

    await expect(adapter.deleteObject({ key: 'dataset/file.txt' })).resolves.toEqual({
      bucket: 'fastgpt-private',
      key: 'dataset/file.txt'
    });
    expect(send.mock.calls[0][0]).toBeInstanceOf(DeleteObjectCommand);
    expect(send.mock.calls[0][0].input).toEqual({
      Bucket: 'fastgpt-private',
      Key: 'dataset/file.txt'
    });
  });

  it('only accepts legacy keys through raw deletion and skips empty batches', async () => {
    const adapter = createAdapter();
    const send = vi.fn().mockResolvedValue({});
    adapter['client'].send = send;
    const keys = ['legacy/file\r\nname.svg'];
    await expect(adapter.deleteObjectsByMultiKeys({ keys: [] })).resolves.toEqual({
      bucket: 'fastgpt-private',
      keys: []
    });
    await expect(adapter.deleteObjectsByMultiKeys({ keys })).rejects.toMatchObject({
      name: 'InvalidStorageObjectKeyError'
    });
    expect(send).not.toHaveBeenCalled();
    await expect(adapter.deleteObjectsByRawKeys({ keys })).resolves.toMatchObject({ keys: [] });
    expect(send.mock.calls[0][0].input.Delete.Objects).toEqual([{ Key: keys[0] }]);
  });

  it('splits 1001 keys and reports errors from each batch', async () => {
    const adapter = createAdapter();
    const send = vi
      .fn()
      .mockResolvedValueOnce({ Errors: [{ Key: 'dataset/file-3.txt' }] })
      .mockResolvedValueOnce({ Errors: [{ Key: 'dataset/file-1000.txt' }] });
    adapter['client'].send = send;
    const keys = Array.from({ length: 1001 }, (_, index) => `dataset/file-${index}.txt`);

    await expect(adapter.deleteObjectsByMultiKeys({ keys })).resolves.toEqual({
      bucket: 'fastgpt-private',
      keys: ['dataset/file-3.txt', 'dataset/file-1000.txt']
    });
    expect(send.mock.calls.map(([command]) => command.input.Delete.Objects)).toEqual([
      keys.slice(0, 1000).map((Key) => ({ Key })),
      [{ Key: keys[1000] }]
    ]);
  });

  it.each([
    { Code: 'AccessDenied', Message: 'permission denied' },
    { Key: 'another-prefix/file.txt' }
  ])('retains the batch for an unidentified error %j', async (error) => {
    const adapter = createAdapter();
    const keys = ['dataset/first.txt', 'dataset/second.txt'];
    adapter['client'].send = vi.fn().mockResolvedValue({ Errors: [error] });
    await expect(adapter.deleteObjectsByMultiKeys({ keys })).resolves.toEqual({
      bucket: 'fastgpt-private',
      keys
    });
  });
});

describe('MinioStorageAdapter.deleteObjectsByPrefix', () => {
  let adapter: MinioStorageAdapter;
  let listObjects: ReturnType<
    typeof vi.fn<(command: unknown, options: { abortSignal: AbortSignal }) => Promise<unknown>>
  >;
  let removeObjects: ReturnType<typeof vi.fn<(...args: unknown[]) => Promise<unknown>>>;

  beforeEach(() => {
    adapter = createAdapter();
    listObjects = vi.fn();
    removeObjects = vi.fn().mockResolvedValue({});
    adapter['client'].send = vi.fn((command, options) =>
      command instanceof DeleteObjectsCommand
        ? removeObjects(
            command.input.Bucket,
            command.input.Delete?.Objects?.map(({ Key }) => Key)
          )
        : listObjects(command, options)
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(['', '   '])('rejects an empty prefix: %j', async (prefix) => {
    await expect(adapter.deleteObjectsByPrefix({ prefix })).rejects.toThrow('Prefix is required');

    expect(listObjects).not.toHaveBeenCalled();
    expect(removeObjects).not.toHaveBeenCalled();
  });

  it('lists 501 encoded objects in bounded pages and deletes each page sequentially', async () => {
    const firstPageKeys = Array.from(
      { length: 400 },
      (_, index) => `dataset/team%20%26%20one/file-${index}.txt`
    );
    const secondPageKeys = Array.from(
      { length: 101 },
      (_, index) => `dataset/team%20%26%20one/file-${index + 400}.txt`
    );
    let resolveFirstDelete: ((value: object) => void) | undefined;
    const firstDelete = new Promise<object>((resolve) => {
      resolveFirstDelete = resolve;
    });

    listObjects
      .mockResolvedValueOnce({
        Contents: firstPageKeys.map((Key) => ({ Key })),
        IsTruncated: true,
        NextContinuationToken: 'next-page'
      })
      .mockResolvedValueOnce({
        Contents: secondPageKeys.map((Key) => ({ Key })),
        IsTruncated: false
      });
    removeObjects.mockReturnValueOnce(firstDelete).mockResolvedValueOnce({});

    const resultPromise = adapter.deleteObjectsByPrefix({ prefix: 'dataset/team & one/' });
    await vi.waitFor(() => expect(removeObjects).toHaveBeenCalledTimes(1));

    expect(listObjects).toHaveBeenCalledTimes(1);
    expect(listObjects.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        input: {
          Bucket: 'fastgpt-private',
          Prefix: 'dataset/team & one/',
          ContinuationToken: undefined,
          EncodingType: 'url',
          MaxKeys: 400
        }
      })
    );
    expect(removeObjects).toHaveBeenNthCalledWith(
      1,
      'fastgpt-private',
      firstPageKeys.map((key) => decodeURIComponent(key))
    );

    resolveFirstDelete?.({});
    await expect(resultPromise).resolves.toEqual({ bucket: 'fastgpt-private', keys: [] });

    expect(listObjects).toHaveBeenCalledTimes(2);
    expect(listObjects.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({
        input: expect.objectContaining({
          ContinuationToken: 'next-page'
        })
      })
    );
    expect(removeObjects).toHaveBeenNthCalledWith(
      2,
      'fastgpt-private',
      secondPageKeys.map((key) => decodeURIComponent(key))
    );
  });

  it('collects per-object failures and continues deleting later pages', async () => {
    listObjects
      .mockResolvedValueOnce({
        Contents: [{ Key: 'parsed/first.txt' }, { Key: 'parsed/file+with+spaces.txt' }],
        IsTruncated: true,
        NextContinuationToken: 'next-page'
      })
      .mockResolvedValueOnce({
        Contents: [{ Key: 'parsed/last.txt' }, {}],
        IsTruncated: false
      });
    removeObjects
      .mockResolvedValueOnce({
        Errors: [{ Key: 'parsed/first.txt' }, { Key: 'parsed/file with spaces.txt' }]
      })
      .mockResolvedValueOnce({});

    await expect(adapter.deleteObjectsByPrefix({ prefix: 'parsed/' })).resolves.toEqual({
      bucket: 'fastgpt-private',
      keys: ['parsed/first.txt', 'parsed/file with spaces.txt']
    });
    expect(removeObjects).toHaveBeenNthCalledWith(2, 'fastgpt-private', ['parsed/last.txt']);
  });

  it('marks the whole page as failed when the delete request rejects', async () => {
    listObjects.mockResolvedValueOnce({
      Contents: [{ Key: 'failed/first.txt' }, { Key: 'failed/second.txt' }],
      IsTruncated: false
    });
    removeObjects.mockRejectedValueOnce(new Error('MinIO request timeout after 60000ms'));

    await expect(adapter.deleteObjectsByPrefix({ prefix: 'failed/' })).resolves.toEqual({
      bucket: 'fastgpt-private',
      keys: ['failed/first.txt', 'failed/second.txt']
    });
  });

  it('marks the whole page as failed when an error item has no key', async () => {
    listObjects.mockResolvedValueOnce({
      Contents: [{ Key: 'failed/first.txt' }, { Key: 'failed/second.txt' }],
      IsTruncated: false
    });
    removeObjects.mockResolvedValueOnce({
      Errors: [{ Code: 'AccessDenied', Message: 'permission denied' }]
    });

    await expect(adapter.deleteObjectsByPrefix({ prefix: 'failed/' })).resolves.toEqual({
      bucket: 'fastgpt-private',
      keys: ['failed/first.txt', 'failed/second.txt']
    });
  });

  it('skips deletion for an empty result page', async () => {
    listObjects.mockResolvedValueOnce({ Contents: [], IsTruncated: false });

    await expect(adapter.deleteObjectsByPrefix({ prefix: 'empty/' })).resolves.toEqual({
      bucket: 'fastgpt-private',
      keys: []
    });
    expect(removeObjects).not.toHaveBeenCalled();
  });

  it('rejects a truncated response without a continuation token', async () => {
    listObjects.mockResolvedValueOnce({ Contents: [], IsTruncated: true });

    await expect(adapter.deleteObjectsByPrefix({ prefix: 'parsed/' })).rejects.toThrow(
      'Invalid MinIO list response: missing continuation token'
    );
    expect(removeObjects).not.toHaveBeenCalled();
  });

  it('stops when a truncated page repeats the cursor', async () => {
    listObjects.mockResolvedValue({
      Contents: [],
      IsTruncated: true,
      NextContinuationToken: 'same'
    });
    await expect(adapter.deleteObjectsByPrefix({ prefix: 'parsed/' })).rejects.toThrow(
      'continuation token did not advance'
    );
    expect(listObjects).toHaveBeenCalledTimes(2);
  });

  it('aborts and rejects when listing exceeds the request timeout', async () => {
    vi.useFakeTimers();
    listObjects.mockReturnValue(new Promise(() => {}));

    const resultPromise = adapter.deleteObjectsByPrefix({ prefix: 'stuck-list/' });
    const assertion = expect(resultPromise).rejects.toThrow(
      'Delete by prefix list timeout after 60000ms: stuck-list/'
    );

    await vi.advanceTimersByTimeAsync(60000);
    await assertion;

    expect(listObjects.mock.calls[0]?.[1]?.abortSignal.aborted).toBe(true);
    expect(removeObjects).not.toHaveBeenCalled();
  });

  it('keeps the timeout error stable when abort immediately rejects the list request', async () => {
    vi.useFakeTimers();
    listObjects.mockImplementation((_command, { abortSignal }) => {
      return new Promise((_resolve, reject) => {
        abortSignal.addEventListener('abort', () => reject(abortSignal.reason), { once: true });
      });
    });

    const resultPromise = adapter.deleteObjectsByPrefix({ prefix: 'stuck-list/' });
    const assertion = expect(resultPromise).rejects.toThrow(
      'Delete by prefix list timeout after 60000ms: stuck-list/'
    );

    await vi.advanceTimersByTimeAsync(60000);
    await assertion;
    expect(removeObjects).not.toHaveBeenCalled();
  });
});

describe('MinioStorageAdapter.ensureBucket', () => {
  it('returns the inherited result when the bucket exists', async () => {
    const adapter = createAdapter();
    const send = vi.fn().mockResolvedValue(undefined);
    adapter['client'].send = send;

    await expect(adapter.ensureBucket()).resolves.toEqual({
      exists: true,
      created: false,
      bucket: 'fastgpt-private'
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('creates the bucket when the head request returns NotFound', async () => {
    const adapter = createAdapter();
    const send = vi
      .fn()
      .mockRejectedValueOnce(new NotFound({ $metadata: {}, message: 'not found' }))
      .mockResolvedValueOnce(undefined);
    adapter['client'].send = send;

    await expect(adapter.ensureBucket()).resolves.toEqual({
      exists: false,
      created: true,
      bucket: 'fastgpt-private'
    });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({
        input: { Bucket: 'fastgpt-private' }
      })
    );
  });

  it('preserves errors other than NotFound', async () => {
    const adapter = createAdapter();
    const error = new Error('permission denied');
    adapter['client'].send = vi.fn().mockRejectedValue(error);

    await expect(adapter.ensureBucket()).rejects.toBe(error);
  });
});

describe('MinioStorageAdapter.ensurePublicBucketPolicy', () => {
  it('applies a public object-read policy', async () => {
    const adapter = createAdapter();
    const send = vi.fn().mockResolvedValue(undefined);
    adapter['client'].send = send;

    await adapter.ensurePublicBucketPolicy();

    const command = send.mock.calls[0]?.[0];
    expect(command).toEqual(
      expect.objectContaining({
        input: expect.objectContaining({
          Bucket: 'fastgpt-private'
        })
      })
    );
    expect(JSON.parse(command.input.Policy)).toEqual(
      expect.objectContaining({
        Statement: [
          expect.objectContaining({
            Action: ['s3:GetObject'],
            Resource: ['arn:aws:s3:::fastgpt-private/*']
          })
        ]
      })
    );
  });
});

describe('MinioStorageAdapter.removeBucketLifecycle', () => {
  it('removes the lifecycle with the AWS client', async () => {
    const adapter = createAdapter();
    const send = vi.fn().mockResolvedValue(undefined);
    adapter['client'].send = send;

    await adapter.removeBucketLifecycle();

    expect(send.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        input: { Bucket: 'fastgpt-private' }
      })
    );
  });
});

describe('MinioStorageAdapter.downloadObject', () => {
  it('inherits byte range downloads and rejects invalid ranges before dispatch', async () => {
    const adapter = createAdapter();
    const body = Readable.from([Buffer.from('minio-slice')]);
    const send = vi.fn().mockResolvedValue({ Body: body });
    adapter['client'].send = send;

    const result = await adapter.downloadObject({
      key: 'dataset/team/file.zip',
      range: { start: 0, end: 10 }
    });

    expect(result.body).toBe(body);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        input: {
          Bucket: 'fastgpt-private',
          Key: 'dataset/team/file.zip',
          Range: 'bytes=0-10'
        }
      }),
      { abortSignal: undefined }
    );

    send.mockClear();
    await expect(
      adapter.downloadObject({
        key: 'dataset/team/file.zip',
        range: { start: -1, end: 5 }
      })
    ).rejects.toThrow('Download range start must be a non-negative safe integer');
    expect(send).not.toHaveBeenCalled();
  });
});
