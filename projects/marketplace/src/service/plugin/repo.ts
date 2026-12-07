import { parsePkg, type ToolDetailType } from '@fastgpt/global/sdk/fastgpt-plugin';
import {
  MarketplaceToolIndexZodSchema,
  MarketplaceToolManifestZodSchema,
  MongoMarketplaceTool,
  type MarketplaceToolIndexSchemaType,
  type MarketplaceToolManifestSchemaType
} from '../mongo/models/tool';
import {
  deleteObjectFromS3,
  deleteObjectsByPrefixFromS3,
  downloadBufferFromS3,
  getPkgFilename,
  getPkgDownloadURLByKey,
  getPkgObjectKey,
  getPluginAssetObjectKey,
  getPluginAssetPrefix,
  getPublicURLByKey,
  getToolManifestObjectKey,
  uploadJsonToS3
} from '../s3';
import { getLogger, LogCategories } from '../logger';
import { MarketplaceOfficialSource } from '@fastgpt/global/openapi/core/plugin/marketplace/api';
import { withMarketplaceVersionLock } from './versionLock';

const logger = getLogger(LogCategories.MODULE.API);

/** 前台工具列表内存缓存 TTL（与 `service/tool/data.ts` 共享同一时间源）。 */
export const MARKETPLACE_TOOL_LIST_CACHE_TTL_MS = 10 * 60 * 1000;

/**
 * 同版本覆盖发布后被替换旧对象的延迟回收窗口：严格大于多副本列表缓存 TTL，
 * 确保其他副本在缓存自然过期前通过旧下载地址拉取插件包不会遇到 404。
 */
export const SUPERSEDED_REVISION_CLEANUP_DELAY_MS = MARKETPLACE_TOOL_LIST_CACHE_TTL_MS + 60 * 1000;

/**
 * 删除指定版本时 ETag 与数据库当前记录不匹配（同版本已被并发重发覆盖）的冲突错误。
 */
export class MarketplaceDeleteConflictError extends Error {
  readonly status = 409;

  constructor(message: string) {
    super(message);
    this.name = 'MarketplaceDeleteConflictError';
  }
}

type ToolIndexFilter = {
  type?: 'tool' | 'moderation';
  toolId?: string;
  version?: string;
};

type ToolListParams = ToolIndexFilter & {
  latestOnly?: boolean;
};

const getSourceFilter = (source: string) => {
  if (source === MarketplaceOfficialSource) {
    return {
      $or: [{ source }, { source: { $exists: false } }, { source: null }]
    };
  }

  return { source };
};

declare global {
  var marketplacePluginManifestCache: Map<string, MarketplaceToolManifestSchemaType> | undefined;
}

const getManifestCache = () => {
  if (!global.marketplacePluginManifestCache) {
    global.marketplacePluginManifestCache = new Map();
  }
  return global.marketplacePluginManifestCache;
};

const getCacheKey = (
  index: Pick<
    MarketplaceToolIndexSchemaType,
    'pluginId' | 'version' | 'etag' | 'source' | 'publishId'
  >
) =>
  `${index.source ?? MarketplaceOfficialSource}:${index.pluginId}:${index.version}:${index.etag}:${index.publishId ?? ''}`;

const getIndexSource = (index: Pick<MarketplaceToolIndexSchemaType, 'source'>) =>
  index.source ?? MarketplaceOfficialSource;

export const compareVersions = (a: string, b: string) => {
  const aParts = a.split(/[.-]/).map((item) => Number(item));
  const bParts = b.split(/[.-]/).map((item) => Number(item));
  const maxLength = Math.max(aParts.length, bParts.length);

  for (let index = 0; index < maxLength; index++) {
    const aPart = aParts[index] ?? 0;
    const bPart = bParts[index] ?? 0;
    if (Number.isNaN(aPart) || Number.isNaN(bPart)) {
      return a.localeCompare(b);
    }
    if (aPart !== bPart) return aPart - bPart;
  }

  return 0;
};

