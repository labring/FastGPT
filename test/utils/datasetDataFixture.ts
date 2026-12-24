import { coreMongoCollections } from '@fastgpt/dal/db/repos/registry';
import { getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  createEntityId,
  isValidEntityId,
  normalizeEntityId
} from '@fastgpt/global/common/string/entityId';
import type {
  DatasetDataIndexTypeEnum,
  DatasetDataStoredIndexStatus
} from '@fastgpt/global/core/dataset/data/constants';
import type { DatasetDataSystemPageRange } from '@fastgpt/global/core/dataset/pageRange';
import {
  connectionMongo,
  Types,
  type ClientSession,
  type Model
} from '@fastgpt/service/common/mongo';

export const DATASET_DATA_COLLECTION_NAME = 'dataset_datas';

export type DatasetDataStoredIndexDoc = {
  defaultIndex?: boolean;
  type: DatasetDataIndexTypeEnum;
  text: string;
  dataId: string;
};

export type DatasetDataStoredDraftIndexDoc = {
  type: DatasetDataIndexTypeEnum;
  text: string;
};

export type DatasetDataStoredHistoryDoc = {
  q: string;
  a?: string;
  updateTime: Date;
};

export type DatasetDataFixtureIndexDoc = {
  defaultIndex?: boolean;
  type?: DatasetDataIndexTypeEnum | string;
  text?: string;
  dataId?: string;
};

export type DatasetDataFixtureDraftIndexDoc = {
  type?: DatasetDataIndexTypeEnum | string;
  text: string;
};

export type DatasetDataFixtureHistoryDoc = {
  q?: string | null;
  a?: string | null;
  updateTime: Date;
};

export type DatasetDataRawDocInput = {
  _id?: Types.ObjectId | string;
  teamId: Types.ObjectId | string;
  tmbId?: Types.ObjectId | string;
  datasetId: Types.ObjectId | string;
  collectionId: Types.ObjectId | string;
  q?: string | null;
  a?: string | null;
  imageId?: string | null;
  imageDescMap?: Record<string, string> | null;
  metadata?: Record<string, unknown> | null;
  history?: DatasetDataFixtureHistoryDoc[] | null;
  indexes?: DatasetDataFixtureIndexDoc[] | null;
  draftIndexes?: DatasetDataFixtureDraftIndexDoc[] | null;
  createTime?: Date | null;
  updateTime?: Date | null;
  chunkIndex?: number | null;
  indexStatus?: DatasetDataStoredIndexStatus | string | null;
  indexError?: boolean | null;
  indexErrorMsg?: string | null;
  trainingIndexSize?: number | null;
  synonymVersion?: number | null;
  synonymRebuildingVersion?: number | null;
  fullTextToken?: string | null;
  initFullText?: boolean | null;
  initJieba?: boolean | null;
  systemPageRange?: DatasetDataSystemPageRange | null;
};

export type DatasetDataStoredDoc = {
  _id: Types.ObjectId;
  teamId: Types.ObjectId;
  tmbId: Types.ObjectId;
  datasetId: Types.ObjectId;
  collectionId: Types.ObjectId;
  q: string;
  a?: string;
  imageId?: string;
  imageDescMap?: Record<string, string>;
  metadata?: Record<string, unknown>;
  history?: DatasetDataStoredHistoryDoc[];
  indexes: DatasetDataStoredIndexDoc[];
  draftIndexes?: DatasetDataStoredDraftIndexDoc[];
  createTime: Date;
  updateTime: Date;
  chunkIndex: number;
  indexStatus?: DatasetDataStoredIndexStatus;
  indexError?: boolean;
  indexErrorMsg?: string;
  trainingIndexSize?: number;
  synonymVersion?: number;
  synonymRebuildingVersion?: number;
  fullTextToken?: string;
  initFullText?: boolean;
  initJieba?: boolean;
  systemPageRange?: DatasetDataSystemPageRange | null;
};

const OID_FILTER_KEYS = new Set(['_id', 'teamId', 'tmbId', 'datasetId', 'collectionId']);

const toMongoOid = (value: Types.ObjectId | string): Types.ObjectId =>
  value instanceof Types.ObjectId ? value : new Types.ObjectId(normalizeEntityId(value));

