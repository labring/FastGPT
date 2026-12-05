import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MongoSystemConfigs } from '@fastgpt/service/common/system/config/schema';
import {
  clearSystemInstanceConfigCollection,
  findOneSystemInstanceConfigDoc,
  getSystemInstanceConfigCollection,
  withSystemInstanceConfigRepoOverride
} from '@test/utils/systemInstanceConfigFixture';
import {
  backfillExternalFileCheck,
  verifyExternalFileCheck
} from '@/migration/tasks/4180/20261116_migrate_system_configs/backfill';
import {
  applyInstanceConfigMigration,
  buildLegacyDomainOverrides,
  buildSparseLegacyMigrationPlan,
  inspectInstanceConfigMigration,
  sanitizeOverridesForSchema
} from '@/migration/tasks/4180/20261116_migrate_system_configs/service';
import { resolveDomainEffectiveConfig } from '@fastgpt/global/common/system/config/schema';
import { readLegacyInstanceConfigEnv } from '@/migration/tasks/4180/20261116_migrate_system_configs/env';

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/container')>();
  const { createSystemInstanceConfigContainerMock } =
    await import('@test/utils/systemInstanceConfigFixture');
  return createSystemInstanceConfigContainerMock(actual);
});

const getCollection = () => getSystemInstanceConfigCollection();
const run = () => backfillExternalFileCheck({ assertActive: async () => {} });

