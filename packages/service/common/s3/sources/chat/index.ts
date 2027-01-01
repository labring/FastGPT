import { collectStorageObjectKeyViolations } from '@fastgpt-sdk/storage';
import { S3PrivateBucket } from '../../buckets/private';
import { S3Sources } from '../../contracts/type';
import {
  type CheckChatFileKeys,
  type DelChatFileByPrefixParams,
  ChatFileUploadSchema,
  DelChatFileByPrefixSchema,
  UploadChatFileSchema,
  type UploadFileParams
} from './type';
import { differenceInHours } from 'date-fns';
import type { DbSession } from '@fastgpt/dal/db/types';
import { S3TtlPrefixKeySchema } from '@fastgpt/dal/db/repos/s3Ttl/repo.type';
import { S3Buckets } from '../../config/constants';
import { scheduleS3Deletion } from '../../utils';
import path from 'path';
import { createOpaqueS3FileKey, getS3ParsedPrefix } from '../../opaqueKey';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { createUploadConstraints } from '../../utils/uploadConstraints';
import { encodeS3ObjectKeySegment } from '../../keySanitizer';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { createChatFileExpiredError } from '@fastgpt/global/core/chat/error';
import { getLogger, LogCategories } from '../../../logger';
import { s3AccessLinkService } from '../../accessLink/accessLinkService';
import { resolveS3DownloadMimeFallbackExtension } from '../../accessLink/utils';
import { batchRunSettled } from '@fastgpt/global/common/system/utils';
import { isFileNotFoundError } from '../../utils/assert';
import { getChatPreviewUrlCacheKey } from './key';

const logger = getLogger(LogCategories.INFRA.S3);

type ExternalChatFileMetadata = Awaited<ReturnType<S3PrivateBucket['getFileMetadata']>>;

/**
 * 核验聊天对象存在性并读取元数据：
 * 对象明确缺失时立即抛出 `chatFileExpired`，阻止写入失效下载别名；
 * 非 404 的瞬态存储异常仅记告警并降级返回 `undefined`，避免误判为文件已过期。
 */
const resolveExternalChatFileMetadata = (
  source: Pick<S3PrivateBucket, 'getFileMetadata'>,
  key: string
): Promise<ExternalChatFileMetadata> =>
  source.getFileMetadata(key).catch((error) => {
    if (error === CommonErrEnum.fileNotFound || isFileNotFoundError(error)) {
      throw createChatFileExpiredError(error);
    }
    logger.warn('Failed to resolve chat file metadata from S3', {
      key,
      error
    });
    return undefined;
  });

type ExternalChatFileSignInput = {
  key: string;
  expiredHours: number;
  filename?: string;
  fileMetadata: ExternalChatFileMetadata;
};

/** 构造聊天外链签发参数并计算元数据回退文件名与 MIME 安全后缀（单条与批量共用同一规则）。 */
const buildExternalChatFileSignParams = ({
  key,
  expiredHours,
  filename,
  fileMetadata
}: ExternalChatFileSignInput) => {
  const resolvedFilename = filename || fileMetadata?.filename;
  // 复用 SDK 安全后缀规则判断是否已能从 filename 或 objectKey 推导后缀；
  // 推导为空（例如无后缀展示名 cover / png、纯数字后缀或无后缀历史 key）时消费 S3 元数据补充真实后缀。
  const needsMimeExtensionFallback = !s3AccessLinkService.resolveDownloadExtension({
    filename,
    objectKey: key
  });
  const fallbackExtension = needsMimeExtensionFallback
    ? resolveS3DownloadMimeFallbackExtension(fileMetadata?.contentType) ||
      (fileMetadata?.filename
        ? s3AccessLinkService.resolveDownloadExtension({
            filename: fileMetadata.filename,
            objectKey: key
          })
        : '')
    : '';

  return {
    resolvedFilename,
    params: {
      key,
      expiredHours,
      filename: resolvedFilename,
      ...(fallbackExtension ? { fallbackExtension } : {})
    }
  };
};

