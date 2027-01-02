import { randomUUID } from 'node:crypto';
import { parsePkg, type ToolDetailType } from '@fastgpt/global/sdk/fastgpt-plugin';
import {
  MarketplacePendingCleanupRevisionZodSchema,
  MarketplaceToolIndexZodSchema,
  MarketplaceToolManifestZodSchema,
  MongoMarketplaceTool,
  type MarketplacePendingCleanupRevisionType,
  type MarketplaceToolIndexSchemaType,
  type MarketplaceToolManifestSchemaType
} from '../mongo/models/tool';
import {
  getMarketplaceRevisionCleanupKey,
  MarketplaceRevisionCleanupZodSchema,
  MongoMarketplaceRevisionCleanup
} from '../mongo/models/revisionCleanup';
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
import {
  MARKETPLACE_PLUGIN_TYPES,
  type MarketplacePluginType
} from '@fastgpt/global/core/plugin/marketplace/type';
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

/** 持久化旧版本回收任务的单次认领租约时长，避免多副本重复执行并在失败/崩溃后自动重试。 */
export const SUPERSEDED_REVISION_CLEANUP_CLAIM_TTL_MS = 60 * 1000;

/** 进程级定期回收扫表间隔，保证无写流量的接替副本也能按期回收已过宽限期的旧版本对象。 */
export const SUPERSEDED_REVISION_CLEANUP_SWEEP_INTERVAL_MS = 60 * 1000;

const DEFAULT_SUPERSEDED_CLEANUP_BATCH_LIMIT = 20;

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

export const TOOL_INDEX_IN_QUERY_CHUNK_SIZE = 100;

type ToolIndexFilter = {
  type?: MarketplacePluginType;
  toolId?: string;
  toolIds?: string[];
  version?: string;
};

const getSourceFilter = (source: string) => {
  if (source === MarketplaceOfficialSource) {
    return {
      $or: [{ source }, { source: { $exists: false } }, { source: null }]
    };
  }

  return { source };
};

type CachedToolIndexEntry = {
  expiresAt: number;
  indexes: MarketplaceToolIndexSchemaType[];
};

type InflightToolIndexLoad = {
  token: symbol;
  promise: Promise<MarketplaceToolIndexSchemaType[]>;
};

declare global {
  var marketplacePluginManifestCache: Map<string, MarketplaceToolManifestSchemaType> | undefined;
  var marketplacePluginIndexCache: Map<MarketplacePluginType, CachedToolIndexEntry> | undefined;
  var marketplacePluginIndexInflight:
    | Map<MarketplacePluginType, InflightToolIndexLoad>
    | undefined;
  var marketplacePluginIndexCacheVersion: number | undefined;
  var marketplaceSupersededRevisionCleanupSweeper: ReturnType<typeof setInterval> | undefined;
}

const getManifestCache = () => {
  if (!global.marketplacePluginManifestCache) {
    global.marketplacePluginManifestCache = new Map();
  }
  return global.marketplacePluginManifestCache;
};

const getIndexCache = () => {
  if (!global.marketplacePluginIndexCache) {
    global.marketplacePluginIndexCache = new Map();
  }
  return global.marketplacePluginIndexCache;
};

