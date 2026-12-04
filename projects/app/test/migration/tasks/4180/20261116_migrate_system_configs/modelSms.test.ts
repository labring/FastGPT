import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import { configureDalRuntime } from '@fastgpt/service/common/db/dalRuntime';
import { MongoSystemConfigs } from '@fastgpt/service/common/system/config/schema';
import { MongoSystemInstanceConfig } from '@fastgpt/service/common/system/systemInstanceConfig/schema';
import { buildLegacyProOverrides } from '@/migration/tasks/4180/20261116_migrate_system_configs/service';
import {
  backfillModelDeprecationSms,
  verifyModelDeprecationSms
} from '@/migration/tasks/4180/20261116_migrate_system_configs/backfill';

const collection = MongoSystemInstanceConfig.collection;
const assertActive = vi.fn().mockResolvedValue(undefined);
const run = () => backfillModelDeprecationSms({ assertActive });
const read = () => collection.findOne({ domain: 'auth' });
const seedLegacy = (sms: Record<string, unknown>) =>
  MongoSystemConfigs.create({ type: 'fastgptPro', value: { auth: { sms } } });

beforeEach(async () => {
  assertActive.mockReset().mockResolvedValue(undefined);
  await collection.insertOne({
    domain: 'auth',
    revision: 4,
    overrides: { loginProviders: { sms: { login: { zh: 'LOGIN_ID' } } } },
    explicitDefaultPaths: []
  });
});

afterEach(async () => {
  await closeDbRuntime();
  configureDalRuntime({
    dialect: 'mongo',
    mainWriteUrl: process.env.MONGODB_URI!,
    logWriteUrl: process.env.MONGODB_LOG_URI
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

  it('backfills legacy SMS templates in hybrid OceanBase mode with fallbackMongo', async () => {
    await seedLegacy({ MODEL_DEPRECATION: 'HYBRID_ZH_ID' });
    await closeDbRuntime();
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      fallbackMongo: { mainWriteUrl: process.env.MONGODB_URI! }
    });
    expect(await run()).toEqual({ updatedDocuments: 1 });
    expect((await read())?.overrides.loginProviders.sms.modelDeprecation.zh).toBe('HYBRID_ZH_ID');
    await verifyModelDeprecationSms();
  });

  it('skips legacy MongoSystemConfigs template reads in pure OceanBase mode without fallbackMongo', async () => {
    await seedLegacy({ MODEL_DEPRECATION: 'LEGACY_SHOULD_SKIP' });
    await closeDbRuntime();
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt'
    });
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
