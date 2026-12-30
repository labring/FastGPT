import type { Readable } from 'node:stream';
import { getFileS3Key, scheduleS3Deletion } from '../../utils';
import { S3PrivateBucket } from '../../buckets/private';
import { createS3FileSource } from '../../../file/read/source';

export class S3TempFileSource extends S3PrivateBucket {
  /**
   * 将已通过业务上传限制的临时文件流写入 S3，并返回可信、延迟物化的 FileSource。
   * TTL 在对象上传前创建；调用方应在消费结束后主动 cleanup，进程中断时由 TTL 兜底。
   */
  async upload({
    teamId,
    stream,
    sizeBytes,
    filename,
    contentType,
    encoding
  }: {
    teamId: string;
    stream: Readable;
    sizeBytes: number;
    filename: string;
    contentType?: string;
    encoding?: string;
  }) {
    const { fileKey } = getFileS3Key.temp({ teamId, filename });

    await this.uploadFileByBody({
      key: fileKey,
      body: stream,
      filename,
      contentType,
      contentLength: sizeBytes
    });

    return {
      key: fileKey,
      source: createS3FileSource({
        sizeBytes,
        metadata: { filename, contentType, encoding },
        getStream: async (signal, range) => {
          const fileStream = await this.getFileStream(fileKey, {
            abortSignal: signal,
            ...(range ? { range } : {})
          });
          if (!fileStream) throw new Error('Temporary S3 file stream is empty');
          return fileStream;
        }
      })
    };
  }

  /** 通过 s3_ttls Outbox 预约立即删除并冲刷，不再在业务路径直接物理删 S3。 */
  async cleanup(key: string) {
    await scheduleS3Deletion({
      bucketName: 'private',
      key,
      delayMs: 0
    });
  }
}

let tempFileSource: S3TempFileSource | undefined;

export const getS3TempFileSource = () => {
  tempFileSource ??= new S3TempFileSource();
  return tempFileSource;
};
