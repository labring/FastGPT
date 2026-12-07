import {
  SQL_FULL_TEXT_ANALYZER_VERSION,
  SQL_FULL_TEXT_SCHEMA_VERSION
} from '@fastgpt/global/core/dataset/fullText/constants';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import {
  SqlFullTextMetadataSchema,
  type SqlFullTextMetadata
} from '@fastgpt/global/core/dataset/fullText/schema';
import { DatasetVectorTableName } from '../constants';
import { connectOg, OgClient } from './controller';
import type { FullTextSearchProps, InsertVectorControllerPropsType } from '../type';
import type { FullTextRecallHit, SqlFullTextRow, SqlFullTextVectorOwner } from '../fullText/type';
import {
  assertSqlFullTextVectorId,
  splitSqlFullTextRows,
  SQL_FULL_TEXT_COLUMN,
  SQL_FULL_TEXT_INDEX
} from '../fullText/utils';
import {
  prepareSqlFullTextSearch,
  tokenizeSqlFullTextRows,
  toSqlFullTextTokens
} from '../fullText/analyzer';

const metadataTable = 'fastgpt_fulltext_metadata';
const indexName = SQL_FULL_TEXT_INDEX;
const column = SQL_FULL_TEXT_COLUMN;
// 单条 INSERT 最多绑定 500 行（2500 个参数），避免大批量写入触及协议参数上限。
const FULL_TEXT_INSERT_BATCH_SIZE = 500;

/** DataVec BM25 自 7.0.0 RC2 引入，RC1 与未知大版本不能误判为兼容（支持标准版及 openGauss-lite 镜像）。 */
export const assertOpenGaussFullTextVersion = (version: string) => {
  const match = version.match(/openGauss(?:-[a-z]+)?[-\s]+7\.0\.\d+(?:[-\s]+RC(\d+))?/i);
  if (!match || (match[1] !== undefined && Number(match[1]) < 2)) {
    throw new Error('OpenGauss full text requires 7.0.x with DataVec BM25 (RC2 or later)');
  }
};

/** 读取该物理库持久化的目标身份，同时检查分词配置版本。 */
export const getOpenGaussFullTextMetadata = async (): Promise<SqlFullTextMetadata> => {
  const { rows } = await OgClient.query(
    `SELECT target_id AS "targetId", schema_version AS "schemaVersion",
      analyzer_version AS "analyzerVersion" FROM ${metadataTable} WHERE singleton = true`
  );
  return SqlFullTextMetadataSchema.parse(rows[0]);
};

/**
 * 检查真实 BM25 单列索引及索引执行计划，避免只有同名索引或退成全表扫描。
 * 使用默认内置词典；自定义 dict_path 需独立适配并重新验证，不复用当前索引配置。
 */
export const assertOpenGaussFullTextCapability = async () => {
  const { rows } = await OgClient.query<{ valid: boolean }>(`SELECT
    (i.indisvalid AND i.indnatts=1 AND a.amname='bm25' AND i.indpred IS NULL
      AND pg_get_indexdef(i.indexrelid,1,true)='${column}'
      AND NOT EXISTS (SELECT 1 FROM unnest(coalesce(c.reloptions,ARRAY[]::text[])) opt
        WHERE opt LIKE 'dict_path=%')) AS valid
    FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
    JOIN pg_am a ON a.oid=c.relam
    WHERE c.relname='${indexName}' AND i.indrelid='${DatasetVectorTableName}'::regclass
      AND c.relnamespace=(SELECT relnamespace FROM pg_class WHERE oid='${DatasetVectorTableName}'::regclass)`);
  if (!rows[0]?.valid) throw new Error('OpenGauss BM25 index is absent, invalid or incompatible');
  const plan = await OgClient.query<{ 'QUERY PLAN': string }>(
    `EXPLAIN SELECT /*+ indexscan (${DatasetVectorTableName} ${indexName}) */ id
     FROM ${DatasetVectorTableName} ORDER BY ${column} <&> $1::text DESC LIMIT 1`,
    ['全文 检索 能力 探测']
  );
  if (
    !plan.rows.some((row) =>
      new RegExp(`Index Scan using .*${indexName}`, 'i').test(row['QUERY PLAN'])
    )
  ) {
    throw new Error('OpenGauss BM25 query does not use the expected full-text index');
  }
};

