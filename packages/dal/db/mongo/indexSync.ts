import { mongo, type Mongoose } from 'mongoose';
import { DbConfigurationError } from '../errors';
import type { DbDatasource, DbLogger } from '../types';
import {
  deriveMongoIndexName,
  validateMongoCollectionIndexes,
  type MongoCollectionDefinition,
  type MongoCollectionIndexDef
} from './collection';

const MANAGED_INDEX_PREFIX = 'fg_';

const silentLogger: DbLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined
};

export type LiveMongoIndexSpec = {
  name?: string;
  key?: Record<string, unknown>;
  unique?: boolean;
  sparse?: boolean;
  hidden?: boolean;
  expireAfterSeconds?: number;
  partialFilterExpression?: unknown;
  collation?: Record<string, unknown>;
  weights?: Record<string, unknown>;
  default_language?: string;
  language_override?: string;
  textIndexVersion?: number;
};

export type ExpectedMongoIndexOptions = Pick<
  LiveMongoIndexSpec,
  | 'unique'
  | 'sparse'
  | 'expireAfterSeconds'
  | 'partialFilterExpression'
  | 'collation'
  | 'weights'
  | 'default_language'
  | 'language_override'
>;

export type MongoIndexSyncReport = {
  created: Array<{ collection: string; indexName: string }>;
  skippedExisting: Array<{ collection: string; indexName: string; matchedLiveName: string }>;
  ttlUpdated: Array<{ collection: string; indexName: string; expireAfterSeconds: number }>;
  optionDriftWarnings: Array<{ collection: string; indexName: string; reason: string }>;
  errors: Array<{ collection: string; indexName: string; error: string }>;
};

export type MongoIndexInspectReport = {
  missingIndexes: Array<{ collection: string; indexName: string }>;
  optionMismatches: Array<{
    collection: string;
    indexName: string;
    liveName: string;
    reason: string;
  }>;
  extraManagedIndexes: Array<{ collection: string; indexName: string }>;
  legacyOrCustomerIndexes: Array<{ collection: string; indexName: string }>;
};

export type MongoIndexRequirement = {
  key: Record<string, unknown>;
  /** 显式声明替代索引的预期选项签名（普通索引可省略或传 `{}`），防止受限 partial/unique 索引误判为已就绪的全量替代索引。 */
  options?: ExpectedMongoIndexOptions;
};

export type DropMongoIndexResult = {
  collection: string;
  indexName: string;
  status: 'dropped' | 'missing' | 'skipped_mismatch' | 'skipped_prerequisite_not_ready';
  reason?: string;
};

const isPlainRecord = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  if (
    value instanceof Date ||
    value instanceof RegExp ||
    Buffer.isBuffer(value) ||
    ArrayBuffer.isView(value)
  ) {
    return false;
  }
  const record = value as { _bsontype?: unknown; toBSON?: unknown };
  return typeof record._bsontype !== 'string' && typeof record.toBSON !== 'function';
};

/**
 * 递归规范化普通对象的键序并剔除 `undefined` 字段，同时原样保留所有 BSON/Buffer/toBSON/Date/RegExp 实例，
 * 确保后续交由 MongoDB 驱动官方 `BSON.serialize` 生成与实际写入库内完全一致的线缆字节。
 */
const canonicalizeForBson = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(canonicalizeForBson);
  }
  if (isPlainRecord(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const entry = value[key];
      if (entry !== undefined) {
        sorted[key] = canonicalizeForBson(entry);
      }
    }
    return sorted;
  }
  return value;
};

const serializeCanonicalBsonHex = (value: unknown): string => {
  if (value === undefined) {
    return '__undefined__';
  }
  return Buffer.from(mongo.BSON.serialize({ v: canonicalizeForBson(value) })).toString('hex');
};

const deepEqualNormalized = (a: unknown, b: unknown): boolean =>
  serializeCanonicalBsonHex(a) === serializeCanonicalBsonHex(b);

const isTextIndexSpec = ({
  key,
  weights,
  textIndexVersion
}: {
  key: Record<string, unknown>;
  weights?: Record<string, unknown>;
  textIndexVersion?: number;
}): boolean =>
  key._fts === 'text' ||
  typeof textIndexVersion === 'number' ||
  (weights !== undefined && Object.keys(weights).length > 0) ||
  Object.values(key).some((order) => order === 'text');

/**
 * 将 MongoDB `collation` 归一化为可比对结构。
 *
 * 忽略服务端 ICU `version` 元数据，并补齐 MongoDB 文档默认项；未配置或 `locale === 'simple'`
 * 统一归一化为 `undefined`，确保声明态与 `listIndexes()` 返回态双向严格等价。
 */
const normalizeCollation = (collation: unknown): Record<string, unknown> | undefined => {
  if (collation === undefined || collation === null || typeof collation !== 'object') {
    return undefined;
  }
  const raw = collation as Record<string, unknown>;
  if (typeof raw.locale !== 'string' || raw.locale.trim().length === 0 || raw.locale === 'simple') {
    return undefined;
  }

  const { version: _ignoredVersion, ...rest } = raw;
  return canonicalizeForBson({
    caseLevel: false,
    caseFirst: 'off',
    strength: 3,
    numericOrdering: false,
    alternate: 'non-ignorable',
    maxVariable: 'punct',
    normalization: false,
    backwards: false,
    ...rest
  }) as Record<string, unknown>;
};

/**
 * 归一化 text 索引权重映射；非 text 索引返回 `undefined`。
 */
