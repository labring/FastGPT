import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import { parseI18nString } from '@fastgpt/global/common/i18n/utils';
import {
  isValidPluginServerVersionRange,
  parsePkg,
  PluginEnginesSchema,
  type ParsedPkgFile,
  type ToolDetailType
} from '@fastgpt/global/sdk/fastgpt-plugin';
import {
  MarketplaceOfficialSource,
  MarketplacePkgSourceSchema
} from '@fastgpt/global/openapi/core/plugin/marketplace/api';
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

export class MarketplaceInvalidEnginesError extends Error {
  readonly status = 400;

  constructor(message: string) {
    super(message);
    this.name = 'MarketplaceInvalidEnginesError';
  }
}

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

const formatPkgParseError = (error: unknown) => {
  const reason = (error as { reason?: unknown })?.reason;
  if (reason) {
    return typeof reason === 'string'
      ? reason
      : parseI18nString(reason as { en: string; 'zh-CN'?: string; 'zh-Hant'?: string }, 'zh-CN') ||
          JSON.stringify(reason);
  }
  return error instanceof Error ? error.message : String(error);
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

  const [parsedPkg, parseError] = await parsePkg({
    input: buffer,
    getAccessURL: async ({ pluginId, version, etag, filePath }) => {
      const objectKey = getPluginAssetObjectKey({
        source,
        pluginId,
        version,
        etag,
        publishId,
        filePath
      });
      return [getPublicURLByKey(objectKey), null];
    }
  });

  if (parseError || !parsedPkg) {
    throw new Error(formatPkgParseError(parseError || 'Parse pkg failed'));
  }

  const pluginType = (parsedPkg.info as { type?: string }).type;
  if (pluginType !== 'tool' && pluginType !== 'moderation') {
    throw new Error(`Unsupported plugin type: ${pluginType}`);
  }

  const tool = parsedPkg.info as ToolDetailType;
  const parsedEngines = tool.engines
    ? PluginEnginesSchema.safeParse(tool.engines)
    : ({ success: true, data: undefined } as const);
  if (!parsedEngines.success) {
    throw new MarketplaceInvalidEnginesError('Invalid plugin engines metadata');
  }
  const pluginServerRange = parsedEngines.data?.pluginServer;
  if (pluginServerRange && !isValidPluginServerVersionRange(pluginServerRange)) {
    throw new MarketplaceInvalidEnginesError(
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