/** 在当前会话的空白临时表验证 BM25 维护能力，失败时不接触业务向量表。 */
const assertOpenGaussBm25Maintenance = async (client: Pick<PoolClient, 'query'>) => {
  const probeName = 'fastgpt_bm25_maintenance_probe';
  const probe = `pg_temp.${probeName}`;
  await client.query(`CREATE TEMP TABLE ${probeName} (tokens TEXT) WITH (storage_type=astore)`);
  try {
    await client.query(`INSERT INTO ${probe} (tokens) VALUES ('fastgpt bm25 maintenance probe')`);
    await client.query(`CREATE INDEX ON ${probe} USING bm25 (tokens)`);
    await client.query(`ANALYZE ${probe}`);
    await client.query(`DELETE FROM ${probe}`);
    // VACUUM 不能在事务内执行，删除测试行后覆盖 BM25 的死元组清理。
    await client.query(`VACUUM ${probe}`);
  } catch (cause) {
    throw new Error('OpenGauss BM25 requires working ANALYZE and VACUUM before indexing', {
      cause
    });
  } finally {
    await client.query(`DROP TABLE ${probe}`);
  }
};

/**
 * 对既有 astore 普通表追加词串字段与 BM25 索引；不转换存储引擎、不改向量。
 * 迁移准备阶段在事务中核对版本、表类型与索引，错误回滚本次事务。
 */
let preparingOpenGaussFullText: Promise<SqlFullTextMetadata> | undefined;

const prepareOpenGaussFullTextInner = async (): Promise<SqlFullTextMetadata> => {
  const client = await (await connectOg()).connect();
  let transactionStarted = false;
  let discardClient = false;
  try {
    const version = await client.query<{ version: string }>('SELECT version() AS version');
    assertOpenGaussFullTextVersion(version.rows[0].version);
    const method = await client.query("SELECT 1 FROM pg_am WHERE amname='bm25'");
    if (!method.rows.length) throw new Error('DataVec BM25 is unavailable in this OpenGauss build');
    await assertOpenGaussBm25Maintenance(client);

    await client.query('BEGIN');
    transactionStarted = true;
    await client.query(`LOCK TABLE ${DatasetVectorTableName} IN SHARE UPDATE EXCLUSIVE MODE`);
    const table = await client.query<{ relkind: string; reloptions: string[] | null }>(
      `SELECT relkind,reloptions FROM pg_class WHERE oid='${DatasetVectorTableName}'::regclass`
    );
    if (
      table.rows[0]?.relkind !== 'r' ||
      table.rows[0].reloptions?.some((value) =>
        /storage_type=ustore|orientation=column|orientation=orc/i.test(value)
      )
    )
      throw new Error('OpenGauss full text requires an ordinary astore row table');
    const existingMetaTable = await client.query(
      `SELECT 1 FROM information_schema.tables WHERE table_schema=current_schema() AND table_name=$1`,
      [metadataTable]
    );
    if (existingMetaTable.rows.length) {
      const existingMeta = await client.query(
        `SELECT target_id AS "targetId", schema_version AS "schemaVersion",
          analyzer_version AS "analyzerVersion" FROM ${metadataTable} WHERE singleton = true`
      );
      if (existingMeta.rows[0]) {
        SqlFullTextMetadataSchema.parse(existingMeta.rows[0]);
      }
    }
    const columnInfo = await client.query<{ data_type: string; is_nullable: string }>(
      `SELECT data_type,is_nullable FROM information_schema.columns
       WHERE table_schema=current_schema() AND table_name=$1 AND column_name=$2`,
      [DatasetVectorTableName, column]
    );
    if (!columnInfo.rows.length)
      await client.query(`ALTER TABLE ${DatasetVectorTableName} ADD COLUMN ${column} TEXT`);
    else if (columnInfo.rows[0].data_type !== 'text' || columnInfo.rows[0].is_nullable !== 'YES') {
      throw new Error('OpenGauss full-text column must be nullable TEXT');
    }
    const index = await client.query(
      `SELECT c.oid AS existing FROM pg_class c
      WHERE c.relname=$1 AND c.relnamespace=(SELECT relnamespace FROM pg_class WHERE oid='${DatasetVectorTableName}'::regclass)`,
      [indexName]
    );
    if (!index.rows[0]?.existing)
      await client.query(
        `CREATE INDEX ${indexName} ON ${DatasetVectorTableName} USING bm25(${column})`
      );
    await client.query(`CREATE TABLE IF NOT EXISTS ${metadataTable} (
      singleton BOOLEAN PRIMARY KEY CHECK(singleton), target_id UUID NOT NULL,
      schema_version INTEGER NOT NULL, analyzer_version TEXT NOT NULL)`);
    await client.query(
      `INSERT INTO ${metadataTable} (singleton, target_id, schema_version, analyzer_version)
      SELECT true,$1::uuid,$2::integer,$3::text WHERE NOT EXISTS (SELECT 1 FROM ${metadataTable} WHERE singleton=true)`,
      [randomUUID(), SQL_FULL_TEXT_SCHEMA_VERSION, SQL_FULL_TEXT_ANALYZER_VERSION]
    );
    await client.query('COMMIT');
  } catch (error) {
    if (transactionStarted) {
      await client.query('ROLLBACK').catch(() => {
        discardClient = true;
      });
    } else {
      // 前置检查可能在临时表清理时失败，退出会话以释放遗留对象。
      discardClient = true;
    }
    throw error;
  } finally {
    client.release(discardClient);
  }
  await assertOpenGaussFullTextCapability();
  return getOpenGaussFullTextMetadata();
};