const getLatestToolIndexes = (indexes: MarketplaceToolIndexSchemaType[]) => {
  const latestIndexMap = new Map<string, MarketplaceToolIndexSchemaType>();

  for (const index of indexes) {
    const latestKey = index.pluginId;
    const existing = latestIndexMap.get(latestKey);
    if (!existing || compareVersions(index.version, existing.version) > 0) {
      latestIndexMap.set(latestKey, index);
    }
  }

  return Array.from(latestIndexMap.values()).sort((a, b) => {
    return a.pluginId.localeCompare(b.pluginId);
  });
};

export class PluginRepo {
  private readonly supersededCleanupDelayMs: number;
  private readonly pendingCleanupTimers = new Set<ReturnType<typeof setTimeout>>();

  constructor({
    supersededCleanupDelayMs = SUPERSEDED_REVISION_CLEANUP_DELAY_MS
  }: {
    supersededCleanupDelayMs?: number;
  } = {}) {
    this.supersededCleanupDelayMs = Math.max(0, supersededCleanupDelayMs);
  }

  async listToolIndexes(filter: ToolIndexFilter = {}) {
    const indexes = await MongoMarketplaceTool.find({
      type: filter.type || 'tool',
      ...(filter.toolId ? { pluginId: filter.toolId } : {}),
      ...(filter.version ? { version: filter.version } : {})
    }).lean();

    return indexes.map((index) => MarketplaceToolIndexZodSchema.parse(index));
  }

  /**
   * 管理端全量索引查询：未指定 type 时返回 tool 与 moderation 两类全部版本索引。
   */
  async listAllToolIndexes(filter: { type?: 'tool' | 'moderation'; pluginId?: string } = {}) {
    const indexes = await MongoMarketplaceTool.find({
      ...(filter.type ? { type: filter.type } : {}),
      ...(filter.pluginId ? { pluginId: filter.pluginId } : {})
    }).lean();

    return indexes.map((index) => MarketplaceToolIndexZodSchema.parse(index));
  }

  async getToolIndex({
    pluginId,
    version,
    type = 'tool'
  }: {
    pluginId: string;
    version: string;
    type?: 'tool' | 'moderation';
  }) {
    const index = await MongoMarketplaceTool.findOne({
      type,
      pluginId,
      version
    }).lean();

    return index ? MarketplaceToolIndexZodSchema.parse(index) : null;
  }

  async deleteToolVersion({
    pluginId,
    version,
    source = MarketplaceOfficialSource,
    type = 'tool',
    etag
  }: {
    pluginId: string;
    version: string;
    source?: string;
    type?: 'tool' | 'moderation';
    etag?: string;
  }) {
    return withMarketplaceVersionLock({ pluginId, version }, async ({ assertLeaseHeld }) => {
      await assertLeaseHeld();

      const baseFilter = {
        type,
        pluginId,
        version,
        ...getSourceFilter(source)
      };

      // 使用原子 findOneAndDelete 绑定可选 etag，防止同版本在确认删除期间被重新发布后误删新包。
      const deleted = await MongoMarketplaceTool.findOneAndDelete({
        ...baseFilter,
        ...(etag ? { etag } : {})
      }).lean();

      if (!deleted) {
        if (etag) {
          const current = await MongoMarketplaceTool.findOne(baseFilter).lean();
          if (current) {
            throw new MarketplaceDeleteConflictError(
              `Marketplace tool version etag mismatch: ${pluginId}@${version}`
            );
          }
        }
        throw new Error(`Marketplace tool not found: ${pluginId}@${version}`);
      }

      // 索引已原子删除，且新发布均落在独立 publishId 键空间内，清理已删除记录对应对象不会误伤并发新发布。
      const parsedIndex = MarketplaceToolIndexZodSchema.parse(deleted);
      const manifestObjectKey = getToolManifestObjectKey(parsedIndex);
      const pkgObjectKey = getPkgObjectKey(parsedIndex);

      await Promise.all([
        this.safeDeleteObject(manifestObjectKey, 'Delete marketplace tool manifest failed', {
          pluginId,
          version,
          source
        }),
        this.safeDeleteObject(pkgObjectKey, 'Delete marketplace tool pkg failed', {
          pluginId,
          version,
          source
        }),
        this.deleteToolAssets({
          source: parsedIndex.source,
          pluginId,
          version,
          etag: parsedIndex.etag,
          publishId: parsedIndex.publishId
        })
      ]);

      this.invalidateToolCache({
        pluginId,
        version
      });

      return {
        pluginId,
        version,
        source
      };
    });
  }

