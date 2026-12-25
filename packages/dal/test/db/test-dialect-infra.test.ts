import { randomUUID } from 'node:crypto';
import { type Kysely, sql } from 'kysely';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { escapeOceanBaseLikePattern } from '@fastgpt/dal/db/oceanbase/base';
import { closeDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { runInTransaction, unwrapNativeDbSession } from '@fastgpt/dal/db/transaction';
import {
  buildWorkerIsolatedDatabaseName,
  createOceanBaseTestSuite,
  getActiveTestDbDialect,
  insertActiveTestRawRow,
  provisionOceanBaseTestRun,
  resolveTestDbDialectConfig
} from '@fastgpt/dal/testing';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { extractOceanBaseCreateTableNames } from '@fastgpt/dal/testing/schemaGuard';
import { parseOceanBaseCreateTableNames } from '../../testing/oceanbaseSql';

type StubMysqlPoolFactory = (config: { uri?: string }) => {
  promise: () => {
    query: (sqlText: string, params?: unknown[]) => Promise<[unknown]>;
    end: () => Promise<void>;
  };
};

const mysql2StubState = vi.hoisted(() => ({
  factory: undefined as StubMysqlPoolFactory | undefined
}));

vi.mock('mysql2', async (importOriginal) => {
  const actual = await importOriginal<typeof import('mysql2')>();
  return {
    ...actual,
    createPool: (...args: Parameters<typeof actual.createPool>) => {
      if (mysql2StubState.factory !== undefined) {
        const config = args[0];
        const uri =
          typeof config === 'string'
            ? config
            : typeof config === 'object' &&
                config !== null &&
                'uri' in config &&
                typeof config.uri === 'string'
              ? config.uri
              : undefined;
        return mysql2StubState.factory({ uri });
      }
      return actual.createPool(...args);
    }
  };
});

const LIVE_OB_URI = process.env.FASTGPT_TEST_OCEANBASE_URI?.trim() ?? '';

const TABLE_A = '_fg_test_dialect_a';
const TABLE_B = '_fg_test_dialect_b';
const TABLE_C = '_fg_test_dialect_c';
const TABLE_D = '_fg_test_dialect_d';
const TABLE_DDL_A = `CREATE TABLE IF NOT EXISTS \`${TABLE_A}\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`name\` VARCHAR(128) NOT NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_td_a_name\` (\`name\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
const TABLE_DDL_B = `CREATE TABLE IF NOT EXISTS \`${TABLE_B}\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`tag\` VARCHAR(128) NOT NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_td_b_tag\` (\`tag\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
const TABLE_DDL_C = `CREATE TABLE IF NOT EXISTS \`${TABLE_C}\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`label\` VARCHAR(128) NOT NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_td_c_label\` (\`label\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
const TABLE_DDL_D = `CREATE TABLE IF NOT EXISTS \`${TABLE_D}\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`code\` VARCHAR(128) NOT NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_td_d_code\` (\`code\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;

describe('resolveTestDbDialectConfig', () => {
  it('defaults to mongo when FASTGPT_TEST_DB_DIALECT is unset or blank', () => {
    expect(resolveTestDbDialectConfig({})).toEqual({
      dialect: 'mongo',
      oceanBaseUri: undefined,
      oceanBaseLogUri: undefined,
      requireOceanBase: false,
      eagerOceanBaseDdls: false
    });
    expect(resolveTestDbDialectConfig({ FASTGPT_TEST_DB_DIALECT: '   ' }).dialect).toBe('mongo');
  });

  it('accepts explicit mongo and oceanbase values with whitespace trimming', () => {
    expect(
      resolveTestDbDialectConfig({
        FASTGPT_TEST_DB_DIALECT: ' mongo ',
        FASTGPT_TEST_OCEANBASE_URI: '  mysql://root@127.0.0.1:2881/test  '
      })
    ).toEqual({
      dialect: 'mongo',
      oceanBaseUri: 'mysql://root@127.0.0.1:2881/test',
      oceanBaseLogUri: undefined,
      requireOceanBase: false,
      eagerOceanBaseDdls: false
    });

    expect(
      resolveTestDbDialectConfig({
        FASTGPT_TEST_DB_DIALECT: ' oceanbase ',
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/main',
        FASTGPT_TEST_OCEANBASE_LOG_URI: 'mysql://root@127.0.0.1:2881/log',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1',
        FASTGPT_TEST_OCEANBASE_EAGER_DDL: '1'
      })
    ).toEqual({
      dialect: 'oceanbase',
      oceanBaseUri: 'mysql://root@127.0.0.1:2881/main',
      oceanBaseLogUri: 'mysql://root@127.0.0.1:2881/log',
      requireOceanBase: true,
      eagerOceanBaseDdls: true
    });
  });

  it.each(['MONGO', 'OceanBase', 'mysql', 'postgres', 'sqlite'])(
    'rejects invalid FASTGPT_TEST_DB_DIALECT value "%s" with DbConfigurationError',
    (invalidDialect) => {
      let caught: unknown;
      try {
        resolveTestDbDialectConfig({ FASTGPT_TEST_DB_DIALECT: invalidDialect });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(DbConfigurationError);
      expect((caught as Error).message).toContain(
        `Invalid FASTGPT_TEST_DB_DIALECT "${invalidDialect}"`
      );
      expect((caught as Error).message).toContain('Expected "mongo" or "oceanbase"');
    }
  );

  it('fails closed when FASTGPT_TEST_DB_DIALECT=oceanbase lacks FASTGPT_TEST_OCEANBASE_URI', () => {
    let caught: unknown;
    try {
      resolveTestDbDialectConfig({
        FASTGPT_TEST_DB_DIALECT: 'oceanbase',
        FASTGPT_TEST_OCEANBASE_URI: '   '
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DbConfigurationError);
    expect((caught as Error).message).toContain(
      'FASTGPT_TEST_DB_DIALECT=oceanbase requires a non-empty FASTGPT_TEST_OCEANBASE_URI'
    );
  });

  it('fails closed when FASTGPT_TEST_REQUIRED_OCEANBASE=1 lacks FASTGPT_TEST_OCEANBASE_URI even in default mongo mode', () => {
    let caught: unknown;
    try {
      resolveTestDbDialectConfig({
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1',
        FASTGPT_TEST_OCEANBASE_URI: ''
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DbConfigurationError);
    expect((caught as Error).message).toContain(
      'FASTGPT_TEST_REQUIRED_OCEANBASE=1 requires a non-empty FASTGPT_TEST_OCEANBASE_URI'
    );
  });
});

describe('provisionOceanBaseTestRun fail-closed guards', () => {
  it('rejects empty URI with DbConfigurationError', async () => {
    await expect(provisionOceanBaseTestRun({ uri: '   ' })).rejects.toThrow(
      /OceanBase test uri must be a non-empty string/
    );
  });

  it('rejects unreachable server without leaking credentials in the error message', async () => {
    const secret = `s3cr3t_${randomUUID().slice(0, 8)}`;
    let caught: unknown;
    try {
      await provisionOceanBaseTestRun({
        uri: `mysql://testuser:${secret}@127.0.0.1:1/test?connectTimeout=500`
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DbConfigurationError);
    expect((caught as Error).message).toContain('FASTGPT_TEST_OCEANBASE_URI');
    expect((caught as Error).message).not.toContain(secret);
  });
});