const normalizeTextWeights = ({
  key,
  weights,
  textIndexVersion
}: {
  key: Record<string, unknown>;
  weights?: Record<string, unknown>;
  textIndexVersion?: number;
}): Record<string, number> | undefined => {
  if (!isTextIndexSpec({ key, weights, textIndexVersion })) {
    return undefined;
  }

  const normalized: Record<string, number> = {};
  for (const [field, order] of Object.entries(key)) {
    if (order === 'text' && field !== '_fts') {
      normalized[field] = 1;
    }
  }
  if (weights !== undefined) {
    for (const [field, weight] of Object.entries(weights)) {
      if (weight !== undefined) {
        normalized[field] = Number(weight);
      }
    }
  }

  return canonicalizeForBson(normalized) as Record<string, number>;
};

/**
 * 将 Mongo 索引 key（含带前导/尾随列的复合 `text` 索引 `_fts`/`_ftsx` + `weights`）归一化为可比对签名。
 */
const buildNormalizedMongoKeySignature = ({
  key,
  weights
}: {
  key: Record<string, unknown>;
  weights?: Record<string, unknown>;
}): string => {
  const skeleton: Array<[string, unknown]> = [];
  const textFields: string[] = [];
  let insertedTextPlaceholder = false;

  for (const [field, order] of Object.entries(key)) {
    if (field === '_ftsx') {
      continue;
    }
    if ((field === '_fts' && order === 'text') || order === 'text') {
      if (!insertedTextPlaceholder) {
        skeleton.push(['$text', 'text']);
        insertedTextPlaceholder = true;
      }
      if (field !== '_fts') {
        textFields.push(field);
      }
      continue;
    }
    skeleton.push([field, order]);
  }

  if (weights !== undefined && Object.keys(weights).length > 0) {
    if (!insertedTextPlaceholder) {
      skeleton.push(['$text', 'text']);
    }
    for (const field of Object.keys(weights)) {
      if (!textFields.includes(field)) {
        textFields.push(field);
      }
    }
  }

  return JSON.stringify({
    skeleton,
    text: textFields.sort()
  });
};

/**
 * 校验除 TTL (`expireAfterSeconds`) 外的所有索引关键选项是否完全等价。
 *
 * 无论声明侧是否省略选项，都会与现网值做双向比对（例如声明为全量索引但现网带有
 * `partialFilterExpression` / `unique` / `sparse` / `collation`，必须判为漂移而绝不静默放行）。
 */
const detectNonTtlOptionDrift = ({
  declared,
  live,
  ignoreHidden = false
}: {
  declared: MongoCollectionIndexDef;
  live: LiveMongoIndexSpec;
  ignoreHidden?: boolean;
}): string | undefined => {
  const opts = declared.options as ExpectedMongoIndexOptions | undefined;
  const declaredKey = declared.key as Record<string, unknown>;
  const liveKey = live.key ?? {};

  if (!ignoreHidden && Boolean(live.hidden)) {
    return 'live index is hidden';
  }

  const declaredUnique = Boolean(opts?.unique);
  const liveUnique = Boolean(live.unique);
  if (declaredUnique !== liveUnique) {
    return `unique mismatch (declared=${declaredUnique}, live=${liveUnique})`;
  }

  const declaredSparse = Boolean(opts?.sparse);
  const liveSparse = Boolean(live.sparse);
  if (declaredSparse !== liveSparse) {
    return `sparse mismatch (declared=${declaredSparse}, live=${liveSparse})`;
  }

  const declaredPartial = opts?.partialFilterExpression;
  const livePartial = live.partialFilterExpression;
  if (
    (declaredPartial === undefined) !== (livePartial === undefined) ||
    (declaredPartial !== undefined && !deepEqualNormalized(declaredPartial, livePartial))
  ) {
    return 'partialFilterExpression mismatch';
  }

  const declaredCollation = normalizeCollation(opts?.collation);
  const liveCollation = normalizeCollation(live.collation);
  if (
    (declaredCollation === undefined) !== (liveCollation === undefined) ||
    (declaredCollation !== undefined && !deepEqualNormalized(declaredCollation, liveCollation))
  ) {
    return 'collation mismatch';
  }

  const declaredWeights = normalizeTextWeights({
    key: declaredKey,
    weights: opts?.weights
  });
  const liveWeights = normalizeTextWeights({
    key: liveKey,
    weights: live.weights,
    textIndexVersion: live.textIndexVersion
  });
  if (
    (declaredWeights === undefined) !== (liveWeights === undefined) ||
    (declaredWeights !== undefined && !deepEqualNormalized(declaredWeights, liveWeights))
  ) {
    return 'weights mismatch';
  }

  const isText = declaredWeights !== undefined || liveWeights !== undefined;
  const declaredDefaultLanguage = isText
    ? (opts?.default_language ?? 'english')
    : opts?.default_language;
  const liveDefaultLanguage = isText ? (live.default_language ?? 'english') : live.default_language;
  if (declaredDefaultLanguage !== liveDefaultLanguage) {
    return `default_language mismatch (declared=${String(declaredDefaultLanguage)}, live=${String(liveDefaultLanguage)})`;
  }

  const declaredLanguageOverride = isText
    ? (opts?.language_override ?? 'language')
    : opts?.language_override;
  const liveLanguageOverride = isText
    ? (live.language_override ?? 'language')
    : live.language_override;
  if (declaredLanguageOverride !== liveLanguageOverride) {
    return `language_override mismatch (declared=${String(declaredLanguageOverride)}, live=${String(liveLanguageOverride)})`;
  }

  return undefined;
};

