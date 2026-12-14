import { Types, type Model } from 'mongoose';
import type { DatasetDataEmbedding } from '@fastgpt/global/core/dataset/data/embedding/type';
import type { VectorControllerType } from '../type';
import { MongoDatasetDataEmbedding } from './schema';
import { initEmbeddingMongo, MongoEmbeddingSearchIndexName } from './controller';
import { findMongoVectorOwners, mongoFullTextAdapter } from './fullText';
import { assertMongoEmbeddingVector, toMongoFullTextTokens } from './utils';

// 以完整预过滤命中的向量规模选择查询方式；阈值是初始策略，不依据返回条数建删索引。
const EXACT_SEARCH_MAX_ROWS = 200_000;

/** MongoDB 向量 provider：保留字符串向量 ID，使用 1536 维 dotProduct + INT8 标量索引。 */
export class MongoVectorCtrl implements VectorControllerType {
  constructor(private readonly model: Model<DatasetDataEmbedding> = MongoDatasetDataEmbedding) {}

  init = initEmbeddingMongo;

  insert: VectorControllerType['insert'] = async (
    { teamId, datasetId, collectionId, vectors, texts },
    beforeInsert
  ) => {
    if (vectors.length === 0) return { insertIds: [] };
    vectors.forEach(assertMongoEmbeddingVector);
    if (texts && texts.length !== vectors.length)
      throw new Error('Embedding texts and vectors must have the same length');
    const tokens = texts && (await Promise.all(texts.map(toMongoFullTextTokens)));
    await this.init();
    const createTime = new Date();
    const documents = vectors.map((vector, i) => ({
      _id: new Types.ObjectId().toHexString(),
      teamId,
      datasetId,
      collectionId,
      vector,
      createTime,
      ...(tokens && { fulltextTokens: tokens[i] })
    }));
    await beforeInsert?.();
    await this.model.insertMany(documents);
    return { insertIds: documents.map(({ _id }) => _id) };
  };

  delete: VectorControllerType['delete'] = async (props) => {
    if ('collectionId' in props) {
      await this.init();
      await this.model.deleteMany({
        teamId: props.teamId,
        datasetId: props.datasetId,
        collectionId: props.collectionId,
        _id: { $in: props.idList }
      });
      return;
    }
    const { teamId } = props;
    const filter = (() => {
      if ('id' in props) return { teamId, _id: props.id };
      if ('idList' in props) return { teamId, _id: { $in: props.idList } };
      return {
        teamId,
        datasetId: { $in: props.datasetIds },
        ...(props.collectionIds !== undefined && { collectionId: { $in: props.collectionIds } })
      };
    })();
    await this.init();
    await this.model.deleteMany(filter);
  };

  /** 共用全局 HNSW，按完整过滤后的规模自动选择 ENN / ANN，再统一返回原始内积分数。 */
  embRecall: VectorControllerType['embRecall'] = async ({
    teamId,
    datasetIds,
    vector,
    limit,
    forbidCollectionIdList,
    filterCollectionIdList
  }) => {
    if (datasetIds.length === 0 || limit <= 0) return { results: [] };
    if (
      filterCollectionIdList !== undefined &&
      filterCollectionIdList.every((id) => forbidCollectionIdList.includes(id))
    ) {
      return { results: [] };
    }
    assertMongoEmbeddingVector(vector);
    await this.init();

    // 计数与检索复用同一过滤条件，避免大知识库中的小可读集合被误判成大范围查询。
    const filter = {
      teamId,
      datasetId: { $in: datasetIds },
      ...((forbidCollectionIdList.length > 0 || filterCollectionIdList !== undefined) && {
        collectionId: {
          ...(filterCollectionIdList !== undefined && { $in: filterCollectionIdList }),
          ...(forbidCollectionIdList.length > 0 && { $nin: forbidCollectionIdList })
        }
      })
    };
    // 只需区分是否超过阈值，不为大范围查询统计全部匹配行；计数不代替权限过滤。
    const rows = await this.model.countDocuments(filter).limit(EXACT_SEARCH_MAX_ROWS + 1);
    if (rows === 0) return { results: [] };

    // 正常业务 limit <= 100；超出 ANN 候选上限的内部调用仍保留精确检索兼容行为。
    const exact = rows <= EXACT_SEARCH_MAX_ROWS || limit > 10_000;
    const recallLimit = exact ? limit : Math.min(10_000, limit * 2);
    // 原生内积避免通用数组表达式的向量展开开销，同时只将最终分数返回应用层。
    const results = await this.model.aggregate<{
      _id: string;
      collectionId: string;
      score: number;
    }>([
      {
        $vectorSearch: {
          index: MongoEmbeddingSearchIndexName,
          path: 'vector',
          queryVector: vector,
          ...(exact
            ? { exact: true }
            : { numCandidates: Math.min(10_000, Math.max(100, recallLimit * 20)) }),
          // ANN 扩大候选后使用源向量精排；ENN 已按原始精度检索，无需扩大候选。
          limit: recallLimit,
          filter
        }
      },
      {
        $project: {
          _id: 1,
          collectionId: 1,
          score: { $similarityDotProduct: ['$vector', { $literal: vector }] }
        }
      },
      { $sort: { score: -1, _id: 1 } },
      { $limit: limit }
    ]);

    return {
      // 直接返回原始向量内积，不将 INT8 的近似分数用于相似度阈值判断。
      results: results.map(({ _id, collectionId, score }) => ({
        id: _id,
        collectionId,
        score
      }))
    };
  };

  fullTextRecall: VectorControllerType['fullTextRecall'] = async (props) => ({
    results: await mongoFullTextAdapter.search(props)
  });

  listVectorRows: VectorControllerType['listVectorRows'] = async (query) => {
    await this.init();
    if ('ids' in query) {
      const owners = await findMongoVectorOwners(query.ids, this.model);
      return Array.from(owners, ([id, owner]) => ({ id, ...owner }));
    }
    const rows = await this.model
      .find({ _id: { $gt: query.after ?? '' }, createTime: { $lte: query.before } })
      .collation({ locale: 'simple' })
      .select('_id teamId datasetId collectionId')
      .sort({ _id: 1 })
      .limit(query.limit)
      .read('primary')
      .lean();
    return rows.map(({ _id, teamId, datasetId, collectionId }) => ({
      id: _id,
      teamId,
      datasetId,
      collectionId
    }));
  };

  listVectorIds: VectorControllerType['listVectorIds'] = async ({
    teamId,
    datasetId,
    collectionId,
    after,
    limit
  }) => {
    await this.init();
    const rows = await this.model
      .find({ teamId, datasetId, collectionId, ...(after ? { _id: { $gt: after } } : {}) })
      .select('_id')
      .sort({ _id: 1 })
      .limit(limit)
      .read('primary')
      .lean();
    return rows.map((row) => row._id);
  };

  getVectorCount: VectorControllerType['getVectorCount'] = async (props) => {
    await this.init();
    return this.model.countDocuments({
      ...(props.teamId !== undefined && { teamId: props.teamId }),
      ...(props.datasetId !== undefined && { datasetId: props.datasetId }),
      ...(props.collectionId !== undefined && { collectionId: props.collectionId })
    });
  };
}
