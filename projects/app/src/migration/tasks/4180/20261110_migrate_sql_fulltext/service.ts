import { assertMongoFullTextVectorId } from '@fastgpt/service/common/vectorDB/mongo/fullText';
import { DatasetDataIndexTypeEnum } from '@fastgpt/global/core/dataset/data/constants';
import {
  datasetSynonymService,
  getDatasetSynonymMatcher
} from '@fastgpt/service/core/dataset/synonym/service';
import { getFullTextAdapter } from '@fastgpt/service/common/vectorDB/fullText/controller';
import type { SqlFullTextRow } from '@fastgpt/service/common/vectorDB/fullText/type';
import {
  SqlFullTextDataError,
  assertSqlFullText,
  assertSqlFullTextVectorId
} from '@fastgpt/service/common/vectorDB/fullText/utils';
import { isDatasetDataIndexed } from '@fastgpt/global/core/dataset/data/utils';
import { getTeamModelHandle } from '@fastgpt/service/core/ai/model/catalog/service';
import { getDatasetModelReference } from '@fastgpt/service/core/dataset/model';
import { DatasetDataIndexOperation } from '@/service/core/dataset/data/dataIndex';
import {
  commitRepairedDatasetDataIndexes,
  findActiveDatasetDataVectorIds,
  findDatasetDataSnapshotsByIds,
  findDatasetDataSnapshotsInRange,
  findDatasetModelRef,
  findLatestDatasetDataId,
  type SqlFullTextSnapshot,
  type SqlFullTextSource
} from './mongo/datasetData';

const SYNONYM_CACHE_TTL_MS = 30_000;
const SYNONYM_CACHE_MAX_SIZE = 2000;

export type SynonymBatchCache = {
  configs: Map<
    string,
    { expiresAt: number; promise: ReturnType<typeof datasetSynonymService.getConfig> }
  >;
  matchers: Map<
    string,
    { expiresAt: number; promise: ReturnType<typeof getDatasetSynonymMatcher> }
  >;
};

/** 创建有界 TTL 同义词缓存，允许跨批次复用配置与历史词表快照，避免大库每批重复查表。 */
export const createSynonymBatchCache = (): SynonymBatchCache => ({
  configs: new Map(),
  matchers: new Map()
});

/**
 * 标记单条业务记录的数据完整性、归属或历史同义词快照错误。
 * 仅此类可预期数据错误记入 failedRecords；数据库连接、超时或 SQL 驱动异常原样上抛给 Runner。
 */
export class SqlFullTextMigrationRecordError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SqlFullTextMigrationRecordError';
  }
}

/** 将单记录向量 ID 或文本契约校验异常归入单条可定位错误，底层连接/驱动异常原样上抛。 */
const withRecordDataErrorBoundary = async <T>(action: () => Promise<T>): Promise<T> => {
  try {
    return await action();
  } catch (error) {
    if (error instanceof SqlFullTextDataError) {
      throw new SqlFullTextMigrationRecordError(error.message);
    }
    throw error;
  }
};

/** 批内比较初始快照与写后快照是否完全一致，未变化时跳过重复同义词查询与行构建。 */
const isSnapshotUnchanged = (before: SqlFullTextSnapshot, after: SqlFullTextSnapshot): boolean => {
  if (
    String(before.teamId) !== String(after.teamId) ||
    String(before.datasetId) !== String(after.datasetId) ||
    String(before.collectionId) !== String(after.collectionId) ||
    before.synonymVersion !== after.synonymVersion ||
    before.indexes.length !== after.indexes.length
  ) {
    return false;
  }
  for (let i = 0; i < before.indexes.length; i++) {
    const a = before.indexes[i];
    const b = after.indexes[i];
    if (a.dataId !== b.dataId || a.text !== b.text || a.type !== b.type) {
      return false;
    }
  }
  return true;
};

