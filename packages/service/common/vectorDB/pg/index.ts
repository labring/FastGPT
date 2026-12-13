import { assertNumericVectorIds } from '../type';
/* pg vector crud */
import { DatasetVectorTableName, VectorVQ } from '../constants';
import { PgClient, connectPg } from './controller';
import type { VectorControllerType } from '../type';
import { getLogger, LogCategories } from '../../logger';
import { recordDatasetPgRoutePerf } from '../../opsPerf/datasetSearch';
import { buildPgVectorRecallQuery } from './utils';
import {
  findPgVectorOwners,
  ensurePgFullTextColumnSql,
  insertPgVectorFullTextRows,
  searchPgFullText
} from './fullText';

const logger = getLogger(LogCategories.INFRA.POSTGRES);

// 客户端等待必须长于服务端 statement_timeout（90 秒），避免 SQL 仍执行时释放并发额度。
const RECALL_QUERY_TIMEOUT_MS = 120_000;

export class PgVectorCtrl implements VectorControllerType {
  constructor() {}
  init = async () => {
    const isHalfVec = VectorVQ === 16;

    try {
      await connectPg();
      // 创建基础向量表与全文列；GIN 联合全文索引由顶层 initVectorStore 在表列就绪后异步在线构建，避免阻塞启动。
      await PgClient.query(`
        CREATE EXTENSION IF NOT EXISTS vector;
        CREATE TABLE IF NOT EXISTS ${DatasetVectorTableName} (
            id BIGSERIAL PRIMARY KEY,
            vector ${isHalfVec ? 'HALFVEC(1536)' : 'VECTOR(1536)'} NOT NULL,
            team_id VARCHAR(50) NOT NULL,
            dataset_id VARCHAR(50) NOT NULL,
            collection_id VARCHAR(50) NOT NULL,
            fulltext_tsv TSVECTOR,
            fulltext_len INTEGER,
            createtime TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
      `);
      await PgClient.query(ensurePgFullTextColumnSql);

      await PgClient.query(
        `CREATE INDEX CONCURRENTLY IF NOT EXISTS team_dataset_collection_index ON ${DatasetVectorTableName} USING btree(team_id, dataset_id, collection_id);`
      );
      await PgClient.query(
        `CREATE INDEX CONCURRENTLY IF NOT EXISTS create_time_index ON ${DatasetVectorTableName} USING btree(createtime);`
      );
      // 10w rows
      // await PgClient.query(`
      //   ALTER TABLE modeldata SET (
      //     autovacuum_vacuum_scale_factor = 0.1,
      //     autovacuum_analyze_scale_factor = 0.05,
      //     autovacuum_vacuum_threshold = 50,
      //     autovacuum_analyze_threshold = 50,
      //     autovacuum_vacuum_cost_delay = 20,
      //     autovacuum_vacuum_cost_limit = 200
      //   );`);

      // 100w rows
      // await PgClient.query(`
      //   ALTER TABLE modeldata SET (
      //   autovacuum_vacuum_scale_factor = 0.01,
      //   autovacuum_analyze_scale_factor = 0.02,
      //   autovacuum_vacuum_threshold = 1000,
      //   autovacuum_analyze_threshold = 1000,
      //   autovacuum_vacuum_cost_delay = 10,
      //   autovacuum_vacuum_cost_limit = 2000
      // );`)

      logger.info('Postgres vector initialization completed');
      return true;
    } catch (error) {
      logger.error('Postgres vector initialization failed', { error });
      return false;
    }
  };
  insert: VectorControllerType['insert'] = (props) => insertPgVectorFullTextRows(props);
  delete: VectorControllerType['delete'] = async (props) => {
    if ('collectionId' in props) {
      assertNumericVectorIds(props.idList);
      await PgClient.query(
        `DELETE FROM ${DatasetVectorTableName} WHERE team_id=$1 AND dataset_id=$2 AND collection_id=$3 AND id=ANY($4::bigint[])`,
        [props.teamId, props.datasetId, props.collectionId, props.idList]
      );
      return;
    }
    const { teamId } = props;

    const teamIdWhere = `team_id='${String(teamId)}' AND`;

    const where = await (() => {
      if ('id' in props && props.id) return `${teamIdWhere} id=${props.id}`;

      if ('datasetIds' in props && props.datasetIds) {
        const datasetIdWhere = `dataset_id IN (${props.datasetIds
          .map((id) => `'${String(id)}'`)
          .join(',')})`;

        if ('collectionIds' in props && props.collectionIds) {
          return `${teamIdWhere} ${datasetIdWhere} AND collection_id IN (${props.collectionIds
            .map((id) => `'${String(id)}'`)
            .join(',')})`;
        }

        return `${teamIdWhere} ${datasetIdWhere}`;
      }

      if ('idList' in props && Array.isArray(props.idList)) {
        if (props.idList.length === 0) return;
        return `${teamIdWhere} id IN (${props.idList.map((id) => String(id)).join(',')})`;
      }
      return Promise.reject('deleteDatasetData: no where');
    })();

    if (!where) return;

    await PgClient.delete(DatasetVectorTableName, {
      where: [where]
    });
  };
  /** 按知识库分组召回并统一 FP32 排序；索引参数只作用于本次事务，失败时归还干净连接。 */
  embRecall: VectorControllerType['embRecall'] = async (props) => {
    const query = buildPgVectorRecallQuery(props);
    if (!query) return { results: [] };
    recordDatasetPgRoutePerf({ usesHnsw: query.usesHnsw, maxScanTuples: query.maxScanTuples });
    // 精确分组与 HNSW 分组都等待服务端先终止超时 SQL，再归还外层并发额度。
    const recallQuery = { text: query.text, query_timeout: RECALL_QUERY_TIMEOUT_MS };

    const result = await (async () => {
      if (!query.usesHnsw) return PgClient.query(recallQuery, query.values);

      const client = await (await connectPg()).connect();
      let destroyClient = false;
      try {
        await client.query('BEGIN');
        // 多库 HNSW 联合查询可能触发 PG LLVM JIT 编译数十至数百毫秒并放大高并发内存，事务内显式关闭 JIT。
        await client.query(
          `SELECT set_config('hnsw.ef_search', $1, true),
                  set_config('hnsw.max_scan_tuples', $2, true),
                  set_config('hnsw.iterative_scan', 'relaxed_order', true),
                  set_config('jit', 'off', true)`,
          [String(props.hnswEfSearch), String(query.maxScanTuples)]
        );
        const result = await client.query<{ id: string; collection_id: string; score: number }>(
          recallQuery,
          query.values
        );
        await client.query('COMMIT');
        return result;
      } catch (error) {
        // 事务失败后必须回滚；回滚也失败的连接直接销毁，不能放回池中污染后续请求。
        try {
          await client.query('ROLLBACK');
        } catch {
          destroyClient = true;
        }
        throw error;
      } finally {
        client.release(destroyClient);
      }
    })();

    return {
      results: result.rows.map((item) => ({
        id: String(item.id),
        collectionId: item.collection_id,
        score: Number(item.score) * -1
      }))
    };
  };
  fullTextRecall: VectorControllerType['fullTextRecall'] = async (props) => ({
    results: await searchPgFullText(props)
  });

