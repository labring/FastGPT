import { describe, expect, it } from 'vitest';
import type { SystemMigration } from '@/migration/registry';
import { systemMigrations, validateSystemMigrationRegistry } from '@/migration/registry';
import { createSystemMigrationPlan } from '@/migration/plan';

const createMigration = (id: string): SystemMigration => ({
  id,
  version: '4.18.0',
  nameKey: `system_migration:migrations.${id}.name`,
  descriptionKey: `system_migration:migrations.${id}.description`,
  resultKey: `system_migration:migrations.${id}.result`,
  progressSteps: [],
  run: async () => undefined
});

describe('validateSystemMigrationRegistry', () => {
  it('places system configuration migration first and follows with model pricing and remaining background tasks', () => {
    expect(systemMigrations.map(({ id }) => id)).toEqual([
      '20261116_migrate_system_configs',
      '20261120_migrate_model_pricing',
      '20261022_initialize_dataset_vector_indexes',
      '20261104_backfill_chat_publish_source',
      '20261104_backfill_openapi_key_type',
      '20261123_cleanup_mongo_indexes',
      '20261117_migrate_sandbox_to_opensandbox',
      '20261117_cleanup_legacy_sandbox_resources',
      '20261125_backfill_model_reasoning_effort_list',
      '20261120_clean_api_dataset_system_root',
      '20261127_cleanup_agent_engine_config',
      '20261127_backfill_name_sort_key',
      '20261125_migrate_dataset_document_training',
      '20261110_migrate_sql_fulltext',
      '20261208_align_outlink_app_ownership',
      '20261208_reconcile_outlink_chat_ownership'
    ]);
    const tasks: readonly SystemMigration[] = systemMigrations;
    expect(tasks.filter((task) => task.blockStartup).map(({ id }) => id)).toEqual([
      '20261116_migrate_system_configs',
      '20261208_align_outlink_app_ownership'
    ]);
    expect(tasks.filter((task) => task.delay || task.resumable)).toEqual([]);
    expect(tasks.filter((task) => task.manual).map(({ id }) => id)).toEqual([
      '20261117_migrate_sandbox_to_opensandbox',
      '20261117_cleanup_legacy_sandbox_resources',
      '20261125_backfill_model_reasoning_effort_list',
      '20261120_clean_api_dataset_system_root',
      '20261125_migrate_dataset_document_training',
      '20261110_migrate_sql_fulltext',
      '20261208_reconcile_outlink_chat_ownership'
    ]);

    const configMigration = tasks.find(({ id }) => id === '20261116_migrate_system_configs');
    expect(configMigration).toMatchObject({
      version: '4.18.0',
      blockStartup: true,
      progressSteps: [
        { key: 'inspect' },
        { key: 'migrate' },
        { key: 'cleanup' },
        { key: 'backfill' },
        { key: 'validate' }
      ]
    });
    expect(configMigration).not.toHaveProperty('dependsOn');
    expect(configMigration).not.toHaveProperty('independent');
    expect(configMigration).not.toHaveProperty('resumable', true);
    expect(configMigration?.requiresLegacyMongo).toBeUndefined();
    const legacyMongoMigrationIds = [
      '20261120_migrate_model_pricing',
      '20261022_initialize_dataset_vector_indexes',
      '20261104_backfill_chat_publish_source',
      '20261104_backfill_openapi_key_type',
      '20261123_cleanup_mongo_indexes',
      '20261117_migrate_sandbox_to_opensandbox',
      '20261117_cleanup_legacy_sandbox_resources',
      '20261125_backfill_model_reasoning_effort_list',
      '20261120_clean_api_dataset_system_root',
      '20261127_cleanup_agent_engine_config',
      '20261127_backfill_name_sort_key',
      '20261125_migrate_dataset_document_training',
      '20261110_migrate_sql_fulltext',
      '20261208_align_outlink_app_ownership',
      '20261208_reconcile_outlink_chat_ownership'
    ];
    expect(
      legacyMongoMigrationIds.every(
        (id) => tasks.find((task) => task.id === id)?.requiresLegacyMongo === true
      )
    ).toBe(true);
    const plan = createSystemMigrationPlan(tasks);
    expect(plan.startupMigrations.map(({ id }) => id)).toEqual([
      '20261116_migrate_system_configs',
      '20261208_align_outlink_app_ownership'
    ]);
    expect(plan.backgroundMigrations.map(({ id }) => id)).toEqual([
      '20261120_migrate_model_pricing',
      '20261022_initialize_dataset_vector_indexes',
      '20261104_backfill_chat_publish_source',
      '20261104_backfill_openapi_key_type',
      '20261123_cleanup_mongo_indexes',
      '20261117_migrate_sandbox_to_opensandbox',
      '20261117_cleanup_legacy_sandbox_resources',
      '20261125_backfill_model_reasoning_effort_list',
      '20261120_clean_api_dataset_system_root',
      '20261127_cleanup_agent_engine_config',
      '20261127_backfill_name_sort_key',
      '20261125_migrate_dataset_document_training',
      '20261110_migrate_sql_fulltext',
      '20261208_reconcile_outlink_chat_ownership'
    ]);
    expect(() => validateSystemMigrationRegistry(systemMigrations)).not.toThrow();
  });

  it('keeps dataset index initialization as a non-blocking automatic task', () => {
    const task = systemMigrations.find(
      ({ id }) => id === '20261022_initialize_dataset_vector_indexes'
    );
    expect(task).toMatchObject({
      id: '20261022_initialize_dataset_vector_indexes',
      version: '4.18.0',
      blockStartup: false,
      progressSteps: [{ key: 'legacyIndex' }, { key: 'datasets' }]
    });
    expect(task).not.toHaveProperty('manual');
    expect(task).not.toHaveProperty('independent');
    expect(task).not.toHaveProperty('dependsOn');
    expect(task).not.toHaveProperty('onFailure');
  });

  it('保留聊天来源回填为无依赖的独立自动任务', () => {
    const task = systemMigrations.find(({ id }) => id === '20261104_backfill_chat_publish_source');
    expect(task).toMatchObject({
      id: '20261104_backfill_chat_publish_source',
      version: '4.18.0',
      independent: true,
      progressSteps: [{ key: 'chats' }, { key: 'chatLogs' }, { key: 'validation' }]
    });
    expect(task).not.toHaveProperty('blockStartup', true);
    expect(task).not.toHaveProperty('dependsOn');
    expect(task).not.toHaveProperty('manual');
    expect(task).not.toHaveProperty('delay');
  });

  it('在4.18.0登记独立自动 Key 类型回填，保持启动非阻塞且无依赖', () => {
    const task = systemMigrations.find(({ id }) => id === '20261104_backfill_openapi_key_type');
    expect(task).toMatchObject({
      id: '20261104_backfill_openapi_key_type',
      version: '4.18.0',
      independent: true,
      progressSteps: [{ key: 'keys' }, { key: 'validation' }]
    });
    expect(task).not.toHaveProperty('blockStartup', true);
    expect(task).not.toHaveProperty('dependsOn');
    expect(task).not.toHaveProperty('manual');
    expect(task).not.toHaveProperty('delay');
  });

  it('registers unified model pricing migration as independent multi-step background work', () => {
    const task = systemMigrations.find(({ id }) => id === '20261120_migrate_model_pricing');
    expect(task).toMatchObject({
      id: '20261120_migrate_model_pricing',
      version: '4.18.0',
      independent: true,
      progressSteps: [{ key: 'stt' }, { key: 'tts' }, { key: 'llmTiers' }, { key: 'validation' }]
    });
    expect(task).not.toHaveProperty('blockStartup', true);
  });

  it('registers v4.18.0 deprecated MongoDB index cleanup as an independent background task', () => {
    const task = systemMigrations.find(({ id }) => id === '20261123_cleanup_mongo_indexes');
    expect(task).toMatchObject({
      id: '20261123_cleanup_mongo_indexes',
      version: '4.18.0',
      independent: true,
      progressSteps: [{ key: 'cleanup' }, { key: 'validation' }]
    });
    expect(task).not.toHaveProperty('blockStartup', true);
    expect(task).not.toHaveProperty('dependsOn');
    expect(task).not.toHaveProperty('manual');
    expect(task).not.toHaveProperty('delay');
  });

  it('registers OpenSandbox migration and dependent legacy cleanup as manual 4.18.0 tasks', () => {
    const migrateTask = systemMigrations.find(
      ({ id }) => id === '20261117_migrate_sandbox_to_opensandbox'
    );
    const cleanupTask = systemMigrations.find(
      ({ id }) => id === '20261117_cleanup_legacy_sandbox_resources'
    );

    expect(migrateTask).toMatchObject({
      id: '20261117_migrate_sandbox_to_opensandbox',
      version: '4.18.0',
      manual: true,
      blockStartup: false
    });
    expect(migrateTask).not.toHaveProperty('dependsOn');

    expect(cleanupTask).toMatchObject({
      id: '20261117_cleanup_legacy_sandbox_resources',
      version: '4.18.0',
      manual: true,
      blockStartup: false,
      dependsOn: ['20261117_migrate_sandbox_to_opensandbox']
    });
    expect(
      systemMigrations.find(({ id }) => id === '20261120_clean_api_dataset_system_root')
    ).toMatchObject({
      id: '20261120_clean_api_dataset_system_root',
      version: '4.18.0',
      manual: true
    });
  });

  it('registers model reasoningEffortList backfill as a manual background task', () => {
    const task = systemMigrations.find(
      ({ id }) => id === '20261125_backfill_model_reasoning_effort_list'
    );
    expect(task).toMatchObject({
      id: '20261125_backfill_model_reasoning_effort_list',
      version: '4.18.0',
      manual: true,
      blockStartup: false,
      progressSteps: [{ key: 'loadPresets' }, { key: 'backfill' }, { key: 'validation' }]
    });
    expect(task).not.toHaveProperty('independent');
    expect(task).not.toHaveProperty('delay');
    expect(task).not.toHaveProperty('resumable');
    expect(task).not.toHaveProperty('dependsOn');
  });

  it('registers legacy feature.agentEngine cleanup as an independent background task', () => {
    const task = systemMigrations.find(({ id }) => id === '20261127_cleanup_agent_engine_config');
    expect(task).toMatchObject({
      id: '20261127_cleanup_agent_engine_config',
      version: '4.18.0',
      independent: true,
      progressSteps: [{ key: 'cleanup' }, { key: 'validation' }]
    });
    expect(task).not.toHaveProperty('blockStartup');
    expect(task).not.toHaveProperty('manual');
    expect(task).not.toHaveProperty('delay');
    expect(task).not.toHaveProperty('resumable');
    expect(task).not.toHaveProperty('dependsOn');
  });

  it('registers v4.18.0 name sort key backfill as an independent multi-step task', () => {
    const task = systemMigrations.find(({ id }) => id === '20261127_backfill_name_sort_key');
    expect(task).toMatchObject({
      id: '20261127_backfill_name_sort_key',
      version: '4.18.0',
      independent: true,
      progressSteps: [{ key: 'members' }, { key: 'collections' }, { key: 'validation' }]
    });
    expect(task).not.toHaveProperty('blockStartup', true);
    expect(task).not.toHaveProperty('dependsOn');
    expect(task).not.toHaveProperty('manual');
    expect(task).not.toHaveProperty('delay');
  });

  it('registers document training migration with verification before publication', () => {
    const task = systemMigrations.find(
      ({ id }) => id === '20261125_migrate_dataset_document_training'
    );
    expect(task).toMatchObject({
      id: '20261125_migrate_dataset_document_training',
      version: '4.18.0',
      manual: true,
      progressSteps: [
        { key: 'preflight' },
        { key: 'legacyTasks' },
        { key: 'remainingData' },
        { key: 'verifyPrepared' },
        { key: 'validation' }
      ]
    });
    expect(task).not.toHaveProperty('dependsOn');
    expect(task).not.toHaveProperty('resumable');
  });

  it('runs only the selected production tasks independently', () => {
    const independentTasks = systemMigrations.filter((task: SystemMigration) => task.independent);
    expect(independentTasks.map((task) => task.id)).toEqual([
      '20261120_migrate_model_pricing',
      '20261104_backfill_chat_publish_source',
      '20261104_backfill_openapi_key_type',
      '20261123_cleanup_mongo_indexes',
      '20261127_cleanup_agent_engine_config',
      '20261127_backfill_name_sort_key'
    ]);
  });

  it('registers SQL full-text migration as a manual task gated on cluster upgrade completion', () => {
    const task = systemMigrations.find(({ id }) => id === '20261110_migrate_sql_fulltext');
    expect(task).toMatchObject({
      id: '20261110_migrate_sql_fulltext',
      version: '4.18.0',
      manual: true
    });
    expect(task).not.toHaveProperty('dependsOn');
    expect(task).not.toHaveProperty('blockStartup');
    expect(task).not.toHaveProperty('independent');
    expect(task).not.toHaveProperty('delay');
    expect(task?.progressSteps.map(({ key }) => key)).toEqual(['prepare', 'scan', 'validation']);
  });

  it('appends v4.18.1 outlink ownership startup alignment and dependent manual chat reconciliation tasks', () => {
    const alignTask = systemMigrations.at(-2);
    expect(alignTask).toMatchObject({
      id: '20261208_align_outlink_app_ownership',
      version: '4.18.1',
      requiresLegacyMongo: true,
      blockStartup: true,
      progressSteps: [{ key: 'align' }, { key: 'validation' }]
    });
    expect(alignTask).not.toHaveProperty('dependsOn');
    expect(alignTask).not.toHaveProperty('independent');
    expect(alignTask).not.toHaveProperty('manual');
    expect(alignTask).not.toHaveProperty('delay');
    expect(alignTask).not.toHaveProperty('resumable');

    const reconcileTask = systemMigrations.at(-1);
    expect(reconcileTask).toMatchObject({
      id: '20261208_reconcile_outlink_chat_ownership',
      version: '4.18.1',
      requiresLegacyMongo: true,
      manual: true,
      blockStartup: false,
      dependsOn: ['20261208_align_outlink_app_ownership'],
      progressSteps: [{ key: 'reconcile' }, { key: 'validation' }]
    });
    expect(reconcileTask).not.toHaveProperty('independent');
    expect(reconcileTask).not.toHaveProperty('delay');
    expect(reconcileTask).not.toHaveProperty('resumable');
  });

  it('rejects delayed manual execution', () => {
    expect(() =>
      validateSystemMigrationRegistry([
        { ...createMigration('20261008_manual'), manual: true, delay: true }
      ])
    ).toThrow('cannot be delayed');
  });

  it('rejects resumable manual execution', () => {
    // manual 要求管理员显式入队，resumable 会让它每轮自动重跑，两者语义冲突
    expect(() =>
      validateSystemMigrationRegistry([
        { ...createMigration('20261008_manual_resumable'), manual: true, resumable: true }
      ])
    ).toThrow('cannot be resumable');
  });

  it.each([{ keys: [''] }, { keys: ['repeated', 'repeated'] }])(
    'rejects invalid progress step keys: $keys',
    ({ keys }) => {
      const migration = {
        ...createMigration('20261008_invalid_progress'),
        progressSteps: keys.map((key) => ({ key, labelKey: 'system_migration:stage' }))
      };
      expect(() => validateSystemMigrationRegistry([migration])).toThrow(
        'Invalid or duplicate progress step key'
      );
    }
  );

  it('accepts an ordered registry with stable IDs', () => {
    expect(() =>
      validateSystemMigrationRegistry([
        createMigration('20260903_add_example_field'),
        {
          ...createMigration('20260904_backfill_example_field'),
          delay: true
        }
      ])
    ).not.toThrow();
  });

  it('rejects duplicate IDs', () => {
    expect(() =>
      validateSystemMigrationRegistry([
        createMigration('20260903_add_example_field'),
        createMigration('20260903_add_example_field')
      ])
    ).toThrow('Duplicate system migration id');
  });

  it.each(['20260903_missing', '20260903_dependency', '20260904_later'])(
    'rejects a missing, self or later dependency: %s',
    (dependency) => {
      expect(() =>
        validateSystemMigrationRegistry([
          { ...createMigration('20260903_dependency'), dependsOn: [dependency] },
          createMigration('20260904_later')
        ])
      ).toThrow('must depend on an earlier registered task');
    }
  );

  it('accepts independent tasks at any registry position', () => {
    expect(() =>
      validateSystemMigrationRegistry([
        createMigration('20260903_first'),
        { ...createMigration('20260903_independent'), independent: true },
        createMigration('20260903_last')
      ])
    ).not.toThrow();
  });

  it.each([{ manual: true }, { delay: true }, { dependsOn: ['20260903_first'] }])(
    'rejects independent mode with %o',
    (options) => {
      expect(() =>
        validateSystemMigrationRegistry([
          createMigration('20260903_first'),
          { ...createMigration('20260903_independent'), independent: true, ...options }
        ])
      ).toThrow('cannot be manual, delayed or have dependencies');
    }
  );

  it.each(['migration_1', '2026-09-03_bad', '20260903_Uppercase'])(
    'rejects unstable migration ID %s',
    (id) => {
      expect(() => validateSystemMigrationRegistry([createMigration(id)])).toThrow(
        'Invalid system migration id'
      );
    }
  );
});
