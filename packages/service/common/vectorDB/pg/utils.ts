import pg from 'pg';
import { DATASET_VECTOR_INDEX_DROP_ROWS } from '@fastgpt/global/core/dataset/vectorData/constants';
import type { EmbeddingRecallCtrlPropsType } from '../type';
import { DatasetVectorTableName } from '../constants';

// 多库 HNSW 懒加载归并后进入 FP32 主键精排的最小过采样余量，避免 FP16 边界并列影响 Top-K 精度。
const MULTI_HNSW_RERANK_EXTRA = 32;
const PG_INT32_MAX = 2_147_483_647;

/**
 * 将 ready 且至少五千行的库各自路由到 FP16 索引，其余库合并精确检索；各组取 limit 后按 FP32 截断。
 * 五千到一万行保留已有索引路由，低于五千或正在移除的库立即回到精确路径，不等待维护任务。
 * datasetId 来自当前团队的路由快照且全局唯一；HNSW 组只按该常量和防 B-tree 索引化的 collection 约束检索，
 * 避免 PG18 B-tree Skip Scan 误选 team_dataset_collection_index 导致弃用局部 HNSW 索引。
 * 多 HNSW 库使用无物化子查询 + Merge Append 懒加载归并，仅对全局 Top 候选回表主键做 FP32 精排，大幅减少 TOAST 读盘。
 */
export const buildPgVectorRecallQuery = ({
  teamId,
  datasetIds,
  datasetVectorData = [],
  vector,
  limit,
  forbidCollectionIdList,
  filterCollectionIdList
}: EmbeddingRecallCtrlPropsType) => {
  const ids = [...new Set(datasetIds.map(String))];
  if (ids.length === 0 || limit <= 0 || filterCollectionIdList?.length === 0) return;
  if (!Number.isSafeInteger(limit) || vector.length === 0 || !vector.every(Number.isFinite)) {
    throw new Error('Invalid PG vector recall input');
  }

  const forbidden = [...new Set(forbidCollectionIdList.map(String))];
  const allowed = filterCollectionIdList?.map(String).filter((id) => !forbidden.includes(id));
  if (allowed?.length === 0) return;

  // 1. 参数覆盖向量、limit、集合过滤；知识库和团队常量使用 pg.escapeLiteral。
  const values: unknown[] = [`[${vector.join(',')}]`, limit];
  const exactCollectionClauses: string[] = [];
  const hnswCollectionClauses: string[] = [];
  if (allowed) {
    values.push(allowed);
    exactCollectionClauses.push(`collection_id = ANY($${values.length}::varchar[])`);
    // 拼接空串阻止 PG18 对 team_dataset_collection_index 走 B-tree Skip Scan，确保命中局部 HNSW + iterative_scan。
    hnswCollectionClauses.push(`(collection_id || '') = ANY($${values.length}::varchar[])`);
  } else if (forbidden.length > 0) {
    values.push(forbidden);
    exactCollectionClauses.push(`NOT (collection_id = ANY($${values.length}::varchar[]))`);
    hnswCollectionClauses.push(`NOT ((collection_id || '') = ANY($${values.length}::varchar[]))`);
  }
  const exactWhere = [`team_id = ${pg.escapeLiteral(String(teamId))}`, ...exactCollectionClauses];
  const metadata = new Map(datasetVectorData.map((item) => [String(item.datasetId), item]));
  const indexed = ids.filter((id) => {
    const data = metadata.get(id);
    return data?.pgIndex === 'ready' && data.rows >= DATASET_VECTOR_INDEX_DROP_ROWS;
  });
  const indexedSet = new Set(indexed);
  const exact = ids.filter((id) => !indexedSet.has(id));
  // 事务内各 HNSW 分组独立使用扫描上限，取最大库行数即可；GUC 只接受 int32。
  const maxScanTuples = indexed.reduce(
    (max, id) => Math.min(PG_INT32_MAX, Math.max(max, metadata.get(id)!.rows)),
    0
  );

  // 2. 参数先声明为 vector，避免 PG 从首次 halfvec 转换推断类型，提前量化重排使用的查询向量。
  // 单 HNSW 库仅取 limit 行直接物化并做 FP32 重排；多 HNSW 库通过 Merge Append 懒加载归并后再按主键回表做 FP32 精排。
  const ctes: string[] = [];
  const groups: string[] = [];
  const halfvecExpr = `vector::halfvec(${vector.length}) <#> $1::vector::halfvec(${vector.length})`;

  if (indexed.length === 1) {
    const id = indexed[0];
    ctes.push(`candidates_0 AS MATERIALIZED (
      SELECT id, collection_id, vector
      FROM ${DatasetVectorTableName}
      WHERE ${[`dataset_id = ${pg.escapeLiteral(id)}`, ...hnswCollectionClauses].join(' AND ')}
      ORDER BY ${halfvecExpr}
      LIMIT $2
    )`);
    groups.push(`(SELECT id, collection_id, vector::vector <#> $1::vector AS score
      FROM candidates_0)`);
  } else if (indexed.length > 1) {
    const rerankLimit = Math.min(
      PG_INT32_MAX,
      indexed.length * limit,
      Math.max(limit + MULTI_HNSW_RERANK_EXTRA, Math.ceil(limit * 1.5))
    );
    values.push(rerankLimit);
    const rerankLimitParam = `$${values.length}`;
    const branches = indexed.map(
      (id) => `(SELECT id, collection_id, ${halfvecExpr} AS approx_score
        FROM ${DatasetVectorTableName}
        WHERE ${[`dataset_id = ${pg.escapeLiteral(id)}`, ...hnswCollectionClauses].join(' AND ')}
        ORDER BY ${halfvecExpr}
        LIMIT $2)`
    );
    ctes.push(`hnsw_candidates AS MATERIALIZED (
      SELECT id, collection_id
      FROM (${branches.join('\nUNION ALL\n')}) AS hnsw_union
      ORDER BY approx_score, id
      LIMIT ${rerankLimitParam}
    )`);
    groups.push(`(SELECT c.id, c.collection_id, m.vector::vector <#> $1::vector AS score
      FROM hnsw_candidates c
      JOIN ${DatasetVectorTableName} m ON m.id = c.id)`);
  }

  if (exact.length > 0) {
    const datasetParams = exact.map((id) => {
      values.push(id);
      return `$${values.length}::varchar`;
    });
    // +0 阻止旧全局 HNSW 接管精确分组；仍允许 team/dataset/collection B-tree 过滤。
    groups.push(`(SELECT id, collection_id, vector::vector <#> $1::vector AS score
      FROM ${DatasetVectorTableName}
      WHERE ${exactWhere.join(' AND ')} AND dataset_id IN (${datasetParams.join(', ')})
      ORDER BY (vector::vector <#> $1::vector) + 0, id LIMIT $2)`);
  }

  return {
    text: `${ctes.length > 0 ? `WITH ${ctes.join(',\n')}` : ''}
      SELECT id, collection_id, score FROM (${groups.join('\nUNION ALL\n')}) AS grouped_results
      ORDER BY score, id LIMIT $2`,
    values,
    usesHnsw: indexed.length > 0,
    maxScanTuples
  };
};
