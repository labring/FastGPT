import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mongo } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { Client, Pool } from 'pg';

// 必须显式指定独立本地实例和测试库，绝不复用 PG_URL 或业务数据库。
const target = vi.hoisted(() => {
  const address = process.env.FASTGPT_PG_FULLTEXT_TEST_URL;
  if (!address) return;
  const url = new URL(address);
  if (
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    !url.pathname.startsWith('/fulltext_test')
  ) {
    throw new Error('Full-text migration tests require an explicit local fulltext_test database');
  }
  return { address, schema: `fulltext_test_${process.pid}_${Date.now()}` };
});
vi.unmock('@fastgpt/service/common/vectorDB/pg');
vi.unmock('@fastgpt/service/common/mongo/sessionRun');
vi.mock('@fastgpt/service/common/vectorDB/constants', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getVectorType: () => 'pg',
  PG_ADDRESS: target?.address ?? 'mock://pg'
}));
vi.mock('@/migration/constants', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  systemMigrationBatchSize: 2
}));

import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { mongoSessionRun } from '@fastgpt/service/common/mongo/sessionRun';
import { PgVectorCtrl } from '@fastgpt/service/common/vectorDB/pg';
import { initVectorStore } from '@fastgpt/service/common/vectorDB/controller';
import { toSqlFullTextTokens } from '@fastgpt/service/common/vectorDB/fullText/analyzer';
import {
  ensurePgFullTextColumnSql,
  fillPgFullText,
  searchPgFullText,
  preparePgFullText,
  assertPgFullTextCapability
} from '@fastgpt/service/common/vectorDB/pg/fullText';
import { MongoDatasetData } from '@fastgpt/service/core/dataset/data/schema';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { MongoFullTextStore } from '@fastgpt/service/core/dataset/data/textStore';
import { searchVectorFullTextDocs } from '@fastgpt/service/core/dataset/fullText/store';
import { DatasetDataIndexTypeEnum } from '@fastgpt/global/core/dataset/data/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetDataTextRepoToken } from '@fastgpt/dal/db/repos/datasetDataText/repo';
import { SystemMigrationStateRepoToken } from '@fastgpt/dal/db/repos/systemMigrationState/repo';
import {
  findSystemMigrationState,
  getSystemMigrationStateCollection
} from '@test/utils/systemMigrationFixture';
import type { SystemMigrationContext } from '@/migration/registry';
import { systemMigrations } from '@/migration/registry';
import { createSystemMigrationRunner } from '@/migration/runner';
import { getMigrationFailedRecords } from '@/migration/entity';
import type {
  SystemMigrationFailedRecord,
  SystemMigrationFailureInput
} from '@fastgpt/global/migration/schema';
import { migrateSqlFullTextMigration } from '@/migration/tasks/4180/20261110_migrate_sql_fulltext';
import { migrateSqlFullTextRecord } from '@/migration/tasks/4180/20261110_migrate_sql_fulltext/service';
import { DatasetDataOperation } from '@/service/core/dataset/data/data';
import type { EmbeddingModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { mockGetVectors } from '@test/mocks/core/ai/embedding';
import * as teamLimit from '@fastgpt/service/support/permission/teamLimit';
import * as vectorUsage from '@/service/support/wallet/usage/push';

// 本用例验证显式选择原生读取后的业务行为；默认 Mongo 与手动回退由 textStore 用例覆盖。
vi.mock('@fastgpt/service/common/vectorDB/fullText/config', () => ({
  getFullTextProvider: () => 'pg',
  shouldWriteMongoFullText: () => true
}));

/** 仅模拟框架恢复状态，业务读写使用真实隔离的 Mongo 副本集和 PG。 */
const createContext = () => {
  let checkpoint: Record<string, unknown> | undefined;
  let failures: SystemMigrationFailedRecord[] = [];
  const context = {
    migrationId: '20261110_migrate_sql_fulltext',
    runId: randomUUID(),
    signal: new AbortController().signal,
    getCheckpoint: async (schema) =>
      checkpoint ? schema.parse(structuredClone(checkpoint)) : undefined,
    saveCheckpoint: vi.fn(async (value: Record<string, unknown>) => {
      checkpoint = structuredClone(value);
    }),
    getFailedRecords: async () => structuredClone(failures),
    reportFailedRecords: vi.fn(async (value: SystemMigrationFailedRecord[]) => {
      failures = structuredClone(value);
    }),
    assertActive: vi.fn(async () => undefined),
    reportProgress: vi.fn<SystemMigrationContext['reportProgress']>(async () => undefined),
    fail: vi.fn(async (input: SystemMigrationFailureInput): Promise<never> => {
      failures = structuredClone(input.failedRecords ?? failures);
      throw new Error(input.message);
    }),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  } satisfies SystemMigrationContext;
  return { context, failures: () => failures };
};

describe.skipIf(!target)('PG full-text real migration', () => {
  const teamId = new Types.ObjectId().toString();
  const datasetId = new Types.ObjectId().toString();
  const collectionId = new Types.ObjectId().toString();
  const foreignTeamId = new Types.ObjectId().toString();
  const hiddenCollectionId = new Types.ObjectId().toString();
  const ctrl = new PgVectorCtrl();
  const admin = new Client({ connectionString: target?.address });
  let previousPool: typeof global.pgClient;
  let pool: Pool;
  const vector = Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0));
  const props = (query: string) => ({
    teamId,
    datasetIds: [datasetId],
    query,
    limit: 10,
    forbidCollectionIdList: [] as string[]
  });

  const toExpectedFullText = async (text: string) => {
    const tokens = await toSqlFullTextTokens(text);
    const {
      rows: [{ tsv }]
    } = await pool.query<{ tsv: string }>("SELECT to_tsvector('simple', $1)::text AS tsv", [
      tokens
    ]);
    const len = tokens
      ? tokens.split(' ').filter((token) => /[\p{L}\p{N}]/u.test(token)).length
      : 0;
    return { tsv, len };
  };

  /** 模拟升级前的旧向量表行写入（不含全文列）或升级后的原生写入。 */
  const seed = async (
    text: string,
    options: {
      count?: number;
      teamId?: string;
      collectionId?: string;
      image?: boolean;
      native?: boolean;
    } = {}
  ) => {
    const owner = options.teamId ?? teamId;
    const collection = options.collectionId ?? collectionId;
    const count = options.count ?? 1;
    const insertIds = options.native
      ? (
          await ctrl.insert({
            teamId: owner,
            datasetId,
            collectionId: collection,
            vectors: Array.from({ length: count }, () => vector),
            texts: Array(count).fill(options.image ? '' : text)
          })
        ).insertIds
      : (
          await pool.query<{ id: string }>(
            `INSERT INTO modeldata (vector, team_id, dataset_id, collection_id)
             SELECT $1::vector, $2, $3, $4 FROM generate_series(1, $5::int)
             RETURNING id::text AS id`,
            [`[${vector.join(',')}]`, owner, datasetId, collection, count]
          )
        ).rows.map((row) => row.id);
    const data = await MongoDatasetData.create({
      teamId: owner,
      datasetId,
      collectionId: collection,
      tmbId: new Types.ObjectId(),
      q: text,
      a: '',
      synonymVersion: 0,
      indexes: insertIds.map((dataId) => ({
        dataId,
        text,
        type: options.image
          ? DatasetDataIndexTypeEnum.imageEmbedding
          : DatasetDataIndexTypeEnum.custom
      }))
    });
    if (!options.native) {
      await injectRepo(DatasetDataTextRepoToken).upsertMany({
        items: [
          {
            dataId: String(data._id),
            teamId: owner,
            datasetId,
            collectionId: collection,
            fullTextToken: text
          }
        ]
      });
    }
    return { id: String(data._id), insertIds };
  };

  const snapshot = async () =>
    (
      await pool.query(
        'SELECT id::text, vector::text, team_id, dataset_id, collection_id, createtime FROM modeldata ORDER BY id'
      )
    ).rows;

  beforeAll(async () => {
    await admin.connect();
    await admin.query('CREATE EXTENSION IF NOT EXISTS vector');
    await admin.query(`CREATE SCHEMA ${target!.schema}`);
    pool = new Pool({
      connectionString: target!.address,
      options: `-csearch_path=${target!.schema},public`,
      max: 4
    });
    previousPool = global.pgClient;
    global.pgClient = pool;
  });
  beforeEach(async () => {
    await pool.query(`DROP TABLE IF EXISTS modeldata CASCADE;
      DROP TABLE IF EXISTS fastgpt_fulltext_metadata;
      CREATE TABLE modeldata (id bigserial PRIMARY KEY, vector vector(1536) NOT NULL,
        team_id varchar(50) NOT NULL, dataset_id varchar(50) NOT NULL,
        collection_id varchar(50) NOT NULL, createtime timestamp DEFAULT now())`);
  });
  afterAll(async () => {
    global.pgClient = previousPool;
    await pool?.end();
    await admin.query(`DROP SCHEMA ${target!.schema} CASCADE`);
    await admin.end();
  });

  it('runs the registered automatic migration through the real Runner, preserves originals and retains legacy Mongo text rows', async () => {
    const cases = [
      ['南京市长江大桥通行指南', '长江大桥'],
      ['FastGPT API authentication token', 'authentication'],
      ['GPU 显存不足 OOM 排查', '显存'],
      ['退款到账时间说明', '退款']
    ];
    const fixtures = [];
    for (const [text, query] of cases) fixtures.push({ ...(await seed(text)), query });
    const original = await snapshot();
    const source = await MongoDatasetData.find().sort({ _id: 1 }).lean();
    expect(await connectionMongo.connection.collection('dataset_data_texts').countDocuments()).toBe(
      4
    );

    const migrations = systemMigrations.filter((m) => m.id === '20261110_migrate_sql_fulltext');
    const stateRepo = injectRepo(SystemMigrationStateRepoToken);
    const runner = createSystemMigrationRunner({ migrations });
    try {
      await stateRepo.ensureStates({ entries: migrations });
      await runner.tick();
      expect(await findSystemMigrationState('20261110_migrate_sql_fulltext')).toMatchObject({
        status: 'waiting'
      });
      expect(await stateRepo.enqueueManual({ migrationId: '20261110_migrate_sql_fulltext' })).toBe(
        true
      );
      await runner.tick();
      const state = await findSystemMigrationState('20261110_migrate_sql_fulltext');
      expect(state).toMatchObject({
        status: 'succeeded',
        result: {
          applicable: true,
          provider: 'pg',
          scanned: 4,
          validated: 4
        }
      });
      for (const fixture of fixtures) {
        expect((await searchVectorFullTextDocs(props(fixture.query)))[0]?.dataId).toBe(fixture.id);
      }
      expect(await snapshot()).toEqual(original);
      expect(await MongoDatasetData.find().sort({ _id: 1 }).lean()).toEqual(source);
      expect(
        await connectionMongo.connection.collection('dataset_data_texts').countDocuments()
      ).toBe(4);
    } finally {
      runner.stop();
    }
  });

  it('retries a blocked PG repair with the dataset model, recreates the row and consumes no points', async () => {
    const fixture = await seed('缺失向量 missingvectorproof');
    await pool.query('DELETE FROM modeldata WHERE id=$1', [fixture.insertIds[0]]);
    const healthy = await seed('正常向量 healthyvectorproof');
    const original = await MongoDatasetData.find().sort({ _id: 1 }).lean();
    const oldText = await connectionMongo.connection
      .collection('dataset_data_texts')
      .find()
      .sort({ _id: 1 })
      .toArray();
    const migrations = systemMigrations.filter((m) => m.id === '20261110_migrate_sql_fulltext');
    const runner = createSystemMigrationRunner({ migrations });
    const points = vi
      .spyOn(teamLimit, 'checkTeamAIPoints')
      .mockRejectedValue(new Error('no points'));
    const usage = vi.spyOn(vectorUsage, 'pushGenerateVectorUsage').mockImplementation(() => {});
    mockGetVectors.mockClear();
    const stateRepo = injectRepo(SystemMigrationStateRepoToken);
    try {
      await stateRepo.ensureStates({ entries: migrations });
      await stateRepo.enqueueManual({ migrationId: '20261110_migrate_sql_fulltext' });
      await runner.tick();
      expect(await findSystemMigrationState('20261110_migrate_sql_fulltext')).toMatchObject({
        status: 'failed'
      });
      expect(await getMigrationFailedRecords('20261110_migrate_sql_fulltext')).toMatchObject([
        { stageKey: 'scan', data: { id: fixture.id } }
      ]);
      expect(await MongoDatasetData.find().sort({ _id: 1 }).lean()).toEqual(original);
      expect(
        await connectionMongo.connection
          .collection('dataset_data_texts')
          .find()
          .sort({ _id: 1 })
          .toArray()
      ).toEqual(oldText);
      expect(
        (
          await pool.query(
            'SELECT fulltext_tsv::text AS tsv, fulltext_len AS len FROM modeldata WHERE id=$1',
            [healthy.insertIds[0]]
          )
        ).rows[0]
      ).toEqual(await toExpectedFullText('正常向量 healthyvectorproof'));
      expect((await snapshot()).map((row) => row.id)).toEqual(healthy.insertIds);

      // 恢复知识库模型配置后重试，必须由迁移自身调用模型并补齐整行。
      await injectRepo(DatasetRepoToken).create({
        data: {
          _id: datasetId,
          teamId,
          tmbId: new Types.ObjectId().toHexString(),
          name: 'Migration PG vector repair',
          vectorModel: 'text-embedding-ada-002'
        }
      });
      expect(await stateRepo.resetFailed({ migrationId: '20261110_migrate_sql_fulltext' })).toBe(
        true
      );
      await runner.tick();
      expect(await findSystemMigrationState('20261110_migrate_sql_fulltext')).toMatchObject({
        status: 'succeeded',
        result: { scanned: 2, validated: 2 }
      });
      expect(await getMigrationFailedRecords('20261110_migrate_sql_fulltext')).toEqual([]);
      const repaired = (await MongoDatasetData.findById(fixture.id).lean())!;
      const repairedId = repaired.indexes[0].dataId;
      expect(repairedId).not.toBe(fixture.insertIds[0]);
      expect(repaired.q).toBe('缺失向量 missingvectorproof');
      expect(
        (
          await pool.query(
            'SELECT fulltext_tsv::text AS tsv, fulltext_len AS len, vector_dims(vector) AS dims, team_id, dataset_id, collection_id FROM modeldata WHERE id=$1',
            [repairedId]
          )
        ).rows
      ).toEqual([
        {
          ...(await toExpectedFullText(repaired.q)),
          dims: 1536,
          team_id: teamId,
          dataset_id: datasetId,
          collection_id: collectionId
        }
      ]);
      expect((await snapshot()).map((row) => row.id)).toEqual([healthy.insertIds[0], repairedId]);
      expect((await searchVectorFullTextDocs(props('missingvectorproof')))[0]?.dataId).toBe(
        fixture.id
      );
      expect(
        await connectionMongo.connection.collection('dataset_data_texts').countDocuments()
      ).toBe(2);
      expect(mockGetVectors).toHaveBeenCalledOnce();
      expect(points).not.toHaveBeenCalled();
      expect(usage).not.toHaveBeenCalled();
    } finally {
      points.mockRestore();
      usage.mockRestore();
      runner.stop();
    }
  });

  it('backfills healthy records around a bad row, then revalidates earlier records before success', async () => {
    const fixtures = [];
    for (let i = 0; i < 5; i++) fixtures.push(await seed(`分批回填 batch ${i}`));
    const state = createContext();
    await pool.query('UPDATE modeldata SET team_id=$1 WHERE id=$2', [
      foreignTeamId,
      fixtures[4].insertIds[0]
    ]);
    await expect(migrateSqlFullTextMigration(state.context)).rejects.toThrow('unresolved');
    expect(state.failures()).toMatchObject([{ stageKey: 'scan', data: { id: fixtures[4].id } }]);
    expect(
      (
        await pool.query(
          'SELECT count(*)::int AS n FROM modeldata WHERE fulltext_tsv IS NOT NULL AND fulltext_len IS NOT NULL'
        )
      ).rows[0].n
    ).toBe(4);
    expect(state.context.saveCheckpoint).toHaveBeenLastCalledWith(
      expect.objectContaining({ scanned: 5, lastId: fixtures[4].id })
    );
    expect(await connectionMongo.connection.collection('dataset_data_texts').countDocuments()).toBe(
      5
    );

    await pool.query('UPDATE modeldata SET team_id=$1 WHERE id=$2', [
      teamId,
      fixtures[4].insertIds[0]
    ]);
    await pool.query(
      "UPDATE modeldata SET fulltext_tsv=to_tsvector('simple', $1), fulltext_len=1 WHERE id=$2",
      ['conflict', fixtures[0].insertIds[0]]
    );
    await expect(migrateSqlFullTextMigration(state.context)).rejects.toThrow('unresolved');
    expect(state.failures()).toMatchObject([
      { stageKey: 'validation', data: { id: fixtures[0].id } }
    ]);
    expect(
      (
        await pool.query('SELECT fulltext_tsv::text AS tsv FROM modeldata WHERE id=$1', [
          fixtures[0].insertIds[0]
        ])
      ).rows[0].tsv
    ).toBe("'conflict':1");
    await pool.query('UPDATE modeldata SET fulltext_tsv=NULL, fulltext_len=NULL WHERE id=$1', [
      fixtures[0].insertIds[0]
    ]);
    expect(await migrateSqlFullTextMigration(state.context)).toMatchObject({
      scanned: 5,
      validated: 5
    });
    expect(state.failures()).toEqual([]);
    expect(await connectionMongo.connection.collection('dataset_data_texts').countDocuments()).toBe(
      5
    );
  });

  it('validates NULL, matching, conflicting, missing and foreign-owned rows without writes', async () => {
    const fixtures = [];
    for (let i = 0; i < 5; i++) fixtures.push(await seed(`check ${i}`));
    await preparePgFullText();
    const check1 = await toExpectedFullText('check 1');
    await pool.query(
      'UPDATE modeldata SET fulltext_tsv=$1::tsvector, fulltext_len=$2 WHERE id=$3',
      [check1.tsv, check1.len, fixtures[1].insertIds[0]]
    );
    await pool.query(
      "UPDATE modeldata SET fulltext_tsv=to_tsvector('simple', $1), fulltext_len=1 WHERE id=$2",
      ['conflict', fixtures[2].insertIds[0]]
    );
    await pool.query('DELETE FROM modeldata WHERE id=$1', [fixtures[3].insertIds[0]]);
    await pool.query('UPDATE modeldata SET collection_id=$1 WHERE id=$2', [
      hiddenCollectionId,
      fixtures[4].insertIds[0]
    ]);
    const before = await pool.query(
      'SELECT id::text, fulltext_tsv::text, fulltext_len, team_id, dataset_id, collection_id FROM modeldata ORDER BY id'
    );
    expect(
      await fillPgFullText(
        fixtures.map((fixture, i) => ({
          vectorId: fixture.insertIds[0],
          teamId,
          datasetId,
          collectionId,
          text: `check ${i}`
        })),
        true
      )
    ).toEqual([fixtures[0], ...fixtures.slice(2)].map(({ insertIds }) => insertIds[0]));
    expect(
      (
        await pool.query(
          'SELECT id::text, fulltext_tsv::text, fulltext_len, team_id, dataset_id, collection_id FROM modeldata ORDER BY id'
        )
      ).rows
    ).toEqual(before.rows);
  });

  it('replays a batch committed before checkpoint failure without re-embedding', async () => {
    for (let i = 0; i < 5; i++) await seed(`历史数据 recovery ${i}`);
    const original = await snapshot();
    const state = createContext();
    const save = state.context.saveCheckpoint.getMockImplementation()!;
    state.context.saveCheckpoint.mockImplementationOnce(save).mockImplementationOnce(async () => {
      throw new Error('simulated checkpoint crash');
    });
    await expect(migrateSqlFullTextMigration(state.context)).rejects.toThrow('checkpoint crash');
    expect(
      (
        await pool.query(
          'SELECT count(*)::int AS n FROM modeldata WHERE fulltext_tsv IS NOT NULL AND fulltext_len IS NOT NULL'
        )
      ).rows[0].n
    ).toBe(2);
    state.context.saveCheckpoint.mockImplementation(save);
    expect(await migrateSqlFullTextMigration(state.context)).toMatchObject({
      scanned: 5,
      validated: 5
    });
    expect(await snapshot()).toEqual(original);
    const order = state.context.reportFailedRecords.mock.invocationCallOrder;
    expect(order[0]).toBeLessThan(state.context.saveCheckpoint.mock.invocationCallOrder[1]);
  });

  it('retains a scan failure behind the cursor through repeated failure and recovery', async () => {
    const missing = await seed('missing active row');
    await seed('correct row');
    const state = createContext();
    state.context.reportProgress.mockImplementation(async ({ key, status }) => {
      if (key === 'scan' && status === 'running')
        await pool.query(
          "UPDATE modeldata SET fulltext_tsv=to_tsvector('simple', $1), fulltext_len=1 WHERE id=$2",
          ['conflicting', missing.insertIds[0]]
        );
    });
    await expect(migrateSqlFullTextMigration(state.context)).rejects.toThrow('unresolved');
    expect(state.failures()).toMatchObject([{ stageKey: 'scan', data: { id: missing.id } }]);
    state.context.reportProgress.mockReset();
    await expect(migrateSqlFullTextMigration(state.context)).rejects.toThrow('unresolved');
    expect(
      state
        .failures()
        .map(({ stageKey }) => stageKey)
        .sort()
    ).toEqual(['scan']);
    await pool.query('UPDATE modeldata SET fulltext_tsv=NULL, fulltext_len=NULL WHERE id=$1', [
      missing.insertIds[0]
    ]);
    expect(await migrateSqlFullTextMigration(state.context)).toMatchObject({ validated: 2 });
    expect(state.failures()).toEqual([]);
    await pool.query('DELETE FROM modeldata WHERE id=$1', [missing.insertIds[0]]);
    await expect(migrateSqlFullTextRecord(missing.id, { validateOnly: true })).rejects.toThrow(
      'Active vector'
    );
    expect((await pool.query('SELECT count(*)::int AS n FROM modeldata')).rows[0].n).toBe(1);
  });

  it('stops on cancellation after a committed batch and resumes with a new execution identity', async () => {
    for (let i = 0; i < 5; i++) await seed(`取消恢复 cancellation ${i}`);
    const state = createContext();
    const controller = new AbortController();
    state.context.signal = controller.signal;
    const save = state.context.saveCheckpoint.getMockImplementation()!;
    state.context.saveCheckpoint.mockImplementation(async (checkpoint) => {
      await save(checkpoint);
      if (checkpoint.scanned === 2) controller.abort();
    });
    await expect(migrateSqlFullTextMigration(state.context)).rejects.toThrow();
    expect(
      (
        await pool.query(
          'SELECT count(*)::int AS n FROM modeldata WHERE fulltext_tsv IS NOT NULL AND fulltext_len IS NOT NULL'
        )
      ).rows[0].n
    ).toBe(2);
    expect(await connectionMongo.connection.collection('dataset_data_texts').countDocuments()).toBe(
      5
    );
    state.context.signal = new AbortController().signal;
    state.context.runId = randomUUID();
    state.context.saveCheckpoint.mockImplementation(save);
    expect(await migrateSqlFullTextMigration(state.context)).toMatchObject({
      scanned: 5,
      validated: 5
    });
    expect(await connectionMongo.connection.collection('dataset_data_texts').countDocuments()).toBe(
      5
    );
  });

  it('retries validation failures behind the validation cursor instead of stopping in the scan stage', async () => {
    const fixture = await seed('校验恢复 validationproof');
    await seed('其他记录 otherrecord');
    const state = createContext();
    state.context.reportProgress.mockImplementation(async ({ key, status }) => {
      if (key === 'validation' && status === 'running')
        await pool.query(
          "UPDATE modeldata SET fulltext_tsv=to_tsvector('simple', $1), fulltext_len=1 WHERE id=$2",
          ['conflict', fixture.insertIds[0]]
        );
    });
    await expect(migrateSqlFullTextMigration(state.context)).rejects.toThrow('unresolved');
    expect(state.failures()).toEqual([
      expect.objectContaining({ stageKey: 'validation', data: { id: fixture.id } })
    ]);
    expect(await connectionMongo.connection.collection('dataset_data_texts').countDocuments()).toBe(
      2
    );
    state.context.reportProgress.mockReset();
    const valid = await toExpectedFullText('校验恢复 validationproof');
    await pool.query(
      'UPDATE modeldata SET fulltext_tsv=$1::tsvector, fulltext_len=$2 WHERE id=$3',
      [valid.tsv, valid.len, fixture.insertIds[0]]
    );
    expect(await migrateSqlFullTextMigration(state.context)).toMatchObject({
      validated: 2
    });
    expect(state.failures()).toEqual([]);
    expect(await connectionMongo.connection.collection('dataset_data_texts').countDocuments()).toBe(
      2
    );
  });

  it('handles concurrent replacement, deletion and post-boundary inserts without resurrecting old IDs', async () => {
    const replaced = await seed('旧版 outdated');
    const deleted = await seed('删除 deleted');
    await seed('保留 retained');
    const state = createContext();
    let changed = false;
    const save = state.context.saveCheckpoint.getMockImplementation()!;
    state.context.saveCheckpoint.mockImplementation(async (checkpoint) => {
      await save(checkpoint);
      if (changed || checkpoint.scanned !== 2) return;
      changed = true;
      const next = await ctrl.insert({
        teamId,
        datasetId,
        collectionId,
        vectors: [vector],
        texts: ['新版 replacement']
      });
      await MongoDatasetData.updateOne(
        { _id: replaced.id },
        {
          $set: {
            indexes: [
              {
                dataId: next.insertIds[0],
                text: '新版 replacement',
                type: DatasetDataIndexTypeEnum.custom
              }
            ]
          }
        }
      );
      await pool.query('DELETE FROM modeldata WHERE id = ANY($1::bigint[])', [
        [...replaced.insertIds, ...deleted.insertIds]
      ]);
      await MongoDatasetData.deleteOne({ _id: deleted.id });
      await seed('新写入 incremental', { native: true });
    });
    expect(await migrateSqlFullTextMigration(state.context)).toMatchObject({ validated: 3 });
    expect((await searchVectorFullTextDocs(props('replacement')))[0]?.dataId).toBe(replaced.id);
    expect(await searchVectorFullTextDocs(props('outdated'))).toEqual([]);
    expect((await searchVectorFullTextDocs(props('incremental'))).length).toBe(1);
    expect(
      (
        await pool.query('SELECT id FROM modeldata WHERE id=ANY($1::bigint[])', [
          [...replaced.insertIds, ...deleted.insertIds]
        ])
      ).rows
    ).toEqual([]);
  });

  it('filters tenant/collection before Top-K, deduplicates business IDs and excludes image keys and orphans', async () => {
    const wanted = await seed('南京长江大桥 alpha', { count: 8 });
    const second = await seed('南京长江大桥 beta');
    await seed('南京长江大桥 alpha alpha alpha', { teamId: foreignTeamId });
    await seed('南京长江大桥 alpha alpha', { collectionId: hiddenCollectionId });
    const image = await seed('private_image_secret_key', { image: true });
    const oldOrphan = (
      await pool.query<{ id: string }>(
        'INSERT INTO modeldata (vector, team_id, dataset_id, collection_id) VALUES ($1::vector, $2, $3, $4) RETURNING id::text AS id',
        [`[${vector.join(',')}]`, teamId, datasetId, collectionId]
      )
    ).rows[0].id;
    const state = createContext();
    await migrateSqlFullTextMigration(state.context);
    expect(
      (
        await pool.query(
          'SELECT fulltext_tsv::text AS tsv, fulltext_len AS len FROM modeldata WHERE id=$1',
          [oldOrphan]
        )
      ).rows[0]
    ).toEqual({ tsv: null, len: null });
    await ctrl.insert({
      teamId,
      datasetId,
      collectionId,
      vectors: [vector],
      texts: ['南京长江大桥 orphan orphan']
    });
    const matches = await searchVectorFullTextDocs({
      ...props('长江大桥'),
      limit: 2,
      filterCollectionIdList: [collectionId, hiddenCollectionId],
      forbidCollectionIdList: [hiddenCollectionId]
    });
    expect(new Set(matches.map(({ dataId }) => dataId))).toEqual(new Set([wanted.id, second.id]));
    expect(await searchVectorFullTextDocs(props('private_image_secret_key'))).toEqual([]);
    expect(
      (
        await pool.query(
          'SELECT fulltext_tsv::text AS tsv, fulltext_len AS len FROM modeldata WHERE id=$1',
          [image.insertIds[0]]
        )
      ).rows[0]
    ).toEqual({ tsv: '', len: 0 });
    expect(await searchPgFullText({ ...props('大桥'), filterCollectionIdList: [] })).toEqual([]);
    const dense = await ctrl.embRecall({ ...props(''), vector, limit: 2 });
    expect(dense.results.length).toBe(2);
    expect(dense.results.every(({ score }) => score === 1)).toBe(true);
  });

  it('keeps rolled-back Mongo data invisible even when SQL full text was written', async () => {
    await preparePgFullText();
    let vectorId = '';
    await expect(
      mongoSessionRun(async (session) => {
        const inserted = await ctrl.insert({
          teamId,
          datasetId,
          collectionId,
          vectors: [vector],
          texts: ['事务 rollback invisible']
        });
        vectorId = inserted.insertIds[0];
        await MongoDatasetData.create(
          [
            {
              teamId,
              datasetId,
              collectionId,
              tmbId: new Types.ObjectId(),
              q: 'rollback invisible',
              synonymVersion: 0,
              indexes: [
                {
                  dataId: vectorId,
                  text: '事务 rollback invisible',
                  type: DatasetDataIndexTypeEnum.custom
                }
              ]
            }
          ],
          { session }
        );
        throw new Error('abort Mongo transaction');
      })
    ).rejects.toThrow('abort Mongo');
    expect(await MongoDatasetData.countDocuments()).toBe(0);
    expect((await searchPgFullText(props('invisible'))).map(({ id }) => id)).toContain(vectorId);
    expect(await searchVectorFullTextDocs(props('invisible'))).toEqual([]);
  });

  it('rejects wrong ownership, mismatched inputs and changed target checkpoints', async () => {
    const fixture = await seed('安全 boundary');
    await preparePgFullText();
    await expect(
      ctrl.insert({
        teamId,
        datasetId,
        collectionId,
        vectors: [vector],
        texts: []
      })
    ).rejects.toThrow('match vector');
    expect(
      await fillPgFullText([
        {
          vectorId: fixture.insertIds[0],
          teamId: foreignTeamId,
          datasetId,
          collectionId,
          text: 'must not write'
        }
      ])
    ).toEqual(fixture.insertIds);
    expect(
      (
        await pool.query(
          'SELECT fulltext_tsv::text AS tsv, fulltext_len AS len FROM modeldata WHERE id=$1',
          [fixture.insertIds[0]]
        )
      ).rows[0]
    ).toEqual({ tsv: null, len: null });

    await pool.query('DELETE FROM modeldata WHERE id=$1', [fixture.insertIds[0]]);
    const state = createContext();
    await expect(migrateSqlFullTextMigration(state.context)).rejects.toThrow('unresolved');
    await pool.query('UPDATE fastgpt_fulltext_metadata SET target_id=$1', [randomUUID()]);
    await expect(migrateSqlFullTextMigration(state.context)).rejects.toThrow(
      'another SQL target or analyzer version'
    );
  });

  it('detects a wrong same-name index and never treats it as successful preparation', async () => {
    await preparePgFullText();
    await pool.query('DROP INDEX fg_modeldata_fulltext');
    await pool.query('CREATE INDEX fg_modeldata_fulltext ON modeldata (team_id)');
    await expect(assertPgFullTextCapability()).rejects.toThrow('supported configuration');
    await expect(preparePgFullText()).rejects.toThrow('supported configuration');
  });

  it('stops a waiting index build when the Runner stops and lets another Runner recover', async () => {
    // 仅准备全文列（跳过 init 触发的后台建索引），验证迁移 Runner 建索引阶段被中止与接管恢复。
    await pool.query(ensurePgFullTextColumnSql);
    const readIndex = () =>
      pool.query<{ indisvalid: boolean }>(
        "SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass('fg_modeldata_fulltext')"
      );
    expect((await readIndex()).rows).toEqual([]);
    const inserted = await seed('线上数据库', { native: true });
    const migrations = systemMigrations.filter((m) => m.id === '20261110_migrate_sql_fulltext');
    const stateRepo = injectRepo(SystemMigrationStateRepoToken);
    await stateRepo.ensureStates({ entries: migrations });
    await stateRepo.enqueueManual({ migrationId: '20261110_migrate_sql_fulltext' });
    const firstRunner = createSystemMigrationRunner({ migrations });
    const writer = await pool.connect();
    let running: ReturnType<typeof firstRunner.tick> | undefined;
    try {
      await writer.query('BEGIN');
      await writer.query('LOCK TABLE modeldata IN ROW EXCLUSIVE MODE');
      running = firstRunner.tick();
      const { pid } = await vi.waitFor(
        async () => {
          const { rows } = await pool.query<{ pid: number }>(
            `SELECT p.pid
             FROM pg_stat_progress_create_index p JOIN pg_stat_activity a USING (pid)
             WHERE p.relid = 'modeldata'::regclass AND p.phase = 'waiting for writers before build'
               AND a.application_name = 'fastgpt-pg-fulltext-prepare'`
          );
          expect(rows).toHaveLength(1);
          return rows[0];
        },
        { timeout: 3000, interval: 25 }
      );
      expect((await readIndex()).rows).toEqual([{ indisvalid: false }]);
      const updated = await pool.query(
        "UPDATE modeldata SET createtime = createtime + interval '1 second' WHERE id = $1",
        [inserted.insertIds[0]]
      );
      expect(updated.rowCount).toBe(1);
      expect((await snapshot()).map(({ id }) => id)).toEqual(inserted.insertIds);
      firstRunner.stop();
      await running;
      // 旧业务写事务仍持有锁。Runner 退出时，DDL 自己的服务端会话已释放。
      expect(
        (await pool.query('SELECT pid FROM pg_stat_activity WHERE pid = $1', [pid])).rows
      ).toEqual([]);
      expect(await findSystemMigrationState('20261110_migrate_sql_fulltext')).toMatchObject({
        status: 'running'
      });
    } finally {
      firstRunner.stop();
      await writer.query('ROLLBACK');
      writer.release();
      await running;
    }
    expect((await readIndex()).rows).toEqual([{ indisvalid: false }]);
    // 推进旧 lease 的到期时间，模拟另一节点接管，无需测试实际等待完整 lease。
    await getSystemMigrationStateCollection().updateOne(
      { _id: '20261110_migrate_sql_fulltext', status: 'running' },
      { $set: { leaseExpireAt: new Date(0) } }
    );
    const nextRunner = createSystemMigrationRunner({ migrations });
    try {
      await nextRunner.tick();
      expect(await findSystemMigrationState('20261110_migrate_sql_fulltext')).toMatchObject({
        status: 'succeeded',
        result: { scanned: 1, validated: 1 }
      });
    } finally {
      nextRunner.stop();
    }
    expect((await readIndex()).rows).toEqual([{ indisvalid: true }]);
    expect(await searchPgFullText(props('数据库'))).toHaveLength(1);
  });

  it('writes, updates and deletes through the real business path with compatibility dual-writes', async () => {
    await initVectorStore();
    // 验证 initVectorStore() 无条件后台自动建好联合 GIN 索引，无需手动跑迁移即可就绪。
    await vi.waitFor(() => assertPgFullTextCapability(), { timeout: 5000, interval: 50 });
    const state = createContext();
    await migrateSqlFullTextMigration(state.context);
    const model = {
      modelId: '68ad85a7463006c963799a05',
      model: 'text-embedding-3-small',
      name: 'text-embedding-3-small',
      provider: 'openai',
      scope: 'system',
      isActive: true,
      type: 'embedding',
      config: { defaultToken: 512, maxToken: 512, weight: 100 }
    } as EmbeddingModelDataType;
    const operation = new DatasetDataOperation(model);
    const created = await operation.create({
      teamId,
      datasetId,
      collectionId,
      tmbId: new Types.ObjectId().toString(),
      q: "业务创建 createproof O'Reilly 🦆",
      a: '',
      embeddingModel: model
    });
    expect(await connectionMongo.connection.collection('dataset_data_texts').countDocuments()).toBe(
      1
    );
    expect((await searchVectorFullTextDocs(props('createproof')))[0]?.dataId).toBe(
      created.insertId
    );
    expect((await new MongoFullTextStore().search(props('createproof')))[0]?.dataId).toBe(
      created.insertId
    );
    const first = await MongoDatasetData.findById(created.insertId).lean();
    await operation.updateByIndexes({
      dataId: created.insertId,
      q: '业务更新 updateproof',
      a: '',
      indexes: [],
      model
    });
    expect((await searchVectorFullTextDocs(props('updateproof')))[0]?.dataId).toBe(
      created.insertId
    );
    expect(await searchVectorFullTextDocs(props('createproof'))).toEqual([]);
    expect(
      (
        await pool.query('SELECT id FROM modeldata WHERE id=ANY($1::bigint[])', [
          first!.indexes.map((i) => i.dataId)
        ])
      ).rows
    ).toEqual([]);
    const current = (await MongoDatasetData.findById(created.insertId).lean())!;
    await operation.delete({ ...current, id: String(current._id) });
    expect(await searchVectorFullTextDocs(props('updateproof'))).toEqual([]);
    expect(await MongoDatasetData.countDocuments()).toBe(0);
    expect(await connectionMongo.connection.collection('dataset_data_texts').countDocuments()).toBe(
      0
    );
    expect((await pool.query('SELECT count(*)::int AS n FROM modeldata')).rows[0].n).toBe(0);
    const calls = mockGetVectors.mock.calls.length;
    await migrateSqlFullTextMigration(state.context);
    expect(mockGetVectors.mock.calls.length).toBe(calls);
  });

  it.skipIf(!process.env.FASTGPT_FULLTEXT_SNAPSHOT_PATH)(
    'migrates a read-only snapshot of local legacy data, preserves vectors and retains legacy Mongo text table',
    async () => {
      const snapshotData = mongo.BSON.EJSON.parse(
        readFileSync(process.env.FASTGPT_FULLTEXT_SNAPSHOT_PATH!, 'utf8')
      );
      await MongoDatasetData.collection.insertMany(snapshotData.documents);
      await connectionMongo.connection
        .collection('dataset_data_texts')
        .insertMany(snapshotData.textDocs);
      for (const row of snapshotData.vectorRows) {
        await pool.query(
          `INSERT INTO modeldata(id,vector,team_id,dataset_id,collection_id,createtime)
        VALUES($1,$2,$3,$4,$5,$6)`,
          [row.id, row.vector, row.team_id, row.dataset_id, row.collection_id, row.createtime]
        );
      }
      // 手工恢复显式 ID 等价于还原备份数据，序列也需跟随快照，避免验收探测取到旧 ID。
      await pool.query(
        "SELECT setval(pg_get_serial_sequence('modeldata', 'id'), coalesce(max(id), 1), max(id) IS NOT NULL) FROM modeldata"
      );
      const original = await snapshot();
      const originalDocs = await MongoDatasetData.find().sort({ _id: 1 }).lean();
      const state = createContext();
      expect(await migrateSqlFullTextMigration(state.context)).toMatchObject({
        scanned: snapshotData.documents.length,
        validated: snapshotData.documents.length
      });
      expect(await snapshot()).toEqual(original);
      expect(await MongoDatasetData.find().sort({ _id: 1 }).lean()).toEqual(originalDocs);
      expect(
        await connectionMongo.connection.collection('dataset_data_texts').countDocuments()
      ).toBe(snapshotData.textDocs.length);
      expect(
        (
          await pool.query(
            'SELECT count(*)::int AS n FROM modeldata WHERE id=ANY($1::bigint[]) AND (fulltext_tsv IS NULL OR fulltext_len IS NULL)',
            [originalDocs.flatMap((doc) => doc.indexes.map((index) => index.dataId))]
          )
        ).rows[0].n
      ).toBe(0);

      const samples = originalDocs
        .filter((d) => d.indexes.some((i) => i.type !== DatasetDataIndexTypeEnum.imageEmbedding))
        .slice(0, 20);
      let pgHit10 = 0;
      for (const doc of samples) {
        const query = doc.indexes.find(
          (i) => i.type !== DatasetDataIndexTypeEnum.imageEmbedding
        )!.text;
        const pgHits = await searchVectorFullTextDocs({
          ...props(query),
          teamId: String(doc.teamId),
          datasetIds: [String(doc.datasetId)]
        });
        pgHit10 += Number(pgHits.some((hit) => hit.dataId === String(doc._id)));
      }
      console.info('Local snapshot migration evidence', {
        documents: originalDocs.length,
        vectors: original.length,
        queries: samples.length,
        pgSelfHit10: pgHit10
      });
    }
  );
});
