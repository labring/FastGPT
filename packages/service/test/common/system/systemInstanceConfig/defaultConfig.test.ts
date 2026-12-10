import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { SystemInstanceConfigRepoToken } from '@fastgpt/dal/db/repos/systemInstanceConfig/repo';
import { ProEnvConfigSchema } from '@fastgpt/global/common/system/config/proEnv';
import { SYSTEM_INSTANCE_CONFIG_DOMAINS } from '@fastgpt/global/common/system/config/schema';
import {
  countSystemInstanceConfigDocs,
  findOneSystemInstanceConfigDoc,
  findSystemInstanceConfigDocs,
  seedSystemInstanceConfigDocs,
  withSystemInstanceConfigRepoOverride
} from '@test/utils/systemInstanceConfigFixture';

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/container')>();
  const { createSystemInstanceConfigContainerMock } =
    await import('@test/utils/systemInstanceConfigFixture');
  return createSystemInstanceConfigContainerMock(actual);
});
import { getLogger, LogCategories } from '../../../../common/logger';
import * as defaultConfig from '../../../../common/system/systemInstanceConfig/defaultConfig';
import { decryptDomainSecrets } from '../../../../common/system/systemInstanceConfig/secrets';
import { systemInstanceConfig } from '../../../../common/system/systemInstanceConfig/service';

vi.unmock('@fastgpt/service/common/mongo/sessionRun');

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('readDefaultInstanceConfig', () => {
  let directory: string;
  let filePath: string;

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fastgpt-default-config-'));
    filePath = path.join(directory, 'defaultConfig.json');
  });

  afterEach(async () => {
    await fs.rm(directory, { recursive: true, force: true });
  });

  it('treats an absent optional file as no deployment overrides', async () => {
    await expect(defaultConfig.readDefaultInstanceConfig(filePath)).resolves.toEqual({});
  });

  it('reads current domain fields and preserves explicit empty and default values', async () => {
    const input = {
      site: { name: 'Custom', description: '', navbarItems: [] },
      security: { checkExternalFile: false },
      providers: { documentParse: { customPdf: { price: 0 } } }
    };
    await fs.writeFile(filePath, JSON.stringify(input));
    await expect(defaultConfig.readDefaultInstanceConfig(filePath)).resolves.toEqual(input);
  });

  it.each([
    '{invalid-json: secret-value}',
    '[]',
    '{"feConfigs":{"systemTitle":"secret-value"}}',
    '{"proEnv":{"teamMode":"multi"}}',
    '{"providers":{"documentParse":{"customPdf":{"price":-1,"key":"secret-value"}}}}',
    '{"performance":{"workflow":{"parallelMaxConcurrency":10000}}}'
  ])(
    'warns and retains invalid fields; malformed JSON still reports a syntax error',
    async (content) => {
      await fs.writeFile(filePath, content);
      if (content.startsWith('{invalid')) {
        await expect(defaultConfig.readDefaultInstanceConfig(filePath)).rejects.toThrow(
          'Invalid defaultConfig.json'
        );
      } else {
        const warn = vi.spyOn(getLogger(LogCategories.SYSTEM), 'warn').mockImplementation(() => {});
        try {
          expect(await defaultConfig.readDefaultInstanceConfig(filePath)).toEqual(
            JSON.parse(content)
          );
          expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-value');
        } finally {
          warn.mockRestore();
        }
      }
    }
  );

  it('does not silently ignore a file read failure', async () => {
    vi.spyOn(fs, 'readFile').mockRejectedValueOnce({ code: 'EACCES' });
    await expect(defaultConfig.readDefaultInstanceConfig(filePath)).rejects.toThrow(
      'Unable to read defaultConfig.json'
    );
  });
});

