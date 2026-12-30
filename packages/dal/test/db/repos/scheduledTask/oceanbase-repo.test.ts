import { afterEach, describe, expect, it } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { coreOceanBaseDdlMigrations } from '@fastgpt/dal/db/oceanbase/migrations/registry';
import {
  normalizeOceanBaseMigrationSql,
  validateOceanBaseDdlMigrations,
  validateOceanBasePhase1BMigrationSlots
} from '@fastgpt/dal/db/oceanbase/migrations/types';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import { createMockOceanBaseKysely } from '@fastgpt/dal/testing';
import { OceanBaseScheduledTaskRepository } from '../../../../db/repos/scheduledTask/oceanbase/repo';
import {
  SCHEDULED_TASK_OCEANBASE_DDL,
  ScheduledTaskTableName
} from '../../../../db/repos/scheduledTask/oceanbase/table';

/** 构造一条 OceanBase 定时任务行（列名与 table.ts 一致）。 */
const buildRow = (overrides: Record<string, unknown> = {}) => ({
  _id: createEntityId(),
  app_id: createEntityId(),
  team_id: createEntityId(),
  client_id: createEntityId(),
  name: '每日巡检',
  enabled: 1,
  rule_json: { type: 'daily', timezone: 'UTC', time: '08:00' },
  version_id: createEntityId(),
  is_published: 0,
  global_variables_json: [],
  preset_text: '',
  files_json: [],
  next_run_at: null,
  created_at: new Date('2026-12-01T08:00:00.000Z'),
  updated_at: new Date('2026-12-01T08:00:00.000Z'),
  ...overrides
});

/** 用内存级 OceanBase Kysely 桩装配仓储，避免依赖真实 OB 实例。 */
const buildRepo = (rows: unknown[] = []) => {
  const mock = createMockOceanBaseKysely(() => ({ rows }));
  const runtime = configureDbRuntime({
    dialect: 'oceanbase',
    mainWriteUrl: 'mysql://root@127.0.0.1:2881/app',
    oceanBaseExecutorResolver: () => mock.db
  });
  return { repo: new OceanBaseScheduledTaskRepository(runtime), mock };
};

describe('OceanBaseScheduledTaskRepository', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('maps TINYINT(1) columns to booleans', async () => {
    const { repo } = buildRepo([
      buildRow({ enabled: 1, is_published: 0 }),
      buildRow({ enabled: 0, is_published: 1 })
    ]);

    const rows = await repo.listByAppId({ appId: createEntityId() });

    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.enabled)).toEqual([true, false]);
    expect(rows.map((row) => row.isPublished)).toEqual([false, true]);
  });

  it('does not coerce illegal TINYINT values into booleans', async () => {
    const { repo } = buildRepo([buildRow({ enabled: 2 }), buildRow({ enabled: 1 })]);

    const rows = await repo.listByAppId({ appId: createEntityId() });

    // 非法取值原样交给读 Schema 校验并隔离该行，不得被 Boolean() 静默当成 true。
    expect(rows).toHaveLength(1);
    expect(rows[0]!.enabled).toBe(true);
  });

  it('never returns a row without a valid version entity id', async () => {
    const { repo } = buildRepo([buildRow({ version_id: null }), buildRow({ version_id: '' })]);

    const rows = await repo.listByAppId({ appId: createEntityId() });

    expect(rows).toHaveLength(0);
  });

  it('rejects a foreign transaction handle even when the id is invalid', async () => {
    const { repo } = buildRepo();
    const { session } = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: {}
    });

    // 事务句柄非法必须 fail-closed，而不是被「ID 非法返回空结果」的短路吞掉。
    await expect(repo.listByAppId({ appId: 'not-an-entity-id', tx: session })).rejects.toThrow(
      DbConfigurationError
    );
    await expect(repo.listByAppId({ appId: 'not-an-entity-id' })).resolves.toEqual([]);
  });

  it('binds free-text columns as utf8 bytes to survive NO_BACKSLASH_ESCAPES sessions', async () => {
    const name = '巡检\\任务';
    const presetText = 'a\\b';
    const { repo, mock } = buildRepo();

    await repo.replaceByVersion({
      appId: createEntityId(),
      teamId: createEntityId(),
      versionId: createEntityId(),
      tasks: [
        {
          id: 'client\\id',
          name,
          enabled: true,
          rule: { type: 'daily', timezone: 'UTC', time: '08:00' },
          globalVariables: [],
          presetText,
          files: []
        }
      ]
    });

    const insert = mock.queries.find((query) => query.sql.startsWith('insert into'));
    expect(insert).toBeDefined();
    const params = insert!.parameters as readonly unknown[];

    // 自由文本必须以 UTF-8 字节参数绑定，不能作为普通字符串参数下发（否则反斜杠会翻倍）。
    expect(params).not.toContain(name);
    expect(params).not.toContain(presetText);
    expect(params.some((param) => Buffer.isBuffer(param) && param.toString('utf8') === name)).toBe(
      true
    );
    expect(
      params.some((param) => Buffer.isBuffer(param) && param.toString('utf8') === presetText)
    ).toBe(true);
  });
});

describe('ScheduledTask OceanBase DDL wiring', () => {
  it('creates the scheduled task table through a main-datasource versioned migration', () => {
    const creating = coreOceanBaseDdlMigrations.filter((migration) =>
      migration.up.some((statement) =>
        statement.includes('CREATE TABLE IF NOT EXISTS `' + ScheduledTaskTableName + '`')
      )
    );

    expect(creating).toHaveLength(1);
    expect(creating[0]!.datasource).toBe('main');
  });

  it('keeps the migration SQL identical to oceanbase/table.ts', () => {
    const migration = coreOceanBaseDdlMigrations.find(
      (item) => item.id === '20261231_0003_app_scheduled_tasks'
    );

    expect(migration).toBeDefined();
    expect(normalizeOceanBaseMigrationSql(migration!.up[0]!)).toBe(
      normalizeOceanBaseMigrationSql(SCHEDULED_TASK_OCEANBASE_DDL)
    );
  });

  it('keeps the migration registry sorted and slot-valid', () => {
    expect(() => validateOceanBaseDdlMigrations(coreOceanBaseDdlMigrations)).not.toThrow();
    expect(() =>
      validateOceanBasePhase1BMigrationSlots({
        scope: 'core',
        migrations: coreOceanBaseDdlMigrations
      })
    ).not.toThrow();
  });
});
