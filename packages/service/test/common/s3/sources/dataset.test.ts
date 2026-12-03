import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Readable } from 'node:stream';
import type { S3TtlRepository } from '@fastgpt/dal/db/repos/s3Ttl/repo.type';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';

const { s3TtlRepoOverrides } = vi.hoisted(
  (): {
    s3TtlRepoOverrides: Partial<Pick<S3TtlRepository, 'deleteByKey'>>;
  } => ({ s3TtlRepoOverrides: {} })
);

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'S3TtlRepository',
    overrides: s3TtlRepoOverrides
  });
});

vi.resetModules();

const { S3_MULTIPART_UPLOAD_THRESHOLD_BYTES } = await vi.importActual<
  typeof import('@fastgpt/service/common/s3/config/constants')
>('@fastgpt/service/common/s3/config/constants');

const { S3DatasetSource } = await vi.importActual<
  typeof import('@fastgpt/service/common/s3/sources/dataset')
>('@fastgpt/service/common/s3/sources/dataset');

const datasetId = '507f1f77bcf86cd799439011';

const createSourceWithUploadMocks = () => {
  const source = Object.create(S3DatasetSource.prototype) as InstanceType<typeof S3DatasetSource>;
  const createUploadAccessUrl = vi.fn().mockResolvedValue({ uploadMode: 'single' });

  Object.assign(source, { createUploadAccessUrl });

  return { source, createUploadAccessUrl };
};

afterEach(() => {
  resetDalRepoOverrides(s3TtlRepoOverrides);
});

