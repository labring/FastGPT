import { S3PrivateBucket } from '../../buckets/private';
import { S3Sources } from '../../contracts/type';
import {
  type CheckChatFileKeys,
  type DelChatFileByPrefixParams,
  ChatFileUploadSchema,
  UploadChatFileSchema,
  type UploadFileParams
} from './type';
import { differenceInHours } from 'date-fns';
import type { DbSession } from '@fastgpt/dal/db/types';
import { getChatDeletePrefixes, type ChatFileSnapshot } from './deletion';
import { S3Buckets } from '../../config/constants';
import { S3_TTL_BATCH_KEYS_CHUNK_SIZE } from '@fastgpt/dal/db/repos/s3Ttl/repo.type';
import type { ChatDeletionBuffer } from './pages';
import { scheduleChatFilePages } from '../../lifecycle/dispatcher';
import { scheduleS3Deletion } from '../../utils';
import path from 'path';
import { createOpaqueS3FileKey, getS3ParsedPrefix, isOpaqueS3FileKey } from '../../opaqueKey';
import type { ChatS3SourceType } from './type';
import { createUploadConstraints } from '../../utils/uploadConstraints';
import { encodeS3ObjectKeySegment } from '../../keySanitizer';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { getLogger, LogCategories } from '../../../logger';
import { s3AccessLinkService } from '../../accessLink/accessLinkService';
import { resolveS3DownloadMimeFallbackExtension } from '../../accessLink/utils';

const logger = getLogger(LogCategories.INFRA.S3);
const getChatFileScope = ({
  sourceType,
  sourceId,
  chatId,
  uId
}: {
  sourceType: ChatS3SourceType;
  sourceId: string;
  chatId?: string;
  uId?: string;
}) =>
  [S3Sources.chat, sourceType, sourceId, uId, chatId].filter((segment): segment is string =>
    Boolean(segment)
  );

const getChatFilePrefix = (params: Parameters<typeof getChatFileScope>[0]) =>
  getChatFileScope(params).map(encodeS3ObjectKeySegment).join('/');

const getChatFileS3Key = ({
  sourceType,
  sourceId,
  chatId,
  uId,
  filename
}: {
  sourceType: ChatS3SourceType;
  sourceId: string;
  chatId: string;
  uId: string;
  filename?: string;
}) => {
  const { objectKey, parsedPrefix } = createOpaqueS3FileKey({
    prefix: getChatFileScope({ sourceType, sourceId, chatId, uId }),
    filename
  });
  return {
    fileKey: objectKey,
    fileParsedPrefix: parsedPrefix
  };
};

export class S3ChatSource extends S3PrivateBucket {
  constructor() {
    super();
  }

  static parseChatUrl(url: string | URL) {
    try {
      const parseUrl = new URL(url);
      const pathname = parseUrl.pathname;
      // 非 S3 key
      if (!pathname.startsWith(`/${S3Buckets.private}/${S3Sources.chat}/`)) {
        return {
          filename: '',
          extension: '',
          imageParsePrefix: ''
        };
      }

      const objectKey = pathname.slice(`/${S3Buckets.private}/`.length);
      const encodedFilename = path.basename(objectKey) || 'file';
      const filename = (() => {
        try {
          return decodeURIComponent(encodedFilename);
        } catch {
          return encodedFilename;
        }
      })();
      const extension = path.extname(filename);

      return {
        filename,
        extension: extension.replace('.', ''),
        imageParsePrefix: getS3ParsedPrefix(objectKey)
      };
    } catch {
      return {
        filename: '',
        extension: '',
        imageParsePrefix: ''
      };
    }
  }

  async createGetChatFileURL(params: {
    key: string;
    expiredHours?: number;
    external: boolean;
    filename?: string;
  }) {
    const { key, expiredHours = 1, external = false, filename } = params; // 默认一个小时
    const needsFilenameMetadata = isOpaqueS3FileKey(key) && !filename;
    // 复用 SDK 安全后缀规则判断是否已能从 filename 或 objectKey 推导后缀；
    // 推导为空（例如无后缀展示名 cover / png、纯数字后缀或无后缀历史 key）时读取 S3 元数据以补充真实后缀。
    const needsMimeExtensionFallback = !s3AccessLinkService.resolveDownloadExtension({
      filename,
      objectKey: key
    });
    const fileMetadata =
      external && (needsFilenameMetadata || needsMimeExtensionFallback)
        ? await this.getFileMetadata(key).catch((error) => {
            if (error !== CommonErrEnum.fileNotFound) {
              logger.warn('Failed to resolve chat file metadata from S3', {
                key,
                error
              });
            }
            return undefined;
          })
        : undefined;

    if (external) {
      const resolvedFilename = filename || fileMetadata?.filename;
      const fallbackExtension =
        resolveS3DownloadMimeFallbackExtension(fileMetadata?.contentType) ||
        (fileMetadata?.filename
          ? s3AccessLinkService.resolveDownloadExtension({
              filename: fileMetadata.filename,
              objectKey: key
            })
          : '');

      const externalUrl = await this.createExternalUrl({
        key,
        expiredHours,
        filename: resolvedFilename,
        ...(fallbackExtension ? { fallbackExtension } : {})
      });
      return {
        ...externalUrl,
        ...(resolvedFilename ? { filename: resolvedFilename } : {})
      };
    }
    return await this.createPreviewUrl({ key, expiredHours });
  }

