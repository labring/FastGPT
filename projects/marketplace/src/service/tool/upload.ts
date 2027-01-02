import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import { parseI18nString } from '@fastgpt/global/common/i18n/utils';
import {
  isValidPluginServerVersionRange,
  parsePkg,
  type ParsedPkgFile
} from '@fastgpt/global/sdk/fastgpt-plugin';
import {
  MARKETPLACE_PLUGIN_TYPES,
  type MarketplacePluginType
} from '@fastgpt/global/core/plugin/marketplace/type';
import {
  MarketplaceOfficialSource,
  MarketplacePkgSourceSchema
} from '@fastgpt/global/openapi/core/plugin/marketplace/api';
import { MarketplaceHttpError } from '../middleware/entry';
import { MarketplaceToolManifestZodSchema } from '../mongo/models/tool';
import { pluginRepo } from '../plugin/repo';
import {
  getPkgFilename,
  getPkgDownloadURLByKey,
  getPkgObjectKey,
  getPluginAssetObjectKey,
  getPublicURLByKey,
  uploadBufferToS3,
  uploadPkgToS3
} from '../s3';
import { refreshToolList } from './data';

const streamToBuffer = async (stream: Readable) => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
};

const uploadParsedFile = async ({
  file,
  source,
  pluginId,
  version,
  etag,
  publishId
}: {
  file: ParsedPkgFile;
  source: string;
  pluginId: string;
  version: string;
  etag: string;
  publishId: string;
}) => {
  const objectKey = getPluginAssetObjectKey({
    source,
    pluginId,
    version,
    etag,
    publishId,
    filePath: [file.filename]
  });

  await uploadBufferToS3({
    objectKey,
    buffer: await streamToBuffer(file.stream),
    filename: file.filename,
    contentType: file.contentType
  });
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const extractI18nReason = (
  value: unknown
): { en: string; 'zh-CN'?: string; 'zh-Hant'?: string } | undefined => {
  if (!isRecord(value) || typeof value.en !== 'string') {
    return undefined;
  }
  return {
    en: value.en,
    ...(typeof value['zh-CN'] === 'string' ? { 'zh-CN': value['zh-CN'] } : {}),
    ...(typeof value['zh-Hant'] === 'string' ? { 'zh-Hant': value['zh-Hant'] } : {})
  };
};

const collectPkgParseReasons = (
  error: unknown
): Array<{ en?: string; text: string }> => {
  const reasons: Array<{ en?: string; text: string }> = [];
  const seen = new Set<unknown>();
  let current: unknown = error;

  for (let depth = 0; depth <= 5 && current !== undefined && current !== null; depth++) {
    if (typeof current !== 'object' || seen.has(current)) {
      break;
    }
    seen.add(current);

    if (isRecord(current) && 'reason' in current) {
      const reason = current.reason;
      if (typeof reason === 'string' && reason.trim()) {
        reasons.push({ en: reason, text: reason });
      } else {
        const i18nReason = extractI18nReason(reason);
        if (i18nReason) {
          reasons.push({
            en: i18nReason.en,
            text: parseI18nString(i18nReason, 'zh-CN') || i18nReason.en
          });
        }
      }
    }

    if (isRecord(current) && 'error' in current && current.error !== undefined) {
      current = current.error;
      continue;
    }
    if (isRecord(current) && 'cause' in current && current.cause !== undefined) {
      current = current.cause;
      continue;
    }
    break;
  }

  return reasons;
};

const formatPkgParseError = (error: unknown) => {
  const reasons = collectPkgParseReasons(error);
  const uniqueTexts = Array.from(new Set(reasons.map((item) => item.text).filter(Boolean)));
  if (uniqueTexts.length > 0) {
    return uniqueTexts.join(': ');
  }
  return error instanceof Error ? error.message : String(error);
};

/**
 * 依据结构化错误码与 httpStatus 判断 `parsePkg` 返回的失败是否显式标记为服务端 5xx 异常；
 * 仅遍历错误与 cause 链，不依赖自然语言文案推断。
 */
const isServerSideParseError = (error: unknown): boolean => {
  const seen = new Set<unknown>();
  let current: unknown = error;

  for (let depth = 0; depth <= 5 && current !== undefined && current !== null; depth++) {
    if (typeof current !== 'object' || seen.has(current)) {
      break;
    }
    seen.add(current);

    if (isRecord(current)) {
      if (typeof current.httpStatus === 'number' && current.httpStatus >= 500) {
        return true;
      }
      if (current.code === 'http.internal_server_error') {
        return true;
      }
      if ('error' in current && current.error !== undefined) {
        current = current.error;
        continue;
      }
      if ('cause' in current && current.cause !== undefined) {
        current = current.cause;
        continue;
      }
    }
    break;
  }

  return false;
};

export const uploadMarketplacePkg = async ({
  buffer,
  source: rawSource = MarketplaceOfficialSource
}: {
  buffer: Buffer;
  source?: string;
}) => {
  const source = MarketplacePkgSourceSchema.parse(rawSource);
  // 为每次上传分配独立 publishId，使本次在途 S3 写入与已提交或已删除的对象键完全隔离。
  const publishId = randomUUID();

  let accessUrlError: unknown;
  const [parsedPkg, parseError] = await parsePkg({
    input: buffer,
    getAccessURL: async ({ pluginId, version, etag, filePath }) => {
      try {
        const objectKey = getPluginAssetObjectKey({
          source,
          pluginId,
          version,
          etag,
          publishId,
          filePath
        });
        return [getPublicURLByKey(objectKey), null];
      } catch (error) {
        accessUrlError = error;
        throw error;
      }
    }
  });

  if (accessUrlError !== undefined) {
    throw accessUrlError;
  }

  if (parseError || !parsedPkg) {
    const message = formatPkgParseError(parseError || 'Parse pkg failed');
    if (isServerSideParseError(parseError)) {
      throw new Error(message);
    }
    throw new MarketplaceHttpError(400, message);
  }

  const tool = parsedPkg.info;
  const pluginType: string = tool.type;
  if (!pluginType || !MARKETPLACE_PLUGIN_TYPES.includes(pluginType as MarketplacePluginType)) {
    throw new MarketplaceHttpError(400, `Unsupported plugin type: ${pluginType}`);
  }
  const pluginServerRange = tool.engines?.pluginServer;
  if (pluginServerRange && !isValidPluginServerVersionRange(pluginServerRange)) {
    throw new MarketplaceHttpError(
      400,
      `Invalid engines.pluginServer semver range: ${pluginServerRange}`
    );
  }
  const normalizedEngines = pluginServerRange ? { pluginServer: pluginServerRange } : undefined;

  const pkgFilename = getPkgFilename({
    pluginId: tool.pluginId,
    version: tool.version,
    etag: tool.etag
  });
  const pkgObjectKey = getPkgObjectKey({
    source,
    pluginId: tool.pluginId,
    version: tool.version,
    filename: pkgFilename,
    publishId
  });
  const downloadUrl = getPkgDownloadURLByKey(pkgObjectKey);
  const now = new Date();
  const parsedRecord = MarketplaceToolManifestZodSchema.parse({
    type: parsedPkg.info.type,
    pluginId: tool.pluginId,
    version: tool.version,
    etag: tool.etag,
    source,
    publishId,
    ...(normalizedEngines ? { engines: normalizedEngines } : {}),
    tool,
    downloadObjectKey: pkgObjectKey,
    downloadUrl,
    readmeUrl: tool.readmeUrl,
    readmeUrls: tool.readmeUrls,
    filename: pkgFilename,
    size: buffer.length,
    createTime: now,
    updateTime: now
  });

  // 通过单一仓储入口在跨进程版本锁内完成隔离对象上传、服务端租约核验与索引提交；
  // 并发上传使用 Promise.allSettled，确保即使部分附件失败也会等所有在途写入结束后再清理并释放锁。
  const record = await pluginRepo.publishToolVersion({
    record: {
      ...parsedRecord,
      publishId
    },
    uploadObjects: async () => {
      const uploadTasks: Array<Promise<void>> = [
        uploadPkgToS3({
          objectKey: pkgObjectKey,
          buffer,
          filename: pkgFilename
        }),
        ...(parsedPkg.files.readme
          ? [
              uploadParsedFile({
                file: parsedPkg.files.readme,
                source,
                pluginId: tool.pluginId,
                version: tool.version,
                etag: tool.etag,
                publishId
              })
            ]
          : []),
        ...Object.values(parsedPkg.files.readmes ?? {}).map((file) =>
          uploadParsedFile({
            file,
            source,
            pluginId: tool.pluginId,
            version: tool.version,
            etag: tool.etag,
            publishId
          })
        ),
        ...(parsedPkg.files.logos ?? []).map((file) =>
          uploadParsedFile({
            file,
            source,
            pluginId: tool.pluginId,
            version: tool.version,
            etag: tool.etag,
            publishId
          })
        ),
        ...(parsedPkg.files.assets ?? []).map((file) =>
          uploadParsedFile({
            file,
            source,
            pluginId: tool.pluginId,
            version: tool.version,
            etag: tool.etag,
            publishId
          })
        )
      ];

      const uploadResults = await Promise.allSettled(uploadTasks);
      const failedUpload = uploadResults.find(
        (result): result is PromiseRejectedResult => result.status === 'rejected'
      );
      if (failedUpload) {
        throw failedUpload.reason;
      }
    }
  });

  await refreshToolList();

  return {
    pluginId: record.pluginId,
    version: record.version,
    etag: record.etag,
    source: record.source,
    downloadUrl: record.downloadUrl,
    tool: record.tool
  };
};