describe('S3DatasetSource upload access parameters', () => {
  it('passes the file size and dataset policy to the shared upload selector', async () => {
    const { source, createUploadAccessUrl } = createSourceWithUploadMocks();

    await source.createUploadDatasetFileURL({
      filename: 'file.pdf',
      datasetId,
      size: S3_MULTIPART_UPLOAD_THRESHOLD_BYTES - 1,
      maxFileSize: 100
    });

    expect(createUploadAccessUrl).toHaveBeenCalledWith(
      expect.objectContaining({
        filename: 'file.pdf',
        size: S3_MULTIPART_UPLOAD_THRESHOLD_BYTES - 1,
        source: 'local-file'
      }),
      expect.objectContaining({
        expiredHours: 3,
        maxFileSize: 100,
        uploadPolicy: expect.objectContaining({
          defaultContentType: expect.any(String),
          allowedExtensions: expect.any(Array)
        })
      })
    );
  });

  it('keeps the automatic selector compatible with calls without a size hint', async () => {
    const { source, createUploadAccessUrl } = createSourceWithUploadMocks();

    await source.createUploadDatasetFileURL({
      filename: 'file.pdf',
      datasetId,
      maxFileSize: 100
    });

    expect(createUploadAccessUrl).toHaveBeenCalledWith(
      expect.objectContaining({
        rawKey: expect.stringMatching(/^dataset\/507f1f77bcf86cd799439011\//),
        filename: 'file.pdf',
        source: 'local-file'
      }),
      expect.objectContaining({
        expiredHours: 3,
        maxFileSize: 100,
        uploadPolicy: expect.objectContaining({
          defaultContentType: expect.any(String),
          allowedExtensions: expect.any(Array)
        })
      })
    );
  });
});

describe('S3DatasetSource FileSource lifecycle', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('createGetDatasetFileURL 绑定 datasetId 时拒绝外库 key，不调用底层签发', async () => {
    const source = Object.create(S3DatasetSource.prototype) as InstanceType<typeof S3DatasetSource>;
    const createExternalUrl = vi.fn().mockResolvedValue({ url: 'https://files.test/signed' });
    const getFileMetadata = vi.fn();
    Object.assign(source, { createExternalUrl, getFileMetadata });

    await expect(
      source.createGetDatasetFileURL({
        key: 'dataset/507f1f77bcf86cd799439099/foreign.png',
        datasetId,
        expiredHours: 1,
        external: true
      })
    ).rejects.toThrow('Invalid dataset file key');
    expect(createExternalUrl).not.toHaveBeenCalled();
    expect(getFileMetadata).not.toHaveBeenCalled();
  });

  it('createGetDatasetFileURL 绑定 datasetId 且 key 归属一致时正常签发', async () => {
    const source = Object.create(S3DatasetSource.prototype) as InstanceType<typeof S3DatasetSource>;
    const createExternalUrl = vi.fn().mockResolvedValue({ url: 'https://files.test/signed' });
    const getFileMetadata = vi.fn().mockResolvedValue({
      filename: 'own.png',
      contentType: 'image/png',
      contentLength: 10
    });
    Object.assign(source, { createExternalUrl, getFileMetadata });

    await source.createGetDatasetFileURL({
      key: `dataset/${datasetId}/own.png`,
      datasetId,
      expiredHours: 1,
      external: true
    });

    expect(createExternalUrl).toHaveBeenCalledWith(
      expect.objectContaining({ key: `dataset/${datasetId}/own.png` })
    );
  });

  it('createGetDatasetFileURL 为无后缀但有明确 MIME 的对象补充短链扩展名', async () => {
    const source = Object.create(S3DatasetSource.prototype) as InstanceType<typeof S3DatasetSource>;
    const createExternalUrl = vi.fn().mockResolvedValue({ url: 'https://files.test/signed' });
    const getFileMetadata = vi.fn().mockResolvedValue({
      filename: 'cover',
      contentType: 'image/png',
      contentLength: 10
    });
    Object.assign(source, { createExternalUrl, getFileMetadata });

    await source.createGetDatasetFileURL({
      key: `dataset/${datasetId}/opaque-image`,
      datasetId,
      expiredHours: 1,
      external: true
    });

    expect(createExternalUrl).toHaveBeenCalledWith(
      expect.objectContaining({
        key: `dataset/${datasetId}/opaque-image`,
        filename: 'cover',
        fallbackExtension: 'png'
      })
    );
  });

  it('HEAD 后返回可信 S3 source，直到物化时才打开对象流', async () => {
    const source = Object.create(S3DatasetSource.prototype) as InstanceType<typeof S3DatasetSource>;
    const key = `dataset/${datasetId}/file.pdf`;
    const getFileMetadata = vi.fn().mockResolvedValue({
      filename: 'file.pdf',
      extension: 'pdf',
      contentType: 'application/pdf',
      contentLength: 3
    });
    const getFileStream = vi.fn().mockResolvedValue(Readable.from([Buffer.from('pdf')]));
    Object.assign(source, { getFileMetadata, getFileStream });

    const fileSource = await source.getDatasetFileSource({ fileId: key, datasetId });
    expect(fileSource).toMatchObject({
      kind: 's3',
      sizeBytes: 3,
      metadata: {
        filename: 'file.pdf',
        extension: 'pdf',
        contentType: 'application/pdf'
      }
    });
    expect(getFileStream).not.toHaveBeenCalled();

    const controller = new AbortController();
    await expect(fileSource.materialize({ signal: controller.signal })).resolves.toMatchObject({
      buffer: Buffer.from('pdf')
    });
    expect(getFileStream).toHaveBeenCalledWith(key, { abortSignal: controller.signal });
  });

  it('拒绝缺失 Content-Length 的 S3 metadata', async () => {
    const source = Object.create(S3DatasetSource.prototype) as InstanceType<typeof S3DatasetSource>;
    Object.assign(source, {
      getFileMetadata: vi.fn().mockResolvedValue({ filename: 'file.pdf' })
    });

    await expect(
      source.getDatasetFileSource({
        fileId: `dataset/${datasetId}/file.pdf`,
        datasetId
      })
    ).rejects.toThrow('metadata');
  });

  it('失败对象先物理删除，确认成功后再移除保护 TTL', async () => {
    const source = Object.create(S3DatasetSource.prototype) as InstanceType<typeof S3DatasetSource>;
    const removeObject = vi.fn().mockResolvedValue(undefined);
    Object.assign(source, { removeObject });
    Object.defineProperty(source, 'bucketName', { value: 'private' });
    const deleteTtl = vi.fn<S3TtlRepository['deleteByKey']>().mockResolvedValue(1);
    s3TtlRepoOverrides.deleteByKey = deleteTtl;

    await source.cleanupPendingDatasetFile('dataset/id/file.csv');

    expect(removeObject).toHaveBeenCalledWith('dataset/id/file.csv');
    expect(deleteTtl).toHaveBeenCalledWith({
      minioKey: 'dataset/id/file.csv',
      bucketName: 'private'
    });
    expect(removeObject.mock.invocationCallOrder[0]).toBeLessThan(
      deleteTtl.mock.invocationCallOrder[0]
    );
  });

  it('物理删除失败时保留 TTL', async () => {
    const source = Object.create(S3DatasetSource.prototype) as InstanceType<typeof S3DatasetSource>;
    Object.assign(source, {
      removeObject: vi.fn().mockRejectedValue(new Error('delete failed'))
    });
    Object.defineProperty(source, 'bucketName', { value: 'private' });
    const deleteTtl = vi.fn<S3TtlRepository['deleteByKey']>().mockResolvedValue(1);
    s3TtlRepoOverrides.deleteByKey = deleteTtl;

    await expect(source.cleanupPendingDatasetFile('dataset/id/file.csv')).rejects.toThrow(
      'delete failed'
    );
    expect(deleteTtl).not.toHaveBeenCalled();
  });
});
