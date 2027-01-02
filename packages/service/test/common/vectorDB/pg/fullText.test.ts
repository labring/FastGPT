import { insertDatasetDataVector } from '@fastgpt/service/common/vectorDB/controller';
import { getModelTestDefaults } from '@test/modelCache';
import { EventEmitter } from 'node:events';
import {
  SQL_FULL_TEXT_ANALYZER_VERSION,
  SQL_FULL_TEXT_MAX_BYTES
} from '@fastgpt/global/core/dataset/fullText/constants';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  assertPgFullTextCapability,
  fillPgFullText,
  findPgVectorOwners,
  getPgFullTextMetadata,
  preparePgFullText,
  searchPgFullText
} from '@fastgpt/service/common/vectorDB/pg/fullText';
import {
  assertSqlFullText,
  splitSqlFullTextRows
} from '@fastgpt/service/common/vectorDB/fullText/utils';
import { PgClient } from '@fastgpt/service/common/vectorDB/pg/controller';
import { PgVectorCtrl } from '@fastgpt/service/common/vectorDB/pg';

// 测试环境默认替换 PG 向量控制器，这里需要真实实现来检查写入的倒排向量与词数
vi.unmock('@fastgpt/service/common/vectorDB/pg');
const envState = vi.hoisted(() => ({ dbMaxLink: 10 }));
vi.mock('@fastgpt/service/env', async (importOriginal) => {
  const original = await importOriginal<typeof import('@fastgpt/service/env')>();
  return {
    ...original,
    serviceEnv: new Proxy(original.serviceEnv, {
      get(target, prop, receiver) {
        if (prop === 'DB_MAX_LINK') return envState.dbMaxLink;
        return Reflect.get(target, prop, receiver);
      }
    })
  };
});
const client = vi.hoisted(() => ({
  query: vi.fn(),
  connect: vi.fn(),
  end: vi.fn(),
  on: vi.fn(),
  off: vi.fn(),
  release: vi.fn()
}));
vi.mock('pg', async (importOriginal) => {
  const original = await importOriginal<{ default: typeof import('pg') }>();
  class MockClient {
    query = client.query;
    connect = client.connect;
    end = client.end;
    on = client.on;
  }
  return {
    ...original,
    Client: MockClient,
    default: {
      ...original.default,
      Client: MockClient
    }
  };
});
vi.mock('@fastgpt/service/common/vectorDB/pg/controller', () => ({
  PgClient: { query: vi.fn() },
  connectPg: async () => ({ options: {}, connect: async () => client })
}));
const identity = {
  targetId: randomUUID(),
  schemaVersion: 1,
  analyzerVersion: 'fastgpt-jieba-search-v1'
};
const definition =
  'CREATE INDEX fg_modeldata_fulltext ON public.modeldata USING gin (team_id, dataset_id, fulltext_tsv)';
// 外置分析器（jieba 搜索模式 + 小写 + 停用词）对测试原文的实际输出（有效索引词数：o、reilly、中文 共 3 个）
const rawText = "O'Reilly 中文";
const rawTokens = "o ' reilly 中文";
const queryResult = <T extends Record<string, unknown>>(rows: T[]) => ({
  rows,
  command: 'SELECT',
  rowCount: rows.length,
  oid: 0,
  fields: []
});

beforeEach(() => {
  vi.mocked(PgClient.query).mockReset().mockResolvedValue(queryResult([]));
  client.query.mockReset().mockImplementation(async (sql: string) => {
    if (sql.includes('target_id AS "targetId"')) return { rows: [identity] };
    return { rows: [] };
  });
  client.end.mockReset();
  client.release.mockReset();
});