  private async ensureNonOfficialToolIdAvailable(record: MarketplaceToolManifestSchemaType) {
    if (record.source === MarketplaceOfficialSource) return;

    const existing = await MongoMarketplaceTool.findOne({
      pluginId: record.pluginId,
      source: { $ne: record.source }
    }).lean();

    if (existing) {
      throw new Error(`Marketplace toolId already exists: ${record.pluginId}`);
    }
  }

  async listToolVersionIndexes(toolId?: string, type?: 'tool' | 'moderation') {
    const indexes = await this.listToolIndexes(
      toolId ? { toolId, ...(type ? { type } : {}) } : type ? { type } : {}
    );
    return toolId ? indexes : getLatestToolIndexes(indexes);
  }

  async listToolManifests(params: ToolListParams = {}) {
    const indexes = await this.listToolIndexes({
      type: params.type,
      toolId: params.toolId,
      version: params.version
    });
    const displayIndexes = params.latestOnly === false ? indexes : getLatestToolIndexes(indexes);

    return Promise.all(displayIndexes.map((index) => this.getToolManifest(index)));
  }

  /**
   * 唯一的插件版本发布入口：在跨进程分布式版本锁内将本次发布隔离到独立 publishId 对象键，
   * 提交权威 Mongo 索引前向服务端核验租约仍有效；失败或失租时自动回收未提交对象。
   */
  async publishToolVersion({
    record,
    uploadObjects
  }: {
    record: MarketplaceToolManifestSchemaType & { publishId: string };
    uploadObjects?: () => Promise<void>;
  }): Promise<MarketplaceToolManifestSchemaType> {
    if (!record.publishId.trim()) {
      throw new Error(`Marketplace publishId is required: ${record.pluginId}@${record.version}`);
    }

    return withMarketplaceVersionLock(
      { pluginId: record.pluginId, version: record.version },
      async ({ assertLeaseValid, assertLeaseHeld }) => {
        const manifestObjectKey = getToolManifestObjectKey(record);
        const pkgObjectKey = record.downloadObjectKey || getPkgObjectKey(record);
        let uploadedObjects = false;
        let uploadedManifest = false;
        let commitAttempted = false;
        let committed = false;

        try {
          assertLeaseValid();

          const existingRaw = await MongoMarketplaceTool.findOne({
            pluginId: record.pluginId,
            version: record.version
          }).lean();
          const existing = existingRaw ? MarketplaceToolIndexZodSchema.parse(existingRaw) : null;
          if (existing && existing.type !== record.type) {
            throw new Error(`Marketplace plugin type cannot be changed: ${record.pluginId}`);
          }

          await this.ensureNonOfficialToolIdAvailable(record);

          if (uploadObjects) {
            assertLeaseValid();
            uploadedObjects = true;
            await uploadObjects();
          }

          const recordToPublish = existing
            ? { ...record, createTime: existing.createTime }
            : record;

          assertLeaseValid();
          uploadedManifest = true;
          await uploadJsonToS3({
            objectKey: manifestObjectKey,
            data: recordToPublish
          });

          // 提交权威索引前向 MongoDB 服务端核验当前 ownerToken 仍持有未过期租约，
          // 防止失租后或续租中断期间把陈旧发布写回索引。
          await assertLeaseHeld();

          commitAttempted = true;
          await MongoMarketplaceTool.updateOne(
            {
              pluginId: record.pluginId,
              version: record.version
            },
            {
              $set: {
                type: record.type,
                pluginId: record.pluginId,
                version: record.version,
                etag: record.etag,
                source: record.source,
                filename: record.filename,
                publishId: record.publishId,
                updateTime: record.updateTime
              },
              $setOnInsert: {
                createTime: recordToPublish.createTime
              },
              $unset: {
                tool: '',
                downloadObjectKey: '',
                downloadUrl: '',
                readmeUrl: '',
                readmeUrls: '',
                size: ''
              }
            },
            {
              strict: false,
              upsert: true
            }
          );
          committed = true;

          this.invalidateToolCache({
            pluginId: record.pluginId,
            version: record.version
          });

          if (existing) {
            await this.scheduleSupersededRevisionCleanup({
              existing,
              next: recordToPublish,
              nextManifestKey: manifestObjectKey,
              nextPkgKey: pkgObjectKey
            });
          }

          return recordToPublish;
        } catch (error) {
          if (!commitAttempted && (uploadedObjects || uploadedManifest)) {
            await this.cleanupUncommittedPublish({
              record,
              manifestObjectKey,
              pkgObjectKey,
              includeObjects: uploadedObjects,
              includeManifest: uploadedManifest
            });
          } else if (commitAttempted && !committed && (uploadedObjects || uploadedManifest)) {
            // MongoDB updateOne 一旦发出即进入不可判定区间（服务端可能已落库但客户端断连/超时），
            // 宁可保留隔离的 publishId 对象，也绝不主动删除，防止已提交索引指向缺失对象。
            logger.warning(
              'Preserving publishId objects after indeterminate Mongo index commit error',
              {
                pluginId: record.pluginId,
                version: record.version,
                publishId: record.publishId,
                manifestObjectKey,
                pkgObjectKey,
                error
              }
            );
          }
          throw error;
        }
      }
    );
  }

