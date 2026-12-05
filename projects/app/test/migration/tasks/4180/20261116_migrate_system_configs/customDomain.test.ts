import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import { configureDalRuntime } from '@fastgpt/service/common/db/dalRuntime';
import {
  clearSystemInstanceConfigCollection,
  findOneSystemInstanceConfigDoc,
  getSystemInstanceConfigCollection,
  seedSystemInstanceConfigDocs,
  withSystemInstanceConfigRepoOverride
} from '@test/utils/systemInstanceConfigFixture';

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/container')>();
  const { createSystemInstanceConfigContainerMock } =
    await import('@test/utils/systemInstanceConfigFixture');
  return createSystemInstanceConfigContainerMock(actual);
});

import { decryptDomainSecrets } from '@fastgpt/service/common/system/systemInstanceConfig/secrets';
import { MongoSystemConfigs } from '@fastgpt/service/common/system/config/schema';
import { SystemConfigsTypeEnum } from '@fastgpt/global/common/system/config/constants';
import { buildSparseLegacyOverrides } from '@/migration/tasks/4180/20261116_migrate_system_configs/service';
import {
  restoreCustomDomainConfig,
  verifyCustomDomainConfig
} from '@/migration/tasks/4180/20261116_migrate_system_configs/backfill';

const legacy = {
  kc: {
    aliyun: 'synthetic-aliyun',
    tencent: 'synthetic-tencent',
    volcengine: 'synthetic-volcengine'
  },
  issuerServiceName: { aliyun: 'issuer-a', tencent: 'issuer-t', volcengine: 'issuer-v' },
  nginxServiceName: { aliyun: 'nginx-a', tencent: 'nginx-t', volcengine: 'nginx-v' }
};
const assertActive = vi.fn(async () => {});

