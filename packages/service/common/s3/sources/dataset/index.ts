import { S3PrivateBucket } from '../../buckets/private';
import { getLogger, LogCategories } from '../../../logger';
import streamConsumer from 'node:stream/consumers';
import {
  type CreateGetDatasetFileURLParams,
  CreateGetDatasetFileURLParamsSchema,
  type CreateUploadDatasetFileParams,
  CreateUploadDatasetFileParamsSchema,
  type GetDatasetFileContentParams,
  GetDatasetFileContentParamsSchema,
  type UploadParams,
  UploadParamsSchema
} from './type';
import { injectRepo } from '@fastgpt/dal/db/container';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { addHours } from 'date-fns';
import { readFileContentBySource } from '../../../file/read/utils';
import { ensureTextContentTypeCharset, isTextLikeFile, resolveMimeType } from '../../utils/mime';
import { resolveS3DownloadMimeFallbackExtension } from '../../accessLink/utils';
import {
  createUploadConstraints,
  datasetAllowedExtensions,
  datasetAudioAllowedExtensions,
  datasetVideoAllowedExtensions
} from '../../utils/uploadConstraints';
import { getFileS3Key } from '../../utils';
import { isAuthorizedDatasetFileS3Key } from './key';
import type { S3RawTextSource } from '../rawText';
import { getS3RawTextSource } from '../rawText';
import { getS3UploadContentDisposition, encodeS3Filename } from '../../filename';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { DATASET_MEDIA_INLINE_MAX_UPLOAD_FILE_SIZE_MB } from '@fastgpt/global/common/file/limit';
import { withStorageKeyFallback } from '../../utils/assert';
import { createS3FileSource } from '../../../file/read/source';

/** 代理或 Base64 内联模式下单个音视频文件的内存编码上限，避免超大视频引发 Worker OOM。 */
const MAX_INLINE_MEDIA_DATA_URL_BYTES = DATASET_MEDIA_INLINE_MAX_UPLOAD_FILE_SIZE_MB * 1024 * 1024;
const logger = getLogger(LogCategories.INFRA.S3);

export class S3DatasetSource extends S3PrivateBucket {
  private rawTextSource: S3RawTextSource;

  constructor() {
    super();
    this.rawTextSource = getS3RawTextSource();
  }

  // 下载链接
  async createGetDatasetFileURL(params: CreateGetDatasetFileURLParams) {
    const { key, datasetId, expiredHours, external } =
      CreateGetDatasetFileURLParamsSchema.parse(params);
    // 传入 datasetId 时强制绑定：key 内嵌的 datasetId 必须匹配已鉴权上下文，否则拒绝签发，
    // 避免调用方遗漏校验导致跨库文件被签名。未传时保持兼容，仅由上层负责授权。
    if (datasetId !== undefined && !isAuthorizedDatasetFileS3Key({ key, datasetId })) {
      throw new Error('Invalid dataset file key');
    }
    const fileMetadata = await this.getFileMetadata(key).catch((error) => {
      if (error === CommonErrEnum.fileNotFound) return undefined;
      throw error;
    });
    const responseContentType =
      fileMetadata && isTextLikeFile(fileMetadata)
        ? ensureTextContentTypeCharset({
            contentType: fileMetadata.contentType,
            filename: fileMetadata.filename
          })
        : undefined;

    if (external) {
      // 无后缀的对象（如老数据或无扩展名上传的图片）仍可借助 S3 对象 MIME 为短链补充真实扩展名。
      const fallbackExtension = resolveS3DownloadMimeFallbackExtension(fileMetadata?.contentType);

      return await this.createExternalUrl({
        key,
        expiredHours,
        responseContentType,
        filename: fileMetadata?.filename,
        ...(fallbackExtension ? { fallbackExtension } : {})
      });
    }
    return await this.createPreviewUrl({ key, expiredHours, responseContentType });
  }