/**
 * 校验声明索引与现网索引的完整定义等价性（包含 TTL、partial、unique、sparse、collation 与 text 配置）。
 */
const detectCriticalOptionDrift = ({
  declared,
  live,
  ignoreHidden = false
}: {
  declared: MongoCollectionIndexDef;
  live: LiveMongoIndexSpec;
  ignoreHidden?: boolean;
}): string | undefined => {
  const nonTtlDrift = detectNonTtlOptionDrift({ declared, live, ignoreHidden });
  if (nonTtlDrift !== undefined) {
    return nonTtlDrift;
  }

  const declaredTtl = declared.options?.expireAfterSeconds;
  const liveTtl = live.expireAfterSeconds;
  if (declaredTtl !== liveTtl) {
    return `expireAfterSeconds mismatch (declared=${String(declaredTtl)}, live=${String(liveTtl)})`;
  }

  return undefined;
};

/**
 * 判断现网候选索引是否仅存在可通过 `collMod` 原地更新的 TTL 数值漂移。
 */
const isTtlOnlyDrift = ({
  declared,
  live
}: {
  declared: MongoCollectionIndexDef;
  live: LiveMongoIndexSpec;
}): boolean => {
  const declaredTtl = declared.options?.expireAfterSeconds;
  if (
    declaredTtl === undefined ||
    live.expireAfterSeconds === undefined ||
    live.expireAfterSeconds === declaredTtl
  ) {
    return false;
  }
  return detectNonTtlOptionDrift({ declared, live }) === undefined;
};

/**
 * 判断同 key 异名的两份索引在 MongoDB 中能否合法共存：
 * - 单集合只允许一条 text 索引，无法共存；
 * - 仅当 `partialFilterExpression` 或 `collation` 不同时，MongoDB 允许同 key 多索引共存；
 * - 其余仅 `unique` / `sparse` / `expireAfterSeconds` 不同的同 key 索引互斥（Error 85）。
 */
const canCoexistOnSameKey = ({
  declared,
  live
}: {
  declared: MongoCollectionIndexDef;
  live: LiveMongoIndexSpec;
}): boolean => {
  const opts = declared.options as ExpectedMongoIndexOptions | undefined;
  const declaredIsText = isTextIndexSpec({
    key: declared.key as Record<string, unknown>,
    weights: opts?.weights
  });
  const liveIsText = isTextIndexSpec({
    key: live.key ?? {},
    weights: live.weights,
    textIndexVersion: live.textIndexVersion
  });
  if (declaredIsText || liveIsText) {
    return false;
  }

  const declaredPartial = opts?.partialFilterExpression;
  const livePartial = live.partialFilterExpression;
  const partialDiffers =
    (declaredPartial === undefined) !== (livePartial === undefined) ||
    (declaredPartial !== undefined && !deepEqualNormalized(declaredPartial, livePartial));
  if (partialDiffers) {
    return true;
  }

  const declaredCollation = normalizeCollation(opts?.collation);
  const liveCollation = normalizeCollation(live.collation);
  return (
    (declaredCollation === undefined) !== (liveCollation === undefined) ||
    (declaredCollation !== undefined && !deepEqualNormalized(declaredCollation, liveCollation))
  );
};

const indexLiveSpecs = (
  liveIndexes: readonly LiveMongoIndexSpec[]
): {
  liveBySignature: Map<string, LiveMongoIndexSpec[]>;
  liveByName: Map<string, LiveMongoIndexSpec>;
} => {
  const liveBySignature = new Map<string, LiveMongoIndexSpec[]>();
  const liveByName = new Map<string, LiveMongoIndexSpec>();

  for (const live of liveIndexes) {
    if (live.name !== undefined) {
      liveByName.set(live.name, live);
    }
    if (live.key === undefined) {
      continue;
    }
    const sig = buildNormalizedMongoKeySignature({
      key: live.key,
      weights: live.weights
    });
    const list = liveBySignature.get(sig);
    if (list !== undefined) {
      list.push(live);
    } else {
      liveBySignature.set(sig, [live]);
    }
  }

  return { liveBySignature, liveByName };
};

const pickPreferredCandidate = ({
  candidates,
  preferredName,
  predicate
}: {
  candidates: readonly LiveMongoIndexSpec[];
  preferredName: string;
  predicate: (live: LiveMongoIndexSpec) => boolean;
}): LiveMongoIndexSpec | undefined => {
  const matching = candidates.filter(predicate);
  if (matching.length === 0) {
    return undefined;
  }
  return matching.find((candidate) => candidate.name === preferredName) ?? matching[0];
};

const unwrapBsonNumber = (value: unknown): unknown => {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  const record = value as { _bsontype?: unknown; value?: unknown; toNumber?: () => number };
  if (record._bsontype === 'Int32' || record._bsontype === 'Double') {
    return typeof record.value === 'number' ? record.value : value;
  }
  if (record._bsontype === 'Long' && typeof record.toNumber === 'function') {
    return record.toNumber();
  }
  return value;
};

const getMongoErrorCode = (error: unknown): number | undefined => {
  if (error === null || error === undefined || typeof error !== 'object') {
    return undefined;
  }
  const code = unwrapBsonNumber((error as { code?: unknown }).code);
  return typeof code === 'number' ? code : undefined;
};