const normalizeFilterValue = (value: unknown): unknown => {
  if (typeof value === 'string' && isValidEntityId(value)) {
    return new Types.ObjectId(normalizeEntityId(value));
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeFilterValue(item));
  }
  if (
    typeof value === 'object' &&
    value !== null &&
    !(value instanceof Types.ObjectId) &&
    !(value instanceof Date) &&
    !(value instanceof RegExp)
  ) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalizeFilterValue(v)]));
  }
  return value;
};

const normalizeDatasetDataFilter = (
  filter: Record<string, unknown> = {}
): Record<string, unknown> => {
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(filter)) {
    if (key === '$or' || key === '$and' || key === '$nor') {
      normalized[key] = Array.isArray(value)
        ? value.map((item) =>
            typeof item === 'object' && item !== null && !Array.isArray(item)
              ? normalizeDatasetDataFilter(item as Record<string, unknown>)
              : item
          )
        : value;
    } else if (OID_FILTER_KEYS.has(key)) {
      normalized[key] = normalizeFilterValue(value);
    } else {
      normalized[key] = value;
    }
  }
  return normalized;
};

const getDatasetDataCollection = () => {
  const db = connectionMongo.connection.db;
  if (db === undefined) {
    throw new Error('MongoDB connection is not ready');
  }
  return db.collection<DatasetDataStoredDoc>(DATASET_DATA_COLLECTION_NAME);
};

const toStoredDoc = (doc: DatasetDataRawDocInput): DatasetDataStoredDoc =>
  ({
    _id: doc._id !== undefined ? toMongoOid(doc._id) : new Types.ObjectId(createEntityId()),
    teamId: toMongoOid(doc.teamId),
    tmbId: doc.tmbId !== undefined ? toMongoOid(doc.tmbId) : new Types.ObjectId(createEntityId()),
    datasetId: toMongoOid(doc.datasetId),
    collectionId: toMongoOid(doc.collectionId),
    q: doc.q === undefined ? '' : doc.q,
    ...(doc.a !== undefined ? { a: doc.a } : {}),
    ...(doc.imageId !== undefined ? { imageId: doc.imageId } : {}),
    ...(doc.imageDescMap !== undefined ? { imageDescMap: doc.imageDescMap } : {}),
    ...(doc.metadata !== undefined ? { metadata: doc.metadata } : {}),
    ...(doc.history !== undefined ? { history: doc.history } : {}),
    indexes: doc.indexes === undefined ? [] : doc.indexes,
    ...(doc.draftIndexes !== undefined ? { draftIndexes: doc.draftIndexes } : {}),
    createTime: doc.createTime === undefined ? new Date() : doc.createTime,
    updateTime: doc.updateTime === undefined ? new Date() : doc.updateTime,
    chunkIndex: doc.chunkIndex === undefined ? 0 : doc.chunkIndex,
    ...(doc.indexStatus !== undefined ? { indexStatus: doc.indexStatus } : {}),
    ...(doc.indexError !== undefined ? { indexError: doc.indexError } : {}),
    ...(doc.indexErrorMsg !== undefined ? { indexErrorMsg: doc.indexErrorMsg } : {}),
    ...(doc.trainingIndexSize !== undefined ? { trainingIndexSize: doc.trainingIndexSize } : {}),
    ...(doc.synonymVersion !== undefined ? { synonymVersion: doc.synonymVersion } : {}),
    ...(doc.synonymRebuildingVersion !== undefined
      ? { synonymRebuildingVersion: doc.synonymRebuildingVersion }
      : {}),
    ...(doc.fullTextToken !== undefined ? { fullTextToken: doc.fullTextToken } : {}),
    ...(doc.initFullText !== undefined ? { initFullText: doc.initFullText } : {}),
    ...(doc.initJieba !== undefined ? { initJieba: doc.initJieba } : {}),
    ...(doc.systemPageRange !== undefined ? { systemPageRange: doc.systemPageRange } : {})
  }) as DatasetDataStoredDoc;

