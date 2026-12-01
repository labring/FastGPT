import { assertMongoFullTextVectorId } from '@fastgpt/service/common/vectorDB/mongo/fullText';
import { DatasetDataIndexTypeEnum } from '@fastgpt/global/core/dataset/data/constants';
import type { DatasetDataSchemaType } from '@fastgpt/global/core/dataset/type';
import { MongoDatasetData } from '@fastgpt/service/core/dataset/data/schema';
import {
  getDatasetSynonymConfig,
  getDatasetSynonymMatcher
} from '@fastgpt/service/core/dataset/synonym/entity';
import { getNativeFullTextAdapter } from '@fastgpt/service/common/vectorDB/fullText/native';
import type { SqlFullTextRow } from '@fastgpt/service/common/vectorDB/fullText/type';
import {
  SqlFullTextDataError,
  assertSqlFullText,
  assertSqlFullTextVectorId
} from '@fastgpt/service/common/vectorDB/fullText/utils';
import { Types } from '@fastgpt/service/common/mongo';
import { isDatasetDataIndexed } from '@fastgpt/global/core/dataset/data/utils';
import { MongoDataset } from '@fastgpt/service/core/dataset/schema';
import { getTeamModelHandle } from '@fastgpt/service/core/ai/model/catalog/service';
import { getDatasetModelReference } from '@fastgpt/service/core/dataset/model';
import { DatasetDataIndexOperation } from '@/service/core/dataset/data/dataIndex';
import { mongoSessionRun } from '@fastgpt/service/common/mongo/sessionRun';

type SqlFullTextSource = Pick<DatasetDataSchemaType, 'indexes' | 'synonymVersion'> &
  Record<'teamId' | 'datasetId' | 'collectionId', string | Types.ObjectId>;
type SqlFullTextSnapshot = SqlFullTextSource &
  Pick<DatasetDataSchemaType, 'indexStatus' | 'updateTime'> & { _id: Types.ObjectId };

type SynonymBatchCache = {
  configs: Map<string, ReturnType<typeof getDatasetSynonymConfig>>;
  matchers: Map<string, ReturnType<typeof getDatasetSynonymMatcher>>;
};

