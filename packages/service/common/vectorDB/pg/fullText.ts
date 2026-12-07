import {
  SQL_FULL_TEXT_ANALYZER_VERSION,
  SQL_FULL_TEXT_SCHEMA_VERSION
} from '@fastgpt/global/core/dataset/fullText/constants';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import {
  SqlFullTextMetadataSchema,
  type SqlFullTextMetadata
} from '@fastgpt/global/core/dataset/fullText/schema';
import { connectPg, PgClient } from './controller';
import { DatasetVectorTableName } from '../constants';
import type { FullTextSearchProps, InsertVectorControllerPropsType } from '../type';
import type { FullTextRecallHit, SqlFullTextRow, SqlFullTextVectorOwner } from '../fullText/type';
import {
  assertSqlFullTextVectorId,
  splitSqlFullTextRows,
  SQL_FULL_TEXT_INDEX
} from '../fullText/utils';
import {
  prepareSqlFullTextSearch,
  tokenizeSqlFullTextRows,
  toSqlFullTextTokens
} from '../fullText/analyzer';
import { getJiebaDictStats, type JiebaDictStats } from '../../string/jieba';
import { getLogger, LogCategories } from '../../logger';
import { serviceEnv } from '../../../env';

const metadataTable = 'fastgpt_fulltext_metadata';
const indexName = SQL_FULL_TEXT_INDEX;
const tsvColumn = 'fulltext_tsv';
const lenColumn = 'fulltext_len';
const expectedIndexDefinition = `gin (team_id, dataset_id, ${tsvColumn})`;
const FULL_TEXT_STATS_TARGET = 1000;
// 单条 INSERT 最多绑定 500 行（3000 个参数），避免大批量写入触及 PG 协议参数数量上限。
const FULL_TEXT_INSERT_BATCH_SIZE = 500;
const logger = getLogger(LogCategories.INFRA.POSTGRES);

const BM25_K1 = 1.2;
const BM25_B = 0.75;
const DEFAULT_AVGDL = 100;
const CORPUS_STATS_TTL_MS = 5 * 60 * 1000;
const MAX_SCORED_TERMS = 32;
const MAX_OR_GATE_TERMS = 12;
// pg_stats 中 IDF < 3.0 对应语料出现率 DF > 5% 的高频泛化词；封顶 3.0 防止 OOV 高 IDF 词误剪正常实词。
const MIN_CORE_OR_GATE_IDF = 3.0;
const FALLBACK_OR_GATE_CAP = 3;
// 全文 GIN 命中过多高频词行时，在 BM25 精排前截断候选上限，防止单查询扫描数十万行并触发 PG 并行扫描与 LLVM JIT。
const FULL_TEXT_MIN_CANDIDATE_CAP = 10_000;
const FULL_TEXT_MAX_CANDIDATE_CAP = 50_000;
const OOV_PSEUDO_FREQ = 50;
// 至少包含一个字母或数字，过滤纯标点词，避免 plainto_tsquery 产生空 tsquery 与 NOTICE 日志。
const INDEXABLE_TERM_PATTERN = /[\p{L}\p{N}]/u;

// 英文高频实词先验 DF（仅在 pg_stats 尚未收集该词时兜底；表 ANALYZE 后优先使用真实语料统计）。
const ENGLISH_COMMON_DF_FALLBACK = new Map<string, number>([
  ['called', 0.08],
  ['part', 0.08],
  ['time', 0.09],
  ['year', 0.08],
  ['years', 0.08],
  ['city', 0.06],
  ['country', 0.06],
  ['state', 0.07],
  ['world', 0.07],
  ['people', 0.07],
  ['number', 0.07],
  ['system', 0.07],
  ['data', 0.08],
  ['work', 0.07],
  ['made', 0.08],
  ['make', 0.07],
  ['found', 0.06],
  ['group', 0.06],
  ['place', 0.06],
  ['point', 0.06],
  ['case', 0.06],
  ['type', 0.06],
  ['file', 0.06],
  ['user', 0.06],
  ['method', 0.05]
]);

type PgFullTextIndex = {
  extversion: string;
  indisvalid: boolean;
  definition: string;
};

type PgCorpusStats = {
  dfRatios: ReadonlyMap<string, number>;
  avgdl: number;
};

type PgStatsRow = {
  attname: string;
  nullFrac: number | null;
  elems: string[] | null;
  freqs: number[] | null;
  hist: number[] | null;
  mcv: number[] | null;
  mcf: number[] | null;
};