const unwrapBsonNumberRecord = (value: unknown): Record<string, unknown> | undefined => {
  if (value === null || value === undefined || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = unwrapBsonNumber(v);
  }
  return out;
};

/**
 * 还原 `listIndexes({ promoteValues: false, promoteLongs: false, promoteBuffers: false })` 返回的顶层索引标量元数据
 * （`key`、`expireAfterSeconds`、`textIndexVersion`、`weights`、`collation`），同时完整保留 `partialFilterExpression`
 * 内的原始 BSON 类型（`Int32`/`Double`/`Long`/`Binary` 子类型等），确保按驱动实际写入的 BSON 表示精确比对。
 */
const normalizeRawLiveIndexSpec = (raw: Record<string, unknown>): LiveMongoIndexSpec => {
  const normalized: Record<string, unknown> = { ...raw };
  if (raw.key !== undefined) {
    normalized.key = unwrapBsonNumberRecord(raw.key) ?? raw.key;
  }
  if (raw.expireAfterSeconds !== undefined) {
    normalized.expireAfterSeconds = unwrapBsonNumber(raw.expireAfterSeconds);
  }
  if (raw.textIndexVersion !== undefined) {
    normalized.textIndexVersion = unwrapBsonNumber(raw.textIndexVersion);
  }
  if (raw.weights !== undefined) {
    normalized.weights = unwrapBsonNumberRecord(raw.weights) ?? raw.weights;
  }
  if (raw.collation !== undefined) {
    normalized.collation = unwrapBsonNumberRecord(raw.collation) ?? raw.collation;
  }
  return normalized as LiveMongoIndexSpec;
};

const listCollectionIndexesSafe = async (
  client: Mongoose,
  collectionName: string
): Promise<LiveMongoIndexSpec[]> => {
  const db = client.connection.db;
  if (db === undefined) {
    throw new DbConfigurationError('MongoDB connection is not established');
  }
  try {
    const nativeCol = db.collection(collectionName) as unknown as {
      listIndexes?: (options?: Record<string, unknown>) => { toArray: () => Promise<unknown[]> };
      indexes: () => Promise<unknown[]>;
    };
    const rawIndexes =
      typeof nativeCol.listIndexes === 'function'
        ? await nativeCol
            .listIndexes({
              promoteValues: false,
              promoteLongs: false,
              promoteBuffers: false
            })
            .toArray()
        : await nativeCol.indexes();
    return rawIndexes.map((item) => normalizeRawLiveIndexSpec(item as Record<string, unknown>));
  } catch (error) {
    // 集合尚未建库时（NamespaceNotFound = 26）视为零索引
    if (getMongoErrorCode(error) === 26) {
      return [];
    }
    throw error;
  }
};

const resolveDesiredIndexes = (
  collection: MongoCollectionDefinition<any>
): readonly MongoCollectionIndexDef[] => {
  const dynamic = collection.resolveDynamicIndexes?.() ?? [];
  const combined = [...collection.indexes, ...dynamic];
  if (dynamic.length > 0) {
    validateMongoCollectionIndexes({
      collectionName: collection.name,
      indexes: combined
    });
  }
  return combined;
};

const sleepMs = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * MongoDB 后台异步「只增补建」索引同步器（绝不在启动期自动删除任何索引）。
 *
 * - 支持分布式锁（防多副本 Pod 启动惊群）；
 * - 按 `key + 完整 options` 遍历同 key 全部现网候选索引（兼容同 key 多 partial/collation 共存、
 *   复合 `text` 索引与未带 `fg_` 前缀的存量冻结索引），绝不让现网 partial/unique/sparse 索引掩盖缺失的全量索引；
 * - 遇到 Error 285（`IndexBuildAlreadyInProgress`）时按退避轮询等待而非崩溃；
 * - 可选 `allowCollModTtl: true` 时，对仅 `expireAfterSeconds` 漂移的 TTL 索引走 `collMod` 原地更新。
 */