const createSynonymBatchCache = (): SynonymBatchCache => ({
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
export const buildSqlFullTextRows = async (
  data: SqlFullTextSource,
  assertVectorId = assertSqlFullTextVectorId,
  synonymCache?: SynonymBatchCache
): Promise<SqlFullTextRow[]> =>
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
      if (!synonymCache) return getDatasetSynonymConfig({ teamId, datasetId });
      let pending = synonymCache.configs.get(key);
      if (!pending) {
        pending = getDatasetSynonymConfig({ teamId, datasetId });
        synonymCache.configs.set(key, pending);
      }
      return pending;
    };
    const readMatcher = () => {
      const key = `${teamId}:${datasetId}:${version}`;
      if (!synonymCache)
        return getDatasetSynonymMatcher({ teamId, datasetId, fileVersion: version });
      let pending = synonymCache.matchers.get(key);
      if (!pending) {
        pending = getDatasetSynonymMatcher({ teamId, datasetId, fileVersion: version });
        synonymCache.matchers.set(key, pending);
      }
      return pending;
    };
    const config = needsHistory ? await readConfig() : null;
    if (data.synonymVersion === undefined && config && config.version > 0) {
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
export const getLatestDatasetDataId = async (): Promise<string | null> => {
  const last = await MongoDatasetData.findOne()
    .sort({ _id: -1 })
    .select('_id')
    .read('primary')
    .lean();
  return last ? String(last._id) : null;
};

/** 按固定上界与游标顺序读取下一批业务记录 ID。 */
export const listDatasetDataBatchIds = async ({
  endId,
  cursor,
  limit
}: {
  endId: string;
  cursor: string | null;
  limit: number;
}): Promise<string[]> => {
  const records: Pick<DatasetDataSchemaType, '_id'>[] = await MongoDatasetData.find({
    _id: {
      $lte: new Types.ObjectId(endId),
      ...(cursor !== null ? { $gt: new Types.ObjectId(cursor) } : {})
    }
  })
    .select('_id')
    .sort({ _id: 1 })
    .limit(limit)
    .read('primary')
    .lean();
  return records.map((record) => String(record._id));
};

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
  // 原生 BSON 读取保留历史 ObjectId 与新版 String 的精确类型，避免后续 CAS 被 Mongoose 强转失配。
  const datasetId = new Types.ObjectId(snapshot.datasetId);
  const teamId = new Types.ObjectId(snapshot.teamId);
  const dataset = await MongoDataset.collection.findOne<{
    _id: Types.ObjectId;
    vectorModelId?: string | Types.ObjectId;
    vectorModel?: string;
  }>(
    {
      _id: datasetId,
      teamId
    },
    {
      projection: { vectorModelId: 1, vectorModel: 1 },
      readPreference: 'primary'
    }
  );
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
    await mongoSessionRun(async (session) => {
      // 模型切换与重建可能同时发生；用原生 BSON 核对原值，兼容历史 ObjectId 与 String。
      const activeDataset = await MongoDataset.collection.findOne(
        {
          _id: dataset._id,
          teamId,
          vectorModelId: dataset.vectorModelId ?? { $exists: false },
          vectorModel: dataset.vectorModel ?? { $exists: false }
        },
        { session, projection: { _id: 1 } }
      );
      if (!activeDataset)
        throw new SqlFullTextMigrationRecordError('Dataset embedding model changed; retry repair');
      const replacements = new Map(indexes.map((index, n) => [index.dataId, newIds[n]]));
      // 原生 BSON 过滤避免 Mongoose 给历史子文档补入 type 等默认字段。
      const updated = await MongoDatasetData.collection.updateOne(
        {
          _id: snapshot._id,
          teamId: snapshot.teamId,
          datasetId: snapshot.datasetId,
          collectionId: snapshot.collectionId,
          updateTime: snapshot.updateTime,
          indexes: snapshot.indexes,
          indexStatus: snapshot.indexStatus ?? { $exists: false },
          synonymVersion: snapshot.synonymVersion ?? { $exists: false }
        },
        {
          $set: {
            ...Object.fromEntries(
              snapshot.indexes.flatMap((index, position) => {
                const replacement = replacements.get(index.dataId);
                return replacement === undefined
                  ? []
                  : [[`indexes.${position}.dataId`, replacement]];
              })
            ),
            updateTime: new Date()
          }
        },
        { session }
      );
      if (updated.matchedCount !== 1) {
        throw new SqlFullTextMigrationRecordError(
          'Data changed or was deleted during vector repair; retry'
        );
      }
    });
  } catch (error) {
    // 提交结果不确定时先核对引用；主库不可读就留给孤儿清理，不能误删可能已提交的新向量。
    await (async () => {
      const active = await MongoDatasetData.findById(id).select('indexes').read('primary').lean();
      const referenced = new Set(active?.indexes.map((index) => index.dataId));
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
    : await buildSqlFullTextRows(current, assertVectorId, synonymCache);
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
 * 回填只补 NULL；确认物理行缺失后，仅为仍有效的索引补建向量和全文并 CAS 替换引用。
 * 验收模式只读；并发编辑、删除和重建不能被修复覆盖，已有归属或词串冲突始终报错。
 */
const processSqlFullTextRecord = async ({
  id,
  validateOnly,
  assertActive
}: {
  id: string;
  validateOnly: boolean;
  assertActive: () => Promise<void>;
}): Promise<number> =>
  withRecordDataErrorBoundary(async () => {
    const data = await MongoDatasetData.collection.findOne<SqlFullTextSnapshot>(
      { _id: new Types.ObjectId(id) },
      { readPreference: 'primary' }
    );
    if (!data) return 0;
    const adapter = getNativeFullTextAdapter();
    const assertVectorId =
      adapter.provider === 'mongo' ? assertMongoFullTextVectorId : assertSqlFullTextVectorId;
    const synonymCache = createSynonymBatchCache();
    const expected = await buildSqlFullTextRows(data, assertVectorId, synonymCache);
    const invalid = new Set(await adapter.fill(expected, validateOnly));
    const current = await MongoDatasetData.collection.findOne<SqlFullTextSnapshot>(
      { _id: data._id },
      { readPreference: 'primary' }
    );
    if (!current) return 0;
    const { currentRows, invalidActiveIds, activeCount } = await resolveActiveInvalidVectorIds({
      before: data,
      expected,
      current,
      invalid,
      assertVectorId,
      synonymCache
    });
    if (invalidActiveIds.length) {
      if (validateOnly) {
        throw new SqlFullTextMigrationRecordError(
          'Active vector row requires repair or has conflicting full text'
        );
      }
      const missingIds = new Set(await adapter.findMissingVectorIds(invalidActiveIds));
      if (invalidActiveIds.some((vectorId) => !missingIds.has(vectorId))) {
        throw new SqlFullTextMigrationRecordError(
          'Active vector row has wrong ownership or conflicting full text'
        );
      }
      await repairMissingVectors({
        id,
        snapshot: current,
        currentRows,
        invalidActiveIds,
        assertActive
      });
      // 补建分配新 ID，必须重新读取 Mongo 并只读核对实际提交后的所有引用。
      return processSqlFullTextRecord({ id, validateOnly: true, assertActive });
    }
    return activeCount;
  });

/**
 * 批量回填或验收一批业务块（默认 100 条/批）：
 * 1. 一次 Mongo `$in` 主库拉取整批文档，批内按知识库去重加载同义词配置；
 * 2. 健康记录合入一次 `adapter.fill` 批量写/验，单条坏数据独立归入错误映射，不阻断同批健康记录；
 * 3. 一次 Mongo `$in` 主库复核快照，仅对存在缺失向量的记录执行单条补建与只读重验。
 */
export const migrateSqlFullTextBatch = async ({
  ids,
  validateOnly = false,
  assertActive = async () => {},
  existingFailureIds,
  maxNewFailures = Infinity
}: {
  ids: string[];
  validateOnly?: boolean;
  assertActive?: () => Promise<void>;
  existingFailureIds?: ReadonlySet<string>;
  maxNewFailures?: number;
}): Promise<{
  errors: Map<string, SqlFullTextMigrationRecordError>;
  completedIds: Set<string>;
}> => {
  const errors = new Map<string, SqlFullTextMigrationRecordError>();
  const completedIds = new Set<string>();
  if (!ids.length) return { errors, completedIds };

  let newFailureCount = 0;
  let resolvedExistingCount = 0;
  const markCompleted = (id: string) => {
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

  const adapter = getNativeFullTextAdapter();
  const assertVectorId =
    adapter.provider === 'mongo' ? assertMongoFullTextVectorId : assertSqlFullTextVectorId;
  const synonymCache = createSynonymBatchCache();

  // 1. 整批一次读 Mongo 主库。
  const objectIds = ids.map((id) => new Types.ObjectId(id));
  const docs = await MongoDatasetData.collection
    .find<SqlFullTextSnapshot>({ _id: { $in: objectIds } }, { readPreference: 'primary' })
    .toArray();
  const docsById = new Map(docs.map((doc) => [String(doc._id), doc]));

  // 2. 批内并行校验源记录与历史同义词（按 dataset 去重查表），坏记录隔离，重复 vectorId 回退单条。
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
        const expected = await buildSqlFullTextRows(doc, assertVectorId, synonymCache);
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
      markCompleted(item.id);
      continue;
    }
    if (item.kind === 'error') {
      if (pushError(item.id, item.error)) return { errors, completedIds };
      continue;
    }
    // 批内不同文档若异常引用同一 vectorId，退回单条路径避免批量 VALUES 冲突。
    if (item.expected.some((row) => seenVectorIds.has(row.vectorId))) {
      fallbackIds.push(item.id);
      continue;
    }
    item.expected.forEach((row) => seenVectorIds.add(row.vectorId));
    preparedEntries.push({ id: item.id, doc: item.doc, expected: item.expected });
  }

  // 3. 整批健康行合入一次 adapter.fill 批量回填/校验；若触发单条词串契约异常，回退单条隔离坏数据。
  const allExpectedRows = preparedEntries.flatMap((entry) => entry.expected);
  let activeEntries = preparedEntries;
  let invalid = new Set<string>();
  if (allExpectedRows.length) {
    try {
      invalid = new Set(await adapter.fill(allExpectedRows, validateOnly));
    } catch (error) {
      if (error instanceof SqlFullTextDataError) {
        fallbackIds.push(...preparedEntries.map((entry) => entry.id));
        activeEntries = [];
      } else {
        throw error;
      }
    }
  }

  // 4. 整批一次复核 Mongo 主库当前引用快照。
  const currentDocs = activeEntries.length
    ? await MongoDatasetData.collection
        .find<SqlFullTextSnapshot>(
          { _id: { $in: activeEntries.map((entry) => entry.doc._id) } },
          { readPreference: 'primary' }
        )
        .toArray()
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
      markCompleted(entry.id);
      continue;
    }
    try {
      const { currentRows, invalidActiveIds } = await resolveActiveInvalidVectorIds({
        before: entry.doc,
        expected: entry.expected,
        current,
        invalid,
        assertVectorId,
        synonymCache
      });
      if (!invalidActiveIds.length) {
        markCompleted(entry.id);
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
          return { errors, completedIds };
        }
        continue;
      }
      needsRepair.push({ id: entry.id, snapshot: current, currentRows, invalidActiveIds });
    } catch (error) {
      if (error instanceof SqlFullTextMigrationRecordError) {
        if (pushError(entry.id, error)) return { errors, completedIds };
        continue;
      }
      throw error;
    }
  }

  // 5. 整批一次区分物理缺失与归属/内容冲突；仅确认物理缺失的记录执行补建。
  if (needsRepair.length) {
    const allInvalidIds = [...new Set(needsRepair.flatMap((entry) => entry.invalidActiveIds))];
    const missingIds = new Set(await adapter.findMissingVectorIds(allInvalidIds));
    for (const entry of needsRepair) {
      if (entry.invalidActiveIds.some((vectorId) => !missingIds.has(vectorId))) {
        if (
          pushError(
            entry.id,
            new SqlFullTextMigrationRecordError(
              'Active vector row has wrong ownership or conflicting full text'
            )
          )
        ) {
          return { errors, completedIds };
        }
        continue;
      }
      try {
        await repairMissingVectors({
          id: entry.id,
          snapshot: entry.snapshot,
          currentRows: entry.currentRows,
          invalidActiveIds: entry.invalidActiveIds,
          assertActive
        });
        await processSqlFullTextRecord({ id: entry.id, validateOnly: true, assertActive });
        markCompleted(entry.id);
      } catch (error) {
        if (error instanceof SqlFullTextMigrationRecordError) {
          if (pushError(entry.id, error)) return { errors, completedIds };
          continue;
        }
        throw error;
      }
    }
  }

  for (const id of fallbackIds) {
    try {
      await processSqlFullTextRecord({ id, validateOnly, assertActive });
      markCompleted(id);
    } catch (error) {
      if (error instanceof SqlFullTextMigrationRecordError) {
        if (pushError(id, error)) return { errors, completedIds };
        continue;
      }
      throw error;
    }
  }

  return { errors, completedIds };
};

/** 回填或验收单条业务块；模型调用及引用提交前检查执行权，直接调用时也支持只读验收。 */
export const migrateSqlFullTextRecord = (
  id: string,
  {
    validateOnly = false,
    assertActive = async () => {}
  }: {
    validateOnly?: boolean;
    assertActive?: () => Promise<void>;
  } = {}
) => processSqlFullTextRecord({ id, validateOnly, assertActive });