const EMPTY_CORPUS_STATS: PgCorpusStats = {
  dfRatios: new Map(),
  avgdl: DEFAULT_AVGDL
};

// 按当前 PG 连接池隔离缓存，避免集成测试切换 schema/pool 时串用统计，并在池释放后自动回收。
const corpusStatsCache = new WeakMap<object, { expiresAt: number; stats: PgCorpusStats }>();
const corpusStatsInflight = new WeakMap<object, Promise<PgCorpusStats>>();

const readCorpusStatsSql = `SELECT s.attname,
    s.null_frac AS "nullFrac",
    s.most_common_elems::text::text[] AS elems,
    s.most_common_elem_freqs AS freqs,
    s.histogram_bounds::text::integer[] AS hist,
    s.most_common_vals::text::integer[] AS mcv,
    s.most_common_freqs AS mcf
  FROM pg_stats s
  JOIN pg_class c ON c.oid = to_regclass('${DatasetVectorTableName}')
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE s.schemaname = n.nspname
    AND s.tablename = c.relname
    AND s.attname IN ('${tsvColumn}', '${lenColumn}')`;

const readIndexSql = `SELECT e.extversion, i.indisvalid, pg_get_indexdef(i.indexrelid) AS definition
  FROM pg_extension e, pg_index i
  WHERE e.extname = 'btree_gin' AND i.indexrelid = to_regclass('${indexName}')
    AND i.indrelid = to_regclass('${DatasetVectorTableName}')`;

const capabilityError =
  'PG full-text extension or index does not match the supported configuration';

const hasExpectedDefinition = (row: Pick<PgFullTextIndex, 'definition'>) =>
  row.definition.replace(/\s+/g, ' ').split(' USING ')[1] === expectedIndexDefinition;

/** 统计经 to_tsvector('simple', ...) 实际入库的有效词数，与 BM25 文档长度归一化对齐。 */
const countPgFullTextTokens = (tokens: string): number => {
  if (!tokens) return 0;
  let count = 0;
  for (const token of tokens.split(' ')) {
    if (INDEXABLE_TERM_PATTERN.test(token)) count += 1;
  }
  return count;
};

/** 读取目标库自身的持久身份；不使用连接串或主机名作为迁移身份。 */
export const getPgFullTextMetadata = async (): Promise<SqlFullTextMetadata> => {
  const { rows } = await PgClient.query(
    `SELECT target_id AS "targetId", schema_version AS "schemaVersion",
      analyzer_version AS "analyzerVersion" FROM ${metadataTable} WHERE singleton = true`
  );
  return SqlFullTextMetadataSchema.parse(rows[0]);
};

/** 精确核对 btree_gin 扩展与 GIN 联合索引；同名错误索引不能当作就绪。 */
export const assertPgFullTextCapability = async () => {
  const {
    rows: [index]
  } = await PgClient.query<PgFullTextIndex>(readIndexSql);
  if (!index?.indisvalid || !hasExpectedDefinition(index)) {
    throw new Error(capabilityError);
  }
};

/** 仅旧表缺列时才申请短暂表锁；普通可空列加列仅改元数据、不触发全表重写，稳态重启不加锁。 */
export const ensurePgFullTextColumnSql = `DO $fulltext$
BEGIN
  IF (
    SELECT count(*) FROM pg_attribute
    WHERE attrelid = '${DatasetVectorTableName}'::regclass
      AND attname IN ('${tsvColumn}', '${lenColumn}')
      AND attnum > 0 AND NOT attisdropped
  ) < 2 THEN
    PERFORM set_config('lock_timeout', '5s', true);
    ALTER TABLE ${DatasetVectorTableName}
      ADD COLUMN IF NOT EXISTS ${tsvColumn} TSVECTOR,
      ADD COLUMN IF NOT EXISTS ${lenColumn} INTEGER;
  END IF;
END
$fulltext$`;

const ensureStatsTargetSql = `DO $fulltext$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = '${DatasetVectorTableName}'::regclass
      AND attname = '${tsvColumn}'
      AND attnum > 0 AND NOT attisdropped
      AND attstattarget < ${FULL_TEXT_STATS_TARGET}
  ) THEN
    ALTER TABLE ${DatasetVectorTableName}
      ALTER COLUMN ${tsvColumn} SET STATISTICS ${FULL_TEXT_STATS_TARGET};
  END IF;
END
$fulltext$`;

