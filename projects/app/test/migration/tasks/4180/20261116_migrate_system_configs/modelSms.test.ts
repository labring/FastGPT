import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MongoSystemConfigs } from '@fastgpt/service/common/system/config/schema';
import { MongoSystemInstanceConfig } from '@fastgpt/service/common/system/systemInstanceConfig/schema';
import { buildLegacyProOverrides } from '@/migration/tasks/4180/20261116_migrate_system_configs/service';
import {
  backfillModelDeprecationSms,
  verifyModelDeprecationSms
} from '@/migration/tasks/4180/20261116_migrate_system_configs/backfill';

const dialectMocks = vi.hoisted(() => ({
  isOceanBasePrimaryDialect: vi.fn<() => boolean>()
}));

vi.mock('@fastgpt/service/common/db/dialect', () => ({
  isOceanBasePrimaryDialect: dialectMocks.isOceanBasePrimaryDialect
}));

const collection = MongoSystemInstanceConfig.collection;
const assertActive = vi.fn().mockResolvedValue(undefined);
const run = () => backfillModelDeprecationSms({ assertActive });
const read = () => collection.findOne({ domain: 'auth' });
const seedLegacy = (sms: Record<string, unknown>) =>
  MongoSystemConfigs.create({ type: 'fastgptPro', value: { auth: { sms } } });

beforeEach(async () => {
  dialectMocks.isOceanBasePrimaryDialect.mockReset().mockReturnValue(false);
  assertActive.mockReset().mockResolvedValue(undefined);
  await collection.insertOne({
    domain: 'auth',
    revision: 4,
    overrides: { loginProviders: { sms: { login: { zh: 'LOGIN_ID' } } } },
    explicitDefaultPaths: []
  });
});

describe('backfillModelDeprecationSms', () => {
  it('maps the legacy Chinese template in the original migration and backfills once', async () => {
    const sms = { MODEL_DEPRECATION: 'ZH_ID', MODEL_DEPRECATION_EN: 'EN_ID' };
    expect(buildLegacyProOverrides({ auth: { sms } }).auth).toMatchObject({
      loginProviders: { sms: { modelDeprecation: { zh: 'ZH_ID' } } }
    });
    await seedLegacy(sms);
    expect(await run()).toEqual({ updatedDocuments: 1 });
    expect(await read()).toMatchObject({
      revision: 5,
      overrides: {
        loginProviders: { sms: { login: { zh: 'LOGIN_ID' }, modelDeprecation: { zh: 'ZH_ID' } } }
      }
    });
    await verifyModelDeprecationSms();
    expect(await run()).toEqual({ updatedDocuments: 0 });
    expect((await read())?.revision).toBe(5);
  });

  it('falls back to the historical English template only when Chinese is absent', async () => {
    await seedLegacy({ MODEL_DEPRECATION: '', MODEL_DEPRECATION_EN: 'EN_ID' });
    await run();
    expect((await read())?.overrides.loginProviders.sms.modelDeprecation.zh).toBe('EN_ID');
  });

  it.each(['admin value', 'explicit clear'] as const)(
    'preserves an existing %s and does not write',
    async (setting) => {
      await seedLegacy({ MODEL_DEPRECATION: 'LEGACY_ID' });
      await collection.updateOne(
        { domain: 'auth' },
        setting === 'admin value'
          ? { $set: { 'overrides.loginProviders.sms.modelDeprecation.zh': 'ADMIN_ID' } }
          : { $set: { explicitDefaultPaths: ['loginProviders.sms.modelDeprecation.zh'] } }
      );
      const before = await read();
      expect(await run()).toEqual({ updatedDocuments: 0 });
      expect(await read()).toEqual(before);
      await verifyModelDeprecationSms();
    }
  );

  it('does not create a template when there is no legacy value', async () => {
    const before = await read();
    expect(await run()).toEqual({ updatedDocuments: 0 });
    expect(await read()).toEqual(before);
    await verifyModelDeprecationSms();
  });

  it('retries a concurrent administrator save without overwriting it', async () => {
    await seedLegacy({ MODEL_DEPRECATION: 'LEGACY_ID' });
    assertActive.mockImplementationOnce(async () => {
      await collection.updateOne(
        { domain: 'auth' },
        {
          $set: { 'overrides.loginProviders.sms.modelDeprecation.zh': 'ADMIN_ID' },
          $inc: { revision: 1 }
        }
      );
    });
    expect(await run()).toEqual({ updatedDocuments: 0 });
    expect((await read())?.overrides.loginProviders.sms.modelDeprecation.zh).toBe('ADMIN_ID');
    await verifyModelDeprecationSms();
  });

  it('retains invalid legacy templates but still refuses writes after lease loss', async () => {
    const value = 'x'.repeat(2001);
    await seedLegacy({ MODEL_DEPRECATION: value });
    await run();
    expect((await read())?.overrides.loginProviders.sms.modelDeprecation.zh).toBe(value);
    await verifyModelDeprecationSms();
    await collection.updateOne({ domain: 'auth' }, { $set: { overrides: {} } });
    await MongoSystemConfigs.deleteMany({ type: 'fastgptPro' });
    await seedLegacy({ MODEL_DEPRECATION: 'LEGACY_ID' });
    const before = await read();
    assertActive.mockRejectedValueOnce(new Error('lease lost'));
    await expect(run()).rejects.toThrow('lease lost');
    expect(await read()).toEqual(before);
  });

  it('skips legacy MongoSystemConfigs template reads and becomes a no-op in OceanBase dialect', async () => {
    await seedLegacy({ MODEL_DEPRECATION: 'LEGACY_SHOULD_SKIP' });
    dialectMocks.isOceanBasePrimaryDialect.mockReturnValue(true);
    const findOneSpy = vi.spyOn(MongoSystemConfigs, 'findOne');
    try {
      expect(await run()).toEqual({ updatedDocuments: 0 });
      await expect(verifyModelDeprecationSms()).resolves.toBeUndefined();
      expect(findOneSpy).not.toHaveBeenCalled();
      expect((await read())?.overrides.loginProviders.sms.modelDeprecation).toBeUndefined();
    } finally {
      findOneSpy.mockRestore();
    }
  });
});