export const syncMongoCollectionIndexes = async ({
  client,
  collections,
  datasource,
  allowCollModTtl = false,
  max285Retries = 10,
  retryDelayMs = 1_000,
  logger = silentLogger
}: {
  client: Mongoose;
  collections: readonly MongoCollectionDefinition<any>[];
  datasource?: DbDatasource;
  allowCollModTtl?: boolean;
  max285Retries?: number;
  retryDelayMs?: number;
  logger?: DbLogger;
}): Promise<MongoIndexSyncReport> => {
  const targetCollections =
    datasource === undefined
      ? collections
      : collections.filter((col) => col.datasource === datasource);

  const db = client.connection.db;
  if (db === undefined) {
    throw new DbConfigurationError('MongoDB connection is not established');
  }

  const report: MongoIndexSyncReport = {
    created: [],
    skippedExisting: [],
    ttlUpdated: [],
    optionDriftWarnings: [],
    errors: []
  };

  for (const collection of targetCollections) {
    let desiredIndexes: readonly MongoCollectionIndexDef[];
    let liveIndexes: LiveMongoIndexSpec[];
    try {
      desiredIndexes = resolveDesiredIndexes(collection);
      if (desiredIndexes.length === 0) {
        continue;
      }
      liveIndexes = await listCollectionIndexesSafe(client, collection.name);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      report.errors.push({ collection: collection.name, indexName: '*', error: message });
      logger.error('Failed to inspect Mongo collection indexes during startup sync', {
        collection: collection.name,
        error
      });
      continue;
    }

    const { liveBySignature, liveByName } = indexLiveSpecs(liveIndexes);
    const nativeCollection = db.collection(collection.name);

    for (const declared of desiredIndexes) {
      const indexName = deriveMongoIndexName(declared);
      const declaredOpts = declared.options as ExpectedMongoIndexOptions | undefined;
      const desiredSig = buildNormalizedMongoKeySignature({
        key: declared.key as Record<string, unknown>,
        weights: declaredOpts?.weights
      });
      const sameKeyCandidates = liveBySignature.get(desiredSig) ?? [];
      const sameNameLive = liveByName.get(indexName);

      // 1. 仅当同 key 候选中存在定义完全等价且非隐藏的现网索引时，才视为已满足并跳过创建。
      const exactMatch = pickPreferredCandidate({
        candidates: sameKeyCandidates,
        preferredName: indexName,
        predicate: (live) => detectCriticalOptionDrift({ declared, live }) === undefined
      });
      if (exactMatch !== undefined) {
        report.skippedExisting.push({
          collection: collection.name,
          indexName,
          matchedLiveName: exactMatch.name ?? indexName
        });
        continue;
      }

      // 2. 允许原地更新 TTL 时，优先匹配仅 expireAfterSeconds 不同的非隐藏候选索引。
      if (allowCollModTtl) {
        const ttlCandidate = pickPreferredCandidate({
          candidates: sameKeyCandidates,
          preferredName: indexName,
          predicate: (live) => isTtlOnlyDrift({ declared, live })
        });
        if (ttlCandidate !== undefined) {
          const liveName = ttlCandidate.name ?? indexName;
          const desiredTtl = declared.options!.expireAfterSeconds!;
          try {
            await db.command({
              collMod: collection.name,
              index: { name: liveName, expireAfterSeconds: desiredTtl }
            });
            ttlCandidate.expireAfterSeconds = desiredTtl;
            report.ttlUpdated.push({
              collection: collection.name,
              indexName: liveName,
              expireAfterSeconds: desiredTtl
            });
            logger.info('Updated Mongo TTL index via collMod', {
              collection: collection.name,
              indexName: liveName,
              expireAfterSeconds: desiredTtl
            });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            report.errors.push({
              collection: collection.name,
              indexName: liveName,
              error: message
            });
            logger.error('Failed to update Mongo TTL index via collMod', {
              collection: collection.name,
              indexName: liveName,
              expireAfterSeconds: desiredTtl,
              error
            });
          }
          continue;
        }
      }

      // 3. 声明索引名已被不同 key 或不同 options 的现网索引占用时，直接记录漂移告警而不伪装跳过。
      if (sameNameLive !== undefined) {
        const liveSig = buildNormalizedMongoKeySignature({
          key: sameNameLive.key ?? {},
          weights: sameNameLive.weights
        });
        const reason =
          liveSig !== desiredSig
            ? `key mismatch on existing index name "${indexName}"`
            : (detectCriticalOptionDrift({ declared, live: sameNameLive }) ?? 'option mismatch');
        report.optionDriftWarnings.push({
          collection: collection.name,
          indexName,
          reason
        });
        logger.warn('Mongo index name already exists with drifted definition (not auto-dropped)', {
          collection: collection.name,
          indexName,
          liveName: sameNameLive.name ?? indexName,
          reason
        });
        continue;
      }

      // 4. 无等价索引且索引名未占用：尝试补建（同 key 异名且可共存的 partial/collation 将共存；
      //    若同 key 互斥导致 Mongo 返回 85/86，则记录选项漂移告警而不误记为 skippedExisting）。
      let createdOk = false;
      for (let attempt = 0; attempt <= max285Retries; attempt += 1) {
        try {
          const createOpts: Record<string, unknown> = {
            ...(declared.options as Record<string, unknown> | undefined),
            ...(declared.options?.unique !== undefined
              ? { unique: Boolean(declared.options.unique) }
              : {}),
            ...(declared.options?.name !== undefined ? { name: declared.options.name } : {})
          };
          await nativeCollection.createIndex(declared.key as any, createOpts as any);
          report.created.push({ collection: collection.name, indexName });
          createdOk = true;
          break;
        } catch (error) {
          const code = getMongoErrorCode(error);
          if (code === 285 && attempt < max285Retries) {
            logger.info('Mongo index build already in progress (285); waiting before retry', {
              collection: collection.name,
              indexName,
              attempt: attempt + 1
            });
            await sleepMs(retryDelayMs);
            continue;
          }
          if (code === 85 || code === 86) {
            report.optionDriftWarnings.push({
              collection: collection.name,
              indexName,
              reason: error instanceof Error ? error.message : String(error)
            });
            logger.warn('Mongo index conflict (85/86) skipped safely during additive sync', {
              collection: collection.name,
              indexName,
              code
            });
            break;
          }
          report.errors.push({
            collection: collection.name,
            indexName,
            error: error instanceof Error ? error.message : String(error)
          });
          logger.error('Failed to create Mongo index during additive sync', {
            collection: collection.name,
            indexName,
            error
          });
          break;
        }
      }

      if (createdOk) {
        const createdSpec: LiveMongoIndexSpec = {
          name: indexName,
          key: declared.key as Record<string, unknown>,
          ...(declared.options as LiveMongoIndexSpec | undefined)
        };
        const existingList = liveBySignature.get(desiredSig);
        if (existingList !== undefined) {
          existingList.push(createdSpec);
        } else {
          liveBySignature.set(desiredSig, [createdSpec]);
        }
        liveByName.set(indexName, createdSpec);
      }
    }
  }

  return report;
};