  async createUploadChatFileURL(params: CheckChatFileKeys) {
    const {
      sourceType,
      sourceId,
      chatId,
      uId,
      filename,
      contentType,
      declaredExtension,
      declaredFilename,
      size,
      expiredTime,
      maxFileSize,
      allowedExtensions,
      extensionRules,
      allowAnyFileType
    } = ChatFileUploadSchema.parse(params);
    const { fileKey } = getChatFileS3Key({ sourceType, sourceId, chatId, uId, filename });
    const uploadPolicy = createUploadConstraints({
      filename,
      ...(contentType ? { contentType } : {}),
      ...(declaredExtension ? { declaredExtension } : {}),
      ...(declaredFilename ? { declaredFilename } : {}),
      ...(size !== undefined ? { size } : {}),
      uploadConstraints: {
        allowedExtensions,
        extensionRules,
        ...(allowAnyFileType ? { allowAnyFileType } : {})
      }
    });
    return await this.createUploadAccessUrl(
      {
        rawKey: fileKey,
        filename,
        ...(contentType ? { contentType } : {}),
        ...(declaredExtension ? { declaredExtension } : {}),
        ...(declaredFilename ? { declaredFilename } : {}),
        ...(size !== undefined ? { size } : {})
      },
      {
        expiredHours: expiredTime ? differenceInHours(expiredTime, new Date()) : 1,
        maxFileSize,
        uploadPolicy
      }
    );
  }

  /** 仅登记事务前已列出的确切 key。仍有临时 TTL 的上传由原生命周期负责，避免误删下一轮待发送的附件。 */
  async scheduleChatFilesDeletionByPrefixes({
    items,
    buffer,
    tx
  }: {
    items: readonly ChatFileSnapshot[];
    buffer: ChatDeletionBuffer;
    tx: DbSession;
  }): Promise<void> {
    async function* confirmedPages() {
      // 合并同一桶的小会话，避免逐会话查询 TTL 或写入零散任务。
      const groups = new Map<string, string[]>();
      for (const item of items) {
        for await (const { bucketName, keys } of item.pages) {
          const batch = groups.get(bucketName) ?? [];
          batch.push(...keys);
          groups.set(bucketName, batch);
          if (batch.length >= S3_TTL_BATCH_KEYS_CHUNK_SIZE) {
            yield { bucketName, keys: batch.splice(0, S3_TTL_BATCH_KEYS_CHUNK_SIZE) };
          }
        }
      }
      for (const [bucketName, keys] of groups) {
        if (keys.length) yield { bucketName, keys };
      }
    }
    await scheduleChatFilePages({ pages: confirmedPages(), buffer, tx });
  }

  /** 只有整源清理允许投递前缀任务，应用和 Skill 的 ID 不会复用。 */
  async scheduleChatFilesDeletionByPrefix({
    tx,
    ...scope
  }: Pick<DelChatFileByPrefixParams, 'sourceType' | 'sourceId'> & {
    tx: DbSession;
  }): Promise<void> {
    if ('chatId' in scope || 'uId' in scope)
      throw new Error('Chat deletion requires a file snapshot');
    const prefixes = getChatDeletePrefixes(scope);
    for (const bucketName of ['private', 'public'] as const) {
      await scheduleS3Deletion({ bucketName, prefixes, delayMs: 0, tx });
    }
  }

  async uploadChatFile(params: UploadFileParams) {
    const { sourceType, sourceId, chatId, uId, filename, body, contentType, expiredTime } =
      UploadChatFileSchema.parse(params);
    const { fileKey } = getChatFileS3Key({
      sourceType,
      sourceId,
      chatId,
      uId,
      filename
    });

    return this.uploadFileByBody({
      key: fileKey,
      filename,
      body,
      contentType,
      expiredTime
    });
  }

  getToolFilePrefix(params: {
    sourceType: ChatS3SourceType;
    sourceId: string;
    chatId: string;
    uId: string;
  }) {
    const { sourceType, sourceId, chatId, uId } = params;
    return getChatFilePrefix({ sourceType, sourceId, chatId, uId });
  }
}

export function getS3ChatSource() {
  if (global.chatBucket) {
    return global.chatBucket;
  }
  global.chatBucket = new S3ChatSource();
  return global.chatBucket;
}

export type S3ChatFilePreviewUrlGetter = ((key: string, filename?: string) => Promise<string>) & {
  getResolvedFilename?: (key: string) => string | undefined;
};

export const createChatFilePreviewUrlGetter = (options?: {
  expiredHours?: number;
}): S3ChatFilePreviewUrlGetter => {
  const s3ChatSource = getS3ChatSource();
  const resolvedFilenames = new Map<string, string>();

  const getter: S3ChatFilePreviewUrlGetter = async (key: string, filename?: string) => {
    const res = await s3ChatSource.createGetChatFileURL({
      key,
      external: true,
      ...(filename ? { filename } : {}),
      ...options
    });
    if ('filename' in res && typeof res.filename === 'string' && res.filename) {
      resolvedFilenames.set(key, res.filename);
    }
    return res.url;
  };
  getter.getResolvedFilename = (key: string) => resolvedFilenames.get(key);

  return getter;
};
