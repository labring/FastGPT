import { beforeEach, describe, expect, it, vi } from 'vitest';

import { OgClient } from '@fastgpt/service/common/vectorDB/opengauss/controller';
vi.unmock('@fastgpt/service/common/vectorDB/opengauss');
import { OpenGaussVectorCtrl } from '@fastgpt/service/common/vectorDB/opengauss';

const txClient = vi.hoisted(() => ({
  query: vi.fn(),
  release: vi.fn(),
  on: vi.fn(),
  off: vi.fn()
}));
vi.mock('@fastgpt/service/common/vectorDB/opengauss/controller', () => ({
  connectOg: vi.fn(async () => ({ connect: async () => txClient })),
  OgClient: { query: vi.fn() }
}));

describe('OpenGaussVectorCtrl.init', () => {
  it('prepares the vector schema and fulltext column without building BM25 inline', async () => {
    vi.mocked(OgClient.query)
      .mockReset()
      .mockResolvedValue({ rows: [] } as any);
    expect(await new OpenGaussVectorCtrl().init()).toBe(true);
    expect(
      vi.mocked(OgClient.query).mock.calls.some(([sql]) => String(sql).includes('USING hnsw'))
    ).toBe(false);
    expect(OgClient.query).toHaveBeenCalledWith(expect.stringContaining('storage_type=ASTORE'));
    expect(OgClient.query).toHaveBeenCalledWith(
      expect.stringContaining('ALTER TABLE modeldata ADD COLUMN fulltext_tokens TEXT;')
    );
    expect(
      vi.mocked(OgClient.query).mock.calls.some(([sql]) => String(sql).includes('USING bm25'))
    ).toBe(false);
  });

  it('returns false when base DDL fails so callers skip background full-text preparation', async () => {
    vi.mocked(OgClient.query).mockReset().mockRejectedValueOnce(new Error('permission denied'));
    expect(await new OpenGaussVectorCtrl().init()).toBe(false);
  });
});

describe('OpenGaussVectorCtrl.embRecall', () => {
  beforeEach(() => {
    vi.mocked(OgClient.query)
      .mockReset()
      .mockResolvedValue({ rows: [] } as any);
    txClient.query.mockReset().mockResolvedValue({ rows: [] });
    txClient.release.mockClear();
  });

  const props = {
    teamId: 'team-a',
    datasetIds: ['dataset-a', 'dataset-b'],
    vector: [0.1, 0.2],
    limit: 20,
    hnswEfSearch: 128,
    forbidCollectionIdList: ['blocked'],
    filterCollectionIdList: ['allowed', 'blocked']
  };

  it('uses the dataset HNSW and exact branches under identical tenant and collection filters', async () => {
    await new OpenGaussVectorCtrl().embRecall({
      ...props,
      datasetVectorData: [
        { datasetId: 'dataset-a', rows: 12000, openGaussIndex: 'ready' },
        { datasetId: 'dataset-b', rows: 500, openGaussIndex: 'none' }
      ]
    });

    expect(txClient.query).toHaveBeenNthCalledWith(
      2,
      "SELECT set_config('hnsw_ef_search', $1, true)",
      ['128']
    );
    const [query, values] = txClient.query.mock.calls[2];
    expect(query).toMatchObject({ query_timeout: 120_000 });
    expect(query.text).toContain(
      "WHERE team_id = 'team-a' AND collection_id = ANY($3::varchar[]) AND dataset_id = 'dataset-a'"
    );
    expect(query.text).toContain(
      "WHERE team_id = 'team-a' AND collection_id = ANY($3::varchar[]) AND dataset_id = ANY($4::varchar[])"
    );
    expect(query.text).toContain('UNION ALL');
    expect(values).toEqual(['[0.1,0.2]', 20, ['allowed'], ['dataset-b']]);
    expect(txClient.release).toHaveBeenCalledWith(false);
  });

  it('uses exact search until the index has been validated', async () => {
    await new OpenGaussVectorCtrl().embRecall(props);
    expect(OgClient.query).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('ORDER BY (vector <#> $1::vector) + 0')
      }),
      ['[0.1,0.2]', 20, ['allowed'], ['dataset-a', 'dataset-b']]
    );
    expect(txClient.query).not.toHaveBeenCalled();
  });
});

