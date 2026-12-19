import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { coreOceanBaseDdlMigrations } from '@fastgpt/dal/db/oceanbase/migrations/registry';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import { createMockOceanBaseKysely } from '@fastgpt/dal/testing';
import { configureDalRuntime } from '../../../common/db/dalRuntime';
import { runCoreOceanBaseDdlMigrations } from '../../../common/db/oceanbaseMigrations';

describe('@fastgpt/service/common/db/oceanbaseMigrations', () => {
  beforeEach(async () => {
    await closeDbRuntime();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDbRuntime();
    configureDalRuntime({ dialect: 'mongo' });
  });

  it('short-circuits without touching DB or Redis when runtime is unconfigured or configured for mongo', async () => {
    const withLease = vi.fn();
    expect(await runCoreOceanBaseDdlMigrations({ leaseCache: { withLease } })).toBeUndefined();

    configureDbRuntime({
      dialect: 'mongo',
      mainWriteUrl: 'mongodb://127.0.0.1:27017/fastgpt'
    });
    expect(await runCoreOceanBaseDdlMigrations({ leaseCache: { withLease } })).toBeUndefined();
    expect(withLease).not.toHaveBeenCalled();
  });

  it('executes core OceanBase DDL migrations under scope "core" when DbRuntime is oceanbase', async () => {
    const executedSql: string[] = [];
    const { db } = createMockOceanBaseKysely((compiled) => {
      executedSql.push(compiled.sql);
      return { rows: [] };
    });

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });

    const acquiredKeys: string[] = [];
    const report = await runCoreOceanBaseDdlMigrations({
      leaseCache: {
        withLease: async ({ key, fn }) => {
          acquiredKeys.push(key);
          return fn({ signal: new AbortController().signal, assertValid: () => undefined });
        }
      }
    });

    const expectedMainMigrationIds = coreOceanBaseDdlMigrations
      .filter((migration) => migration.datasource === 'main')
      .map((migration) => migration.id);
    expect(expectedMainMigrationIds).toContain('20261208_0001_app_registrations');
    expect(expectedMainMigrationIds).toContain('20261215_0500_app_aux_outlinks');
    expect(expectedMainMigrationIds).toContain('20261215_0600_openapi_mcp_chat_pref');

    expect(report).toEqual({
      scope: 'core',
      logMode: 'shared',
      datasources: [
        {
          datasource: 'main',
          applied: expectedMainMigrationIds,
          reapplied: [],
          skippedApplied: [],
          skippedUnknownFutureIds: []
        }
      ]
    });
    expect(acquiredKeys).toEqual(['ob-ddl-migration:core:main']);
    expect(executedSql.some((s) => s.includes('`_fg_migrations`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`app_registrations`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`app_records`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`app_log_keys`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`app_template_types`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`app_templates`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`app_template_tags`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`chat_input_guides`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`outlinks`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`openapi_tags`'))).toBe(true);
  });
});