describe('default instance configuration initialization', () => {
  beforeEach(async () => {
    await injectRepo(SystemInstanceConfigRepoToken).ensureDomainUniqueIndex();
  });

  it('encrypts file secrets in the atomic initial insert', async () => {
    await defaultConfig.initializeEmptyInstanceConfig({
      overrides: {
        auth: { loginProviders: { github: { secret: 'file-github-secret' } } },
        providers: { documentParse: { customPdf: { key: 'file-pdf-secret' } } }
      }
    });

    const auth = await findOneSystemInstanceConfigDoc({ domain: 'auth' });
    const providers = await findOneSystemInstanceConfigDoc({ domain: 'providers' });
    const authOverrides = auth?.overrides as
      | { loginProviders?: { github?: { secret?: unknown } } }
      | undefined;
    const providerOverrides = providers?.overrides as
      | { documentParse?: { customPdf?: { key?: unknown } } }
      | undefined;
    expect(authOverrides?.loginProviders?.github?.secret).toEqual({ secret: expect.any(String) });
    expect(providerOverrides?.documentParse?.customPdf?.key).toEqual({
      secret: expect.any(String)
    });
    expect(
      (
        decryptDomainSecrets('auth', authOverrides) as {
          loginProviders?: { github?: { secret?: unknown } };
        }
      ).loginProviders?.github?.secret
    ).toBe('file-github-secret');
    expect(
      (
        decryptDomainSecrets('providers', providerOverrides) as {
          documentParse?: { customPdf?: { key?: unknown } };
        }
      ).documentParse?.customPdf?.key
    ).toBe('file-pdf-secret');
  });

  it('skips the initial file import as soon as any existing domain is present', async () => {
    await seedSystemInstanceConfigDocs({ domain: 'site', overrides: { name: 'Existing' } });
    const readSpy = vi.spyOn(fs, 'readFile');
    const created = await defaultConfig.initializeInstanceConfigFromDefaultFile('/nonexistent');
    expect(created).toEqual([]);
    expect(readSpy).not.toHaveBeenCalled();
    expect(await countSystemInstanceConfigDocs()).toBe(1);
  });

  it('imports defaultConfig.json once when empty even if Pro created proEnv first, and supports concurrent startup', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fastgpt-init-default-'));
    try {
      const filePath = path.join(directory, 'defaultConfig.json');
      await fs.writeFile(
        filePath,
        JSON.stringify({ site: { name: 'Init Title', docUrl: 'https://docs.example.test' } })
      );
      await seedSystemInstanceConfigDocs({
        domain: 'proEnv',
        revision: 7,
        overrides: ProEnvConfigSchema.parse({ teamMode: 'multi' })
      });
      const proBefore = await findOneSystemInstanceConfigDoc({ domain: 'proEnv' });

      const results = await Promise.all([
        defaultConfig.initializeInstanceConfigFromDefaultFile(filePath),
        defaultConfig.initializeInstanceConfigFromDefaultFile(filePath)
      ]);
      expect(results.flat()).toHaveLength(SYSTEM_INSTANCE_CONFIG_DOMAINS.length);

      const docs = await findSystemInstanceConfigDocs();
      expect(docs).toHaveLength(SYSTEM_INSTANCE_CONFIG_DOMAINS.length + 1);
      expect(docs.find((doc) => doc.domain === 'site')?.overrides).toEqual({
        name: 'Init Title',
        docUrl: 'https://docs.example.test'
      });
      expect(await findOneSystemInstanceConfigDoc({ domain: 'proEnv' })).toEqual(proBefore);

      // 二次初始化不得再读取 defaultConfig.json
      const readSpy = vi.spyOn(fs, 'readFile').mockRejectedValue(new Error('Should not read'));
      await expect(
        defaultConfig.initializeInstanceConfigFromDefaultFile(filePath)
      ).resolves.toEqual([]);
      expect(readSpy).not.toHaveBeenCalled();
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('rolls back a partial insert and succeeds on a fresh retry', async () => {
    await seedSystemInstanceConfigDocs({
      domain: 'proEnv',
      revision: 7,
      overrides: ProEnvConfigSchema.parse({ teamMode: 'multi' })
    });
    const proBefore = await findOneSystemInstanceConfigDoc({ domain: 'proEnv' });
    const plan = { overrides: { site: { name: 'File title' } } };
    await withSystemInstanceConfigRepoOverride({
      method: 'initializeAllDomainsIfEmpty',
      override: async (params, original) => {
        await original({
          ...params,
          documents: params.documents.slice(0, 1)
        });
        throw new Error('Synthetic initialization failure');
      },
      run: () =>
        expect(defaultConfig.initializeEmptyInstanceConfig(plan)).rejects.toThrow(
          'Synthetic initialization failure'
        )
    });
    expect(await countSystemInstanceConfigDocs()).toBe(1);
    expect(await findOneSystemInstanceConfigDoc({ domain: 'proEnv' })).toEqual(proBefore);
    await expect(defaultConfig.initializeEmptyInstanceConfig(plan)).resolves.toHaveLength(
      SYSTEM_INSTANCE_CONFIG_DOMAINS.length
    );
    expect(await findOneSystemInstanceConfigDoc({ domain: 'proEnv' })).toEqual(proBefore);
  });

  it('systemInstanceConfig.initialize seeds from defaultConfig.json when database is empty', async () => {
    const readSpy = vi
      .spyOn(fs, 'readFile')
      .mockResolvedValueOnce(JSON.stringify({ site: { name: 'Bootstrapped' } }));
    const config = await systemInstanceConfig.initialize();
    expect(readSpy).toHaveBeenCalledOnce();
    expect(config.site.name).toBe('Bootstrapped');
    expect(await countSystemInstanceConfigDocs()).toBe(SYSTEM_INSTANCE_CONFIG_DOMAINS.length);
  });
});