describe('provisionOceanBaseTestRun teardown fault injection', () => {
  afterEach(() => {
    mysql2StubState.factory = undefined;
  });

  it('continues dropping remaining target databases, reports failures, closes pool, and allows retry after a DROP failure', async () => {
    const droppedSqls: string[] = [];
    let endedCount = 0;
    let shouldFailFirstDrop = true;
    const dropFailure = new Error('drop-db-a-failed');

    mysql2StubState.factory = () => ({
      promise: () => ({
        query: async (sqlText: string, params?: unknown[]) => {
          if (sqlText === 'SELECT 1') {
            return [[{ 1: 1 }]];
          }
          if (sqlText.includes('information_schema.SCHEMATA')) {
            const prefix = typeof params?.[0] === 'string' ? params[0] : '';
            return [
              [
                { schema_name: `${prefix}_a` },
                { schema_name: `${prefix}_b` },
                { schema_name: `${prefix}keep` }
              ]
            ];
          }
          if (sqlText.startsWith('DROP DATABASE IF EXISTS')) {
            droppedSqls.push(sqlText);
            if (shouldFailFirstDrop && sqlText.includes('_a`')) {
              throw dropFailure;
            }
            return [{}];
          }
          throw new Error(`Unexpected SQL: ${sqlText}`);
        },
        end: async () => {
          endedCount += 1;
        }
      })
    });

    const provisioned = await provisionOceanBaseTestRun({
      uri: 'mysql://root@127.0.0.1:2881/main'
    });
    const prefix = provisioned.dbPrefix;
    const endedAfterProbe = endedCount;

    let caught: unknown;
    try {
      await provisioned.teardown();
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(AggregateError);
    if (caught instanceof AggregateError) {
      expect(caught.message).toContain(`main.${prefix}_a`);
      expect(caught.errors).toEqual([dropFailure]);
    }
    expect(droppedSqls).toEqual([
      `DROP DATABASE IF EXISTS \`${prefix}_a\``,
      `DROP DATABASE IF EXISTS \`${prefix}_b\``
    ]);
    expect(endedCount).toBe(endedAfterProbe + 1);

    // 失败后不固化 rejected Promise：故障解除后再次调用可重新执行补清，成功后幂等复用。
    shouldFailFirstDrop = false;
    droppedSqls.length = 0;
    await provisioned.teardown();
    expect(droppedSqls).toEqual([
      `DROP DATABASE IF EXISTS \`${prefix}_a\``,
      `DROP DATABASE IF EXISTS \`${prefix}_b\``
    ]);
    const endedAfterRetry = endedCount;
    await provisioned.teardown();
    expect(endedCount).toBe(endedAfterRetry);
  });

  it('still cleans up the distinct log pool when main pool enumeration fails, and aggregates failures when both pools fail', async () => {
    const mainUri = 'mysql://root@127.0.0.1:2881/main';
    const logUri = 'mysql://root@127.0.0.1:2882/log';
    const mainEnumError = new Error('main-enum-failed');
    const logDropError = new Error('log-drop-failed');
    const events: string[] = [];
    let failLogDrop = false;

    mysql2StubState.factory = ({ uri }) => {
      const label = uri === logUri ? 'log' : 'main';
      return {
        promise: () => ({
          query: async (sqlText: string, params?: unknown[]) => {
            if (sqlText === 'SELECT 1') {
              return [[{ 1: 1 }]];
            }
            if (sqlText.includes('information_schema.SCHEMATA')) {
              events.push(`${label}:list`);
              if (label === 'main') {
                throw mainEnumError;
              }
              const prefix = typeof params?.[0] === 'string' ? params[0] : '';
              return [[{ schema_name: `${prefix}_log_1` }]];
            }
            if (sqlText.startsWith('DROP DATABASE IF EXISTS')) {
              events.push(`${label}:drop:${sqlText}`);
              if (label === 'log' && failLogDrop) {
                throw logDropError;
              }
              return [{}];
            }
            throw new Error(`Unexpected SQL: ${sqlText}`);
          },
          end: async () => {
            events.push(`${label}:end`);
          }
        })
      };
    };

    const provisioned = await provisionOceanBaseTestRun({ uri: mainUri, logUri });
    const prefix = provisioned.dbPrefix;
    events.length = 0;

    let firstCaught: unknown;
    try {
      await provisioned.teardown();
    } catch (error) {
      firstCaught = error;
    }

    expect(firstCaught).toBe(mainEnumError);
    expect(events).toEqual([
      'main:list',
      'main:end',
      'log:list',
      `log:drop:DROP DATABASE IF EXISTS \`${prefix}_log_1\``,
      'log:end'
    ]);

    events.length = 0;
    failLogDrop = true;
    let secondCaught: unknown;
    try {
      await provisioned.teardown();
    } catch (error) {
      secondCaught = error;
    }

    expect(secondCaught).toBeInstanceOf(AggregateError);
    if (secondCaught instanceof AggregateError) {
      expect(secondCaught.message).toContain('pools: main, log');
      expect(secondCaught.errors).toHaveLength(2);
      expect(secondCaught.errors[0]).toBe(mainEnumError);
      expect(secondCaught.errors[1]).toBeInstanceOf(AggregateError);
      if (secondCaught.errors[1] instanceof AggregateError) {
        expect(secondCaught.errors[1].errors).toEqual([logDropError]);
      }
    }
    expect(events).toEqual([
      'main:list',
      'main:end',
      'log:list',
      `log:drop:DROP DATABASE IF EXISTS \`${prefix}_log_1\``,
      'log:end'
    ]);
  });
});

describe('shared OceanBase DDL table-name parser', () => {
  it('keeps schemaGuard and test-suite parser aligned on IF NOT EXISTS, comments, quotes, and backticks', () => {
    const sampleSql = `
      -- CREATE TABLE IF NOT EXISTS ignored_line_comment (id INT);
      /* CREATE TABLE IF NOT EXISTS ignored_block_comment (id INT); */
      CREATE TABLE ignored_missing_if_not_exists (id INT);
      CREATE TABLE IF NOT EXISTS \`demo_db\`.\`real_table\` (
        \`col\` VARCHAR(64) DEFAULT 'CREATE TABLE IF NOT EXISTS ignored_single_quote' COMMENT "CREATE TABLE IF NOT EXISTS ignored_double_quote"
      );
      CREATE TABLE IF NOT EXISTS \`tbl--with-dashes\` (id INT);
    `;
    expect(parseOceanBaseCreateTableNames(sampleSql)).toEqual(['real_table', 'tbl--with-dashes']);
    expect(extractOceanBaseCreateTableNames(sampleSql)).toEqual(['real_table', 'tbl--with-dashes']);
  });
});

describe('OceanBase test suite lifecycle (live OB)', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it.skipIf(LIVE_OB_URI.length === 0)(
    'isolates prefix teardown, lazily creates only touched tables, preserves rollback inside tx, tracks dirty tables on executeQuery & stream, and stays pure OB fail-closed',
    async () => {
      const { createPool } = await import('mysql2');
      const siblingDbName = buildWorkerIsolatedDatabaseName('fg_t_ob_keep');
      const adminPool = createPool({ uri: LIVE_OB_URI, connectionLimit: 1 }).promise();
      let provisioned: Awaited<ReturnType<typeof provisionOceanBaseTestRun>> | undefined;
      let suite: Awaited<ReturnType<typeof createOceanBaseTestSuite>> | undefined;

      try {
        await adminPool.query(
          `CREATE DATABASE IF NOT EXISTS \`${siblingDbName}\` DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`
        );

        provisioned = await provisionOceanBaseTestRun({ uri: LIVE_OB_URI });
        suite = await createOceanBaseTestSuite({
          uri: LIVE_OB_URI,
          dbPrefix: provisioned.dbPrefix,
          ddls: [TABLE_DDL_A, TABLE_DDL_B, TABLE_DDL_C, TABLE_DDL_D]
        });

        // 1. 纯 OceanBase 运行态绝不挂载 fallbackMongo。
        expect(getActiveTestDbDialect()).toBe('oceanbase');
        expect(() => getDbRuntime('mongo')).toThrow(/No "mongo" DbRuntime is configured/);

        // 2. 启动期零 eager DDL；首次读写仅按需创建目标表，未触碰的表不会建表。
        expect(suite.getCreatedTables()).toEqual([]);

        const db = getDbRuntime('oceanbase').getOceanBaseExecutorResolver()({
          datasource: 'main'
        }) as Kysely<any>;
        const readEmpty = await db.selectFrom(TABLE_A).selectAll().execute();
        expect(readEmpty).toEqual([]);
        expect(suite.getCreatedTables()).toEqual([TABLE_A]);
        expect(suite.getDirtyTables()).toEqual([]);

        // 2b. stream() 首次访问未建表时同样走惰性建表且不误标脏表。
        const emptyStreamRows: unknown[] = [];
        for await (const row of db.selectFrom(TABLE_C).selectAll().stream()) {
          emptyStreamRows.push(row);
        }
        expect(emptyStreamRows).toEqual([]);
        expect(suite.getCreatedTables().sort()).toEqual([TABLE_A, TABLE_C]);
        expect(suite.getDirtyTables()).toEqual([]);

        // 3. 事务内首次访问尚未创建的 TABLE_B 时，惰性建表走独立非事务连接，回滚不会隐式提交。
        const rollbackId = createEntityId();
        await expect(
          runInTransaction(async (tx) => {
            expect(tx.dialect).toBe('oceanbase');
            const txDb = unwrapNativeDbSession<Kysely<any>>(tx, {
              dialect: 'oceanbase',
              datasource: 'main'
            });
            expect(txDb).toBeDefined();
            const wrappedTxDb = getDbRuntime('oceanbase').getOceanBaseExecutorResolver()({
              datasource: 'main',
              nativeTx: txDb
            }) as Kysely<any>;
            await wrappedTxDb
              .insertInto(TABLE_B)
              .values({ _id: rollbackId, tag: 'rolled-back' })
              .execute();
            throw new Error('force-rollback');
          })
        ).rejects.toThrow('force-rollback');

        expect(suite.getCreatedTables().sort()).toEqual([TABLE_A, TABLE_B, TABLE_C]);
        const afterRollback = await db.selectFrom(TABLE_B).selectAll().execute();
        expect(afterRollback).toEqual([]);

        // 4. insertActiveTestRawRow 自动触发脏表追踪，clearDirtyTables 仅清空脏表。
        const seededId = createEntityId();
        await insertActiveTestRawRow({
          mongo: { collection: TABLE_A, doc: { _id: seededId, name: 'mongo-unused' } },
          oceanbase: { table: TABLE_A, row: { _id: seededId, name: 'ob-seeded' } }
        });
        expect(suite.getDirtyTables()).toContain(TABLE_A);

        const streamedRows: unknown[] = [];
        for await (const row of db.selectFrom(TABLE_A).selectAll().stream()) {
          streamedRows.push(row);
        }
        expect(streamedRows).toEqual([{ _id: seededId, name: 'ob-seeded' }]);

        await suite.clearDirtyTables();
        expect(suite.getDirtyTables()).toEqual([]);
        expect(await db.selectFrom(TABLE_A).selectAll().execute()).toEqual([]);

        // 5. 对尚未访问的 TABLE_D 并发 ensureTables 与 raw sql 写入均幂等且可清理。
        expect(suite.getCreatedTables()).not.toContain(TABLE_D);
        await Promise.all([suite.ensureTables([TABLE_D]), suite.ensureTables([TABLE_D])]);
        expect(suite.getCreatedTables()).toContain(TABLE_D);
        await sql`INSERT INTO ${sql.table(TABLE_A)} (_id, name) VALUES (${createEntityId()}, 'raw-sql')`.execute(
          db
        );
        expect(suite.getDirtyTables()).toContain(TABLE_A);
        await suite.clearDirtyTables();
        expect(await db.selectFrom(TABLE_A).selectAll().execute()).toEqual([]);

        await suite.close();
        suite = undefined;

        // 6. teardown 仅删除本轮前缀匹配的库，保留无关兄弟库。
        await provisioned.teardown();
        const [remaining] = await adminPool.query(
          "SELECT SCHEMA_NAME AS schema_name FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ? OR SCHEMA_NAME LIKE ? ESCAPE '!'",
          [siblingDbName, `${escapeOceanBaseLikePattern(`${provisioned.dbPrefix}_`)}%`]
        );
        const remainingNames = (Array.isArray(remaining) ? remaining : []).map((row) =>
          String((row as { schema_name?: unknown }).schema_name ?? '')
        );
        expect(remainingNames).toEqual([siblingDbName]);
        provisioned = undefined;
      } finally {
        await suite?.close().catch(() => undefined);
        await provisioned?.teardown().catch(() => undefined);
        await adminPool
          .query(`DROP DATABASE IF EXISTS \`${siblingDbName}\``)
          .catch(() => undefined);
        await adminPool.end().catch(() => undefined);
      }
    },
    120_000
  );
});