/**
 * 准备扩展、全文列与 GIN 联合索引（启动异步与手动迁移共用）。用会话级锁串行化跨节点准备，
 * 列 DDL 提交后再执行 CREATE INDEX CONCURRENTLY，全程不阻塞线上写入。
 */
export const preparePgFullText = async ({
  signal
}: { signal?: AbortSignal } = {}): Promise<SqlFullTextMetadata> => {
  signal?.throwIfAborted();
  // 独立会话沿用目标库配置，避免连接池的短查询超时中断大型索引构建。
  const { options } = await connectPg();
  signal?.throwIfAborted();
  const connection = { ...options, password: options.password };
  const client = new pg.Client({
    ...connection,
    application_name: 'fastgpt-pg-fulltext-prepare',
    query_timeout: 0,
    statement_timeout: 0
  });
  client.on('error', (error) => {
    if (!signal?.aborted) logger.warn('PG full-text preparation connection failed', { error });
  });
  let backend: { pid: number; startedAt: string } | undefined;
  let closing: Promise<void> | undefined;
  let rejectHandshake: ((reason: unknown) => void) | undefined;
  const close = () =>
    (closing ??= (async () => {
      try {
        if (signal?.aborted && backend) {
          // 仅终止本轮 DDL 会话。独立短连接等待服务端释放锁，PID 和启动时间必须同时匹配。
          const control = new pg.Client({
            ...connection,
            connectionTimeoutMillis: 3000,
            query_timeout: 5000,
            statement_timeout: 4000
          });
          control.on('error', (error) =>
            logger.warn('PG full-text cancellation connection failed', { error })
          );
          try {
            await control.connect();
            const {
              rows: [result]
            } = await control.query<{ terminated: boolean }>(
              `SELECT pg_terminate_backend(pid, 3000) AS terminated
               FROM pg_stat_activity WHERE pid = $1 AND backend_start = $2::timestamptz`,
              [backend.pid, backend.startedAt]
            );
            if (result?.terminated === false)
              logger.warn('PG full-text preparation backend did not exit in time');
          } finally {
            await control.end();
          }
        }
      } finally {
        await client.end();
      }
    })().catch((error) => logger.warn('PG full-text preparation could not close', { error })));
  const abort = () => {
    // pg 主动关闭握手中的 socket 后，connect() 可能仍不结算，单独结束等待。
    rejectHandshake?.(signal?.reason);
    void close();
  };
  const executeDdl = async (sql: string, values?: unknown[]) => {
    signal?.throwIfAborted();
    await client.query(sql, values);
  };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    await (signal
      ? new Promise<void>((resolve, reject) => {
          rejectHandshake = reject;
          void client.connect().then(resolve, reject);
        })
      : client.connect());
    rejectHandshake = undefined;
    signal?.throwIfAborted();
    if (signal) {
      const { rows } = await client.query<{ pid: number; startedAt: string }>(
        `SELECT pg_backend_pid() AS pid, backend_start::text AS "startedAt"
         FROM pg_stat_activity WHERE pid = pg_backend_pid()`
      );
      backend = rows[0];
      signal.throwIfAborted();
    }
    await client.query("SET lock_timeout = '5s'");
    await client.query('SELECT pg_advisory_lock(20261110, 1)');
    await executeDdl('CREATE EXTENSION IF NOT EXISTS btree_gin');
    const existingMetaTable = await client.query<{ regclass: string | null }>(
      `SELECT to_regclass('${metadataTable}')::text AS regclass`
    );
    if (existingMetaTable.rows[0]?.regclass) {
      const existingMeta = await client.query(
        `SELECT target_id AS "targetId", schema_version AS "schemaVersion",
          analyzer_version AS "analyzerVersion" FROM ${metadataTable} WHERE singleton = true`
      );
      if (existingMeta.rows[0]) SqlFullTextMetadataSchema.parse(existingMeta.rows[0]);
    }

    const {
      rows: [index]
    } = await client.query<PgFullTextIndex>(readIndexSql);
    if (index && !hasExpectedDefinition(index)) throw new Error(capabilityError);
    await executeDdl(ensurePgFullTextColumnSql);
    if (!index?.indisvalid) {
      // 并发建索引被中断时可能留下无效索引。仅重建同表、同名且定义完全匹配的索引。
      if (index) await executeDdl(`DROP INDEX CONCURRENTLY ${indexName}`);
      await executeDdl(
        `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${indexName} ON ${DatasetVectorTableName} USING ${expectedIndexDefinition}`
      );
    }
    // 调高 fulltext_tsv 统计抽样槽位，让 ANALYZE 后 pg_stats 收集高频词 DF 供 BM25 混合 IDF 使用。
    await executeDdl(ensureStatsTargetSql);
    const {
      rows: [preparedIndex]
    } = await client.query<PgFullTextIndex>(readIndexSql);
    if (!preparedIndex?.indisvalid || !hasExpectedDefinition(preparedIndex)) {
      throw new Error(capabilityError);
    }

    await executeDdl(`CREATE TABLE IF NOT EXISTS ${metadataTable} (
      singleton BOOLEAN PRIMARY KEY CHECK (singleton), target_id UUID NOT NULL,
      schema_version INTEGER NOT NULL, analyzer_version TEXT NOT NULL
    )`);
    await executeDdl(
      `INSERT INTO ${metadataTable} (singleton, target_id, schema_version, analyzer_version)
      VALUES (true, $1, $2, $3)
      ON CONFLICT (singleton) DO NOTHING`,
      [randomUUID(), SQL_FULL_TEXT_SCHEMA_VERSION, SQL_FULL_TEXT_ANALYZER_VERSION]
    );
    const result = await client.query(
      `SELECT target_id AS "targetId", schema_version AS "schemaVersion",
        analyzer_version AS "analyzerVersion" FROM ${metadataTable} WHERE singleton = true`
    );
    signal?.throwIfAborted();
    return SqlFullTextMetadataSchema.parse(result.rows[0]);
  } finally {
    signal?.removeEventListener('abort', abort);
    await close();
  }
};