describe('OpenGaussVectorCtrl.collection scope', () => {
  beforeEach(() => {
    vi.mocked(OgClient.query)
      .mockReset()
      .mockResolvedValue({ rows: [], rowCount: 0, command: 'UPDATE', oid: 0, fields: [] });
  });

  it('pages and deletes with all ownership predicates', async () => {
    const ctrl = new OpenGaussVectorCtrl();
    const scope = { teamId: "team'", datasetId: 'dataset', collectionId: 'one' };

    await ctrl.listVectorIds({ ...scope, after: '123', limit: 50 });
    expect(OgClient.query).toHaveBeenCalledWith(expect.stringContaining('ORDER BY'), [
      scope.teamId,
      'dataset',
      'one',
      '123',
      50
    ]);
    await ctrl.delete({ ...scope, idList: ['456'] });
    expect(OgClient.query).toHaveBeenCalledWith(expect.stringContaining('DELETE FROM'), [
      scope.teamId,
      'dataset',
      'one',
      ['456']
    ]);
  });
});

describe('OpenGaussVectorCtrl native text writes', () => {
  it('writes analyzed tokens and vector in the same bound insert with stable ID order', async () => {
    txClient.query.mockReset().mockResolvedValueOnce({ rows: [{ id: '1' }, { id: '2' }] });
    const props = {
      teamId: 't',
      datasetId: 'd',
      collectionId: 'c',
      vectors: [
        [1, 0],
        [0, 1]
      ],
      texts: ["O'Reilly 中文", '']
    };
    const beforeInsert = vi.fn(async () => {});
    expect(await new OpenGaussVectorCtrl().insert(props, beforeInsert)).toEqual({
      insertIds: ['1', '2']
    });
    expect(beforeInsert).toHaveBeenCalledOnce();
    expect(beforeInsert).toHaveBeenCalledBefore(txClient.query);
    const [sql, values] = txClient.query.mock.calls[0];
    expect(sql).not.toContain(props.texts[0]);
    expect(sql).toContain('(vector,team_id,dataset_id,collection_id,fulltext_tokens)');
    // 外置分析器输出：jieba 搜索模式 + 小写 + 停用词过滤
    expect(values).toEqual(['[1,0]', 't', 'd', 'c', "o ' reilly 中文", '[0,1]', 't', 'd', 'c', '']);
    await expect(new OpenGaussVectorCtrl().insert({ ...props, texts: [] })).rejects.toThrow(
      'match vector'
    );
    expect(await new OpenGaussVectorCtrl().insert({ ...props, texts: [], vectors: [] })).toEqual({
      insertIds: []
    });

    let nextId = 1;
    txClient.query.mockReset().mockImplementation(async (sql: string) => {
      if (sql.includes('INSERT INTO')) {
        const tupleCount = sql.split('VALUES')[1].split('($').length - 1;
        return {
          rows: Array.from({ length: tupleCount }, () => ({ id: String(nextId++) }))
        };
      }
      return { rows: [] };
    });
    beforeInsert.mockClear();
    txClient.release.mockClear();
    const batchResult = await new OpenGaussVectorCtrl().insert(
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
    expect(txClient.query.mock.calls.map(([sql]) => String(sql))[0]).toBe('BEGIN');
    expect(txClient.query.mock.calls.map(([sql]) => String(sql)).at(-1)).toBe('COMMIT');
    expect(txClient.release).toHaveBeenCalledOnce();
  });
});

it('binds reconciliation IDs and the keyset cursor without narrowing bigints', async () => {
  const ctrl = new OpenGaussVectorCtrl();
  const id = '9007199254740993';
  const before = new Date();
  vi.mocked(OgClient.query)
    .mockReset()
    .mockResolvedValueOnce({
      rows: [{ id, teamId: 't', datasetId: 'd', collectionId: 'c' }],
      rowCount: 1,
      command: 'SELECT',
      oid: 0,
      fields: []
    });
  const nextId = '9007199254740994';
  vi.mocked(OgClient.query).mockResolvedValueOnce({
    rows: [{ vector_id: nextId, team_id: 't', dataset_id: 'd', collection_id: 'c' }],
    rowCount: 1,
    command: 'SELECT',
    oid: 0,
    fields: []
  });
  expect(await ctrl.listVectorRows({ ids: [id] })).toEqual([
    { id, teamId: 't', datasetId: 'd', collectionId: 'c' }
  ]);
  expect(OgClient.query).toHaveBeenCalledWith(expect.stringContaining('ANY($1::bigint[])'), [[id]]);
  expect(await ctrl.listVectorRows({ after: id, before, limit: 4 })).toEqual([
    { id: nextId, teamId: 't', datasetId: 'd', collectionId: 'c' }
  ]);
  expect(OgClient.query).toHaveBeenCalledWith(expect.stringContaining('ORDER BY id LIMIT $3'), [
    id,
    before,
    4
  ]);
});