/** 按索引记录的历史同义词版本重建输入，图片全文为空；不能用当前词表猜测历史。 */
export const buildSqlFullTextRows = async ({
  data,
  assertVectorId = assertSqlFullTextVectorId,
  synonymCache
}: {
  data: SqlFullTextSource;
  assertVectorId?: (vectorId: string) => void;
  synonymCache?: SynonymBatchCache;
}): Promise<SqlFullTextRow[]> =>
  withRecordDataErrorBoundary(async () => {
    const teamId = String(data.teamId);
    const datasetId = String(data.datasetId);
    const version = data.synonymVersion ?? 0;
    // 图片没有全文输入，明确的版本 0 也不依赖词表；迁移不能额外要求这些历史快照。
    const needsHistory =
      data.indexes.some((index) => index.type !== DatasetDataIndexTypeEnum.imageEmbedding) &&
      (data.synonymVersion === undefined || version > 0);
    const readConfig = () => {
      const key = `${teamId}:${datasetId}`;
      if (!synonymCache) return datasetSynonymService.getConfig({ teamId, datasetId });
      const now = Date.now();
      const cached = synonymCache.configs.get(key);
      if (cached && cached.expiresAt > now) return cached.promise;
      if (synonymCache.configs.size >= SYNONYM_CACHE_MAX_SIZE) {
        synonymCache.configs.clear();
      }
      const promise = datasetSynonymService.getConfig({ teamId, datasetId }).catch((error) => {
        synonymCache.configs.delete(key);
        throw error;
      });
      synonymCache.configs.set(key, { expiresAt: now + SYNONYM_CACHE_TTL_MS, promise });
      return promise;
    };
    const readMatcher = () => {
      const key = `${teamId}:${datasetId}:${version}`;
      if (!synonymCache)
        return getDatasetSynonymMatcher({ teamId, datasetId, fileVersion: version });
      const now = Date.now();
      const cached = synonymCache.matchers.get(key);
      if (cached && cached.expiresAt > now) return cached.promise;
      if (synonymCache.matchers.size >= SYNONYM_CACHE_MAX_SIZE) {
        synonymCache.matchers.clear();
      }
      const promise = getDatasetSynonymMatcher({ teamId, datasetId, fileVersion: version }).catch(
        (error) => {
          synonymCache.matchers.delete(key);
          throw error;
        }
      );
      synonymCache.matchers.set(key, { expiresAt: now + SYNONYM_CACHE_TTL_MS, promise });
      return promise;
    };
    const config = needsHistory ? await readConfig() : null;
    if (data.synonymVersion === undefined && config && config.version > 0) {
      synonymCache?.configs.delete(`${teamId}:${datasetId}`);
      throw new SqlFullTextMigrationRecordError(
        'Historical synonym version is missing; rebuild this data before migrating'
      );
    }
    const matcher =
      needsHistory &&
      version > 0 &&
      !config?.emptyVersions?.includes(version) &&
      !(config?.version === version && !config.enabled)
        ? await readMatcher()
        : undefined;
    if (matcher && !matcher.hasMappings) {
      synonymCache?.matchers.delete(`${teamId}:${datasetId}:${version}`);
      throw new SqlFullTextMigrationRecordError('Historical synonym snapshot is unavailable');
    }
    return data.indexes.map((index) => {
      assertVectorId(index.dataId);
      const text =
        index.type === DatasetDataIndexTypeEnum.imageEmbedding
          ? ''
          : (matcher?.transform(index.text).transformedText ?? index.text);
      assertSqlFullText(text);
      return {
        vectorId: index.dataId,
        teamId,
        datasetId,
        collectionId: String(data.collectionId),
        text
      };
    });
  });

/** 读取当前 dataset_datas 主库最大 _id 作为分批扫描或校验的固定上界。 */
export const getLatestDatasetDataId = (): Promise<string | null> => findLatestDatasetDataId();

/** 按固定上界与游标顺序一次性读取下一批窄投影快照。 */
export const listDatasetDataBatchSnapshots = (props: {
  endId: string;
  cursor: string | null;
  limit: number;
}): Promise<SqlFullTextSnapshot[]> => findDatasetDataSnapshotsInRange(props);