/**
 * 按已核验的对象元数据签发聊天外链：
 * 存在性检查已在上游独立完成；此处仅在入参未提供文件名或无法推导安全后缀时消费元数据补全。
 */
const signExternalChatFileURL = async (
  source: Pick<S3PrivateBucket, 'createExternalUrl'>,
  input: ExternalChatFileSignInput
) => {
  const { resolvedFilename, params } = buildExternalChatFileSignParams(input);
  const externalUrl = await source.createExternalUrl(params);
  return {
    ...externalUrl,
    ...(resolvedFilename ? { filename: resolvedFilename } : {})
  };
};

/** 按已核验的对象元数据批量签发聊天外链，与单条入口保持完全一致的文件名与后缀推导规则。 */
const signExternalChatFileURLs = async (
  source: Pick<S3PrivateBucket, 'createExternalUrls'>,
  items: readonly ExternalChatFileSignInput[]
) => {
  if (items.length === 0) return [];

  const prepared = items.map(buildExternalChatFileSignParams);
  const externalUrls = await source.createExternalUrls(prepared.map((item) => item.params));

  return prepared.map(({ resolvedFilename }, index) => ({
    ...externalUrls[index]!,
    ...(resolvedFilename ? { filename: resolvedFilename } : {})
  }));
};
const getChatFileScope = ({
  sourceType,
  sourceId,
  chatId,
  uId
}: {
  sourceType: ChatSourceTypeEnum;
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
  sourceType: ChatSourceTypeEnum;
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
    if (!external) {
      return await this.createPreviewUrl({ key, expiredHours });
    }

    const fileMetadata = await resolveExternalChatFileMetadata(this, key);
    return signExternalChatFileURL(this, {
      key,
      expiredHours,
      filename,
      fileMetadata
    });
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

  /**
   * 构造指定 Chat 作用域待清理的全部 S3 前缀（规范末尾 `/` 并去重，同时兼容历史未编码与旧 app 路径）。
   * - 提前过滤超出 SDK 限制（如 >800 UTF-8 字节、含控制字符）的非法前缀，避免写入 s3_ttls 后在 Worker 中永久失败循环；
   * - 若任意标识段含 `/` 或 `%`（如 `room/`、`project%20a`），未编码原始前缀可能映射到另一会话目录（如 `room`、`project a`），
   *   此时仅登记规范编码路径，排除存在归属歧义的原始路径候选。
   */
  private getChatDeletePrefixes(params: DelChatFileByPrefixParams): string[] {
    const { sourceType, sourceId, chatId, uId } = DelChatFileByPrefixSchema.parse(params);
    const toSafePrefix = (raw: string) => {
      const normalized = raw.endsWith('/') ? raw : `${raw}/`;
      return S3TtlPrefixKeySchema.safeParse(normalized).success &&
        !collectStorageObjectKeyViolations(normalized).length
        ? normalized
        : undefined;
    };

    const rawSegments = [sourceId, uId, chatId].filter((segment): segment is string =>
      Boolean(segment)
    );
    // 含路径分隔符或百分号转义的原始段可能折叠到另一会话的规范目录，仅保留编码前缀。
    const canIncludeRawPrefix = rawSegments.every(
      (segment) => !segment.includes('/') && !segment.includes('%')
    );

    const encodedPrefix = getChatFilePrefix({ sourceType, sourceId, chatId, uId });
    const candidates = [encodedPrefix];
    if (canIncludeRawPrefix) {
      candidates.push([S3Sources.chat, sourceType, ...rawSegments].join('/'));
    }

    if (sourceType === ChatSourceTypeEnum.app) {
      const legacyPrefix = [S3Sources.chat, ...rawSegments].map(encodeS3ObjectKeySegment).join('/');
      candidates.push(legacyPrefix);
      if (canIncludeRawPrefix) {
        candidates.push([S3Sources.chat, ...rawSegments].join('/'));
      }
    }

    return [
      ...new Set(
        candidates
          .map(toSafePrefix)
          .filter((item): item is string => typeof item === 'string' && item.length > 0)
      )
    ];
  }

  /**
   * 在当前事务内批量登记多条 Chat 作用域前缀的立即删除 Outbox（private + public 双桶），
   * 合并写入与 `afterCommit` 冲刷，避免大批次删除在事务内串行写库。
   *
   * 明确边界：单/批量会话统一按前缀批量删除，不考虑固定/可复用 `chatId` 删除后立即以同 ID 重建并上传新附件时、
   * 旧删除任务因队列丢失补投或确认失败重放而误删同目录下新文件的场景；不为此引入事务前列举快照或时间截断逻辑。
   */
  async scheduleChatFilesDeletionByPrefixes({
    items,
    tx
  }: {
    items: readonly DelChatFileByPrefixParams[];
    tx?: DbSession;
  }): Promise<void> {
    const prefixes = [...new Set(items.flatMap((item) => this.getChatDeletePrefixes(item)))];
    if (prefixes.length === 0) return;

    // 同一 MongoDB 事务会话下禁止并发写操作，按序批量写入 private / public 两个桶的 Outbox。
    await scheduleS3Deletion({
      bucketName: 'private',
      prefixes,
      delayMs: 0,
      tx
    });
    await scheduleS3Deletion({
      bucketName: 'public',
      prefixes,
      delayMs: 0,
      tx
    });
  }

  /**
   * 在当前事务内登记单个 Chat 作用域前缀的立即删除 Outbox（private + public 双桶），
   * 事务提交后通过 `afterCommit` 精准冲刷，不直接投递队列。
   */
  async scheduleChatFilesDeletionByPrefix(
    params: DelChatFileByPrefixParams & { tx?: DbSession }
  ): Promise<void> {
    const { tx, ...prefixParams } = params;
    await this.scheduleChatFilesDeletionByPrefixes({
      items: [prefixParams],
      tx
    });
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
    sourceType: ChatSourceTypeEnum;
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

export type ChatFilePreviewUrlTarget = {
  key: string;
  filename?: string;
};

export type S3ChatFilePreviewUrlGetter = ((key: string, filename?: string) => Promise<string>) & {
  getResolvedFilename?: (key: string) => string | undefined;
  /**
   * 批量预签发多个 `(key, filename)` 并写入请求级缓存。
   * 单文件不存在（`chatFileExpired`）仅隔离在对应项的缓存 Promise 中、不写入下载别名；
   * 底层批量签发遭遇系统异常时直接向上抛出。
   */
  preload?: (items: readonly ChatFilePreviewUrlTarget[]) => Promise<void>;
};

/** 批量预热聊天文件元数据时的最大并发数，避免大页历史消息扇出无界 HEAD 请求。 */
const CHAT_FILE_METADATA_PRELOAD_CONCURRENCY = 10;

export const createChatFilePreviewUrlGetter = (options?: {
  expiredHours?: number;
}): S3ChatFilePreviewUrlGetter => {
  const s3ChatSource = getS3ChatSource();
  const expiredHours = options?.expiredHours ?? 1;
  const resolvedFilenames = new Map<string, string>();
  const metadataByKey = new Map<string, Promise<ExternalChatFileMetadata>>();
  const urlByKeyAndFilename = new Map<string, Promise<string>>();

  const getCachedMetadata = (key: string) => {
    const cached = metadataByKey.get(key);
    if (cached) return cached;

    const pending = resolveExternalChatFileMetadata(s3ChatSource, key);
    metadataByKey.set(key, pending);
    return pending;
  };

  const preload = async (items: readonly ChatFilePreviewUrlTarget[]) => {
    const pendingItems: Array<{ cacheKey: string; key: string; filename?: string }> = [];
    const seenCacheKeys = new Set<string>();

    for (const item of items) {
      if (!item.key) continue;
      const cacheKey = getChatPreviewUrlCacheKey(item.key, item.filename);
      if (urlByKeyAndFilename.has(cacheKey) || seenCacheKeys.has(cacheKey)) {
        continue;
      }
      seenCacheKeys.add(cacheKey);
      pendingItems.push({ cacheKey, key: item.key, filename: item.filename });
    }

    if (pendingItems.length === 0) return;

    type BatchResultEntry = { url: string } | { error: unknown };

    const batchPromise = (async (): Promise<Map<string, BatchResultEntry>> => {
      const uniqueKeys = Array.from(new Set(pendingItems.map((item) => item.key)));
      const metadataByResolvedKey = new Map<string, ExternalChatFileMetadata>();
      const errorByKey = new Map<string, unknown>();

      // 1. 限制并发按 key 核验存在性并读取元数据（复用 metadataByKey 缓存，单文件缺失局部隔离）。
      const metadataResults = await batchRunSettled({
        arr: uniqueKeys,
        batchSize: CHAT_FILE_METADATA_PRELOAD_CONCURRENCY,
        fn: (key) => getCachedMetadata(key)
      });

      uniqueKeys.forEach((key, index) => {
        const result = metadataResults[index]!;
        if (result.success) {
          metadataByResolvedKey.set(key, result.data);
        } else {
          errorByKey.set(key, result.error);
        }
      });

      const resultMap = new Map<string, BatchResultEntry>();
      const validItems: Array<{
        cacheKey: string;
        key: string;
        filename?: string;
        fileMetadata: ExternalChatFileMetadata;
      }> = [];

      for (const item of pendingItems) {
        if (errorByKey.has(item.key)) {
          resultMap.set(item.cacheKey, { error: errorByKey.get(item.key) });
          continue;
        }
        validItems.push({
          cacheKey: item.cacheKey,
          key: item.key,
          filename: item.filename,
          fileMetadata: metadataByResolvedKey.get(item.key)
        });
      }

      // 2. 将所有存在的对象合并交由 createExternalUrls 一次批量签发。
      if (validItems.length > 0) {
        const signedResults = await signExternalChatFileURLs(
          s3ChatSource,
          validItems.map((item) => ({
            key: item.key,
            expiredHours,
            filename: item.filename,
            fileMetadata: item.fileMetadata
          }))
        );

        validItems.forEach((item, index) => {
          const res = signedResults[index]!;
          if ('filename' in res && typeof res.filename === 'string' && res.filename) {
            resolvedFilenames.set(item.key, res.filename);
          }
          resultMap.set(item.cacheKey, { url: res.url });
        });
      }

      return resultMap;
    })();

    // 在 await 前同步登记缓存，防止并发调用同一 key 时绕过批量签发重复查库。
    for (const item of pendingItems) {
      const itemPromise = batchPromise.then((resultMap) => {
        const entry = resultMap.get(item.cacheKey);
        if (!entry) {
          throw new Error(`Missing batch preview url result for key: ${item.key}`);
        }
        if ('error' in entry) {
          throw entry.error;
        }
        return entry.url;
      });
      // 防止 preload 返回到调用方消费单条 Promise 之间触发未捕获 rejection 告警。
      itemPromise.catch(() => {});
      urlByKeyAndFilename.set(item.cacheKey, itemPromise);
    }

    await batchPromise;
  };

  const getter: S3ChatFilePreviewUrlGetter = (key: string, filename?: string) => {
    const cacheKey = getChatPreviewUrlCacheKey(key, filename);
    const cachedUrl = urlByKeyAndFilename.get(cacheKey);
    if (cachedUrl) return cachedUrl;

    const pendingUrl = (async () => {
      const res = await signExternalChatFileURL(s3ChatSource, {
        key,
        expiredHours,
        filename,
        fileMetadata: await getCachedMetadata(key)
      });

      if ('filename' in res && typeof res.filename === 'string' && res.filename) {
        resolvedFilenames.set(key, res.filename);
      }
      return res.url;
    })();

    urlByKeyAndFilename.set(cacheKey, pendingUrl);
    return pendingUrl;
  };
  getter.getResolvedFilename = (key: string) => resolvedFilenames.get(key);
  getter.preload = preload;

  return getter;
};