/**
 * PG 向量与全文倒排同写：原文经外置分析器切词后直接写入 fulltext_tsv 与 fulltext_len，
 * 不冗余落盘原词串，超 500 行在同一事务中分批写入。
 */
export const insertPgVectorFullTextRows = async (
  props: InsertVectorControllerPropsType
): Promise<{ insertIds: string[] }> => {
  const { teamId, datasetId, collectionId, vectors } = props;
  if (props.texts?.length !== vectors.length) {
    throw new Error('PG full-text inputs must match vector inputs');
  }
  if (!vectors.length) return { insertIds: [] };
  const tokens = await Promise.all(props.texts.map(toSqlFullTextTokens));
  const lengths = tokens.map(countPgFullTextTokens);

  const buildBatchInsert = (start: number, end: number) => {
    const slice = vectors.slice(start, end);
    const values = slice.flatMap((vector, offset) => [
      `[${vector.join(',')}]`,
      String(teamId),
      String(datasetId),
      String(collectionId),
      tokens[start + offset],
      lengths[start + offset]
    ]);
    const tuples = slice
      .map((_, offset) => {
        const n = offset * 6;
        return `($${n + 1},$${n + 2},$${n + 3},$${n + 4},to_tsvector('simple',$${n + 5}),$${n + 6})`;
      })
      .join(',');
    return {
      sql: `INSERT INTO ${DatasetVectorTableName} (vector,team_id,dataset_id,collection_id,${tsvColumn},${lenColumn})
       VALUES ${tuples} RETURNING id::text`,
      values
    };
  };

  if (vectors.length <= FULL_TEXT_INSERT_BATCH_SIZE) {
    const { sql, values } = buildBatchInsert(0, vectors.length);
    const { rows } = await PgClient.query<{ id: string }>(sql, values);
    return { insertIds: rows.map(({ id }) => id) };
  }

  const client = await (await connectPg()).connect();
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

// 单条 UNNEST SQL 仅固定绑定 6 个数组参数，单块放大至 250 行（仍受 1 MiB 字节上限约束），降低 RTT 与事务提交次数。
const PG_FULL_TEXT_FILL_CHUNK_ROWS = 250;
// 按 PG 连接池规模弹性取并发（默认 DB_MAX_LINK=10 保持 4，生产大池封顶 8），避免抢占线上检索连接。
const getFullTextFillConcurrency = () =>
  Math.min(8, Math.max(4, Math.floor(serviceEnv.DB_MAX_LINK / 4)));

/**
 * 只给同归属的已有行补 NULL 的 fulltext_tsv 与 fulltext_len，不创建向量、不覆盖非空冲突行。
 * 按主键升序分块并使用 UNNEST 固定参数形态，提升同块堆页局部性并避免不同并发块穿插重叠主键区间；
 * 写后通过 UPDATE RETURNING 确认已回填行，仅对未更新行（或验收模式/批内重复 ID）走主键精确校验。
 */
export const fillPgFullText = async (
  rows: SqlFullTextRow[],
  validateOnly = false
): Promise<string[]> => {
  if (!rows.length) return [];
  const tokenized = await tokenizeSqlFullTextRows(rows);
  tokenized.forEach(({ vectorId }) => assertSqlFullTextVectorId(vectorId));
  // 按 BIGSERIAL 主键升序分块，让同块记录集中落在相邻堆页与索引页，并避免不同并发块穿插重叠主键区间（块内具体扫描顺序仍由 PG 执行计划决定）。
  const sorted =
    tokenized.length > 1
      ? [...tokenized].sort((a, b) => {
          const aId = BigInt(a.vectorId);
          const bId = BigInt(b.vectorId);
          return aId < bId ? -1 : aId > bId ? 1 : 0;
        })
      : tokenized;
  const chunks = [...splitSqlFullTextRows(sorted, PG_FULL_TEXT_FILL_CHUNK_ROWS)];
  const buildBoundValues = (target: (typeof chunks)[number]) => [
    target.map(({ vectorId }) => vectorId),
    target.map(({ teamId }) => teamId),
    target.map(({ datasetId }) => datasetId),
    target.map(({ collectionId }) => collectionId),
    target.map(({ tokens }) => tokens),
    target.map(({ tokens }) => countPgFullTextTokens(tokens))
  ];

  const runChunk = async (chunk: (typeof chunks)[number]) => {
    const initialValues = buildBoundValues(chunk);
    let toValidate = chunk;
    if (!validateOnly) {
      // 仅对 id 使用等值条件以强制走主键索引，归属列用 IS NOT DISTINCT FROM 防止 PG 按列独立估算误选 team_dataset_collection_index 造成大集合扫描放大。
      const { rows: updated } = await PgClient.query<{ id: string }>(
        `UPDATE ${DatasetVectorTableName} m
        SET ${tsvColumn} = to_tsvector('simple', v.tokens), ${lenColumn} = v.len
        FROM UNNEST($1::bigint[],$2::text[],$3::text[],$4::text[],$5::text[],$6::integer[]) AS v(id,team_id,dataset_id,collection_id,tokens,len)
        WHERE m.id = v.id
          AND m.team_id IS NOT DISTINCT FROM v.team_id
          AND m.dataset_id IS NOT DISTINCT FROM v.dataset_id
          AND m.collection_id IS NOT DISTINCT FROM v.collection_id
          AND m.${tsvColumn} IS NULL AND m.${lenColumn} IS NULL
        RETURNING m.id::text`,
        initialValues
      );
      const hasUniqueIds = new Set(chunk.map(({ vectorId }) => vectorId)).size === chunk.length;
      if (hasUniqueIds && updated.length > 0) {
        const updatedIds = new Set(updated.map(({ id }) => id));
        toValidate = chunk.filter(({ vectorId }) => !updatedIds.has(vectorId));
        if (!toValidate.length) return [];
      }
    }
    const values = toValidate === chunk ? initialValues : buildBoundValues(toValidate);
    const { rows: invalid } = await PgClient.query<{ id: string }>(
      `SELECT v.id::text FROM UNNEST($1::bigint[],$2::text[],$3::text[],$4::text[],$5::text[],$6::integer[]) AS v(id,team_id,dataset_id,collection_id,tokens,len)
      LEFT JOIN ${DatasetVectorTableName} m ON m.id = v.id
      WHERE m.id IS NULL
        OR m.team_id IS DISTINCT FROM v.team_id
        OR m.dataset_id IS DISTINCT FROM v.dataset_id
        OR m.collection_id IS DISTINCT FROM v.collection_id
        OR m.${tsvColumn} IS DISTINCT FROM to_tsvector('simple', v.tokens)
        OR m.${lenColumn} IS DISTINCT FROM v.len`,
      values
    );
    return invalid.map(({ id }) => id);
  };

  if (chunks.length === 1) return runChunk(chunks[0]);

  // 大批回填拆成多块（每块上限 250 行 / 1 MiB）后按有界并发执行，降低局域网 RTT 放大。
  // 首次出错后立即停止派发后续块，等待所有在途块结束后再抛回首个原始错误，避免调用方重试时旧批次继续写入。
  const results: string[][] = Array.from({ length: chunks.length }, () => []);
  let nextIndex = 0;
  let hasError = false;
  let firstError: unknown;
  const workerCount = Math.min(getFullTextFillConcurrency(), chunks.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (!hasError && nextIndex < chunks.length) {
        const index = nextIndex++;
        try {
          results[index] = await runChunk(chunks[index]);
        } catch (error) {
          if (!hasError) {
            hasError = true;
            firstError = error;
          }
          break;
        }
      }
    })
  );
  if (hasError) throw firstError;
  return results.flat();
};