describe('external file check backfill with MongoDB', () => {
  beforeEach(async () => {
    await clearSystemInstanceConfigCollection();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([200, 201, 1000])(
    'preserves all %i valid legacy hosts and keeps external file checking enabled',
    async (count) => {
      const hosts = Array.from({ length: count }, (_, index) => `host-${index}.example.test`);
      const warnings: string[] = [];
      const raw = buildLegacyDomainOverrides({
        feConfigs: {},
        systemEnv: { fileUrlWhitelist: hosts },
        legacyEnv: readLegacyInstanceConfigEnv()
      });
      const overrides = sanitizeOverridesForSchema({ overrides: raw, warnings });
      await applyInstanceConfigMigration({
        overrides,
        logger: { info: () => {}, warn: () => {}, error: () => {} }
      });

      // 初始迁移已同步写入 checkExternalFile，回填任务应幂等跳过。
      expect(await run()).toEqual({ updatedDocuments: 0 });
      await expect(verifyExternalFileCheck()).resolves.toBeUndefined();
      const document = await findOneSystemInstanceConfigDoc({ domain: 'security' });
      const effective = resolveDomainEffectiveConfig({
        domain: 'security',
        overrides: document?.overrides
      });
      expect(effective.fileUrlWhitelist).toEqual(hosts);
      expect(effective.checkExternalFile).toBe(true);
      expect(document?.overrides).toMatchObject({ checkExternalFile: true });
      expect(warnings).toEqual([]);
      expect(await run()).toEqual({ updatedDocuments: 0 });
    }
  );

  it('preserves an explicitly disabled external file check through sparse migration and backfill', async () => {
    const plan = buildSparseLegacyMigrationPlan({
      feConfigs: {},
      systemEnv: {
        checkExternalFile: false,
        fileUrlWhitelist: ['cdn.example.com']
      }
    });

    // 默认值 false 被稀疏剪枝，但显式意图必须通过 explicitDefaultPaths 带过迁移。
    expect(plan.overrides.security).toMatchObject({ fileUrlWhitelist: ['cdn.example.com'] });
    expect(plan.overrides.security).not.toHaveProperty('checkExternalFile');
    expect(plan.explicitDefaultPaths.security).toEqual(['checkExternalFile']);

    await applyInstanceConfigMigration({
      overrides: plan.overrides,
      explicitDefaultPaths: plan.explicitDefaultPaths,
      logger: { info: () => {}, warn: () => {}, error: () => {} }
    });

    const document = await findOneSystemInstanceConfigDoc({ domain: 'security' });
    expect(document?.overrides).toMatchObject({ fileUrlWhitelist: ['cdn.example.com'] });
    expect(document?.overrides).not.toHaveProperty('checkExternalFile');
    expect(document?.explicitDefaultPaths).toContain('checkExternalFile');

    expect(await run()).toEqual({ updatedDocuments: 0 });
    await expect(verifyExternalFileCheck()).resolves.toBeUndefined();
    expect(
      resolveDomainEffectiveConfig({
        domain: 'security',
        overrides: document?.overrides
      }).checkExternalFile
    ).toBe(false);
  });

  it('keeps an existing administrator override ahead of a stale legacy default marker', async () => {
    const logger = { info: () => {}, warn: () => {}, error: () => {} };
    await MongoSystemConfigs.create({
      type: 'fastgpt',
      value: { feConfigs: {}, systemEnv: { checkExternalFile: false } }
    });
    const initial = await inspectInstanceConfigMigration();
    await applyInstanceConfigMigration({
      overrides: {
        ...initial.overrides,
        security: { ...initial.overrides.security, checkExternalFile: true }
      },
      logger
    });
    const before = await findOneSystemInstanceConfigDoc({ domain: 'security' });
    const inspection = await inspectInstanceConfigMigration();
    expect(inspection.pendingBackfillPaths).not.toContain('security.checkExternalFile');
    const result = await applyInstanceConfigMigration({
      overrides: inspection.overrides,
      explicitDefaultPaths: inspection.explicitDefaultPaths,
      logger
    });
    const after = await findOneSystemInstanceConfigDoc({ domain: 'security' });

    expect(after?.overrides).toMatchObject({ checkExternalFile: true });
    expect(after?.explicitDefaultPaths).not.toContain('checkExternalFile');
    expect(after?.revision).toBe(before?.revision);
    expect(result.backfilledDomains).not.toContain('security');
  });

  it('counts a marker-only backfill and does not write again on rerun', async () => {
    const logger = { info: () => {}, warn: () => {}, error: () => {} };
    await MongoSystemConfigs.create({
      type: 'fastgpt',
      value: { feConfigs: {}, systemEnv: { checkExternalFile: false } }
    });
    const initial = await inspectInstanceConfigMigration();
    await applyInstanceConfigMigration({ overrides: initial.overrides, logger });
    const before = await findOneSystemInstanceConfigDoc({ domain: 'security' });
    const inspection = await inspectInstanceConfigMigration();
    expect(inspection.pendingBackfillPaths).toContain('security.checkExternalFile');

    const result = await applyInstanceConfigMigration({
      overrides: inspection.overrides,
      explicitDefaultPaths: inspection.explicitDefaultPaths,
      logger
    });
    const after = await findOneSystemInstanceConfigDoc({ domain: 'security' });
    expect(after?.explicitDefaultPaths).toContain('checkExternalFile');
    expect(after?.revision).toBe((before?.revision ?? 0) + 1);
    expect(result.backfilledDomains).toContain('security');
    expect(result.backfilledPaths).toContain('security.checkExternalFile');
    expect(result.migratedCount).toBe(1);

    const nextInspection = await inspectInstanceConfigMigration();
    expect(nextInspection.pendingBackfillPaths).not.toContain('security.checkExternalFile');
    const rerun = await applyInstanceConfigMigration({
      overrides: nextInspection.overrides,
      explicitDefaultPaths: nextInspection.explicitDefaultPaths,
      logger
    });
    const final = await findOneSystemInstanceConfigDoc({ domain: 'security' });
    expect(rerun.migratedCount).toBe(0);
    expect(final?.revision).toBe(after?.revision);
  });

  it('treats missing overrides as empty and safely reruns', async () => {
    await getCollection().insertOne({ _id: 'security', revision: 2 });

    expect(await run()).toEqual({ updatedDocuments: 1 });
    await verifyExternalFileCheck();
    expect(await getCollection().findOne({ _id: 'security' })).toMatchObject({
      revision: 3,
      overrides: { checkExternalFile: false }
    });
    expect(await run()).toEqual({ updatedDocuments: 0 });
  });

  it.each([{ overrides: null }, { overrides: 'legacy-invalid' }, { overrides: [] }])(
    'preserves a damaged root for repair without attempting a nested backfill: %j',
    async ({ overrides }) => {
      await getCollection().insertOne({ _id: 'security', revision: 2, overrides });

      expect(await run()).toEqual({ updatedDocuments: 0 });
      await verifyExternalFileCheck();
      expect(await getCollection().findOne({ _id: 'security' })).toMatchObject({
        revision: 2,
        overrides
      });
    }
  );

  it('keeps an explicitly pruned false despite a nonempty legacy allowlist', async () => {
    await getCollection().insertOne({
      _id: 'security',
      revision: 2,
      overrides: { fileUrlWhitelist: ['cdn.example.com'] },
      explicitDefaultPaths: ['checkExternalFile']
    });

    expect(await run()).toEqual({ updatedDocuments: 0 });
    await expect(verifyExternalFileCheck()).resolves.toBeUndefined();
    expect(await getCollection().findOne({ _id: 'security' })).toMatchObject({
      revision: 2,
      overrides: { fileUrlWhitelist: ['cdn.example.com'] },
      explicitDefaultPaths: ['checkExternalFile']
    });
  });

  it('honors a concurrent explicit false rather than overwriting it with the old allowlist', async () => {
    await getCollection().insertOne({
      _id: 'security',
      revision: 2,
      overrides: { fileUrlWhitelist: ['cdn.example.com'] }
    });
    let calledCount = 0;
    await withSystemInstanceConfigRepoOverride({
      method: 'updateRawByCas',
      override: async (params, original) => {
        calledCount += 1;
        if (calledCount === 1) {
          await getCollection().updateOne(
            { _id: 'security' },
            {
              $set: { 'overrides.checkExternalFile': false },
              $inc: { revision: 1 }
            }
          );
        }
        return original(params);
      },
      run: async () => {
        expect(await run()).toEqual({ updatedDocuments: 0 });
      }
    });
    expect(calledCount).toBe(1);
    await expect(verifyExternalFileCheck()).resolves.toBeUndefined();
    expect(await getCollection().findOne({ _id: 'security' })).toMatchObject({
      revision: 3,
      overrides: { fileUrlWhitelist: ['cdn.example.com'], checkExternalFile: false }
    });
  });
});