/** 复用索引生成入口补建物理缺失向量，原文和历史同义词版本不变；失败只清理本次新建的向量。 */
const repairMissingVectors = async ({
  id,
  snapshot,
  currentRows,
  invalidActiveIds,
  assertActive
}: {
  id: string;
  snapshot: SqlFullTextSnapshot;
  currentRows: SqlFullTextRow[];
  invalidActiveIds: string[];
  assertActive: () => Promise<void>;
}) => {
  if (!isDatasetDataIndexed(snapshot.indexStatus)) {
    throw new SqlFullTextMigrationRecordError(
      'Data is awaiting indexing or rebuilding; retry after it completes'
    );
  }
  const dataset = await findDatasetModelRef({
    datasetId: snapshot.datasetId,
    teamId: snapshot.teamId
  });
  if (!dataset)
    throw new SqlFullTextMigrationRecordError('Dataset is missing; cannot resolve embedding model');
  const modelHandle = await getTeamModelHandle({ teamId: String(snapshot.teamId) });
  const reference = getDatasetModelReference(
    {
      vectorModelId:
        dataset.vectorModelId === undefined || dataset.vectorModelId === null
          ? undefined
          : String(dataset.vectorModelId),
      vectorModel: dataset.vectorModel
    },
    'embedding'
  );
  if (!reference.modelId && !reference.model) {
    throw new SqlFullTextMigrationRecordError('Dataset embedding model reference is missing');
  }
  const model = (() => {
    try {
      return modelHandle.getModelData(reference, {
        type: 'embedding'
      });
    } catch {
      throw new SqlFullTextMigrationRecordError('Dataset embedding model is unavailable');
    }
  })();
  // 缺行补建属于升级修复，免团队积分检查和用量扣费。
  await assertActive();
  const operation = new DatasetDataIndexOperation(model);
  const missing = new Set(invalidActiveIds);
  const indexes = snapshot.indexes.filter((index) => missing.has(index.dataId));
  if (new Set(indexes.map((index) => index.dataId)).size !== indexes.length) {
    throw new SqlFullTextMigrationRecordError(
      'Duplicate vector references cannot be repaired automatically'
    );
  }
  const transformed = new Map(
    snapshot.indexes.flatMap((index, n) =>
      index.type === DatasetDataIndexTypeEnum.imageEmbedding
        ? []
        : [[index.text, currentRows[n].text] as const]
    )
  );
  const result = await operation.insertVectors({
    indexes: indexes.map((index) => ({ ...index })),
    teamId: String(snapshot.teamId),
    datasetId: String(snapshot.datasetId),
    collectionId: String(snapshot.collectionId),
    transformText: (text) => transformed.get(text) ?? text
  });
  const newIds = result.indexes.map((index) => index.dataId);
  try {
    if (result.indexes.length !== indexes.length) {
      throw new SqlFullTextMigrationRecordError(
        'Some missing indexes could not generate vectors (check image source/model)'
      );
    }
    await assertActive();
    const replacements = new Map(indexes.map((index, n) => [index.dataId, newIds[n]]));
    const status = await commitRepairedDatasetDataIndexes({ snapshot, dataset, replacements });
    if (status === 'model_changed') {
      throw new SqlFullTextMigrationRecordError('Dataset embedding model changed; retry repair');
    }
    if (status === 'data_changed') {
      throw new SqlFullTextMigrationRecordError(
        'Data changed or was deleted during vector repair; retry'
      );
    }
  } catch (error) {
    // 提交结果不确定时先核对引用；主库不可读就留给孤儿清理，不能误删可能已提交的新向量。
    await (async () => {
      const referenced = await findActiveDatasetDataVectorIds(id);
      await operation.deleteVectors({
        teamId: String(snapshot.teamId),
        datasetId: String(snapshot.datasetId),
        idList: newIds.filter((vectorId) => !referenced.has(vectorId))
      });
    })().catch(() => {});
    throw error;
  }
};