/** 按全局主键批量查询已存在向量行的物理归属，供迁移区分缺失/异归属碰撞与同归属内容冲突。 */
export const findPgVectorOwners = async (
  ids: string[]
): Promise<Map<string, SqlFullTextVectorOwner>> => {
  ids.forEach(assertSqlFullTextVectorId);
  const owners = new Map<string, SqlFullTextVectorOwner>();
  for (let start = 0; start < ids.length; start += 50) {
    const { rows } = await PgClient.query<{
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

/** 从 pg_stats 零扫描读取语料高频词 DF 与文档平均长度，异常时退化到纯词典先验。 */
const loadPgCorpusStats = async (): Promise<PgCorpusStats> => {
  const poolKey = global.pgClient;
  const now = Date.now();
  if (poolKey) {
    const cached = corpusStatsCache.get(poolKey);
    if (cached && cached.expiresAt > now) return cached.stats;
    const inflight = corpusStatsInflight.get(poolKey);
    if (inflight) return inflight;
  }

  const fetchStats = (async (): Promise<PgCorpusStats> => {
    try {
      const { rows } = await PgClient.query<PgStatsRow>(readCorpusStatsSql);
      const dfRatios = new Map<string, number>();
      let avgdl = DEFAULT_AVGDL;
      let hasLenStats = false;

      for (const row of rows) {
        if (row.attname === tsvColumn && Array.isArray(row.elems) && Array.isArray(row.freqs)) {
          // PG tsvector 的 most_common_elem_freqs 尾部额外携带 3 个汇总值，仅按 elems 长度取词频。
          for (let i = 0; i < row.elems.length; i++) {
            const freq = Number(row.freqs[i]);
            if (Number.isFinite(freq) && freq > 0 && freq <= 1) {
              dfRatios.set(row.elems[i].toLowerCase(), freq);
            }
          }
        } else if (row.attname === lenColumn) {
          // PG 的 histogram_bounds 排除了 most_common_vals，两者同在时须按各自频率占比合成加权均值。
          const nullFracRaw = Number(row.nullFrac ?? 0);
          const nullFrac =
            Number.isFinite(nullFracRaw) && nullFracRaw >= 0 && nullFracRaw < 1 ? nullFracRaw : 0;
          let mcvWeightedSum = 0;
          let mcvPosWeight = 0;
          let mcvTotalWeight = 0;
          if (Array.isArray(row.mcv) && Array.isArray(row.mcf)) {
            const count = Math.min(row.mcv.length, row.mcf.length);
            for (let i = 0; i < count; i++) {
              const val = Number(row.mcv[i]);
              const weight = Number(row.mcf[i]);
              if (Number.isFinite(val) && val >= 0 && Number.isFinite(weight) && weight > 0) {
                mcvTotalWeight += weight;
                if (val > 0) {
                  mcvWeightedSum += val * weight;
                  mcvPosWeight += weight;
                }
              }
            }
          }

          const hist = Array.isArray(row.hist)
            ? row.hist.map(Number).filter((n) => Number.isFinite(n) && n >= 0)
            : [];
          let histMean = 0;
          if (hist.length === 1) {
            histMean = hist[0];
          } else if (hist.length > 1) {
            // 等频分桶按相邻边界中点求均值，避免首尾极端边界值被过度加权。
            let midSum = 0;
            for (let i = 0; i < hist.length - 1; i++) {
              midSum += (hist[i] + hist[i + 1]) / 2;
            }
            histMean = midSum / (hist.length - 1);
          }

          const histWeight =
            hist.length > 0 && histMean > 0 ? Math.max(0, 1 - nullFrac - mcvTotalWeight) : 0;
          const totalWeight = mcvPosWeight + histWeight;
          if (totalWeight > 0) {
            avgdl = Math.max(1, (mcvWeightedSum + histMean * histWeight) / totalWeight);
            hasLenStats = true;
          }
        }
      }

      const stats: PgCorpusStats = { dfRatios, avgdl };
      // 仅在表已完成 ANALYZE（存在真实统计）时写入长缓存，未分析表立即可感知后续 ANALYZE。
      if (poolKey && (dfRatios.size > 0 || hasLenStats)) {
        corpusStatsCache.set(poolKey, { expiresAt: Date.now() + CORPUS_STATS_TTL_MS, stats });
      }
      return stats;
    } catch {
      return EMPTY_CORPUS_STATS;
    } finally {
      if (poolKey) corpusStatsInflight.delete(poolKey);
    }
  })();

  if (poolKey) corpusStatsInflight.set(poolKey, fetchStats);
  return fetchStats;
};

/** 混合 IDF：优先使用 PG pg_stats 语料真实 DF，未命中则回退到英文高频先验与内置 jieba 词频。 */
const getHybridTermIdf = ({
  term,
  corpusStats,
  dictStats
}: {
  term: string;
  corpusStats: PgCorpusStats;
  dictStats: JiebaDictStats;
}): number => {
  const lower = term.toLowerCase();
  const dfRatio = corpusStats.dfRatios.get(lower);
  if (dfRatio !== undefined) {
    return Math.max(0.5, Math.log(1 + (1 - dfRatio + 0.0005) / (dfRatio + 0.0005)));
  }
  const enFallbackDf = ENGLISH_COMMON_DF_FALLBACK.get(lower);
  if (enFallbackDf !== undefined) {
    return Math.max(0.5, Math.log(1 + (1 - enFallbackDf + 0.0005) / (enFallbackDf + 0.0005)));
  }
  const dictFreq = dictStats.freqs.get(lower);
  if (dictFreq !== undefined) {
    return Math.max(0.5, Math.log((dictStats.pseudoDocCount + 1) / (dictFreq + 1)));
  }
  // 词典未收录的专业词、英文实词或标识符，按低频高信息量词赋权，避免在混合查询中过度压制中文实词。
  return Math.max(0.5, Math.log((dictStats.pseudoDocCount + 1) / (OOV_PSEUDO_FREQ + 1)));
};

/**
 * 基于 PG 原生 GIN(team_id, dataset_id, fulltext_tsv) + 两阶段精确 SQL BM25 检索：
 * 1. 先按外置 jieba 分词并过滤纯标点词，结合 pg_stats 与词典频率计算混合 IDF 并截断长查询；
 * 2. 多词查询先走最高 IDF 双词 AND 门控；不足 limit 时用核心高 IDF 词做 OR 门控（剪掉高频水词），
 *    若核心词仍不足 limit 则按前 2 词 → 前 3 词逐级兜底放宽并合并去重排序；
 * 3. 单行打分用 ts_rank_cd(..., 0) * 10 精确提取词频，按 BM25(k1=1.2, b=0.75) 归一化排序。
 */
export const searchPgFullText = async (
  props: FullTextSearchProps
): Promise<FullTextRecallHit[]> => {
  const prepared = await prepareSqlFullTextSearch(props);
  if (!prepared) return [];
  const { teamId, datasetIds, limit, allowed, forbidCollectionIdList, terms: rawTerms } = prepared;
  const terms = rawTerms.filter((term) => INDEXABLE_TERM_PATTERN.test(term));
  if (!terms.length) return [];

  const [dictStats, corpusStats] = await Promise.all([getJiebaDictStats(), loadPgCorpusStats()]);
  const ranked = terms
    .map((term) => ({ term, idf: getHybridTermIdf({ term, corpusStats, dictStats }) }))
    .sort((a, b) => b.idf - a.idf)
    .slice(0, MAX_SCORED_TERMS);

  const hasDeniedCollections = forbidCollectionIdList.length > 0;
  // 参数布局：$1 teamId, $2 datasetIds, $3 allowed, $4 limit, $5 avgdl, [$6 denied], 后续依次为词与权重。
  const baseValues: unknown[] = [
    teamId,
    datasetIds,
    allowed ?? null,
    limit,
    corpusStats.avgdl,
    ...(hasDeniedCollections ? [forbidCollectionIdList] : [])
  ];
  const denyClause = hasDeniedCollections ? 'AND NOT (m.collection_id = ANY($6::varchar[]))' : '';
  const termStartParam = baseValues.length + 1;
  const termValues: unknown[] = [];
  const termMeta = ranked.map(({ term, idf }, index) => {
    const termParam = termStartParam + index * 2;
    const weightParam = termParam + 1;
    termValues.push(term, idf);
    return { termParam, weightParam, idf };
  });

  const allValues = [...baseValues, ...termValues];
  // 代数等价变形：w * (tf * (k1+1)) / (tf + dl) = COALESCE(w * (k1+1) / (1 + dl / NULLIF(tf, 0)), 0)，
  // 每词仅调用一次 ts_rank_cd，同时天然避免 tf=0 的除零风险。
  const bm25K1Plus1 = BM25_K1 + 1;
  const scoreExpr = termMeta
    .map(
      ({ termParam, weightParam }) =>
        `COALESCE($${weightParam}::double precision * ${bm25K1Plus1} / (1.0 + dl.norm / NULLIF(ts_rank_cd(m.${tsvColumn}, plainto_tsquery('simple', $${termParam}), 0) * 10.0, 0.0)), 0.0)`
    )
    .join(' + ');

  const candidateCap = Math.min(
    FULL_TEXT_MAX_CANDIDATE_CAP,
    Math.max(Math.trunc(limit) * 50, FULL_TEXT_MIN_CANDIDATE_CAP)
  );

  const runStage = async (gateExpr: string) => {
    const { rows } = await PgClient.query<FullTextRecallHit>(
      `WITH matched AS MATERIALIZED (
         SELECT m.id, m.collection_id, m.${tsvColumn}, m.${lenColumn}
         FROM ${DatasetVectorTableName} m
         WHERE m.${tsvColumn} @@ (${gateExpr})
           AND m.team_id = $1 AND m.dataset_id = ANY($2::varchar[])
           AND ($3::varchar[] IS NULL OR m.collection_id = ANY($3::varchar[]))
           ${denyClause}
         LIMIT ${candidateCap}
       )
       SELECT m.id::text AS id, m.collection_id AS "collectionId",
         (${scoreExpr})::double precision AS score
       FROM matched m
       CROSS JOIN LATERAL (
         SELECT (${BM25_K1} * (${1 - BM25_B} + ${BM25_B} * COALESCE(m.${lenColumn}, GREATEST(length(m.${tsvColumn}), 1))::double precision / $5::double precision)) AS norm
       ) dl
       ORDER BY score DESC, m.id ASC
       LIMIT $4`,
      allValues
    );
    return rows;
  };

  if (termMeta.length === 1) {
    return runStage(`plainto_tsquery('simple', $${termMeta[0].termParam})`);
  }

  const buildOrGateExpr = (items: typeof termMeta) =>
    items.map(({ termParam }) => `plainto_tsquery('simple', $${termParam})`).join(' || ');

  // 第一阶段：用最高 IDF 的两个核心词做 AND 门控，优先直接命中高相关且包含核心概念的文档。
  const stage1Rows = await runStage(
    `plainto_tsquery('simple', $${termMeta[0].termParam}) && plainto_tsquery('simple', $${termMeta[1].termParam})`
  );
  if (stage1Rows.length >= limit) return stage1Rows;

  // 第二阶段：仅保留高信息量词进入 OR 门控（IDF >= min(maxIdf * 0.45, 3.0)），
  // 避免 DF > 5% 的高频水词拖入全表级低分候选；所有词仍完整参与 BM25 打分。
  const minOrGateIdf = Math.min(termMeta[0].idf * 0.45, MIN_CORE_OR_GATE_IDF);
  const orGateTerms = termMeta
    .filter((item, index) => index === 0 || item.idf >= minOrGateIdf)
    .slice(0, MAX_OR_GATE_TERMS);
  let lastRows = await runStage(buildOrGateExpr(orGateTerms));
  const resultBatches: FullTextRecallHit[][] = [stage1Rows, lastRows];

  // 第三阶段兜底：当剪枝移除了前 3 词且命中仍不足 limit（如 t0 为错别字或极罕见词），
  // 逐级放宽至前 2 词 → 前 3 词，兼顾大库剪枝收益与小库/罕见词零召回损失。
  const maxFallbackTerms = Math.min(FALLBACK_OR_GATE_CAP, termMeta.length);
  for (
    let width = orGateTerms.length + 1;
    lastRows.length < limit && width <= maxFallbackTerms;
    width++
  ) {
    lastRows = await runStage(buildOrGateExpr(termMeta.slice(0, width)));
    resultBatches.push(lastRows);
  }

  if (!stage1Rows.length && resultBatches.length === 2) return lastRows;
  const merged = new Map<string, FullTextRecallHit>();
  for (const rows of resultBatches) {
    for (const row of rows) {
      const existing = merged.get(row.id);
      if (!existing || row.score > existing.score) {
        merged.set(row.id, row);
      }
    }
  }
  return [...merged.values()]
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const aId = BigInt(a.id);
      const bId = BigInt(b.id);
      return aId < bId ? -1 : aId > bId ? 1 : 0;
    })
    .slice(0, limit);
};