/**
 * 显式一次性清理单个 Mongo 废弃索引（严禁在普通启动同步循环内调用）。
 *
 * 安全守卫（双保险保护客户 DBA 自建索引）：
 * - 对 `fg_*` 托管索引：允许按名称安全删除（若同时提供 `expectedKey` 也会校验）；
 * - 对无 `fg_` 前缀的存量历史索引：必须显式提供 `expectedKey`；
 * - 无论是否传入 `expectedOptions`，始终强制执行完整历史 option 签名比对
 *   （省略即视为 `unique=false`、`sparse=false`、无 `partialFilterExpression` / `expireAfterSeconds` / `collation`），
 *   只要现网存在任何预期外选项即返回 `skipped_mismatch` 绝不误删。
 */
export const dropManagedMongoIndexIfExists = async ({
  client,
  collectionName,
  indexName,
  expectedKey,
  expectedOptions,
  requiredIndexes,
  apply = true
}: {
  client: Mongoose;
  collectionName: string;
  indexName: string;
  expectedKey?: Record<string, unknown>;
  expectedOptions?: ExpectedMongoIndexOptions;
  /** 可选前置替代索引声明：若旧索引命中删除条件但任一前置替代索引尚未就绪，则拒绝删除并返回 `skipped_prerequisite_not_ready`。 */
  requiredIndexes?: readonly MongoIndexRequirement[];
  apply?: boolean;
}): Promise<DropMongoIndexResult> => {
  if (indexName === '_id_') {
    throw new DbConfigurationError('Cannot drop MongoDB primary _id_ index');
  }
  if (!indexName.startsWith(MANAGED_INDEX_PREFIX) && expectedKey === undefined) {
    throw new DbConfigurationError(
      `Refusing to drop non-fg_ Mongo index "${indexName}" on "${collectionName}" without explicit expectedKey verification`
    );
  }

  const db = client.connection.db;
  if (db === undefined) {
    throw new DbConfigurationError('MongoDB connection is not established');
  }

  const liveIndexes = await listCollectionIndexesSafe(client, collectionName);
  const live = liveIndexes.find((item) => item.name === indexName);
  if (live === undefined) {
    return { collection: collectionName, indexName, status: 'missing' };
  }

  if (expectedKey !== undefined) {
    const expectedSig = buildNormalizedMongoKeySignature({
      key: expectedKey,
      weights: expectedOptions?.weights
    });
    const liveSig = buildNormalizedMongoKeySignature({
      key: live.key ?? {},
      weights: live.weights
    });
    if (expectedSig !== liveSig) {
      return {
        collection: collectionName,
        indexName,
        status: 'skipped_mismatch',
        reason: 'live index key does not match expectedKey'
      };
    }
  }

  const effectiveDeclaredKey = (() => {
    if (expectedKey !== undefined) {
      return expectedKey;
    }
    // 对 fg_* 托管索引省略 expectedKey 时，若现网为 text 索引需按 weights 字段重建基础声明键（默认权重 1），
    // 确保自定义权重/语言等 option 漂移仍会被完整 option 校验捕获。
    if (
      isTextIndexSpec({
        key: live.key ?? {},
        weights: live.weights,
        textIndexVersion: live.textIndexVersion
      })
    ) {
      const reconstructed: Record<string, unknown> = {};
      for (const [field, order] of Object.entries(live.key ?? {})) {
        if (field !== '_fts' && field !== '_ftsx') {
          reconstructed[field] = order;
        }
      }
      for (const field of Object.keys(live.weights ?? {})) {
        reconstructed[field] = 'text';
      }
      return reconstructed;
    }
    return live.key ?? {};
  })();

  // 删除阶段允许清理已被 DBA 先行 hidden 隐藏的旧索引（只要 key 与其余关键选项精确一致）。
  const drift = detectCriticalOptionDrift({
    declared: {
      key: effectiveDeclaredKey as any,
      options: (expectedOptions ?? {}) as any
    },
    live,
    ignoreHidden: true
  });
  if (drift !== undefined) {
    return {
      collection: collectionName,
      indexName,
      status: 'skipped_mismatch',
      reason: drift
    };
  }

  // 若声明了前置替代索引，必须在删除（或 dry-run 判定可删）前确认全部替代索引已构建完成且可供查询规划器使用。
  if (requiredIndexes !== undefined && requiredIndexes.length > 0) {
    for (const requirement of requiredIndexes) {
      const ready = await hasMatchingMongoIndex({
        client,
        collectionName,
        key: requirement.key,
        options: requirement.options
      });
      if (!ready) {
        return {
          collection: collectionName,
          indexName,
          status: 'skipped_prerequisite_not_ready',
          reason: `required replacement index ${JSON.stringify(requirement.key)} is not ready`
        };
      }
    }
  }

  if (!apply) {
    return {
      collection: collectionName,
      indexName,
      status: 'dropped',
      reason: 'dry-run'
    };
  }

  try {
    await db.collection(collectionName).dropIndex(indexName);
    return { collection: collectionName, indexName, status: 'dropped' };
  } catch (error) {
    // 27 = IndexNotFound, 26 = NamespaceNotFound
    const code = getMongoErrorCode(error);
    if (code === 27 || code === 26) {
      return { collection: collectionName, indexName, status: 'missing' };
    }
    throw error;
  }
};