/** 核对写后主库当前引用与返回失效集合，返回仍有效且需修复或判冲突的向量 ID。 */
const resolveActiveInvalidVectorIds = async ({
  before,
  expected,
  current,
  invalid,
  assertVectorId,
  synonymCache
}: {
  before: SqlFullTextSnapshot;
  expected: SqlFullTextRow[];
  current: SqlFullTextSnapshot;
  invalid: ReadonlySet<string>;
  assertVectorId: (vectorId: string) => void;
  synonymCache?: SynonymBatchCache;
}): Promise<{ currentRows: SqlFullTextRow[]; invalidActiveIds: string[]; activeCount: number }> => {
  const unchanged = isSnapshotUnchanged(before, current);
  if (unchanged && expected.every((row) => !invalid.has(row.vectorId))) {
    return { currentRows: expected, invalidActiveIds: [], activeCount: expected.length };
  }
  const currentRows = unchanged
    ? expected
    : await buildSqlFullTextRows({ data: current, assertVectorId, synonymCache });
  const currentById = new Map(currentRows.map((row) => [row.vectorId, row]));
  const invalidActiveIds: string[] = [];
  for (const row of expected) {
    const active = currentById.get(row.vectorId);
    if (!active) continue;
    if (
      active.text !== row.text ||
      active.teamId !== row.teamId ||
      active.datasetId !== row.datasetId ||
      active.collectionId !== row.collectionId
    ) {
      throw new SqlFullTextMigrationRecordError(
        'Active vector row is missing, has wrong ownership, or has conflicting full text'
      );
    }
    if (invalid.has(row.vectorId)) invalidActiveIds.push(row.vectorId);
  }
  return {
    currentRows,
    invalidActiveIds,
    activeCount: expected.filter((row) => currentById.has(row.vectorId)).length
  };
};

/**
 * 批量回填或验收一批业务块（默认 100 条/批），单条回填亦复用此统一内核：
 * 1. 一次 Mongo `$in` 主库拉取整批文档，批内按知识库去重加载同义词配置；
 * 2. 健康记录合入一次 `adapter.fill` 批量写/验，单条坏数据独立归入错误映射，不阻断同批健康记录；
 * 3. 一次 Mongo `$in` 主库复核快照，仅对确认物理缺失的记录执行补建与只读重验。
 */
