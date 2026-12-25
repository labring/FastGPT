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
    const interactiveTask = tasks.find(
      ({ id }) => id === '20261210_migrate_chat_interactive_checkpoints'
    );
    expect(interactiveTask).toMatchObject({
      version: '4.19.0',
      requiresLegacyMongo: true,
      manual: true,
      progressSteps: [{ key: 'scan' }]
    });
    expect(interactiveTask?.delay).toBeUndefined();
    expect(plan.backgroundMigrations).toContain(interactiveTask);
    expect(plan.startupMigrations).not.toContain(interactiveTask);
    expect(() => validateSystemMigrationRegistry(systemMigrations)).not.toThrow();
  });

  it('switches model indexes before startup and runs reference repair independently', () => {
    const { startupMigrations, backgroundMigrations } = createSystemMigrationPlan(systemMigrations);
    expect(
      startupMigrations.find(({ id }) => id === '20261209_cleanup_mongo_indexes')
    ).toMatchObject({
      version: '4.19.0',
      requiresLegacyMongo: true,
      blockStartup: true
    });
    expect(
      backgroundMigrations.find(
        ({ id }) => id === '20261208_cleanup_invalid_models_and_init_issues'
      )
    ).toMatchObject({
      version: '4.19.0',
      independent: true,
      blockStartup: false,
      requiresLegacyMongo: true
    });
    expect(systemMigrations.map(({ id }) => id)).not.toContain('20261123_cleanup_mongo_indexes');
    expect(() => validateSystemMigrationRegistry(systemMigrations)).not.toThrow();
  });

  it('appends user external account backfill as an independent v4.19.0 task', () => {
    const task = systemMigrations.find(
      ({ id }) => id === '20261203_backfill_user_external_accounts'
    );
    expect(task).toMatchObject({
      id: '20261203_backfill_user_external_accounts',
      version: '4.19.0',
      independent: true,
      progressSteps: [{ key: 'users' }, { key: 'validation' }]
    });
    expect(task).not.toHaveProperty('dependsOn');
    expect(task).not.toHaveProperty('blockStartup');
    expect(task).not.toHaveProperty('manual');
    expect(task).not.toHaveProperty('delay');
  });

  it('registers external sandbox principal isolation as a manual v4.19.0 task after prior tasks', () => {
    const tasks: readonly SystemMigration[] = systemMigrations;
    const taskId = '20261225_isolate_external_sandbox_principals';
    const task = tasks.find(({ id }) => id === taskId);
    const taskIndex = tasks.findIndex(({ id }) => id === taskId);
    const previousTaskIndex = tasks.findIndex(
      ({ id }) => id === '20261213_reconcile_dataset_storage'
    );
    expect(taskIndex).toBeGreaterThan(previousTaskIndex);
    expect(task).toMatchObject({
      id: taskId,
      version: '4.19.0',
      manual: true,
      requiresLegacyMongo: true,
      progressSteps: [{ key: 'migrate' }, { key: 'validation' }]
    });
    expect(task?.delay).toBeUndefined();
    expect(task?.independent).toBeUndefined();
    expect(task?.resumable).toBeUndefined();
    expect(task?.blockStartup).toBeUndefined();
    const plan = createSystemMigrationPlan(systemMigrations);
    expect(plan.backgroundMigrations).toContain(task);
    expect(plan.startupMigrations).not.toContain(task);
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