/** 100% 只读的 MongoDB 索引巡检器（绝不建索引也不删索引）。 */
export const inspectMongoIndexes = async ({
  client,
  collections,
  datasource
}: {
  client: Mongoose;
  collections: readonly MongoCollectionDefinition<any>[];
  datasource?: DbDatasource;
}): Promise<MongoIndexInspectReport> => {
  const targetCollections =
    datasource === undefined
      ? collections
      : collections.filter((col) => col.datasource === datasource);

  const report: MongoIndexInspectReport = {
    missingIndexes: [],
    optionMismatches: [],
    extraManagedIndexes: [],
    legacyOrCustomerIndexes: []
  };

  for (const collection of targetCollections) {
    const desiredIndexes = resolveDesiredIndexes(collection);
    const liveIndexes = await listCollectionIndexesSafe(client, collection.name);
    const { liveBySignature, liveByName } = indexLiveSpecs(liveIndexes);
    const matchedLiveNames = new Set<string>(['_id_']);

    for (const declared of desiredIndexes) {
      const indexName = deriveMongoIndexName(declared);
      const declaredOpts = declared.options as ExpectedMongoIndexOptions | undefined;
      const desiredSig = buildNormalizedMongoKeySignature({
        key: declared.key as Record<string, unknown>,
        weights: declaredOpts?.weights
      });
      const sameKeyCandidates = liveBySignature.get(desiredSig) ?? [];
      const sameNameLive = liveByName.get(indexName);

      // 1. 存在完整等价的现网索引（不限于同名，兼容存量冻结索引）。
      const exactMatch = pickPreferredCandidate({
        candidates: sameKeyCandidates,
        preferredName: indexName,
        predicate: (live) => detectCriticalOptionDrift({ declared, live }) === undefined
      });
      if (exactMatch !== undefined) {
        matchedLiveNames.add(exactMatch.name ?? indexName);
        continue;
      }

      // 2. 声明索引名已被不同 key 或不同 options 占用 -> 报 optionMismatches。
      if (sameNameLive !== undefined) {
        const liveName = sameNameLive.name ?? indexName;
        matchedLiveNames.add(liveName);
        const liveSig = buildNormalizedMongoKeySignature({
          key: sameNameLive.key ?? {},
          weights: sameNameLive.weights
        });
        const reason =
          liveSig !== desiredSig
            ? `key mismatch on existing index name "${indexName}"`
            : (detectCriticalOptionDrift({ declared, live: sameNameLive }) ?? 'option mismatch');
        report.optionMismatches.push({
          collection: collection.name,
          indexName,
          liveName,
          reason
        });
        continue;
      }

      // 3. 存在同 key 但无法共存的现网冲突索引（如 unique/sparse/TTL/text 差异）-> 报 optionMismatches。
      const conflictingCandidate = sameKeyCandidates.find(
        (live) => !canCoexistOnSameKey({ declared, live })
      );
      if (conflictingCandidate !== undefined) {
        const liveName = conflictingCandidate.name ?? indexName;
        matchedLiveNames.add(liveName);
        const reason =
          detectCriticalOptionDrift({ declared, live: conflictingCandidate }) ?? 'option mismatch';
        report.optionMismatches.push({
          collection: collection.name,
          indexName,
          liveName,
          reason
        });
        continue;
      }

      // 4. 其余情形（无同 key 候选，或仅存在可共存的 partial/collation 同 key 索引）-> 缺失目标索引。
      report.missingIndexes.push({ collection: collection.name, indexName });
    }

    for (const live of liveIndexes) {
      const liveName = live.name;
      if (liveName === undefined || matchedLiveNames.has(liveName)) {
        continue;
      }
      if (liveName.startsWith(MANAGED_INDEX_PREFIX)) {
        report.extraManagedIndexes.push({ collection: collection.name, indexName: liveName });
      } else {
        report.legacyOrCustomerIndexes.push({ collection: collection.name, indexName: liveName });
      }
    }
  }

  return report;
};