export const migrateSqlFullTextBatch = async ({
  ids,
  snapshots,
  synonymCache: sharedSynonymCache,
  validateOnly = false,
  assertActive = async () => {},
  existingFailureIds,
  maxNewFailures = Infinity
}: {
  ids: string[];
  snapshots?: SqlFullTextSnapshot[];
  synonymCache?: SynonymBatchCache;
  validateOnly?: boolean;
  assertActive?: () => Promise<void>;
  existingFailureIds?: ReadonlySet<string>;
  maxNewFailures?: number;
}): Promise<{
  errors: Map<string, SqlFullTextMigrationRecordError>;
  completedIds: Set<string>;
  activeCounts: Map<string, number>;
}> => {
  const errors = new Map<string, SqlFullTextMigrationRecordError>();
  const completedIds = new Set<string>();
  const activeCounts = new Map<string, number>();
  if (!ids.length) return { errors, completedIds, activeCounts };

  let newFailureCount = 0;
  let resolvedExistingCount = 0;
  const markCompleted = (id: string, activeCount = 0) => {
    activeCounts.set(id, activeCount);
    if (!completedIds.has(id)) {
      completedIds.add(id);
      if (existingFailureIds?.has(id)) resolvedExistingCount += 1;
    }
  };
  const pushError = (id: string, error: SqlFullTextMigrationRecordError) => {
    if (!errors.has(id) && !existingFailureIds?.has(id)) newFailureCount += 1;
    errors.set(id, error);
    // 仅当净新增失败必然让调用方触及上限时才提前返回，避免遗留同批未处理记录却推进游标。
    return newFailureCount - resolvedExistingCount >= maxNewFailures;
  };

  const adapter = getFullTextAdapter();
  const assertVectorId =
    adapter.provider === 'mongo' ? assertMongoFullTextVectorId : assertSqlFullTextVectorId;
  const synonymCache = sharedSynonymCache ?? createSynonymBatchCache();

  // 1. 优先复用范围扫描直接带回的窄投影快照，未提供时再按 $in 读 Mongo 主库。
  const docs = snapshots ?? (await findDatasetDataSnapshotsByIds(ids));
  const docsById = new Map(docs.map((doc) => [String(doc._id), doc]));

  // 2. 批内并行校验源记录与历史同义词（按 dataset 去重查表），坏记录隔离，跨文档重复 vectorId 回退单条。
  const preparedEntries: Array<{
    id: string;
    doc: SqlFullTextSnapshot;
    expected: SqlFullTextRow[];
  }> = [];
  const fallbackIds: string[] = [];
  const seenVectorIds = new Set<string>();

  const built = await Promise.all(
    ids.map(async (id) => {
      const doc = docsById.get(id);
      if (!doc) return { id, kind: 'deleted' as const };
      try {
        const expected = await buildSqlFullTextRows({ data: doc, assertVectorId, synonymCache });
        return { id, kind: 'ok' as const, doc, expected };
      } catch (error) {
        if (error instanceof SqlFullTextMigrationRecordError) {
          return { id, kind: 'error' as const, error };
        }
        throw error;
      }
    })
  );

  for (const item of built) {
    if (item.kind === 'deleted') {
      markCompleted(item.id, 0);
      continue;
    }
    if (item.kind === 'error') {
      if (pushError(item.id, item.error)) return { errors, completedIds, activeCounts };
      continue;
    }
    // 批内不同文档若异常引用同一 vectorId，退回单条隔离避免批量 VALUES 冲突。
    if (item.expected.some((row) => seenVectorIds.has(row.vectorId))) {
      fallbackIds.push(item.id);
      continue;
    }
    item.expected.forEach((row) => seenVectorIds.add(row.vectorId));
    preparedEntries.push({ id: item.id, doc: item.doc, expected: item.expected });
  }

  // 3. 整批健康行合入一次 adapter.fill 批量回填/校验；多条触发词串契约异常时逐条隔离定位。
  const allExpectedRows = preparedEntries.flatMap((entry) => entry.expected);
  let activeEntries = preparedEntries;
  let invalid = new Set<string>();
  if (allExpectedRows.length) {
    try {
      invalid = new Set(await adapter.fill(allExpectedRows, validateOnly));
    } catch (error) {
      if (error instanceof SqlFullTextDataError) {
        if (preparedEntries.length > 1) {
          fallbackIds.push(...preparedEntries.map((entry) => entry.id));
          activeEntries = [];
        } else {
          if (
            pushError(preparedEntries[0].id, new SqlFullTextMigrationRecordError(error.message))
          ) {
            return { errors, completedIds, activeCounts };
          }
          activeEntries = [];
        }
      } else {
        throw error;
      }
    }
  }

  // 4. 整批一次按窄投影复核 Mongo 主库当前引用快照，确保写期间同 vectorId 原地改文也能被检出。
  const currentDocs = activeEntries.length
    ? await findDatasetDataSnapshotsByIds(activeEntries.map((entry) => entry.doc._id))
    : [];
  const currentById = new Map(currentDocs.map((doc) => [String(doc._id), doc]));

  const needsRepair: Array<{
    id: string;
    snapshot: SqlFullTextSnapshot;
    currentRows: SqlFullTextRow[];
    invalidActiveIds: string[];
  }> = [];

  for (const entry of activeEntries) {
    const current = currentById.get(entry.id);
    if (!current) {
      markCompleted(entry.id, 0);
      continue;
    }
    try {
      const { currentRows, invalidActiveIds, activeCount } = await resolveActiveInvalidVectorIds({
        before: entry.doc,
        expected: entry.expected,
        current,
        invalid,
        assertVectorId,
        synonymCache
      });
      if (!invalidActiveIds.length) {
        markCompleted(entry.id, activeCount);
        continue;
      }
      if (validateOnly) {
        if (
          pushError(
            entry.id,
            new SqlFullTextMigrationRecordError(
              'Active vector row requires repair or has conflicting full text'
            )
          )
        ) {
          return { errors, completedIds, activeCounts };
        }
        continue;
      }
      needsRepair.push({ id: entry.id, snapshot: current, currentRows, invalidActiveIds });
    } catch (error) {
      if (error instanceof SqlFullTextMigrationRecordError) {
        if (pushError(entry.id, error)) return { errors, completedIds, activeCounts };
        continue;
      }
      throw error;
    }
  }

  // 5. 整批一次区分物理缺失/异归属碰撞与同归属内容冲突：
  // 物理不存在或该向量 ID 归属于其他租户/知识库/集合时，对当前业务块等同于缺失，新建向量并 CAS 重绑（绝不改动他方向量行）；
  // 同归属但全文内容冲突的已有行仍记入失败，避免在同集合内遗留孤儿向量。
  if (needsRepair.length) {
    const allInvalidIds = [...new Set(needsRepair.flatMap((entry) => entry.invalidActiveIds))];
    const existingOwners = await withRecordDataErrorBoundary(() =>
      adapter.findVectorOwners(allInvalidIds)
    );
    for (const entry of needsRepair) {
      const expectedTeamId = String(entry.snapshot.teamId);
      const expectedDatasetId = String(entry.snapshot.datasetId);
      const expectedCollectionId = String(entry.snapshot.collectionId);
      const hasOwnedConflict = entry.invalidActiveIds.some((vectorId) => {
        const owner = existingOwners.get(vectorId);
        return (
          owner !== undefined &&
          owner.teamId === expectedTeamId &&
          owner.datasetId === expectedDatasetId &&
          owner.collectionId === expectedCollectionId
        );
      });
      if (hasOwnedConflict) {
        if (
          pushError(
            entry.id,
            new SqlFullTextMigrationRecordError('Active vector row has conflicting full text')
          )
        ) {
          return { errors, completedIds, activeCounts };
        }
        continue;
      }
      try {
        await withRecordDataErrorBoundary(() =>
          repairMissingVectors({
            id: entry.id,
            snapshot: entry.snapshot,
            currentRows: entry.currentRows,
            invalidActiveIds: entry.invalidActiveIds,
            assertActive
          })
        );
        // 补建分配新 ID，必须重新读取 Mongo 并只读核对实际提交后的所有引用。
        const verifiedCount = await migrateSqlFullTextRecord(entry.id, {
          validateOnly: true,
          assertActive
        });
        markCompleted(entry.id, verifiedCount);
      } catch (error) {
        if (error instanceof SqlFullTextMigrationRecordError) {
          if (pushError(entry.id, error)) return { errors, completedIds, activeCounts };
          continue;
        }
        throw error;
      }
    }
  }

  for (const id of fallbackIds) {
    try {
      const count = await migrateSqlFullTextRecord(id, { validateOnly, assertActive });
      markCompleted(id, count);
    } catch (error) {
      if (error instanceof SqlFullTextMigrationRecordError) {
        if (pushError(id, error)) return { errors, completedIds, activeCounts };
        continue;
      }
      throw error;
    }
  }

  return { errors, completedIds, activeCounts };
};

/** 回填或验收单条业务块；复用批量内核保证单条与批量语义严格一致。 */
export const migrateSqlFullTextRecord = async (
  id: string,
  {
    validateOnly = false,
    assertActive = async () => {}
  }: {
    validateOnly?: boolean;
    assertActive?: () => Promise<void>;
  } = {}
): Promise<number> => {
  const { errors, activeCounts } = await migrateSqlFullTextBatch({
    ids: [id],
    validateOnly,
    assertActive
  });
  const error = errors.get(id);
  if (error) throw error;
  return activeCounts.get(id) ?? 0;
};
