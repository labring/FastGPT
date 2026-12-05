import { describe, expect, it, vi } from 'vitest';
import {
  createSystemInstanceConfigContainerMock,
  findOneSystemInstanceConfigDoc,
  seedSystemInstanceConfigDocs,
  withSystemInstanceConfigRepoOverride
} from '@test/utils/systemInstanceConfigFixture';

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/container')>();
  return createSystemInstanceConfigContainerMock(actual);
});

import {
  getSystemInstanceConfigSnapshot,
  reloadSystemInstanceConfig,
  updateDomainConfig
} from '@fastgpt/service/common/system/systemInstanceConfig/controller';
import { getSystemInstanceConfig } from '@fastgpt/service/common/system/systemInstanceConfig/runtime';
import { serviceEnv } from '@fastgpt/service/env';

describe('getSystemInstanceConfigSnapshot failure behavior', () => {
  it('preserves legacy storage policy when reading but rejects invalid saves', async () => {
    const vendor = serviceEnv.STORAGE_VENDOR;
    serviceEnv.STORAGE_VENDOR = 'minio';
    try {
      await seedSystemInstanceConfigDocs({
        domain: 'storage',
        revision: 1,
        overrides: { downloadMode: 'short-redirect', externalEndpoint: '' },
        updatedBy: { actor: 'system' }
      });
      const loaded = await reloadSystemInstanceConfig();
      expect(loaded.storage).toMatchObject({
        downloadMode: 'short-redirect',
        externalEndpoint: ''
      });
      expect(getSystemInstanceConfig()).toBe(loaded);
      await expect(
        updateDomainConfig({
          domain: 'storage',
          expectedRevision: 1,
          submittedOverrides: {},
          actor: { actor: 'system' }
        })
      ).rejects.toThrow('external endpoint');
      expect(await findOneSystemInstanceConfigDoc({ domain: 'storage' })).toMatchObject({
        revision: 1,
        overrides: { downloadMode: 'short-redirect', externalEndpoint: '' }
      });
    } finally {
      serviceEnv.STORAGE_VENDOR = vendor;
    }
  });
  it('throws on DB failure and reload preserves the previous successful snapshot', async () => {
    // 首次正常加载一个快照
    const initial = await reloadSystemInstanceConfig();
    expect(initial).toBeDefined();

    await withSystemInstanceConfigRepoOverride({
      method: 'findAllScopes',
      override: async () => {
        throw new Error('mongo transient failure');
      },
      run: async () => {
        // 失败时必须向上抛错，不能静默返回默认值并替换上一成功快照
        await expect(getSystemInstanceConfigSnapshot()).rejects.toThrow('mongo transient failure');
        await expect(reloadSystemInstanceConfig()).rejects.toThrow('mongo transient failure');

        // 现有内存快照依然保留，绝不降级为默认值
        expect(getSystemInstanceConfig()).toEqual(initial);
      }
    });
  });

  it('retains valid site snapshot when explicitDefaultPaths is a legacy non-array value and rejects reload when core fields are corrupted', async () => {
    await seedSystemInstanceConfigDocs({
      domain: 'site',
      revision: 4,
      overrides: { name: 'Legacy Meta Site', favicon: 'https://img.test/avatar/site.png' },
      explicitDefaultPaths: 'legacy-non-array-string'
    });

    const loaded = await reloadSystemInstanceConfig();
    expect(loaded.site.name).toBe('Legacy Meta Site');
    expect(loaded.site.favicon).toBe('https://img.test/avatar/site.png');

    await seedSystemInstanceConfigDocs({
      domain: 'vector',
      revision: -5,
      overrides: {}
    });

    await expect(getSystemInstanceConfigSnapshot()).rejects.toThrow();
    await expect(reloadSystemInstanceConfig()).rejects.toThrow();
    expect(getSystemInstanceConfig().site.name).toBe('Legacy Meta Site');
  });
});