  async createUploadDatasetFileURL(params: CreateUploadDatasetFileParams) {
    const {
      filename,
      datasetId,
      maxFileSize,
      size,
      fileCategory = 'document'
    } = CreateUploadDatasetFileParamsSchema.parse(params);
    const { fileKey } = getFileS3Key.dataset({ datasetId, filename });
    const allowedExtensions =
      fileCategory === 'audio'
        ? datasetAudioAllowedExtensions
        : fileCategory === 'video'
          ? datasetVideoAllowedExtensions
          : datasetAllowedExtensions;
    const uploadPolicy = createUploadConstraints({
      filename,
      source: 'local-file',
      ...(size !== undefined ? { size } : {}),
      uploadConstraints: {
        allowedExtensions
      }
    });

    return await this.createUploadAccessUrl(
      {
        rawKey: fileKey,
        filename,
        source: 'local-file',
        ...(size !== undefined ? { size } : {})
      },
      {
        expiredHours: 3,
        maxFileSize,
        uploadPolicy
      }
    );
  }

  async getDatasetBase64Image(key: string): Promise<string> {
    const [downloadResponse, fileMetadata] = await Promise.all([
      this.client.downloadObject({ key }),
      this.getFileMetadata(key)
    ]);

    const buffer = await streamConsumer.buffer(downloadResponse.body);
    const base64 = buffer.toString('base64');
    return `data:${fileMetadata?.contentType || 'image/jpeg'};base64,${base64}`;
  }

  /** 将私有桶中的音视频对象直接编码为 data URL，供代理模式或强制 Base64 场景调用多模态模型。 */
  async getDatasetMediaDataUrl(
    key: string,
    fallbackContentType: string
  ): Promise<{ dataUrl: string; base64: string; contentType: string; filename: string }> {
    const assertInlineMediaByteLimit = (bytes: number) => {
      if (bytes <= MAX_INLINE_MEDIA_DATA_URL_BYTES) return;
      throw new UserConfigError(
        `Media file (${Math.ceil(bytes / (1024 * 1024))}MB) exceeds inline base64 limit (${MAX_INLINE_MEDIA_DATA_URL_BYTES / (1024 * 1024)}MB); configure a public site.publicUrl and disable MULTIPLE_DATA_TO_BASE64 for large media files`
      );
    };

    const fileMetadata = await this.getFileMetadata(key);
    if (!fileMetadata) {
      throw CommonErrEnum.fileNotFound;
    }
    if (typeof fileMetadata.contentLength === 'number') {
      assertInlineMediaByteLimit(fileMetadata.contentLength);
    }

    const downloadResponse = await withStorageKeyFallback(key, (candidate) =>
      this.client.downloadObject({ key: candidate })
    );
    if (!downloadResponse) {
      throw CommonErrEnum.fileNotFound;
    }
    const buffer = await streamConsumer.buffer(downloadResponse.body);
    assertInlineMediaByteLimit(buffer.length);
    const contentType = fileMetadata.contentType || fallbackContentType;
    const base64 = buffer.toString('base64');
    return {
      dataUrl: `data:${contentType};base64,${base64}`,
      base64,
      contentType,
      filename: fileMetadata.filename || ''
    };
  }

