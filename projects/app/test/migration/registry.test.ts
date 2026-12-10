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
  it('keeps storage reconciliation manual and outside the startup chain', () => {
    const tasks: readonly SystemMigration[] = systemMigrations;
    const task = tasks.find(({ id }) => id === '20261213_reconcile_dataset_storage');
    expect(task).toMatchObject({
      version: '4.19.0',
      manual: true,
      requiresLegacyMongo: true,
      progressSteps: [{ key: 'chunks' }, { key: 'vectors' }, { key: 'files' }]
    });
    const plan = createSystemMigrationPlan(tasks);
    expect(plan.backgroundMigrations).toContain(task);
    expect(plan.startupMigrations).not.toContain(task);
    expect(
      tasks.find(({ id }) => id === '20261210_migrate_chat_interactive_checkpoints')
    ).toMatchObject({
      version: '4.19.0',
      requiresLegacyMongo: true,
      delay: true,
      progressSteps: [{ key: 'scan' }, { key: 'validation' }]
    });
  });

  it('switches model indexes before startup and runs reference repair independently', () => {
    const [repair, indexCutover] = systemMigrations;
    expect(systemMigrations).toMatchObject([
      {
        id: '20261208_cleanup_invalid_models_and_init_issues',
        version: '4.18.0',
        independent: true,
        blockStartup: false,
        requiresLegacyMongo: true
      },
      {
        id: '20261209_cleanup_mongo_indexes',
        version: '4.18.0',
        requiresLegacyMongo: true,
        blockStartup: true
      }
    ]);
    const plan = createSystemMigrationPlan(systemMigrations);
    expect(plan.startupMigrations).toEqual([indexCutover]);
    expect(plan.backgroundMigrations).toContain(repair);
    expect(plan.backgroundMigrations).not.toContain(indexCutover);
    expect(() => validateSystemMigrationRegistry(systemMigrations)).not.toThrow();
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
