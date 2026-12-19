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

    const expectedMainIds = coreOceanBaseDdlMigrations
      .filter((migration) => migration.datasource === 'main')
      .map((migration) => migration.id);
    expect(expectedMainIds).toContain('20261208_0001_app_registrations');
    expect(expectedMainIds).toContain('20261215_0200_s3_moderation');
    expect(expectedMainIds).toContain('20261215_0600_openapi_mcp_chat_pref');
    expect(expectedMainIds).toContain('20261215_0800_dataset_tags_synonyms');
    expect(expectedMainIds).toContain('20261215_1200_usage_coupon_sub');
    expect(report).toEqual({
      scope: 'core',
      logMode: 'shared',
      datasources: [
        {
          datasource: 'main',
          applied: expectedMainIds,
          reapplied: [],
          skippedApplied: [],
          skippedUnknownFutureIds: []
        }
      ]
    });
    expect(acquiredKeys).toEqual(['ob-ddl-migration:core:main']);
    expect(executedSql.some((s) => s.includes('`_fg_migrations`'))).toBe(true);
    for (const tableName of [
      'app_registrations',
      's3_download_aliases',
      's3_upload_sessions',
      's3_ttls',
      'system_moderation_records',
      'openapi_tags',
      'dataset_collection_tags_v2',
      'dataset_collection_tag_v2_options',
      'dataset_synonyms',
      'dataset_synonym_mappings',
      'usage_items',
      'usages',
      'usage_tasks',
      'team_discount_coupons',
      'team_sub_coupons',
      'team_subscriptions'
    ]) {
      expect(executedSql.some((s) => s.includes(`\`${tableName}\``))).toBe(true);
    }
  });
});