/** 清空或按条件删除 `dataset_datas` 测试集合文档（支持透传事务 session）。 */
export const clearDatasetDataCollection = (
  filter: Record<string, unknown> = {},
  options?: { session?: ClientSession }
) =>
  getDatasetDataCollection().deleteMany(
    normalizeDatasetDataFilter(filter),
    options?.session !== undefined ? { session: options.session } : undefined
  );

/** 写入单条原始 `dataset_datas` 测试文档（支持构造缺失或 null 的历史脏记录）。 */
export const insertDatasetDataDoc = async (
  doc: DatasetDataRawDocInput,
  options?: { session?: ClientSession }
): Promise<DatasetDataStoredDoc> => {
  const stored = toStoredDoc(doc);
  await getDatasetDataCollection().insertOne(stored, {
    ignoreUndefined: true,
    ...(options?.session !== undefined ? { session: options.session } : {})
  });
  return stored;
};

/** 批量写入原始 `dataset_datas` 测试文档（支持构造缺失或 null 的历史脏记录）。 */
export const insertDatasetDataDocs = async (
  docs: readonly DatasetDataRawDocInput[],
  options?: { session?: ClientSession }
): Promise<DatasetDataStoredDoc[]> => {
  const stored = docs.map((doc) => toStoredDoc(doc));
  if (stored.length > 0) {
    await getDatasetDataCollection().insertMany(stored, {
      ignoreUndefined: true,
      ...(options?.session !== undefined ? { session: options.session } : {})
    });
  }
  return stored;
};

/** 按条件查询多条原始 `dataset_datas` 文档。 */
export const findDatasetDataDocs = (
  filter: Record<string, unknown> = {},
  options?: { sort?: Record<string, 1 | -1>; limit?: number }
) => {
  const cursor = getDatasetDataCollection().find(normalizeDatasetDataFilter(filter));
  if (options?.sort !== undefined) {
    cursor.sort(options.sort);
  }
  if (options?.limit !== undefined) {
    cursor.limit(options.limit);
  }
  return cursor.toArray();
};

/** 按条件查询单条原始 `dataset_datas` 文档。 */
export const findOneDatasetDataDoc = (
  filter: Record<string, unknown> = {},
  options?: { sort?: Record<string, 1 | -1>; session?: ClientSession }
) =>
  getDatasetDataCollection().findOne(normalizeDatasetDataFilter(filter), {
    ...(options?.sort !== undefined ? { sort: options.sort } : {}),
    ...(options?.session !== undefined ? { session: options.session } : {})
  });

/** 按主键查询单条原始 `dataset_datas` 文档。 */
export const findDatasetDataDocById = (
  id: Types.ObjectId | string,
  options?: { session?: ClientSession }
) =>
  getDatasetDataCollection().findOne(
    { _id: toMongoOid(id) },
    options?.session !== undefined ? { session: options.session } : undefined
  );

/** 按条件统计 `dataset_datas` 集合中的文档数。 */
export const countDatasetDataDocs = (
  filter: Record<string, unknown> = {},
  options?: { session?: ClientSession }
) =>
  getDatasetDataCollection().countDocuments(
    normalizeDatasetDataFilter(filter),
    options?.session !== undefined ? { session: options.session } : undefined
  );

/** 按条件批量更新原始 `dataset_datas` 文档。 */
export const updateDatasetDataDocs = (
  filter: Record<string, unknown>,
  update: Record<string, unknown>
) => getDatasetDataCollection().updateMany(normalizeDatasetDataFilter(filter), update);

export const getDatasetDataMongoModel = (): Model<Record<string, unknown>> => {
  const collection = coreMongoCollections.find(
    (item) => item.name === DATASET_DATA_COLLECTION_NAME
  );
  if (!collection) {
    throw new Error(
      `Expected collection "${DATASET_DATA_COLLECTION_NAME}" in coreMongoCollections`
    );
  }
  return getDbRuntime('mongo').bindMongoModel<unknown, Model<Record<string, unknown>>>(collection);
};

/** 按条件更新单条原始 `dataset_datas` 文档。 */
export const updateOneDatasetDataDoc = (
  filter: Record<string, unknown>,
  update: Record<string, unknown>
) => getDatasetDataCollection().updateOne(normalizeDatasetDataFilter(filter), update);