describe('restoreCustomDomainConfig', () => {
  beforeEach(async () => {
    assertActive.mockClear();
    await seedSystemInstanceConfigDocs({ domain: 'site', overrides: {}, revision: 1 });
    await MongoSystemConfigs.create({
      type: SystemConfigsTypeEnum.fastgpt,
      value: { systemEnv: { customDomain: legacy } }
    });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDbRuntime();
    configureDalRuntime({
      dialect: 'mongo',
      mainWriteUrl: process.env.MONGODB_URI!,
      logWriteUrl: process.env.MONGODB_LOG_URI
    });
  });

  it('restores all nine historical form fields and reruns without rewriting', async () => {
    expect(
      buildSparseLegacyOverrides({ feConfigs: {}, systemEnv: { customDomain: legacy } }).site
        ?.customDomain
    ).toEqual(legacy);
    await expect(restoreCustomDomainConfig({ assertActive })).resolves.toEqual({
      updatedFields: 9
    });
    await expect(verifyCustomDomainConfig()).resolves.toBeUndefined();
    const doc = await findOneSystemInstanceConfigDoc({ domain: 'site' });
    const kc = (doc?.overrides as { customDomain?: { kc?: { aliyun?: unknown } } } | undefined)
      ?.customDomain?.kc;
    expect(kc?.aliyun).toEqual({ secret: expect.any(String) });
    expect(decryptDomainSecrets('site', doc?.overrides as any).customDomain).toEqual(legacy);
    await expect(restoreCustomDomainConfig({ assertActive })).resolves.toEqual({
      updatedFields: 0
    });
    expect((await findOneSystemInstanceConfigDoc({ domain: 'site' }))?.revision).toBe(
      doc?.revision
    );
  });

  it('preserves administrator values and explicit clearing', async () => {
    await getSystemInstanceConfigCollection().updateOne(
      { domain: 'site' },
      {
        $set: {
          overrides: { customDomain: { issuerServiceName: { aliyun: 'admin-issuer' } } },
          explicitDefaultPaths: ['customDomain.kc.aliyun']
        }
      }
    );
    await restoreCustomDomainConfig({ assertActive });
    const doc = await findOneSystemInstanceConfigDoc({ domain: 'site' });
    const customDomain = (
      doc?.overrides as
        | {
            customDomain?: {
              issuerServiceName?: { aliyun?: unknown };
              kc?: { aliyun?: unknown };
            };
          }
        | undefined
    )?.customDomain;
    expect(customDomain?.issuerServiceName?.aliyun).toBe('admin-issuer');
    expect(customDomain?.kc?.aliyun).toBeUndefined();
    expect(doc?.explicitDefaultPaths).toContain('customDomain.kc.aliyun');
    await expect(verifyCustomDomainConfig()).resolves.toBeUndefined();
  });

  it('records empty defaults when the old fields were never configured', async () => {
    await MongoSystemConfigs.deleteMany({ type: SystemConfigsTypeEnum.fastgpt });
    await restoreCustomDomainConfig({ assertActive });
    const doc = await findOneSystemInstanceConfigDoc({ domain: 'site' });
    expect(doc?.overrides).toEqual({});
    expect(doc?.explicitDefaultPaths).toHaveLength(9);
    await expect(verifyCustomDomainConfig()).resolves.toBeUndefined();
  });

  it('retries a revision conflict and retains a concurrent administrator update', async () => {
    let attempts = 0;
    await withSystemInstanceConfigRepoOverride({
      method: 'updateRawByCas',
      override: async (params, original) => {
        attempts += 1;
        if (attempts === 1) {
          await getSystemInstanceConfigCollection().updateOne(
            { domain: 'site' },
            {
              $set: { 'overrides.customDomain.nginxServiceName.aliyun': 'admin-nginx' },
              $inc: { revision: 1 }
            }
          );
          return { modifiedCount: 0 };
        }
        return original(params);
      },
      run: () => restoreCustomDomainConfig({ assertActive })
    });
    const doc = await findOneSystemInstanceConfigDoc({ domain: 'site' });
    expect(
      (doc?.overrides as { customDomain?: { nginxServiceName?: { aliyun?: unknown } } } | undefined)
        ?.customDomain?.nginxServiceName?.aliyun
    ).toBe('admin-nginx');
    await expect(verifyCustomDomainConfig()).resolves.toBeUndefined();
  });

  it('retains malformed legacy values and logs only the field path', async () => {
    const warn = vi
      .spyOn(getLogger(LogCategories.SYSTEM.UPGRADE), 'warn')
      .mockImplementation(() => {});
    await MongoSystemConfigs.updateMany(
      { type: SystemConfigsTypeEnum.fastgpt },
      { $set: { 'value.systemEnv.customDomain.kc.aliyun': { secret: 'synthetic-private-value' } } }
    );
    await restoreCustomDomainConfig({ assertActive });
    const doc = await findOneSystemInstanceConfigDoc({ domain: 'site' });
    expect(
      (doc?.overrides as { customDomain?: { kc?: { aliyun?: unknown } } } | undefined)?.customDomain
        ?.kc?.aliyun
    ).toEqual({ secret: 'synthetic-private-value' });
    await expect(verifyCustomDomainConfig()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain('synthetic-private-value');
  });

  it('retains invalid persisted configuration while filling missing siblings', async () => {
    await getSystemInstanceConfigCollection().updateOne(
      { domain: 'site' },
      { $set: { overrides: { customDomain: { kc: { aliyun: 123 } } } } }
    );
    await restoreCustomDomainConfig({ assertActive });
    expect(
      (
        (await findOneSystemInstanceConfigDoc({ domain: 'site' }))?.overrides as
          | { customDomain?: { kc?: { aliyun?: unknown } } }
          | undefined
      )?.customDomain?.kc?.aliyun
    ).toBe(123);
    await expect(verifyCustomDomainConfig()).resolves.toBeUndefined();
  });

  it.each(['missing', 'metadata'] as const)(
    'refuses invalid persisted state: %s',
    async (invalid) => {
      if (invalid === 'missing') {
        await clearSystemInstanceConfigCollection({ domain: 'site' });
      } else {
        await getSystemInstanceConfigCollection().updateOne(
          { domain: 'site' },
          {
            $set:
              invalid === 'metadata'
                ? { explicitDefaultPaths: 'invalid' }
                : { overrides: { customDomain: { kc: { aliyun: 123 } } } }
          }
        );
      }
      await expect(restoreCustomDomainConfig({ assertActive })).rejects.toThrow();
      await expect(verifyCustomDomainConfig()).rejects.toThrow();
    }
  );

  it('does not write after losing the migration lease', async () => {
    await expect(
      restoreCustomDomainConfig({
        assertActive: async () => {
          throw new Error('Synthetic lease loss');
        }
      })
    ).rejects.toThrow('Synthetic lease loss');
    const doc = await findOneSystemInstanceConfigDoc({ domain: 'site' });
    expect(doc?.revision).toBe(1);
    expect(doc?.overrides).toEqual({});
  });

  it('fails after persistent conflicts without writing partial configuration', async () => {
    await withSystemInstanceConfigRepoOverride({
      method: 'updateRawByCas',
      override: async () => ({ modifiedCount: 0 }),
      run: () =>
        expect(restoreCustomDomainConfig({ assertActive })).rejects.toThrow('repeatedly conflicted')
    });
    expect((await findOneSystemInstanceConfigDoc({ domain: 'site' }))?.overrides).toEqual({});
  });

  it('restores legacy customDomain fields in hybrid OceanBase mode with fallbackMongo', async () => {
    await closeDbRuntime();
    configureDalRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt'
    });
    await expect(restoreCustomDomainConfig({ assertActive })).resolves.toEqual({
      updatedFields: 9
    });
    await expect(verifyCustomDomainConfig()).resolves.toBeUndefined();
    const doc = await findOneSystemInstanceConfigDoc({ domain: 'site' });
    expect(decryptDomainSecrets('site', doc?.overrides)?.customDomain).toEqual(legacy);
  });

  it('skips legacy MongoSystemConfigs reads in pure OceanBase mode without fallbackMongo', async () => {
    await closeDbRuntime();
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt'
    });
    const findOneSpy = vi.spyOn(MongoSystemConfigs, 'findOne');
    // Phase 1A 中 SystemInstanceConfig 仅提供 Mongo 实现；纯 OceanBase 模式保持 fail-closed 且不触发旧 Mongo 查询。
    await expect(restoreCustomDomainConfig({ assertActive })).rejects.toThrow(DbConfigurationError);
    expect(findOneSpy).not.toHaveBeenCalled();
    const doc = await findOneSystemInstanceConfigDoc({ domain: 'site' });
    expect(doc?.explicitDefaultPaths).toEqual([]);
  });
});
