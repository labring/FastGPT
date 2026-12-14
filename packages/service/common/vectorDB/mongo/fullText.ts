import { mongo } from 'mongoose';
import { SqlFullTextMetadataSchema } from '@fastgpt/global/core/dataset/fullText/schema';
import {
  SQL_FULL_TEXT_ANALYZER_VERSION,
  SQL_FULL_TEXT_SCHEMA_VERSION
} from '@fastgpt/global/core/dataset/fullText/constants';
import { prepareSqlFullTextSearch } from '../fullText/analyzer';
import type {
  FullTextRecallHit,
  NativeFullTextAdapter,
  SqlFullTextVectorOwner
} from '../fullText/type';
import { SqlFullTextDataError } from '../fullText/utils';
import { connectEmbeddingMongo } from './controller';
import {
  assertMongoFullTextIndex,
  ensureMongoFullTextIndex,
  MongoFullTextSearchIndexName
} from './fullTextIndex';
import { embeddingMongo, MongoDatasetDataEmbedding } from './schema';
import { toMongoFullTextTokens } from './utils';

/** MongoDB 向量 ID 是字符串，早于全文迁移创建的行也使用此契约。 */
export const assertMongoFullTextVectorId = (id: string) => {
  if (typeof id !== 'string' || !id.length) {
    throw new SqlFullTextDataError('MongoDB full-text vector ID must be a non-empty string');
  }
};

/** 全文校验与存量对账共用主库读取和严格字符串匹配。 */
export async function findMongoVectorOwners(
  ids: string[],
  model = MongoDatasetDataEmbedding
): Promise<Map<string, SqlFullTextVectorOwner>> {
  ids.forEach(assertMongoFullTextVectorId);
  if (!ids.length) return new Map();
  const existing = await model
    .find({ _id: { $in: ids } })
    .collation({ locale: 'simple' })
    .select('_id teamId datasetId collectionId')
    .read('primary')
    .lean();
  return new Map(
    existing.map(({ _id, teamId, datasetId, collectionId }) => [
      _id,
      { teamId, datasetId, collectionId }
    ])
  );
}

/** Mongo 原生全文与向量同行，业务库旧全文集合不参与切读后的查询。 */
export const mongoFullTextAdapter: NativeFullTextAdapter<'mongo'> = {
  provider: 'mongo',
  async prepare({ signal } = {}) {
    signal?.throwIfAborted();
    await connectEmbeddingMongo();
    await ensureMongoFullTextIndex();
    signal?.throwIfAborted();
    return this.getMetadata();
  },
  assertCapability: assertMongoFullTextIndex,
  async getMetadata() {
    const db = embeddingMongo.connection.db;
    if (!db) throw new Error('MongoDB embedding connection is unavailable');
    const [collection] = await db
      .listCollections({
        name: MongoDatasetDataEmbedding.collection.collectionName
      })
      .toArray();
    const uuid = collection && 'info' in collection ? collection.info?.uuid : undefined;
    if (!(uuid instanceof mongo.Binary))
      throw new Error('MongoDB embedding collection UUID is unavailable');
    return SqlFullTextMetadataSchema.parse({
      targetId: uuid.toUUID().toHexString(),
      schemaVersion: SQL_FULL_TEXT_SCHEMA_VERSION,
      analyzerVersion: SQL_FULL_TEXT_ANALYZER_VERSION
    });
  },
  async fill(rows, validateOnly = false) {
    const expected = await Promise.all(
      rows.map(async ({ text, ...row }) => {
        assertMongoFullTextVectorId(row.vectorId);
        return { ...row, tokens: await toMongoFullTextTokens(text) };
      })
    );
    const invalid: string[] = [];
    for (let start = 0; start < expected.length; start += 50) {
      const chunk = expected.slice(start, start + 50);
      // NULL 及缺字段表示未回填；已有值即使冲突也保留，供校验报告。
      if (!validateOnly) {
        await MongoDatasetDataEmbedding.bulkWrite(
          chunk.map(({ vectorId, tokens, ...scope }) => ({
            updateOne: {
              filter: { _id: vectorId, ...scope, fulltextTokens: null },
              update: { $set: { fulltextTokens: tokens } },
              collation: { locale: 'simple' }
            }
          })),
          { ordered: false }
        );
      }
      const existing = await MongoDatasetDataEmbedding.find({
        _id: { $in: chunk.map(({ vectorId }) => vectorId) }
      })
        .collation({ locale: 'simple' })
        .select('_id teamId datasetId collectionId fulltextTokens')
        .read('primary')
        .lean();
      const byId = new Map(existing.map((row) => [row._id, row]));
      for (const row of chunk) {
        const actual = byId.get(row.vectorId);
        if (
          !actual ||
          actual.teamId !== row.teamId ||
          actual.datasetId !== row.datasetId ||
          actual.collectionId !== row.collectionId ||
          actual.fulltextTokens !== row.tokens
        ) {
          invalid.push(row.vectorId);
        }
      }
    }
    return invalid;
  },
  findVectorOwners: findMongoVectorOwners,
  async search(input) {
    const prepared = await prepareSqlFullTextSearch(input);
    if (!prepared) return [];
    const { teamId, datasetIds, limit, allowed, forbidCollectionIdList, terms } = prepared;
    await connectEmbeddingMongo();
    // MongoDB Search 在索引缺失时可能返回空结果，先核验就绪状态以区分正常无命中。
    await assertMongoFullTextIndex();
    const denied = allowed ? [] : forbidCollectionIdList;
    return MongoDatasetDataEmbedding.aggregate<FullTextRecallHit>([
      {
        $search: {
          index: MongoFullTextSearchIndexName,
          compound: {
            must: [
              { text: { path: 'fulltextTokens', query: terms.join(' '), matchCriteria: 'any' } }
            ],
            filter: [
              { equals: { path: 'teamId', value: teamId } },
              { in: { path: 'datasetId', value: datasetIds } },
              ...(allowed ? [{ in: { path: 'collectionId', value: allowed } }] : [])
            ],
            ...(denied.length && { mustNot: [{ in: { path: 'collectionId', value: denied } }] })
          },
          sort: { score: { $meta: 'searchScore' }, _id: 1 }
        }
      },
      {
        // mongot 异步更新，返回候选前按主库当前的团队、知识库和集合再次核对访问范围。
        $match: {
          teamId,
          datasetId: { $in: datasetIds },
          ...(allowed && { collectionId: { $in: allowed } }),
          ...(denied.length && { collectionId: { $nin: denied } })
        }
      },
      { $limit: limit },
      { $project: { _id: 0, id: '$_id', collectionId: 1, score: { $meta: 'searchScore' } } }
    ])
      .collation({ locale: 'simple' })
      .read('primary')
      .exec();
  }
};
