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

    const expectedAppliedIds = coreOceanBaseDdlMigrations.map((migration) => migration.id);
    expect(expectedAppliedIds).toEqual(
      expect.arrayContaining([
        '20261208_0001_app_registrations',
        '20261215_0100_infra_locks',
        '20261215_0200_s3_moderation',
        '20261215_0300_plugin_config',
        '20261215_0400_migration_ai_models',
        '20261215_0500_app_aux_outlinks',
        '20261215_0600_openapi_mcp_chat_pref',
        '20261215_0701_tracks_main',
        '20261215_0702_telemetry_log',
        '20261215_0800_dataset_tags_synonyms',
        '20261215_1100_eval_sandbox',
        '20261215_1200_usage_coupon_sub',
        '20261215_1300_cancel_group_org',
        '20261215_1400_resource_permissions',
        '20261215_1500_identity_team_core',
        '20261215_1600_chat_checkpoints',
        '20261215_1700_app_core',
        '20261215_1800_agent_skills',
        '20261215_1900_dataset_collections',
        '20261215_2000_dataset_datas_qa'
      ])
    );
    expect(report).toEqual({
      scope: 'core',
      logMode: 'shared',
      datasources: [
        {
          datasource: 'main',
          applied: expectedAppliedIds,
          reapplied: [],
          skippedApplied: [],
          skippedUnknownFutureIds: []
        }
      ]
    });
    expect(acquiredKeys).toEqual(['ob-ddl-migration:core:main']);
    expect(executedSql.some((s) => s.includes('`_fg_migrations`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`app_registrations`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`buffer_tts`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`system_timer_locks`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`system_count_limits`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`tmp_datas`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`images`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`s3_download_aliases`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`s3_upload_sessions`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`s3_ttls`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`system_moderation_records`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`plugin_tool_secrets`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`system_instance_configs`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`system_moderation_plugins`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`system_plugin_tools`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`system_plugin_tool_tags`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`team_installed_plugins`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`app_records`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`app_log_keys`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`app_template_types`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`app_templates`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`app_template_tags`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`chat_input_guides`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`outlinks`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`openapi_tags`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`tracks`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`app_chat_logs`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`dataset_collection_tags_v2`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`dataset_collection_tag_v2_options`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`dataset_synonyms`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`dataset_synonym_mappings`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`eval_items`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`evals`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`agent_sandbox_instances_v3`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`account_cancellation`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`team_member_groups`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`team_group_members`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`team_orgs`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`team_org_members`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`resource_permissions`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`users`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`teams`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`team_members`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`user_external_accounts`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`chats`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`chat_checkpoints`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`chatitems`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`chat_item_responses`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`chat_subagent_items`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`app_versions`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`app_version_resources`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`apps`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`app_ancestors`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`app_model_issues`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`agent_skills_versions`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`agent_skills`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`agent_skill_categories`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`system_migration_states`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`system_migration_failed_records`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`model_status_probe_records`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`ai_default_models`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`ai_default_model_pending_scans`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`ai_models`'))).toBe(true);
    for (const tableName of [
      'team_discount_coupons',
      'team_sub_coupons',
      'team_subscriptions',
      'usages',
      'usage_items',
      'usage_tasks'
    ]) {
      expect(executedSql.some((s) => s.includes(`\`${tableName}\``))).toBe(true);
    }
    expect(executedSql.some((s) => s.includes('`datasets`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`dataset_ancestors`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`dataset_collections`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`dataset_collection_tag_values`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`dataset_datas`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`dataset_data_indexes`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`dataset_qa_trainings`'))).toBe(true);
    expect(executedSql.some((s) => s.includes('`vector_tasks`'))).toBe(true);
  });
});