  invalidateToolCache(filter?: { pluginId?: string; version?: string }) {
    if (!filter?.pluginId) {
      getManifestCache().clear();
      return;
    }

    for (const key of getManifestCache().keys()) {
      const [, pluginId, version] = key.split(':');
      if (pluginId !== filter.pluginId) continue;
      if (filter.version && version !== filter.version) continue;
      getManifestCache().delete(key);
    }
  }

  /** 按索引读取并按 etag 缓存单个插件的完整 manifest。 */
  async getToolManifest(index: MarketplaceToolIndexSchemaType) {
    const cacheKey = getCacheKey(index);
    const cached = getManifestCache().get(cacheKey);
    if (cached) return cached;

    const manifest = await this.loadToolManifest(index);
    getManifestCache().set(cacheKey, manifest);
    return manifest;
  }

  private async loadToolManifest(index: MarketplaceToolIndexSchemaType) {
    const objectKey = getToolManifestObjectKey(index);

    try {
      const buffer = await downloadBufferFromS3(objectKey);
      const record = MarketplaceToolManifestZodSchema.parse(JSON.parse(buffer.toString()));
      if (record.etag === index.etag) {
        return record;
      }

      logger.warning('Marketplace tool manifest etag mismatch, fallback to pkg', {
        pluginId: index.pluginId,
        version: index.version,
        mongoEtag: index.etag,
        manifestEtag: record.etag
      });
    } catch (error) {
      logger.warning('Load marketplace tool manifest from S3 failed, fallback to pkg', {
        pluginId: index.pluginId,
        version: index.version,
        error
      });
    }

    return this.loadToolManifestFromPkg(index);
  }

