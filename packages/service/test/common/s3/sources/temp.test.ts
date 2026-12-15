import { Readable } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { S3TtlRepository } from '@fastgpt/dal/db/repos/s3Ttl/repo.type';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';

const { s3TtlRepoOverrides } = vi.hoisted(
  (): {
    s3TtlRepoOverrides: Partial<
      Pick<S3TtlRepository, 'expireNowUpsert' | 'claimForDeletion' | 'deleteById'>
    >;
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

const { S3TempFileSource } = await vi.importActual<
  typeof import('@fastgpt/service/common/s3/sources/temp')
>('@fastgpt/service/common/s3/sources/temp');
const { s3FileDeleteMQService } = await import('@fastgpt/dal/redis/bullmq');

describe('S3TempFileSource', () => {
  beforeEach(() => {
    resetDalRepoOverrides(s3TtlRepoOverrides);
    vi.restoreAllMocks();
  });

  it('上传完成后返回可信 S3 source，并延迟到物化时才打开下载流', async () => {
    const bucket = Object.create(S3TempFileSource.prototype) as InstanceType<
      typeof S3TempFileSource
    >;
    const uploadFileByBody = vi.fn().mockResolvedValue({});
    const getFileStream = vi.fn().mockResolvedValue(Readable.from([Buffer.from('a,b\n1,2')]));
    Object.assign(bucket, { uploadFileByBody, getFileStream });

    const input = Readable.from([Buffer.from('a,b\n1,2')]);
    const result = await bucket.upload({
      teamId: 'team-1',
      stream: input,
      sizeBytes: 7,
      filename: 'evaluation.csv',
      contentType: 'text/csv',
      encoding: '7bit'
    });

    expect(result.key).toMatch(/^temp\/team-1\//);
    expect(uploadFileByBody).toHaveBeenCalledWith(
      expect.objectContaining({
        key: result.key,
        body: input,
        filename: 'evaluation.csv',
        contentType: 'text/csv',
        contentLength: 7
      })
    );
    expect(result.source).toMatchObject({
      kind: 's3',
      sizeBytes: 7,
      metadata: {
        filename: 'evaluation.csv',
        contentType: 'text/csv',
        encoding: '7bit'
      }
    });
    expect(getFileStream).not.toHaveBeenCalled();

    const controller = new AbortController();
    await expect(result.source.materialize({ signal: controller.signal })).resolves.toMatchObject({
      buffer: Buffer.from('a,b\n1,2')
    });
    expect(getFileStream).toHaveBeenCalledWith(result.key, {
      abortSignal: controller.signal
    });
  });

  it('cleanup 通过 0s TTL Outbox 即时冲刷删除队列，不直接调用 S3 removeObject', async () => {
    const bucket = Object.create(S3TempFileSource.prototype) as InstanceType<
      typeof S3TempFileSource
    >;
    const removeObject = vi.fn().mockResolvedValue(undefined);
    Object.assign(bucket, { removeObject });
    Object.defineProperty(bucket, 'bucketName', { value: 'fastgpt-private' });

    const createdDoc = {
      _id: 'ttl-temp-1',
      minioKey: 'temp/team-1/file.csv',
      bucketName: 'fastgpt-private',
      expiredTime: new Date()
    };
    const expireNowUpsert = vi
      .fn<S3TtlRepository['expireNowUpsert']>()
      .mockResolvedValue(createdDoc);
    const claimForDeletion = vi.fn<S3TtlRepository['claimForDeletion']>().mockResolvedValue(true);
    const deleteById = vi.fn<S3TtlRepository['deleteById']>().mockResolvedValue(1);
    const addJobSpy = vi.spyOn(s3FileDeleteMQService, 'addJob').mockResolvedValue(undefined);
    s3TtlRepoOverrides.expireNowUpsert = expireNowUpsert;
    s3TtlRepoOverrides.claimForDeletion = claimForDeletion;
    s3TtlRepoOverrides.deleteById = deleteById;

    await bucket.cleanup('temp/team-1/file.csv');

    expect(removeObject).not.toHaveBeenCalled();
    expect(expireNowUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        minioKey: 'temp/team-1/file.csv',
        bucketName: 'fastgpt-private'
      })
    );
    expect(claimForDeletion).toHaveBeenCalledWith({ id: 'ttl-temp-1' });
    expect(addJobSpy).toHaveBeenCalledWith({
      bucketName: 'fastgpt-private',
      key: 'temp/team-1/file.csv',
      ttlId: 'ttl-temp-1'
    });
    expect(deleteById).not.toHaveBeenCalled();
  });

  it('队列入队失败时保留 0s Outbox 记录供 Cron 兜底，不向上抛错', async () => {
    const bucket = Object.create(S3TempFileSource.prototype) as InstanceType<
      typeof S3TempFileSource
    >;
    Object.defineProperty(bucket, 'bucketName', { value: 'fastgpt-private' });

    const createdDoc = {
      _id: 'ttl-temp-2',
      minioKey: 'temp/team-1/file.csv',
      bucketName: 'fastgpt-private',
      expiredTime: new Date()
    };
    s3TtlRepoOverrides.expireNowUpsert = vi
      .fn<S3TtlRepository['expireNowUpsert']>()
      .mockResolvedValue(createdDoc);
    s3TtlRepoOverrides.claimForDeletion = vi
      .fn<S3TtlRepository['claimForDeletion']>()
      .mockResolvedValue(true);
    const deleteById = vi.fn<S3TtlRepository['deleteById']>().mockResolvedValue(1);
    s3TtlRepoOverrides.deleteById = deleteById;
    vi.spyOn(s3FileDeleteMQService, 'addJob').mockRejectedValueOnce(new Error('queue offline'));

    await expect(bucket.cleanup('temp/team-1/file.csv')).resolves.toBeUndefined();
    expect(deleteById).not.toHaveBeenCalled();
  });
});