type ReadyMongoIndexSpec = LiveMongoIndexSpec & { name: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const buildTextExplainFilter = (key: Record<string, unknown>): Record<string, unknown> => {
  const filter: Record<string, unknown> = {};
  for (const [field, order] of Object.entries(key)) {
    if (field === '_fts' || field === '_ftsx' || order === 'text') {
      break;
    }
    filter[field] = null;
  }
  filter.$text = { $search: 'fastgpt' };
  return filter;
};

/** 递归校验 explain `winningPlan` 节点是否实际命中目标索引（兼容经典计划与 MongoDB 7/8 SBE `queryPlan`）。 */
const planStageUsesIndex = (stage: unknown, expectedIndexName: string): boolean => {
  if (!isRecord(stage)) {
    return false;
  }
  if (isRecord(stage.queryPlan) && planStageUsesIndex(stage.queryPlan, expectedIndexName)) {
    return true;
  }
  if (
    (stage.stage === 'IXSCAN' || stage.stage === 'TEXT_MATCH') &&
    stage.indexName === expectedIndexName
  ) {
    return true;
  }
  if (planStageUsesIndex(stage.inputStage, expectedIndexName)) {
    return true;
  }
  if (
    Array.isArray(stage.inputStages) &&
    stage.inputStages.some((child) => planStageUsesIndex(child, expectedIndexName))
  ) {
    return true;
  }
  if (
    planStageUsesIndex(stage.outerStage, expectedIndexName) ||
    planStageUsesIndex(stage.innerStage, expectedIndexName)
  ) {
    return true;
  }
  return (
    planStageUsesIndex(stage.thenStage, expectedIndexName) ||
    planStageUsesIndex(stage.elseStage, expectedIndexName)
  );
};

/**
 * 校验 `explain('queryPlanner')` 的最终 `winningPlan` 是否确认使用了目标候选索引。
 *
 * 绝不查看 `rejectedPlans`；若存在索引过滤器覆盖 `.hint()` 导致退化为 `COLLSCAN`、
 * 切换至其他索引或分片任一分片未命中目标索引，均 fail-closed 返回 `false`。
 */
const explainUsesIndex = (explainResult: unknown, expectedIndexName: string): boolean => {
  if (!isRecord(explainResult) || !isRecord(explainResult.queryPlanner)) {
    return false;
  }
  const { queryPlanner } = explainResult;
  const shards =
    isRecord(queryPlanner.winningPlan) && Array.isArray(queryPlanner.winningPlan.shards)
      ? queryPlanner.winningPlan.shards
      : Array.isArray(queryPlanner.shards)
        ? queryPlanner.shards
        : undefined;

  if (shards !== undefined) {
    return (
      shards.length > 0 &&
      shards.every(
        (shard) =>
          isRecord(shard) &&
          isRecord(shard.winningPlan) &&
          planStageUsesIndex(shard.winningPlan, expectedIndexName)
      )
    );
  }

  return planStageUsesIndex(queryPlanner.winningPlan, expectedIndexName);
};

const isIndexUsableByQueryPlanner = async (
  client: Mongoose,
  collectionName: string,
  candidate: ReadyMongoIndexSpec
): Promise<boolean> => {
  const db = client.connection.db;
  if (db === undefined) {
    throw new DbConfigurationError('MongoDB connection is not established');
  }
  const collection = db.collection(collectionName);

  try {
    const explainResult = isTextIndexSpec({
      key: candidate.key ?? {},
      weights: candidate.weights,
      textIndexVersion: candidate.textIndexVersion
    })
      ? // MongoDB 不允许对 text 索引执行 .hint()，且单集合仅允许存在一个 text 索引；
        // 若其处于构建中或 hidden 状态，带前导 prefix 条件的 $text 查询规划会直接报 Error 27（IndexNotFound）。
        await collection
          .find(buildTextExplainFilter(candidate.key ?? {}))
          .limit(1)
          .explain('queryPlanner')
      : await (() => {
          // 对 partial / collation 索引附带对应过滤谓词与 collation，避免空查询 `{}` 被规划器误拒导致误判未就绪。
          const probeFilter = isRecord(candidate.partialFilterExpression)
            ? candidate.partialFilterExpression
            : {};
          const cursor = collection.find(probeFilter).hint(candidate.name).limit(1);
          if (isRecord(candidate.collation)) {
            cursor.collation(candidate.collation as any);
          }
          return cursor.explain('queryPlanner');
        })();

    return explainUsesIndex(explainResult, candidate.name);
  } catch (error) {
    const code = getMongoErrorCode(error);
    // 2 = BadValue（MongoDB 8.x 对构建中索引与 hidden 索引执行 hint 均返回此错误），
    // 26 = NamespaceNotFound，27 = IndexNotFound：均代表该索引当前不可供查询规划器使用。
    if (code === 2 || code === 26 || code === 27) {
      return false;
    }
    throw error;
  }
};

/**
 * 100% 只读校验：判断目标集合是否存在与 `key + options` 完整等价、且**已提交完成、非隐藏、可供查询规划器使用**的索引。
 *
 * 注意：MongoDB 的 `listIndexes` / `indexes()` 会把正在后台构建中的索引与 `hidden: true` 隐藏索引一并返回；
 * 本函数通过统一的两步守卫排除未就绪候选：
 * 1. `indexes()` 比对 `key + 完整 options` 并直接过滤 `hidden: true`；
 * 2. 使用原生驱动集合 `find(...).limit(1).explain('queryPlanner')`（非 text 索引显式 `.hint(name)`，
 *    text 索引按前导 prefix + `$text` 匹配）并校验 `winningPlan` 实际命中目标 `candidate.name`，
 *    防止索引过滤器（`planCacheSetFilter`）覆盖 `.hint()` 退回 `COLLSCAN` 或旧索引时误判就绪。
 */
export const hasMatchingMongoIndex = async ({
  client,
  collectionName,
  key,
  options
}: {
  client: Mongoose;
  collectionName: string;
  key: Record<string, unknown>;
  options?: ExpectedMongoIndexOptions;
}): Promise<boolean> => {
  if (client.connection.db === undefined) {
    throw new DbConfigurationError('MongoDB connection is not established');
  }

  const liveIndexes = await listCollectionIndexesSafe(client, collectionName);
  const expectedSig = buildNormalizedMongoKeySignature({
    key,
    weights: options?.weights
  });

  const matchingCandidates = liveIndexes.filter((live): live is ReadyMongoIndexSpec => {
    if (live.hidden === true || typeof live.name !== 'string' || live.name.length === 0) {
      return false;
    }
    const liveSig = buildNormalizedMongoKeySignature({
      key: live.key ?? {},
      weights: live.weights
    });
    if (liveSig !== expectedSig) {
      return false;
    }
    return (
      detectCriticalOptionDrift({
        declared: {
          key: key as any,
          options: (options ?? {}) as any
        },
        live
      }) === undefined
    );
  });

  for (const candidate of matchingCandidates) {
    if (await isIndexUsableByQueryPlanner(client, collectionName, candidate)) {
      return true;
    }
  }

  return false;
};