/** 合并同进程并发的 openGauss 全文准备任务，启动后台构建与手动迁移共用；结束后允许重新核验。 */
export const prepareOpenGaussFullText = (): Promise<SqlFullTextMetadata> => {
  preparingOpenGaussFullText ??= prepareOpenGaussFullTextInner().finally(() => {
    preparingOpenGaussFullText = undefined;
  });
  return preparingOpenGaussFullText;
};

/**
 * openGauss 向量与全文词串同写：原文经外置分析器转成词串，超 500 行在同一事务中分批写入。
 */
export const insertOpenGaussVectorFullTextRows = async (
  props: InsertVectorControllerPropsType
): Promise<{ insertIds: string[] }> => {
  const { teamId, datasetId, collectionId, vectors } = props;
  if (props.texts?.length !== vectors.length) {
    throw new Error('Full-text inputs must match vector inputs');
  }
  if (!vectors.length) return { insertIds: [] };
  const tokens = await Promise.all(props.texts.map(toSqlFullTextTokens));

  const buildBatchInsert = (start: number, end: number) => {
    const slice = vectors.slice(start, end);
    const values = slice.flatMap((vector, offset) => [
      `[${vector.join(',')}]`,
      String(teamId),
      String(datasetId),
      String(collectionId),
      tokens[start + offset]
    ]);
    const tuples = slice
      .map((_, offset) => {
        const n = offset * 5;
        return `($${n + 1},$${n + 2},$${n + 3},$${n + 4},$${n + 5})`;
      })
      .join(',');
    return {
      sql: `INSERT INTO ${DatasetVectorTableName} (vector,team_id,dataset_id,collection_id,${column})
       VALUES ${tuples} RETURNING id::text`,
      values
    };
  };

  if (vectors.length <= FULL_TEXT_INSERT_BATCH_SIZE) {
    const { sql, values } = buildBatchInsert(0, vectors.length);
    const { rows } = await OgClient.query<{ id: string }>(sql, values);
    return { insertIds: rows.map(({ id }) => id) };
  }

  const client = await (await connectOg()).connect();
  try {
    await client.query('BEGIN');
    const insertIds: string[] = [];
    for (let start = 0; start < vectors.length; start += FULL_TEXT_INSERT_BATCH_SIZE) {
      const { sql, values } = buildBatchInsert(start, start + FULL_TEXT_INSERT_BATCH_SIZE);
      const { rows } = await client.query<{ id: string }>(sql, values);
      insertIds.push(...rows.map(({ id }) => id));
    }
    await client.query('COMMIT');
    return { insertIds };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
};

/** 仅补同归属已有行的 NULL，不覆盖非空冲突；写后通过 UPDATE RETURNING 跳过已回填行，其余行按主键精确校验，验收模式只读。 */
export const fillOpenGaussFullText = async (
  rows: SqlFullTextRow[],
  validateOnly = false
): Promise<string[]> => {
  if (!rows.length) return [];
  const chunks = [...splitSqlFullTextRows(await tokenizeSqlFullTextRows(rows))];
  const buildBoundValues = (target: (typeof chunks)[number]) => ({
    values: target.flatMap(({ vectorId, teamId, datasetId, collectionId, tokens }) => [
      vectorId,
      teamId,
      datasetId,
      collectionId,
      tokens
    ]),
    tuples: target
      .map((_, index) => {
        const n = index * 5;
        return `($${n + 1}::bigint,$${n + 2}::text,$${n + 3}::text,$${n + 4}::text,$${n + 5}::text)`;
      })
      .join(',')
  });

  const invalidIds: string[] = [];
  for (const chunk of chunks) {
    const initialBound = buildBoundValues(chunk);
    let toValidate = chunk;
    if (!validateOnly) {
      const { values, tuples } = initialBound;
      // 仅对 id 使用等值条件以强制走主键索引，归属列用 IS NOT DISTINCT FROM 防止优化器误选集合复合索引。
      const { rows: updated } = await OgClient.query<{ id: string }>(
        `UPDATE ${DatasetVectorTableName} m SET ${column} = v.tokens
      FROM (VALUES ${tuples}) AS v(id,team_id,dataset_id,collection_id,tokens)
      WHERE m.id = v.id
        AND m.team_id IS NOT DISTINCT FROM v.team_id
        AND m.dataset_id IS NOT DISTINCT FROM v.dataset_id
        AND m.collection_id IS NOT DISTINCT FROM v.collection_id
        AND m.${column} IS NULL
      RETURNING m.id::text`,
        values
      );
      const hasUniqueIds = new Set(chunk.map(({ vectorId }) => vectorId)).size === chunk.length;
      if (hasUniqueIds && updated.length > 0) {
        const updatedIds = new Set(updated.map(({ id }) => id));
        toValidate = chunk.filter(({ vectorId }) => !updatedIds.has(vectorId));
        if (!toValidate.length) continue;
      }
    }
    const { values, tuples } = toValidate === chunk ? initialBound : buildBoundValues(toValidate);
    const { rows: invalid } = await OgClient.query<{ id: string }>(
      `SELECT v.id::text FROM (VALUES ${tuples}) AS v(id,team_id,dataset_id,collection_id,tokens)
      LEFT JOIN ${DatasetVectorTableName} m ON m.id = v.id
      WHERE m.id IS NULL
        OR m.team_id IS DISTINCT FROM v.team_id
        OR m.dataset_id IS DISTINCT FROM v.dataset_id
        OR m.collection_id IS DISTINCT FROM v.collection_id
        OR m.${column} IS DISTINCT FROM v.tokens`,
      values
    );
    invalidIds.push(...invalid.map(({ id }) => id));
  }
  return invalidIds;
};

/** 按全局主键批量查询已存在向量行的物理归属，供迁移区分缺失/异归属碰撞与同归属内容冲突。 */
export const findOpenGaussVectorOwners = async (
  ids: string[]
): Promise<Map<string, SqlFullTextVectorOwner>> => {
  ids.forEach(assertSqlFullTextVectorId);
  const owners = new Map<string, SqlFullTextVectorOwner>();
  for (let start = 0; start < ids.length; start += 50) {
    const { rows } = await OgClient.query<{
      id: string;
      teamId: string;
      datasetId: string;
      collectionId: string;
    }>(
      `SELECT id::text, team_id AS "teamId", dataset_id AS "datasetId", collection_id AS "collectionId" FROM ${DatasetVectorTableName} WHERE id = ANY($1::bigint[])`,
      [ids.slice(start, start + 50)]
    );
    rows.forEach(({ id, teamId, datasetId, collectionId }) =>
      owners.set(id, { teamId, datasetId, collectionId })
    );
  }
  return owners;
};

/**
 * OpenGauss 的 <&> 必须配合 BM25 索引降序排序；过滤先于 LIMIT。
 * 查询先经外置分析器切成去重词，以空格连接后交给 BM25；只含停用词/标点时直接返回空结果。
 * 原生零分表示没有命中，不参与业务召回；原始分数交由现有 RRF/rerank 消费。
 */
export const searchOpenGaussFullText = async (
  input: FullTextSearchProps
): Promise<FullTextRecallHit[]> => {
  const prepared = await prepareSqlFullTextSearch(input);
  if (!prepared) return [];
  const { teamId, datasetIds, limit, allowed, forbidCollectionIdList, terms } = prepared;
  const { rows } = await OgClient.query<{
    id: string;
    collectionId: string;
    score: number | string;
  }>(
    `SELECT /*+ indexscan (${DatasetVectorTableName} ${indexName}) */
       id::text AS id,collection_id AS "collectionId",${column} <&> $1::text AS score
     FROM ${DatasetVectorTableName} WHERE team_id=$2 AND dataset_id=ANY($3::varchar[])
       AND ($4::varchar[] IS NULL OR collection_id=ANY($4::varchar[]))
       AND NOT (collection_id=ANY($5::varchar[]))
     ORDER BY ${column} <&> $1::text DESC LIMIT $6`,
    [terms.join(' '), teamId, datasetIds, allowed ?? null, forbidCollectionIdList, limit]
  );
  return rows
    .filter((row) => Number(row.score) > 0)
    .map((row) => ({ ...row, score: Number(row.score) }));
};