  listVectorRows: VectorControllerType['listVectorRows'] = async (query) => {
    if ('ids' in query) {
      const owners = await findPgVectorOwners(query.ids);
      return Array.from(owners, ([id, owner]) => ({ id, ...owner }));
    }
    const { rows } = await PgClient.query<{
      vector_id: string;
      team_id: string;
      dataset_id: string;
      collection_id: string;
    }>(
      `SELECT id::text AS vector_id, team_id, dataset_id, collection_id FROM ${DatasetVectorTableName}
       WHERE id > $1::bigint AND createtime <= $2::timestamptz ORDER BY id LIMIT $3`,
      [query.after ?? '0', query.before, query.limit]
    );
    return rows.map(({ vector_id, team_id, dataset_id, collection_id }) => ({
      id: vector_id,
      teamId: team_id,
      datasetId: dataset_id,
      collectionId: collection_id
    }));
  };

  listVectorIds: VectorControllerType['listVectorIds'] = async ({
    teamId,
    datasetId,
    collectionId,
    after,
    limit
  }) => {
    const { rows } = await PgClient.query<{ vector_id: string }>(
      `SELECT id::text AS vector_id FROM ${DatasetVectorTableName}
      WHERE team_id=$1 AND dataset_id=$2 AND collection_id=$3 AND id > $4::bigint ORDER BY id LIMIT $5`,
      [teamId, datasetId, collectionId, after ?? '0', limit]
    );
    return rows.map((row) => row.vector_id);
  };
  getVectorCount: VectorControllerType['getVectorCount'] = async (props) => {
    const { teamId, datasetId, collectionId } = props;

    // Build where conditions dynamically
    const whereConditions: any[] = [];

    if (teamId) {
      whereConditions.push(['team_id', String(teamId)]);
    }

    if (datasetId) {
      if (whereConditions.length > 0) whereConditions.push('and');
      whereConditions.push(['dataset_id', String(datasetId)]);
    }

    if (collectionId) {
      if (whereConditions.length > 0) whereConditions.push('and');
      whereConditions.push(['collection_id', String(collectionId)]);
    }

    // If no conditions provided, count all
    const total = await PgClient.count(DatasetVectorTableName, {
      where: whereConditions.length > 0 ? whereConditions : undefined
    });

    return total;
  };
}