  private async loadToolManifestFromPkg(index: MarketplaceToolIndexSchemaType) {
    const pkgObjectKey = getPkgObjectKey(index);
    const buffer = await downloadBufferFromS3(pkgObjectKey);
    const [parsedPkg, parseError] = await parsePkg({
      input: buffer,
      getAccessURL: async ({ pluginId, version, etag, filePath }) => {
        const objectKey = getPluginAssetObjectKey({
          source: index.source,
          pluginId,
          version,
          etag,
          publishId: index.publishId,
          filePath
        });
        return [getPublicURLByKey(objectKey), null];
      }
    });

    if (
      parseError ||
      !parsedPkg ||
      (parsedPkg.info.type !== 'tool' && parsedPkg.info.type !== 'moderation')
    ) {
      throw new Error(`Parse marketplace pkg failed: ${index.pluginId}@${index.version}`);
    }

    const tool = parsedPkg.info as ToolDetailType;
    return MarketplaceToolManifestZodSchema.parse({
      type: parsedPkg.info.type,
      pluginId: index.pluginId,
      version: index.version,
      etag: index.etag,
      source: getIndexSource(index),
      publishId: index.publishId,
      tool,
      downloadObjectKey: pkgObjectKey,
      downloadUrl: getPkgDownloadURLByKey(pkgObjectKey),
      readmeUrl: tool.readmeUrl,
      readmeUrls: tool.readmeUrls,
      filename: index.filename ?? getPkgFilename(index),
      size: buffer.length,
      createTime: index.createTime,
      updateTime: index.updateTime
    });
  }

  private async safeDeleteObject(
    objectKey: string,
    logMessage: string,
    meta: Record<string, unknown>
  ) {
    try {
      await deleteObjectFromS3(objectKey);
    } catch (error) {
      logger.error(logMessage, {
        ...meta,
        objectKey,
        error
      });
    }
  }

  /**
   * 安排被覆盖旧版本对象的回收：默认延迟至多副本列表缓存 TTL 过期之后再异步执行，
   * 防止其他副本缓存内的旧下载地址在缓存自然过期前返回 404；当 delay <= 0 时同步执行（供单测使用）。
   */
  private async scheduleSupersededRevisionCleanup(params: {
    existing: MarketplaceToolIndexSchemaType;
    next: MarketplaceToolManifestSchemaType;
    nextManifestKey: string;
    nextPkgKey: string;
  }) {
    if (this.supersededCleanupDelayMs <= 0) {
      await this.cleanupSupersededRevision(params);
      return;
    }

    const timer = setTimeout(() => {
      this.pendingCleanupTimers.delete(timer);
      void this.cleanupSupersededRevision(params).catch((error) => {
        logger.warning('Deferred cleanup of superseded marketplace revision failed', {
          pluginId: params.existing.pluginId,
          version: params.existing.version,
          publishId: params.existing.publishId,
          error
        });
      });
    }, this.supersededCleanupDelayMs);

    timer.unref?.();
    this.pendingCleanupTimers.add(timer);
  }