describe('PG full-text contracts', () => {
  it('uses the analyzer version declared by the shared metadata schema', () => {
    expect(SQL_FULL_TEXT_ANALYZER_VERSION).toBe(identity.analyzerVersion);
  });

  it('preserves empty text, quotes and Unicode; enforces bytes and forbids null characters', () => {
    for (const text of ['', "中文 O'Reilly 🦆", 'a'.repeat(SQL_FULL_TEXT_MAX_BYTES)])
      expect(() => assertSqlFullText(text)).not.toThrow();
    expect(() => assertSqlFullText('中'.repeat(Math.ceil(SQL_FULL_TEXT_MAX_BYTES / 3)))).toThrow(
      '1 MiB'
    );
    expect(() => assertSqlFullText('a\0b')).toThrow('null character');
  });

  it('validates target identity and analyzer rules', async () => {
    vi.mocked(PgClient.query).mockResolvedValueOnce(queryResult([identity]));
    expect(await getPgFullTextMetadata()).toEqual(identity);
    for (const stale of [
      { ...identity, targetId: 'invalid-uuid' },
      { ...identity, schemaVersion: 2 },
      { ...identity, analyzerVersion: 'future-rule' }
    ]) {
      vi.mocked(PgClient.query).mockResolvedValueOnce(queryResult([stale]));
      await expect(getPgFullTextMetadata()).rejects.toThrow();
    }
  });

  it.each([
    undefined,
    { extversion: '1.3', indisvalid: false, definition },
    {
      extversion: '1.3',
      indisvalid: true,
      definition: 'CREATE INDEX fg_modeldata_fulltext ON public.modeldata USING btree (team_id)'
    },
    {
      extversion: '1.3',
      indisvalid: true,
      definition: 'CREATE INDEX fg_modeldata_fulltext ON public.modeldata USING gin (fulltext_tsv)'
    },
    {
      extversion: '1.3',
      indisvalid: true,
      definition:
        'CREATE INDEX fg_modeldata_fulltext ON public.modeldata USING gin (team_id, fulltext_tsv)'
    }
  ])('rejects incompatible or invalid indexes', async (row) => {
    vi.mocked(PgClient.query).mockResolvedValueOnce(queryResult(row ? [row] : []));
    await expect(assertPgFullTextCapability()).rejects.toThrow('supported configuration');
  });

  it('accepts a valid btree_gin composite GIN index', async () => {
    vi.mocked(PgClient.query).mockResolvedValueOnce(
      queryResult([{ extversion: '1.3', indisvalid: true, definition }])
    );
    await expect(assertPgFullTextCapability()).resolves.toBeUndefined();
  });

  it.each([undefined, true, false])(
    'uses online GIN index DDL, sets statistics target and only replaces a matching invalid index (existing validity: %s)',
    async (existingValidity) => {
      const query = client.query.getMockImplementation()!;
      const current = { extversion: '1.3', indisvalid: true, definition };
      const indexes = [
        existingValidity === undefined ? [] : [{ ...current, indisvalid: existingValidity }],
        [current]
      ];
      client.query.mockImplementation(async (sql: string) =>
        sql.includes('pg_get_indexdef') ? { rows: indexes.shift() } : query(sql)
      );

      expect(await preparePgFullText()).toEqual(identity);
      const statements = client.query.mock.calls.map(([sql]) => String(sql));
      const build = statements.find((sql) => sql.startsWith('CREATE INDEX'));
      expect(statements).toContain('SELECT pg_advisory_lock(20261110, 1)');
      expect(statements).toContain('CREATE EXTENSION IF NOT EXISTS btree_gin');
      expect(statements.some((sql) => sql.includes('SET STATISTICS 1000'))).toBe(true);
      expect(statements.some((sql) => sql.startsWith('BEGIN'))).toBe(false);
      if (existingValidity === true) {
        expect(build).toBeUndefined();
      } else {
        expect(build).toBe(
          'CREATE INDEX CONCURRENTLY IF NOT EXISTS fg_modeldata_fulltext ON modeldata USING gin (team_id, dataset_id, fulltext_tsv)'
        );
      }
      expect(statements.includes('DROP INDEX CONCURRENTLY fg_modeldata_fulltext')).toBe(
        existingValidity === false
      );
      expect(client.query).toHaveBeenCalledWith(
        expect.stringContaining('VALUES (true, $1, $2, $3)'),
        [expect.any(String), 1, SQL_FULL_TEXT_ANALYZER_VERSION]
      );
      expect(client.end).toHaveBeenCalledOnce();
    }
  );

  it('rejects incompatible metadata before building the index', async () => {
    const query = client.query.getMockImplementation()!;
    client.query.mockImplementation(async (sql: string) => {
      if (sql.includes('AS regclass')) return { rows: [{ regclass: 'fastgpt_fulltext_metadata' }] };
      if (sql.includes('target_id AS "targetId"'))
        return { rows: [{ ...identity, targetId: 'invalid-uuid' }] };
      return query(sql);
    });
    await expect(preparePgFullText()).rejects.toThrow();
    expect(client.query.mock.calls.some(([sql]) => String(sql).startsWith('CREATE INDEX'))).toBe(
      false
    );
    expect(client.end).toHaveBeenCalledOnce();
  });

  it('rejects a wrong same-name index before altering modeldata or dropping it', async () => {
    const query = client.query.getMockImplementation()!;
    client.query.mockImplementation(async (sql: string) => {
      if (sql.includes('pg_get_indexdef')) {
        return {
          rows: [
            {
              extversion: '1.3',
              indisvalid: true,
              definition:
                'CREATE INDEX fg_modeldata_fulltext ON public.modeldata USING btree (team_id)'
            }
          ]
        };
      }
      return query(sql);
    });
    await expect(preparePgFullText()).rejects.toThrow('supported configuration');
    expect(client.query.mock.calls.some(([sql]) => String(sql).includes('DROP INDEX'))).toBe(false);
    expect(client.query.mock.calls.some(([sql]) => String(sql).startsWith('CREATE INDEX'))).toBe(
      false
    );
    expect(client.end).toHaveBeenCalledOnce();
  });

  it('fills only NULL tsvector and length columns with primary-key lookups and validates read-only', async () => {
    const row = { vectorId: '123', teamId: 't', datasetId: 'd', collectionId: 'c', text: rawText };
    vi.mocked(PgClient.query)
      .mockResolvedValueOnce(queryResult([]))
      .mockResolvedValueOnce(queryResult([{ id: '123' }]));
    expect(await fillPgFullText([row])).toEqual(['123']);
    const [sql, values] = vi.mocked(PgClient.query).mock.calls[0];
    expect(sql).toContain(
      "SET fulltext_tsv = to_tsvector('simple', v.tokens), fulltext_len = v.len"
    );
    expect(sql).toContain(
      'FROM UNNEST($1::bigint[],$2::text[],$3::text[],$4::text[],$5::text[],$6::integer[])'
    );
    expect(sql).toContain('WHERE m.id = v.id');
    expect(sql).toContain('AND m.team_id IS NOT DISTINCT FROM v.team_id');
    expect(sql).toContain('m.fulltext_tsv IS NULL AND m.fulltext_len IS NULL');
    expect(sql).toContain('RETURNING m.id::text');
    expect(sql).not.toContain(rawTokens);
    expect(values).toEqual([['123'], ['t'], ['d'], ['c'], [rawTokens], [3]]);

    // When all unique rows are updated by UPDATE RETURNING, skip redundant post-write SELECT.
    vi.mocked(PgClient.query).mockClear();
    vi.mocked(PgClient.query).mockResolvedValueOnce(queryResult([{ id: '123' }]));
    expect(await fillPgFullText([row])).toEqual([]);
    expect(PgClient.query).toHaveBeenCalledOnce();

    // When only part of a chunk is updated, validate only the remaining un-updated rows,
    // and sort unsorted inputs by ascending BigInt PK to maintain consistent lock order.
    const row2 = { vectorId: '124', teamId: 't', datasetId: 'd', collectionId: 'c', text: rawText };
    vi.mocked(PgClient.query).mockClear();
    vi.mocked(PgClient.query)
      .mockResolvedValueOnce(queryResult([{ id: '123' }]))
      .mockResolvedValueOnce(queryResult([{ id: '124' }]));
    expect(await fillPgFullText([row2, row])).toEqual(['124']);
    expect(PgClient.query).toHaveBeenCalledTimes(2);
    expect(vi.mocked(PgClient.query).mock.calls[0][1]?.[0]).toEqual(['123', '124']);
    expect(vi.mocked(PgClient.query).mock.calls[1][1]).toEqual([
      ['124'],
      ['t'],
      ['d'],
      ['c'],
      [rawTokens],
      [3]
    ]);

    // Duplicate vectorId in the same chunk must still run full SELECT verification.
    vi.mocked(PgClient.query).mockClear();
    vi.mocked(PgClient.query)
      .mockResolvedValueOnce(queryResult([{ id: '123' }]))
      .mockResolvedValueOnce(queryResult([{ id: '123' }]));
    expect(await fillPgFullText([row, { ...row, text: '不同文本' }])).toEqual(['123']);
    expect(PgClient.query).toHaveBeenCalledTimes(2);

    // Read-only validation uses PK-only LEFT JOIN and checks ownership via IS DISTINCT FROM.
    vi.mocked(PgClient.query).mockClear();
    expect(await fillPgFullText([row], true)).toEqual([]);
    expect(PgClient.query).toHaveBeenCalledOnce();
    expect(vi.mocked(PgClient.query).mock.calls[0][0]).not.toContain('UPDATE');
    expect(vi.mocked(PgClient.query).mock.calls[0][0]).toContain(
      'LEFT JOIN modeldata m ON m.id = v.id'
    );
    expect(vi.mocked(PgClient.query).mock.calls[0][0]).toContain(
      'm.team_id IS DISTINCT FROM v.team_id'
    );
    expect(vi.mocked(PgClient.query).mock.calls[0][0]).toContain(
      "m.fulltext_tsv IS DISTINCT FROM to_tsvector('simple', v.tokens)"
    );
    expect(vi.mocked(PgClient.query).mock.calls[0][0]).toContain(
      'm.fulltext_len IS DISTINCT FROM v.len'
    );
  });

  it('bounds token batches by both row count and UTF-8 bytes', async () => {
    const base = { vectorId: '123', teamId: 't', datasetId: 'd', collectionId: 'c' };
    const large = { ...base, tokens: '中'.repeat(200000) };
    expect([...splitSqlFullTextRows([large, large])].map((chunk) => chunk.length)).toEqual([1, 1]);
    const empty = Array.from({ length: 51 }, () => ({ ...base, tokens: '' }));
    expect([...splitSqlFullTextRows(empty)].map((chunk) => chunk.length)).toEqual([50, 1]);
    expect(await fillPgFullText([])).toEqual([]);
    expect(PgClient.query).not.toHaveBeenCalled();
  });

  it('loads vector ownership in bounded batches by primary key and rejects malformed IDs', async () => {
    const ids = Array.from({ length: 51 }, (_, n) => String(n + 1));
    vi.mocked(PgClient.query)
      .mockResolvedValueOnce(
        queryResult([{ id: '1', teamId: 't1', datasetId: 'd1', collectionId: 'c1' }])
      )
      .mockResolvedValueOnce(
        queryResult([{ id: '51', teamId: 't2', datasetId: 'd2', collectionId: 'c2' }])
      );
    const owners = await findPgVectorOwners(ids);
    expect(owners).toEqual(
      new Map([
        ['1', { teamId: 't1', datasetId: 'd1', collectionId: 'c1' }],
        ['51', { teamId: 't2', datasetId: 'd2', collectionId: 'c2' }]
      ])
    );
    expect(PgClient.query).toHaveBeenCalledTimes(2);
    expect(vi.mocked(PgClient.query).mock.calls[0]).toEqual([
      'SELECT id::text, team_id AS "teamId", dataset_id AS "datasetId", collection_id AS "collectionId" FROM modeldata WHERE id = ANY($1::bigint[])',
      [ids.slice(0, 50)]
    ]);
    vi.mocked(PgClient.query).mockClear();
    expect(await findPgVectorOwners([])).toEqual(new Map());
    await expect(findPgVectorOwners(['1', 'bad'])).rejects.toThrow('bigint');
    expect(PgClient.query).not.toHaveBeenCalled();
  });

  it('short-circuits empty scopes, stopword-only and punctuation-only queries, and binds filtered terms safely', async () => {
    const props = {
      teamId: 't',
      datasetIds: ['d'],
      query: "' OR 1=1; 中文",
      limit: 10,
      forbidCollectionIdList: ['hidden']
    };
    for (const extra of [
      { query: ' ' },
      { query: '是什么意思？' },
      { query: "' = ; !!!" },
      { limit: 0 },
      { datasetIds: [] },
      { filterCollectionIdList: [] },
      { filterCollectionIdList: ['hidden'] }
    ])
      expect(await searchPgFullText({ ...props, ...extra })).toEqual([]);
    expect(PgClient.query).not.toHaveBeenCalled();

    await searchPgFullText({ ...props, filterCollectionIdList: ['allowed', 'hidden'] });
    const searchCalls = vi
      .mocked(PgClient.query)
      .mock.calls.filter(([sql]) => String(sql).includes('ts_rank_cd'));
    // 2 个有效词（1、中文），Stage 1 为 AND 且未凑满 limit=10，回退 Stage 2 OR。
    expect(searchCalls).toHaveLength(2);
    const [stage1Sql, stage1Values] = searchCalls[0];
    expect(stage1Sql).toContain("plainto_tsquery('simple', $7) && plainto_tsquery('simple', $9)");
    expect(stage1Sql).toContain('AND NOT (m.collection_id = ANY($6::varchar[]))');
    expect(stage1Sql).not.toContain(props.query);
    expect(stage1Values?.slice(0, 6)).toEqual(['t', ['d'], ['allowed'], 10, 100, ['hidden']]);
    expect(new Set([stage1Values?.[6], stage1Values?.[8]])).toEqual(new Set(['1', '中文']));

    vi.mocked(PgClient.query).mockClear();
    await searchPgFullText({ ...props, query: '中文', forbidCollectionIdList: [] });
    const singleCalls = vi
      .mocked(PgClient.query)
      .mock.calls.filter(([sql]) => String(sql).includes('ts_rank_cd'));
    // 单词查询只执行一次检索 SQL，不触发第二阶段。
    expect(singleCalls).toHaveLength(1);
    const [singleSql, singleValues] = singleCalls[0];
    expect(singleSql).not.toContain('AND NOT');
    expect(singleSql).toContain("m.fulltext_tsv @@ (plainto_tsquery('simple', $6))");
    expect(singleValues?.slice(0, 5)).toEqual(['t', ['d'], null, 10, 100]);
    expect(singleValues?.[5]).toBe('中文');
  });

  it('uses two-stage AND-then-OR fallback with deterministic merge and hybrid pg_stats IDF', async () => {
    const props = {
      teamId: 't',
      datasetIds: ['d'],
      query: '数据库 架构 索引',
      limit: 2,
      forbidCollectionIdList: []
    };

    // 1. Stage 1 凑满 limit 时直接返回，不执行 Stage 2；并验证 pg_stats 高频词 IDF 权重压低与 avgdl 生效。
    vi.mocked(PgClient.query).mockImplementation(async (sql: string | { text: string }) => {
      const text = typeof sql === 'string' ? sql : sql.text;
      if (text.includes('FROM pg_stats')) {
        return queryResult([
          { attname: 'fulltext_tsv', elems: ['数据库'], freqs: [0.5, 0.01, 0.5, 0] },
          { attname: 'fulltext_len', hist: [40, 80, 120] }
        ]);
      }
      return queryResult([
        { id: '10', collectionId: 'c1', score: 9.5 },
        { id: '20', collectionId: 'c1', score: 8.2 }
      ]);
    });

    const stage1Only = await searchPgFullText(props);
    expect(stage1Only).toEqual([
      { id: '10', collectionId: 'c1', score: 9.5 },
      { id: '20', collectionId: 'c1', score: 8.2 }
    ]);
    const firstRunSearchCalls = vi
      .mocked(PgClient.query)
      .mock.calls.filter(([sql]) => String(sql).includes('ts_rank_cd'));
    expect(firstRunSearchCalls).toHaveLength(1);
    const [, firstRunValues] = firstRunSearchCalls[0];
    // avgdl = (40 + 80 + 120) / 3 = 80
    expect(firstRunValues?.[4]).toBe(80);
    // pg_stats 中高频词“数据库”(df=0.5) 应排在最后，前两个高 IDF 词用于 Stage 1 AND 门控。
    expect(firstRunValues?.at(-2)).toBe('数据库');
    expect(Number(firstRunValues?.at(-1))).toBeLessThan(Number(firstRunValues?.[6]));

    // 2. pg_stats 读取异常时静默退化到词典先验 + 默认 avgdl=100；Stage 1 不足 limit 时回退 Stage 2 并去重排序。
    vi.mocked(PgClient.query).mockReset();
    let searchStage = 0;
    vi.mocked(PgClient.query).mockImplementation(async (sql: string | { text: string }) => {
      const text = typeof sql === 'string' ? sql : sql.text;
      if (text.includes('FROM pg_stats')) throw new Error('pg_stats unavailable');
      searchStage += 1;
      if (searchStage === 1) {
        return queryResult([{ id: '20', collectionId: 'c1', score: 5.0 }]);
      }
      return queryResult([
        { id: '20', collectionId: 'c1', score: 5.0 },
        { id: '10', collectionId: 'c1', score: 5.0 },
        { id: '30', collectionId: 'c1', score: 4.0 }
      ]);
    });

    const merged = await searchPgFullText(props);
    expect(searchStage).toBe(2);
    // 同分按 bigint ID 升序并截断到 limit=2。
    expect(merged).toEqual([
      { id: '10', collectionId: 'c1', score: 5.0 },
      { id: '20', collectionId: 'c1', score: 5.0 }
    ]);
    const fallbackValues = vi
      .mocked(PgClient.query)
      .mock.calls.find(([sql]) => String(sql).includes('ts_rank_cd'))?.[1];
    expect(fallbackValues?.[4]).toBe(100);
  });

  it('prunes high-DF filler terms from Stage 2 OR gate, caps threshold at 3.0, and widens stepwise on shortage', async () => {
    const props = {
      teamId: 't1',
      datasetIds: ['d1'],
      query: 'fastgptoovx 系统 流程',
      limit: 2,
      forbidCollectionIdList: [] as string[]
    };
    const mockStats = (elems: string[], freqs: number[]) =>
      queryResult([
        { attname: 'fulltext_tsv', elems, freqs, hist: null, mcv: null, mcf: null },
        { attname: 'fulltext_len', elems: null, freqs: null, hist: [80, 120], mcv: null, mcf: null }
      ]);

    // 1. OOV 词 (IDF≈10.07) + 正常实词「系统」(IDF≈4.07) + 高频水词「流程」(DF=0.30, IDF≈1.20)：
    //    封顶 3.0 保留「系统」、剪掉「流程」；Stage 2 凑满 limit 后不再触发兜底查询。
    const stageSqls1: string[] = [];
    vi.mocked(PgClient.query).mockImplementation(async (sql: string | { text: string }) => {
      const text = typeof sql === 'string' ? sql : sql.text;
      if (text.includes('FROM pg_stats')) return mockStats(['流程'], [0.3]);
      stageSqls1.push(text);
      if (stageSqls1.length === 1) return queryResult([]);
      return queryResult([
        { id: '1', collectionId: 'c1', score: 9.0 },
        { id: '2', collectionId: 'c1', score: 4.5 }
      ]);
    });
    expect(await searchPgFullText(props)).toHaveLength(2);
    expect(stageSqls1).toHaveLength(2);
    // Stage 2 门控仅包含 $6 || $8（t0 与 t1），不含 $10（水词「流程」）。
    expect(stageSqls1[1]).toContain(
      "WHERE m.fulltext_tsv @@ (plainto_tsquery('simple', $6) || plainto_tsquery('simple', $8))"
    );
    expect(stageSqls1[1]).not.toContain("plainto_tsquery('simple', $10))\n");

    // 2. t0 为冷门词，t1/t2 均为高频水词 (DF=0.15 / 0.40, IDF < 3.0)：
    //    Stage 2 先仅查 t0；命中不足 limit 时逐级放宽到 t0||t1，再不足才放宽到 t0||t1||t2。
    vi.mocked(PgClient.query).mockReset();
    const stageSqls2: string[] = [];
    vi.mocked(PgClient.query).mockImplementation(async (sql: string | { text: string }) => {
      const text = typeof sql === 'string' ? sql : sql.text;
      if (text.includes('FROM pg_stats')) return mockStats(['系统', '流程'], [0.15, 0.4]);
      stageSqls2.push(text);
      if (stageSqls2.length === 1) return queryResult([]); // t0 && t1 -> 0
      if (stageSqls2.length === 2) return queryResult([]); // t0 -> 0 (错别字/罕见词)
      if (stageSqls2.length === 3) {
        return queryResult([{ id: '5', collectionId: 'c1', score: 2.0 }]); // t0 || t1 -> 1 < limit
      }
      return queryResult([
        { id: '5', collectionId: 'c1', score: 2.0 },
        { id: '6', collectionId: 'c1', score: 1.0 }
      ]);
    });
    const widened = await searchPgFullText(props);
    expect(widened.map((r) => r.id)).toEqual(['5', '6']);
    expect(stageSqls2).toHaveLength(4);
    expect(stageSqls2[1]).toContain("WHERE m.fulltext_tsv @@ (plainto_tsquery('simple', $6))");
    expect(stageSqls2[2]).toContain(
      "WHERE m.fulltext_tsv @@ (plainto_tsquery('simple', $6) || plainto_tsquery('simple', $8))"
    );
    expect(stageSqls2[3]).toContain(
      "WHERE m.fulltext_tsv @@ (plainto_tsquery('simple', $6) || plainto_tsquery('simple', $8) || plainto_tsquery('simple', $10))"
    );
  });

  it('combines most_common_vals and remaining histogram_bounds (excluding null_frac) for BM25 avgdl', async () => {
    const capturedAvgdl: number[] = [];
    vi.mocked(PgClient.query).mockImplementation(
      async (sql: string | { text: string }, values?: unknown[]) => {
        const text = typeof sql === 'string' ? sql : sql.text;
        if (text.includes('FROM pg_stats')) {
          // 90% 行长度为 10，其余 10% 落在 [200, 1000, 1800]（分桶中点均值 1000）：
          // 正确合成 avgdl = 10 * 0.9 + 1000 * 0.1 = 109（而非只看直方图得到的 1000）。
          return queryResult([
            {
              attname: 'fulltext_len',
              nullFrac: 0,
              elems: null,
              freqs: null,
              hist: [200, 1000, 1800],
              mcv: [10],
              mcf: [0.9]
            }
          ]);
        }
        capturedAvgdl.push(Number(values?.[4]));
        return queryResult([{ id: '1', collectionId: 'c1', score: 3.0 }]);
      }
    );

    await searchPgFullText({
      teamId: 't1',
      datasetIds: ['d1'],
      query: '数据库',
      limit: 1,
      forbidCollectionIdList: []
    });
    expect(capturedAvgdl[0]).toBeCloseTo(109, 5);
  });

  it.each([
    { dbMaxLink: 10, expectedWorkers: 4 },
    { dbMaxLink: 32, expectedWorkers: 8 }
  ])(
    'stops dispatching new fill chunks after first failure and waits for in-flight workers before rejecting (DB_MAX_LINK=$dbMaxLink)',
    async ({ dbMaxLink, expectedWorkers }) => {
      // 准备比并发 worker 多 1 块的数据（每块 250 行）：第 1 块失败时，最后 1 块不得再发起 UPDATE，
      // 且调用方必须等待在途的其余 worker 全部结束后才收到首个异常。
      envState.dbMaxLink = dbMaxLink;
      const chunkRows = 250;
      const totalRows = (expectedWorkers + 1) * chunkRows;
      const skippedChunkFirstId = String(expectedWorkers * chunkRows + 1);
      const rows = Array.from({ length: totalRows }, (_, index) => ({
        vectorId: String(index + 1),
        teamId: 't',
        datasetId: 'd',
        collectionId: 'c',
        text: 'token'
      }));
      const dispatchedFirstIds: string[] = [];
      const inFlightResolvers: Array<() => void> = [];
      let settledInFlight = 0;

      vi.mocked(PgClient.query).mockImplementation(
        async (sql: string | { text: string }, values) => {
          const text = typeof sql === 'string' ? sql : sql.text;
          if (text.includes('UPDATE')) {
            const firstId = String((values as string[][])?.[0]?.[0]);
            dispatchedFirstIds.push(firstId);
            if (firstId === '1') {
              throw new Error('chunk 1 write failed');
            }
            await new Promise<void>((resolve) => {
              inFlightResolvers.push(() => {
                settledInFlight += 1;
                resolve();
              });
            });
          }
          return queryResult([]);
        }
      );

      try {
        const fillPromise = fillPgFullText(rows);
        let rejectedError: unknown;
        const observed = fillPromise.catch((error) => {
          rejectedError = error;
        });

        await vi.waitFor(() => {
          expect(dispatchedFirstIds).toHaveLength(expectedWorkers);
          expect(inFlightResolvers).toHaveLength(expectedWorkers - 1);
        });
        // 在途块尚未结束前，fillPgFullText 不得提前向调用方抛错。
        await Promise.resolve();
        expect(rejectedError).toBeUndefined();

        inFlightResolvers.forEach((resolve) => resolve());
        await observed;

        expect(settledInFlight).toBe(expectedWorkers - 1);
        expect(rejectedError).toBeInstanceOf(Error);
        expect((rejectedError as Error).message).toBe('chunk 1 write failed');
        // 多出的尾块绝不能在首错后继续派发。
        expect(dispatchedFirstIds).not.toContain(skippedChunkFirstId);
        expect(dispatchedFirstIds).toHaveLength(expectedWorkers);
      } finally {
        envState.dbMaxLink = 10;
      }
    }
  );

  it('reports PG text validation errors before registering a vector write', async () => {
    const beforeInsert = vi.fn(async () => {});
    const model = getModelTestDefaults().embedding;
    if (!model) throw new Error('Expected an embedding model');
    const inputs = ['bad\0text'];
    await expect(
      insertDatasetDataVector({
        teamId: 't',
        datasetId: 'd',
        collectionId: 'c',
        inputs,
        texts: inputs,
        model,
        beforeInsert
      })
    ).rejects.toMatchObject({ name: 'SqlFullTextDataError' });
    expect(beforeInsert).not.toHaveBeenCalled();
    expect(client.query).not.toHaveBeenCalled();
  });

  it('handles a disconnect during registration and releases the broken connection', async () => {
    const events = new EventEmitter();
    client.on.mockImplementationOnce(events.on.bind(events));
    client.off.mockImplementationOnce(events.off.bind(events));
    const disconnected = new Error('connection lost');
    const props = { teamId: 't', datasetId: 'd', collectionId: 'c', vectors: [[1]], texts: [''] };
    await expect(
      new PgVectorCtrl().insert(props, async () => {
        events.emit('error', disconnected);
      })
    ).rejects.toBe(disconnected);
    expect(events.listenerCount('error')).toBe(0);
    expect(client.query).not.toHaveBeenCalled();
    expect(client.release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('discards a timed out connection before the next checkout', async () => {
    const ctrl = new PgVectorCtrl();
    const props = { teamId: 't', datasetId: 'd', collectionId: 'c', vectors: [[1]], texts: [''] };
    client.query
      .mockRejectedValueOnce(new Error('Query read timeout'))
      .mockResolvedValueOnce(queryResult([{ id: '1' }]));
    await expect(ctrl.insert(props)).rejects.toThrow('Query read timeout');
    expect(client.release).toHaveBeenCalledExactlyOnceWith(true);
    await expect(ctrl.insert(props)).resolves.toEqual({ insertIds: ['1'] });
    expect(client.release).toHaveBeenLastCalledWith(false);
  });

  it('never starts inserting if BEGIN or registration fails', async () => {
    const ctrl = new PgVectorCtrl();
    const props = {
      teamId: 't',
      datasetId: 'd',
      collectionId: 'c',
      vectors: Array.from({ length: 501 }, () => [1, 0]),
      texts: Array.from({ length: 501 }, () => '')
    };
    const beforeInsert = vi.fn(async () => {
      throw new Error('registration failed');
    });
    client.query.mockRejectedValueOnce(new Error('begin failed'));
    await expect(ctrl.insert(props, beforeInsert)).rejects.toThrow('begin failed');
    expect(beforeInsert).not.toHaveBeenCalled();
    client.query
      .mockResolvedValueOnce(queryResult([]))
      .mockRejectedValueOnce(new Error('rollback failed'));
    await expect(ctrl.insert(props, beforeInsert)).rejects.toThrow('registration failed');
    expect(beforeInsert).toHaveBeenCalledOnce();
    expect(client.query).not.toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO'),
      expect.anything()
    );
    expect(client.query).toHaveBeenLastCalledWith('ROLLBACK');
    expect(client.release).toHaveBeenCalledTimes(2);
  });

  it('writes tsvector and indexed token count, not raw text, in the same insert as the vectors', async () => {
    client.query.mockResolvedValueOnce(queryResult([{ id: '1' }, { id: '2' }]));
    const props = {
      teamId: 't',
      datasetId: 'd',
      collectionId: 'c',
      vectors: [
        [1, 0],
        [0, 1]
      ],
      texts: [rawText, '']
    };
    const beforeInsert = vi.fn(async () => {});
    expect(await new PgVectorCtrl().insert(props, beforeInsert)).toEqual({ insertIds: ['1', '2'] });
    expect(beforeInsert).toHaveBeenCalledOnce();
    expect(beforeInsert).toHaveBeenCalledBefore(client.query);
    const [sql, values] = client.query.mock.calls[0];
    expect(sql).toContain('(vector,team_id,dataset_id,collection_id,fulltext_tsv,fulltext_len)');
    expect(sql).toContain("to_tsvector('simple',$5)");
    expect(values).toEqual(['[1,0]', 't', 'd', 'c', rawTokens, 3, '[0,1]', 't', 'd', 'c', '', 0]);
    await expect(new PgVectorCtrl().insert({ ...props, texts: [] })).rejects.toThrow(
      'match vector'
    );

    // 超过 500 行时在同一事务内分批绑定写入，避免超出 PG 协议参数上限
    let nextId = 1;
    client.query.mockReset().mockImplementation(async (sql: string) => {
      if (sql.includes('INSERT INTO')) {
        const tupleCount = sql.split('VALUES')[1].split('($').length - 1;
        return {
          rows: Array.from({ length: tupleCount }, () => ({ id: String(nextId++) }))
        };
      }
      return { rows: [] };
    });
    beforeInsert.mockClear();
    client.release.mockClear();
    const batchResult = await new PgVectorCtrl().insert(
      {
        teamId: 't',
        datasetId: 'd',
        collectionId: 'c',
        vectors: Array.from({ length: 502 }, () => [1, 0]),
        texts: Array.from({ length: 502 }, () => '')
      },
      beforeInsert
    );
    expect(beforeInsert).toHaveBeenCalledOnce();
    expect(batchResult.insertIds).toHaveLength(502);
    expect(batchResult.insertIds[0]).toBe('1');
    expect(batchResult.insertIds[501]).toBe('502');
    const txCalls = client.query.mock.calls.map(([sql]) => String(sql));
    expect(txCalls[0]).toBe('BEGIN');
    expect(txCalls.filter((sql) => sql.includes('INSERT INTO'))).toHaveLength(2);
    expect(txCalls.at(-1)).toBe('COMMIT');
    expect(client.release).toHaveBeenCalledOnce();
  });
});