const getIndexInflight = () => {
  if (!global.marketplacePluginIndexInflight) {
    global.marketplacePluginIndexInflight = new Map();
  }
  return global.marketplacePluginIndexInflight;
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

export class PluginRepo {
  private readonly supersededCleanupDelayMs: number;

  constructor({
    supersededCleanupDelayMs = SUPERSEDED_REVISION_CLEANUP_DELAY_MS
  }: {
    supersededCleanupDelayMs?: number;
  } = {}) {
    this.supersededCleanupDelayMs = Math.max(0, supersededCleanupDelayMs);
  }

  async listToolIndexes(filter: ToolIndexFilter = {}) {
    if (filter.toolIds) {
      const uniqueToolIds = Array.from(new Set(filter.toolIds.filter(Boolean)));
      if (uniqueToolIds.length === 0) {
        return [];
      }

      const rows: unknown[] = [];
      for (let i = 0; i < uniqueToolIds.length; i += TOOL_INDEX_IN_QUERY_CHUNK_SIZE) {
        const chunk = uniqueToolIds.slice(i, i + TOOL_INDEX_IN_QUERY_CHUNK_SIZE);
        const chunkRows = await MongoMarketplaceTool.find({
          type: filter.type || 'tool',
          pluginId: { $in: chunk },
          ...(filter.version ? { version: filter.version } : {})
        }).lean();
        rows.push(...chunkRows);
      }

      return rows.map((index) => MarketplaceToolIndexZodSchema.parse(index));
    }

    const indexes = await MongoMarketplaceTool.find({
      type: filter.type || 'tool',
      ...(filter.toolId ? { pluginId: filter.toolId } : {}),
      ...(filter.version ? { version: filter.version } : {})
    }).lean();

    return indexes.map((index) => MarketplaceToolIndexZodSchema.parse(index));
  }

  /**
   * 按插件类型缓存全量轻量索引，TTL 严格复用 MARKETPLACE_TOOL_LIST_CACHE_TTL_MS（10 分钟），
   * 小于同版本覆盖延迟回收窗口 SUPERSEDED_REVISION_CLEANUP_DELAY_MS（11 分钟）。
   * 通过缓存代数与请求令牌校验归属，防止并发失效时旧查询回写缓存或误释新请求锁。
   */
  async listCachedToolIndexes(type: MarketplacePluginType = 'tool') {
    const cache = getIndexCache();
    const cached = cache.get(type);
    const now = Date.now();
    if (cached && cached.expiresAt > now) {
      return cached.indexes;
    }

    const inflightMap = getIndexInflight();
    const existingInflight = inflightMap.get(type);
    if (existingInflight) {
      return existingInflight.promise;
    }

    const cacheVersion = global.marketplacePluginIndexCacheVersion ?? 0;
    const requestToken = Symbol('marketplace-tool-index-cache');
    const promise = this.listToolIndexes({ type })
      .then((indexes) => {
        if ((global.marketplacePluginIndexCacheVersion ?? 0) === cacheVersion) {
          cache.set(type, {
            expiresAt: now + MARKETPLACE_TOOL_LIST_CACHE_TTL_MS,
            indexes
          });
        }
        return indexes;
      })
      .finally(() => {
        if (inflightMap.get(type)?.token === requestToken) {
          inflightMap.delete(type);
        }
      });

    inflightMap.set(type, {
      token: requestToken,
      promise
    });
    return promise;
  }

  /**
   * 管理端全量索引查询：未指定 type 时返回所有支持类型的全部版本索引。
   */
  async listAllToolIndexes(filter: { type?: MarketplacePluginType; pluginId?: string } = {}) {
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
    type?: MarketplacePluginType;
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
    type?: MarketplacePluginType;
    etag?: string;
  }) {
    let promotedPendingCleanup = false;
    const deletedResult = await withMarketplaceVersionLock(
      { pluginId, version },
      async ({ assertLeaseHeld }) => {
        await assertLeaseHeld();

        // 删除权威索引前先把单文档内原子暂存的被覆盖旧 revision 提升到独立回收队列，
        // 避免删除索引后尚未入队即崩溃导致历史被覆盖对象失去持久化回收凭据。
        const promotedCount = await this.flushPendingSupersededRevisions({
          pluginId,
          version,
          throwOnFailure: true
        });
        if (promotedCount > 0) {
          promotedPendingCleanup = true;
        }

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

        // 防御性兜底：若已删除文档仍携带未清空的暂存记录，尽力补写入独立回收队列。
        const remainingPending =
          typeof deleted === 'object' &&
          deleted !== null &&
          'pendingCleanupRevisions' in deleted &&
          Array.isArray(deleted.pendingCleanupRevisions)
            ? deleted.pendingCleanupRevisions
            : [];
        if (remainingPending.length > 0) {
          const fallbackPromoted = await this.promotePendingCleanupEntries(remainingPending);
          if (fallbackPromoted.length > 0) {
            promotedPendingCleanup = true;
          }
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
      }
    );

    // 顺带回收该版本已过缓存宽限期（deleteAfter <= $$NOW）的历史被覆盖对象，
    // 确保原写入副本退出后接替副本删除当前版本时一并清理到期旧对象且不突破宽限窗口。
    await this.safeCleanupDueSupersededRevisions({ pluginId, version });
    if (promotedPendingCleanup && this.supersededCleanupDelayMs > 0) {
      this.scheduleSupersededCleanupWakeup({ pluginId, version });
    }

    return deletedResult;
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

    let shouldScheduleCleanupWakeup = false;

    const publishedRecord = await withMarketplaceVersionLock(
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
            [
              {
                $set: {
                  // 在切换活跃字段的同一单文档原子写内暂存服务端当前旧 revision 与最早回收时间（$$NOW + delay），
                  // 即使服务端已提交但客户端断连/超时丢失应答，旧 revision 也不会失去持久化回收凭据。
                  pendingCleanupRevisions: {
                    $cond: [
                      { $eq: [{ $type: '$etag' }, 'string'] },
                      {
                        $concatArrays: [
                          {
                            $cond: [
                              { $isArray: '$pendingCleanupRevisions' },
                              '$pendingCleanupRevisions',
                              []
                            ]
                          },
                          [
                            {
                              pluginId: '$pluginId',
                              version: '$version',
                              etag: '$etag',
                              source: '$source',
                              filename: '$filename',
                              publishId: '$publishId',
                              deleteAfter: { $add: ['$$NOW', this.supersededCleanupDelayMs] }
                            }
                          ]
                        ]
                      },
                      {
                        $cond: [
                          {
                            $and: [
                              { $isArray: '$pendingCleanupRevisions' },
                              { $gt: [{ $size: '$pendingCleanupRevisions' }, 0] }
                            ]
                          },
                          '$pendingCleanupRevisions',
                          '$$REMOVE'
                        ]
                      }
                    ]
                  },
                  createTime: { $ifNull: ['$createTime', recordToPublish.createTime] }
                }
              },
              {
                $set: {
                  type: { $literal: record.type },
                  pluginId: { $literal: record.pluginId },
                  version: { $literal: record.version },
                  etag: { $literal: record.etag },
                  source: { $literal: record.source },
                  filename: { $literal: record.filename },
                  publishId: { $literal: record.publishId },
                  engines: record.engines?.pluginServer ? { $literal: record.engines } : '$$REMOVE',
                  updateTime: record.updateTime
                }
              },
              {
                $unset: [
                  'tool',
                  'downloadObjectKey',
                  'downloadUrl',
                  'readmeUrl',
                  'readmeUrls',
                  'size'
                ]
              }
            ],
            {
              strict: false,
              upsert: true,
              setDefaultsOnInsert: false
            }
          );
          committed = true;

          this.invalidateToolCache({
            pluginId: record.pluginId,
            version: record.version
          });

          if (existing) {
            // 将单文档原子暂存的旧 revision 尽快提升到独立回收队列并清空暂存字段；
            // 若此处瞬时失败，记录已持久化在 marketplace_tools.pendingCleanupRevisions，后续扫表或写删会自动续推。
            await this.safeFlushPendingSupersededRevisions({
              pluginId: record.pluginId,
              version: record.version
            });
            shouldScheduleCleanupWakeup = true;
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

    await this.safeCleanupDueSupersededRevisions({
      pluginId: record.pluginId,
      version: record.version
    });
    if (shouldScheduleCleanupWakeup && this.supersededCleanupDelayMs > 0) {
      this.scheduleSupersededCleanupWakeup({
        pluginId: record.pluginId,
        version: record.version
      });
    }

    return publishedRecord;
  }

  invalidateToolCache(filter?: { pluginId?: string; version?: string }) {
    global.marketplacePluginIndexCacheVersion =
      (global.marketplacePluginIndexCacheVersion ?? 0) + 1;
    getIndexCache().clear();
    getIndexInflight().clear();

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
      !MARKETPLACE_PLUGIN_TYPES.includes(parsedPkg.info.type as MarketplacePluginType)
    ) {
      throw new Error(`Parse marketplace pkg failed: ${index.pluginId}@${index.version}`);
    }

    const tool = parsedPkg.info as ToolDetailType;
    const engines = tool.engines?.pluginServer ? tool.engines : index.engines;
    return MarketplaceToolManifestZodSchema.parse({
      type: parsedPkg.info.type,
      pluginId: index.pluginId,
      version: index.version,
      etag: index.etag,
      source: getIndexSource(index),
      publishId: index.publishId,
      ...(engines ? { engines } : {}),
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
  ): Promise<boolean> {
    try {
      await deleteObjectFromS3(objectKey);
      return true;
    } catch (error) {
      logger.error(logMessage, {
        ...meta,
        objectKey,
        error
      });
      return false;
    }
  }

  /**
   * 持久化记录被覆盖的旧 revision 与服务端基准最早回收时间（保留已有更晚的 deleteAfter，不缩短缓存宽限期）。
   */
  private async enqueueSupersededRevisionCleanup(
    candidate: Pick<
      MarketplaceToolIndexSchemaType,
      'pluginId' | 'version' | 'etag' | 'source' | 'filename' | 'publishId'
    > & {
      deleteAfter?: Date;
    }
  ): Promise<boolean> {
    const cleanupKey = getMarketplaceRevisionCleanupKey(candidate);
    const targetDeleteAfter = candidate.deleteAfter ?? {
      $add: ['$$NOW', this.supersededCleanupDelayMs]
    };

    try {
      await MongoMarketplaceRevisionCleanup.updateOne(
        { _id: cleanupKey },
        [
          {
            $set: {
              pluginId: { $literal: candidate.pluginId },
              version: { $literal: candidate.version },
              etag: { $literal: candidate.etag },
              source: candidate.source !== undefined ? { $literal: candidate.source } : '$$REMOVE',
              filename:
                candidate.filename !== undefined ? { $literal: candidate.filename } : '$$REMOVE',
              publishId:
                candidate.publishId !== undefined ? { $literal: candidate.publishId } : '$$REMOVE',
              deleteAfter: {
                $cond: [
                  { $eq: [{ $type: '$deleteAfter' }, 'date'] },
                  { $max: ['$deleteAfter', targetDeleteAfter] },
                  targetDeleteAfter
                ]
              },
              createTime: { $ifNull: ['$createTime', '$$NOW'] }
            }
          }
        ],
        {
          upsert: true,
          setDefaultsOnInsert: false
        }
      );
      return true;
    } catch (error) {
      logger.error('Persist superseded marketplace revision cleanup record failed', {
        pluginId: candidate.pluginId,
        version: candidate.version,
        publishId: candidate.publishId,
        error
      });
      return false;
    }
  }

  private async promotePendingCleanupEntries(
    rawEntries: unknown[],
    { throwOnFailure = false }: { throwOnFailure?: boolean } = {}
  ): Promise<MarketplacePendingCleanupRevisionType[]> {
    const promoted: MarketplacePendingCleanupRevisionType[] = [];

    for (const rawEntry of rawEntries) {
      const parsed = MarketplacePendingCleanupRevisionZodSchema.safeParse(rawEntry);
      if (!parsed.success) {
        logger.warning('Invalid pending superseded marketplace revision skipped', {
          error: parsed.error
        });
        continue;
      }

      const enqueued = await this.enqueueSupersededRevisionCleanup(parsed.data);
      if (!enqueued) {
        if (throwOnFailure) {
          throw new Error(
            `Persist pending superseded marketplace revision cleanup failed: ${parsed.data.pluginId}@${parsed.data.version}`
          );
        }
        continue;
      }

      promoted.push(parsed.data);
    }

    return promoted;
  }

  /**
   * 将原子暂存在 `marketplace_tools.pendingCleanupRevisions` 的旧 revision 提升到独立回收集合
   * `marketplace_revision_cleanups`，并按精确匹配安全裁剪已提升条目（为空时移除字段）。
   */
  async flushPendingSupersededRevisions(
    filter: {
      pluginId?: string;
      version?: string;
      limit?: number;
      throwOnFailure?: boolean;
    } = {}
  ): Promise<number> {
    const limit = Math.max(1, filter.limit ?? DEFAULT_SUPERSEDED_CLEANUP_BATCH_LIMIT);
    const docs = await MongoMarketplaceTool.find(
      {
        ...(filter.pluginId ? { pluginId: filter.pluginId } : {}),
        ...(filter.version ? { version: filter.version } : {}),
        'pendingCleanupRevisions.deleteAfter': { $gte: new Date(0) }
      },
      {
        pluginId: 1,
        version: 1,
        pendingCleanupRevisions: 1
      }
    )
      .limit(limit)
      .lean();

    let promotedCount = 0;

    for (const doc of docs) {
      const rawEntries = Array.isArray(doc.pendingCleanupRevisions)
        ? doc.pendingCleanupRevisions
        : [];
      if (rawEntries.length === 0) continue;

      const promotedEntries = await this.promotePendingCleanupEntries(rawEntries, {
        throwOnFailure: filter.throwOnFailure
      });
      if (promotedEntries.length === 0) continue;

      promotedCount += promotedEntries.length;

      const promotedMatchers = promotedEntries.map((entry) => ({
        $and: [
          { $eq: ['$$item.pluginId', { $literal: entry.pluginId }] },
          { $eq: ['$$item.version', { $literal: entry.version }] },
          { $eq: ['$$item.etag', { $literal: entry.etag }] },
          { $eq: [{ $ifNull: ['$$item.source', ''] }, { $literal: entry.source ?? '' }] },
          { $eq: [{ $ifNull: ['$$item.filename', ''] }, { $literal: entry.filename ?? '' }] },
          { $eq: [{ $ifNull: ['$$item.publishId', ''] }, { $literal: entry.publishId ?? '' }] },
          { $eq: ['$$item.deleteAfter', entry.deleteAfter] }
        ]
      }));

      try {
        await MongoMarketplaceTool.updateOne(
          {
            pluginId: doc.pluginId,
            version: doc.version,
            'pendingCleanupRevisions.deleteAfter': { $gte: new Date(0) }
          },
          [
            {
              $set: {
                pendingCleanupRevisions: {
                  $let: {
                    vars: {
                      remaining: {
                        $filter: {
                          input: {
                            $cond: [
                              { $isArray: '$pendingCleanupRevisions' },
                              '$pendingCleanupRevisions',
                              []
                            ]
                          },
                          as: 'item',
                          cond: {
                            $not: [{ $or: promotedMatchers }]
                          }
                        }
                      }
                    },
                    in: {
                      $cond: [{ $gt: [{ $size: '$$remaining' }, 0] }, '$$remaining', '$$REMOVE']
                    }
                  }
                }
              }
            }
          ]
        );
      } catch (error) {
        logger.warning('Prune promoted pending superseded marketplace revisions failed', {
          pluginId: doc.pluginId,
          version: doc.version,
          promotedCount: promotedEntries.length,
          error
        });
      }
    }

    return promotedCount;
  }

  private async safeFlushPendingSupersededRevisions(filter: {
    pluginId?: string;
    version?: string;
    limit?: number;
  }) {
    try {
      await this.flushPendingSupersededRevisions(filter);
    } catch (error) {
      logger.warning('Flush pending superseded marketplace revisions failed', {
        ...filter,
        error
      });
    }
  }

  private scheduleSupersededCleanupWakeup(filter: { pluginId: string; version: string }) {
    const timer = setTimeout(() => {
      void this.safeCleanupDueSupersededRevisions(filter);
    }, this.supersededCleanupDelayMs);

    timer.unref?.();
  }

  private async safeCleanupDueSupersededRevisions(filter: {
    pluginId?: string;
    version?: string;
    limit?: number;
  }) {
    try {
      await this.cleanupDueSupersededRevisions(filter);
    } catch (error) {
      logger.warning('Cleanup due superseded marketplace revisions failed', {
        ...filter,
        error
      });
    }
  }

  /**
   * 跨进程原子认领并回收已过缓存宽限期（deleteAfter <= $$NOW）的旧版本 S3 对象。
   * 回收前先将单文档暂存的旧 revision 提升入队，再复核权威索引；若索引查询或任一 S3 删除失败，保留任务文档待认领租约过期后自动重试。
   */
  async cleanupDueSupersededRevisions(
    filter: { pluginId?: string; version?: string; limit?: number } = {}
  ): Promise<number> {
    const limit = Math.max(1, filter.limit ?? DEFAULT_SUPERSEDED_CLEANUP_BATCH_LIMIT);
    await this.safeFlushPendingSupersededRevisions({
      pluginId: filter.pluginId,
      version: filter.version,
      limit
    });

    let attempts = 0;
    let completedCount = 0;

    while (attempts < limit) {
      const claimToken = randomUUID();
      const claimedRaw = await MongoMarketplaceRevisionCleanup.findOneAndUpdate(
        {
          ...(filter.pluginId ? { pluginId: filter.pluginId } : {}),
          ...(filter.version ? { version: filter.version } : {}),
          $expr: {
            $and: [
              { $lte: ['$deleteAfter', '$$NOW'] },
              {
                $or: [
                  { $ne: [{ $type: '$claimedUntil' }, 'date'] },
                  { $lte: ['$claimedUntil', '$$NOW'] }
                ]
              }
            ]
          }
        },
        [
          {
            $set: {
              claimedUntil: { $add: ['$$NOW', SUPERSEDED_REVISION_CLEANUP_CLAIM_TTL_MS] },
              claimToken: { $literal: claimToken }
            }
          }
        ],
        {
          sort: { deleteAfter: 1 },
          returnDocument: 'after'
        }
      ).lean();

      if (!claimedRaw) {
        break;
      }

      attempts += 1;

      let task: ReturnType<typeof MarketplaceRevisionCleanupZodSchema.parse>;
      try {
        task = MarketplaceRevisionCleanupZodSchema.parse(claimedRaw);
      } catch (error) {
        logger.warning('Invalid marketplace revision cleanup record skipped', {
          error
        });
        continue;
      }

      const completed = await this.cleanupSupersededRevision(task);
      if (!completed) {
        continue;
      }

      completedCount += 1;
      try {
        await MongoMarketplaceRevisionCleanup.deleteOne({
          _id: task._id,
          claimToken
        });
      } catch (error) {
        logger.warning('Delete completed marketplace revision cleanup record failed', {
          pluginId: task.pluginId,
          version: task.version,
          publishId: task.publishId,
          error
        });
      }
    }

    return completedCount;
  }

  /** 回收被覆盖旧版本的 S3 对象，回收前复核权威索引并跳过与当前活跃索引重合的键或前缀；仅当复核与全部必要删除均成功时返回 true。 */
  private async cleanupSupersededRevision(
    candidate: Pick<
      MarketplaceToolIndexSchemaType,
      'pluginId' | 'version' | 'etag' | 'source' | 'filename' | 'publishId'
    >
  ): Promise<boolean> {
    let activeIndex: MarketplaceToolIndexSchemaType | null = null;
    try {
      const activeRaw = await MongoMarketplaceTool.findOne({
        pluginId: candidate.pluginId,
        version: candidate.version
      }).lean();
      activeIndex = activeRaw ? MarketplaceToolIndexZodSchema.parse(activeRaw) : null;
    } catch (error) {
      // 无法确认当前权威索引指向时跳过回收并保留任务待重试，避免误删仍被活跃索引引用的对象。
      logger.warning(
        'Skip superseded marketplace revision cleanup because active index check failed',
        {
          pluginId: candidate.pluginId,
          version: candidate.version,
          publishId: candidate.publishId,
          error
        }
      );
      return false;
    }

    const candidateManifestKey = getToolManifestObjectKey(candidate);
    const candidatePkgKey = getPkgObjectKey(candidate);
    const candidateAssetPrefix = getPluginAssetPrefix({
      source: candidate.source,
      pluginId: candidate.pluginId,
      version: candidate.version,
      etag: candidate.etag,
      publishId: candidate.publishId
    });

    const protectedManifestKeys = new Set<string>();
    const protectedPkgKeys = new Set<string>();
    const protectedAssetPrefixes: string[] = [];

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

    const tasks: Array<Promise<boolean>> = [];
    if (!protectedManifestKeys.has(candidateManifestKey)) {
      tasks.push(
        this.safeDeleteObject(candidateManifestKey, 'Delete old marketplace tool manifest failed', {
          pluginId: candidate.pluginId,
          version: candidate.version,
          etag: candidate.etag
        })
      );
    }
    if (!protectedPkgKeys.has(candidatePkgKey)) {
      tasks.push(
        this.safeDeleteObject(candidatePkgKey, 'Delete old marketplace tool pkg failed', {
          pluginId: candidate.pluginId,
          version: candidate.version,
          etag: candidate.etag
        })
      );
    }
    const assetPrefixProtected = protectedAssetPrefixes.some(
      (prefix) => candidateAssetPrefix === prefix || prefix.startsWith(`${candidateAssetPrefix}/`)
    );
    if (!assetPrefixProtected) {
      tasks.push(
        this.deleteToolAssets({
          source: candidate.source,
          pluginId: candidate.pluginId,
          version: candidate.version,
          etag: candidate.etag,
          publishId: candidate.publishId
        })
      );
    }

    const results = await Promise.all(tasks);
    return results.every(Boolean);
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
    const tasks: Array<Promise<boolean>> = [];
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
  }): Promise<boolean> {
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
        return false;
      }
      return true;
    } catch (error) {
      logger.error('Delete old marketplace tool assets failed', {
        pluginId,
        version,
        etag,
        error
      });
      return false;
    }
  }
}

export const pluginRepo = new PluginRepo();

/**
 * 启动进程级单例定期回收任务，在副本重启或无后续写流量时按期清扫已过缓存宽限期的旧版本 S3 对象。
 */
export const startSupersededRevisionCleanupSweeper = (
  intervalMs = SUPERSEDED_REVISION_CLEANUP_SWEEP_INTERVAL_MS
) => {
  if (global.marketplaceSupersededRevisionCleanupSweeper) {
    return global.marketplaceSupersededRevisionCleanupSweeper;
  }

  const runSweep = () => {
    void pluginRepo.cleanupDueSupersededRevisions().catch((error) => {
      logger.warning('Periodic cleanup of superseded marketplace revisions failed', {
        error
      });
    });
  };

  runSweep();

  const timer = setInterval(runSweep, Math.max(1_000, intervalMs));
  timer.unref?.();
  global.marketplaceSupersededRevisionCleanupSweeper = timer;
  return timer;
};