  async getDatasetFileRawText(params: GetDatasetFileContentParams) {
    const {
      fileId,
      teamId,
      tmbId,
      customPdfParse,
      sangforFileParseConfig,
      getFormatText,
      usageId,
      datasetId
    } = GetDatasetFileContentParamsSchema.parse(params);

    if (!isAuthorizedDatasetFileS3Key({ key: fileId, datasetId })) {
      return Promise.reject('Invalid dataset file key');
    }

    const rawTextBuffer = await this.rawTextSource.getRawTextBuffer({
      customPdfParse,
      sangforFileParseConfig,
      sourceId: fileId
    });
    if (rawTextBuffer) {
      return {
        rawText: rawTextBuffer.text,
        filename: rawTextBuffer.filename,
        ...(rawTextBuffer.pageBoundaries ? { pageBoundaries: rawTextBuffer.pageBoundaries } : {})
      };
    }

    const source = await this.getDatasetFileSource({ fileId, datasetId });
    const filename = source.metadata.filename || '';
    const { fileParsedPrefix } = getFileS3Key.s3Key(fileId);
    const { rawText, pageBoundaries } = await readFileContentBySource({
      caller: 'dataset',
      teamId,
      tmbId,
      source,
      customPdfParse,
      sangforFileParseConfig,
      usageId,
      getFormatText,
      imageKeyOptions: {
        prefix: fileParsedPrefix
      }
    });

    await this.rawTextSource
      .addRawTextBuffer({
        sourceId: fileId,
        sourceName: filename,
        text: rawText,
        customPdfParse,
        sangforFileParseConfig,
        ...(pageBoundaries ? { pageBoundaries } : {})
      })
      .catch((error) => {
        // 缓存写入失败不影响本次解析结果（下次未命中再解析即可）
        logger.warn('Add dataset raw text buffer cache failed', { fileId, error });
      });

    return {
      rawText,
      filename,
      pageBoundaries
    };
  }

  /**
   * 为已鉴权的 Dataset 对象创建可信 S3 FileSource。HEAD 返回的 Content-Length 只用于解析资源准入，
   * 不重复执行上传阶段的业务大小校验。
   */
  async getDatasetFileSource({ fileId, datasetId }: { fileId: string; datasetId: string }) {
    if (!isAuthorizedDatasetFileS3Key({ key: fileId, datasetId })) {
      throw new Error('Invalid dataset file key');
    }

    const metadata = await this.getFileMetadata(fileId);
    const sizeBytes = metadata?.contentLength;
    if (
      !metadata ||
      typeof sizeBytes !== 'number' ||
      !Number.isSafeInteger(sizeBytes) ||
      sizeBytes < 0
    ) {
      throw new Error('Invalid S3 dataset file metadata');
    }

    return createS3FileSource({
      sizeBytes,
      metadata: {
        filename: metadata.filename,
        contentType: metadata.contentType,
        extension: metadata.extension
      },
      getStream: async (signal) => {
        const stream = await this.getFileStream(fileId, { abortSignal: signal });
        if (!stream) throw new Error('S3 dataset file stream is empty');
        return stream;
      }
    });
  }

  /**
   * 读取由同步/爬虫路径暂存到私有桶的预拉取原文（UTF-8）。
   * 强校验 key 归属目标 datasetId，防止跨库越权读取。
   */
  async getDatasetRawTextObject({
    key,
    datasetId
  }: {
    key: string;
    datasetId: string;
  }): Promise<string> {
    if (!isAuthorizedDatasetFileS3Key({ key, datasetId })) {
      throw new Error('Invalid dataset file key');
    }
    const stream = await this.getFileStream(key);
    if (!stream) {
      throw new Error('Dataset parse raw text object is empty');
    }
    return streamConsumer.text(stream);
  }

  // 根据文件 Buffer 上传文件
  async upload(params: UploadParams): Promise<string> {
    const { datasetId, filename, contentType, ...file } = UploadParamsSchema.parse(params);

    const { fileKey: key } = getFileS3Key.dataset({ datasetId, filename });

    await injectRepo(S3TtlRepoToken).create({
      minioKey: key,
      bucketName: this.bucketName,
      expiredTime: addHours(new Date(), 3)
    });

    await this.client.uploadObject({
      key,
      body: 'buffer' in file ? file.buffer : file.stream,
      contentType: contentType || resolveMimeType([filename]),
      contentDisposition: getS3UploadContentDisposition({
        filename,
        type: 'attachment'
      }),
      metadata: {
        uploadTime: new Date().toISOString(),
        originFilename: encodeS3Filename(filename)
      }
    });

    return key;
  }
}

export function getS3DatasetSource() {
  if (global.datasetBucket) {
    return global.datasetBucket;
  }
  global.datasetBucket = new S3DatasetSource();
  return global.datasetBucket;
}