  /** 提交成功后回收被覆盖旧版本的 S3 对象，回收前复核权威索引并跳过与活跃或新版本重合的键或前缀。 */
  private async cleanupSupersededRevision({
    existing,
    next,
    nextManifestKey,
    nextPkgKey
  }: {
    existing: MarketplaceToolIndexSchemaType;
    next: MarketplaceToolManifestSchemaType;
    nextManifestKey: string;
    nextPkgKey: string;
  }) {
    let activeIndex: MarketplaceToolIndexSchemaType | null = null;
    try {
      const activeRaw = await MongoMarketplaceTool.findOne({
        pluginId: existing.pluginId,
        version: existing.version
      }).lean();
      activeIndex = activeRaw ? MarketplaceToolIndexZodSchema.parse(activeRaw) : null;
    } catch (error) {
      // 无法确认当前权威索引指向时跳过回收，避免误删仍被活跃索引引用的对象。
      logger.warning(
        'Skip superseded marketplace revision cleanup because active index check failed',
        {
          pluginId: existing.pluginId,
          version: existing.version,
          publishId: existing.publishId,
          error
        }
      );
      return;
    }

    const existingManifestKey = getToolManifestObjectKey(existing);
    const existingPkgKey = getPkgObjectKey(existing);
    const existingAssetPrefix = getPluginAssetPrefix({
      source: existing.source,
      pluginId: existing.pluginId,
      version: existing.version,
      etag: existing.etag,
      publishId: existing.publishId
    });

    const protectedManifestKeys = new Set([nextManifestKey]);
    const protectedPkgKeys = new Set([nextPkgKey]);
    const protectedAssetPrefixes = [
      getPluginAssetPrefix({
        source: next.source,
        pluginId: next.pluginId,
        version: next.version,
        etag: next.etag,
        publishId: next.publishId
      })
    ];

    if (activeIndex) {
      protectedManifestKeys.add(getToolManifestObjectKey(activeIndex));
      protectedPkgKeys.add(getPkgObjectKey(activeIndex));
      protectedAssetPrefixes.push(
        getPluginAssetPrefix({
          source: activeIndex.source,
          pluginId: activeIndex.pluginId,
          version: activeIndex.version,
          etag: activeIndex.etag,
          publishId: activeIndex.publishId
        })
      );
    }

    const tasks: Array<Promise<void>> = [];
    if (!protectedManifestKeys.has(existingManifestKey)) {
      tasks.push(
        this.safeDeleteObject(existingManifestKey, 'Delete old marketplace tool manifest failed', {
          pluginId: existing.pluginId,
          version: existing.version,
          etag: existing.etag
        })
      );
    }
    if (!protectedPkgKeys.has(existingPkgKey)) {
      tasks.push(
        this.safeDeleteObject(existingPkgKey, 'Delete old marketplace tool pkg failed', {
          pluginId: existing.pluginId,
          version: existing.version,
          etag: existing.etag
        })
      );
    }
    const assetPrefixProtected = protectedAssetPrefixes.some(
      (prefix) => existingAssetPrefix === prefix || prefix.startsWith(`${existingAssetPrefix}/`)
    );
    if (!assetPrefixProtected) {
      tasks.push(
        this.deleteToolAssets({
          source: existing.source,
          pluginId: existing.pluginId,
          version: existing.version,
          etag: existing.etag,
          publishId: existing.publishId
        })
      );
    }

    await Promise.all(tasks);
  }

  /**
   * 回收本次未提交发布的隔离对象。由于 publishId 仅归属当前尝试，
   * 即使在失租后执行回收也绝不会影响已提交版本或其他并发写入。
   */
  private async cleanupUncommittedPublish({
    record,
    manifestObjectKey,
    pkgObjectKey,
    includeObjects,
    includeManifest
  }: {
    record: MarketplaceToolManifestSchemaType & { publishId: string };
    manifestObjectKey: string;
    pkgObjectKey: string;
    includeObjects: boolean;
    includeManifest: boolean;
  }) {
    const tasks: Array<Promise<void>> = [];
    if (includeManifest) {
      tasks.push(
        this.safeDeleteObject(
          manifestObjectKey,
          'Cleanup uncommitted marketplace tool manifest failed',
          {
            pluginId: record.pluginId,
            version: record.version,
            publishId: record.publishId
          }
        )
      );
    }
    if (includeObjects) {
      tasks.push(
        this.safeDeleteObject(pkgObjectKey, 'Cleanup uncommitted marketplace tool pkg failed', {
          pluginId: record.pluginId,
          version: record.version,
          publishId: record.publishId
        }),
        this.deleteToolAssets({
          source: record.source,
          pluginId: record.pluginId,
          version: record.version,
          etag: record.etag,
          publishId: record.publishId
        })
      );
    }
    await Promise.all(tasks);
  }

  private async deleteToolAssets({
    source,
    pluginId,
    version,
    etag,
    publishId
  }: {
    source?: string;
    pluginId: string;
    version: string;
    etag: string;
    publishId?: string;
  }) {
    const prefix = `${getPluginAssetPrefix({ source, pluginId, version, etag, publishId })}/`;

    try {
      const result = await deleteObjectsByPrefixFromS3(prefix);
      if (result.keys.length > 0) {
        logger.warning('Delete old marketplace tool assets partially failed', {
          pluginId,
          version,
          etag,
          failedKeys: result.keys
        });
      }
    } catch (error) {
      logger.error('Delete old marketplace tool assets failed', {
        pluginId,
        version,
        etag,
        error
      });
    }
  }
}

export const pluginRepo = new PluginRepo();
