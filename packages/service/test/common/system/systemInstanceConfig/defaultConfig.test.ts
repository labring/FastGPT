import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { SystemInstanceConfigRepoToken } from '@fastgpt/dal/db/repos/systemInstanceConfig/repo';
import { ProEnvConfigSchema } from '@fastgpt/global/common/system/config/proEnv';
import { SYSTEM_INSTANCE_CONFIG_DOMAINS } from '@fastgpt/global/common/system/config/schema';
import * as defaultConfig from '@fastgpt/service/common/system/systemInstanceConfig/defaultConfig';
import { decryptDomainSecrets } from '@fastgpt/service/common/system/systemInstanceConfig/secrets';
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

// 原子初始化必须使用真实事务，不能沿用全局的无事务替身。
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

  it('reads current domain fields, keeps valid-type fields without cross-field consistency checks, and preserves explicit defaults', async () => {
    const input = {
      site: {
        name: 'Custom',
        description: '',
        publicUrl: '  https://example.com/  ',
        navbarItems: [{ id: 'nav-1', name: 'Docs' }]
      },
      security: { checkExternalFile: false },
      providers: { documentParse: { provider: 'customPdf', customPdf: { price: 0 } } },
      performance: { workflow: { parallelMaxConcurrency: 10000 } },
      subservice: { agentSandbox: { enabled: true } }
    };
    await fs.writeFile(filePath, JSON.stringify(input));
    await expect(defaultConfig.readDefaultInstanceConfig(filePath)).resolves.toEqual({
      ...input,
      site: {
        ...input.site,
        publicUrl: 'https://example.com'
      }
    });
  });

  it.each([
    '{invalid-json: secret-value}',
    '[]',
    'null',
    '{"feConfigs":{"systemTitle":"secret-value"}}',
    '{"proEnv":{"teamMode":"multi"}}',
    '{"feature":{"unknownFlag":true}}',
    '{"site":{"name":123}}',
    '{"security":{"checkExternalFile":"false"}}',
    '{"security":{"allowedOrigins":[123]}}',
    '{"site":{"navbarItems":[{}]}}',
    JSON.stringify({
      site: {
        navbarItems: Array.from({ length: 21 }, (_, index) => ({
          id: `nav-${index}`,
          name: `Nav ${index}`
        }))
      }
    }),
    '{"storage":{"downloadMode":"invalid-mode"}}',
    '{"providers":{"documentParse":{"customPdf":{"price":-1,"key":"secret-value"}}}}',
    '{"auth":{"loginProviders":{"github":{"secret":123}}}}',
    '{"auth":{"loginProviders":{"github":{"secret":{"secret":"secret-value"}}}}}'
  ])(
    'rejects malformed JSON, unknown scopes/keys, dirty field/array types, and invalid secrets without leaking secret values',
    async (content) => {
      await fs.writeFile(filePath, content);
      let caught: unknown;
      try {
        await defaultConfig.readDefaultInstanceConfig(filePath);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      const message = (caught as Error).message;
      expect(message).toContain('Invalid defaultConfig.json');
      expect(message).not.toContain('secret-value');
    }
  );

  it.each([null, 'boom', { code: 'EACCES' }])(
    'does not silently ignore a file read failure or non-object rejection (%o)',
    async (rejection) => {
      vi.spyOn(fs, 'readFile').mockRejectedValueOnce(rejection);
      await expect(defaultConfig.readDefaultInstanceConfig(filePath)).rejects.toThrow(
        'Unable to read defaultConfig.json'
      );
    }
  );
});

describe('first instance configuration initialization', () => {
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

  it('prunes defaults while recording explicitDefaultPaths and skips reading when initialized', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fastgpt-init-config-'));
    const filePath = path.join(directory, 'defaultConfig.json');
    try {
      await fs.writeFile(
        filePath,
        JSON.stringify({
          site: { name: 'File title', docUrl: 'https://docs.example.test' },
          security: { checkExternalFile: false, fileUrlWhitelist: ['example.test'] },
          providers: { documentParse: { customPdf: { price: 0 } } }
        })
      );

      const created = await defaultConfig.ensureDefaultInstanceConfigInitialized(filePath);
      expect(created).toHaveLength(SYSTEM_INSTANCE_CONFIG_DOMAINS.length);

      const site = await findOneSystemInstanceConfigDoc({ domain: 'site' });
      expect(site?.overrides).toEqual({
        name: 'File title',
        docUrl: 'https://docs.example.test'
      });
      const security = await findOneSystemInstanceConfigDoc({ domain: 'security' });
      expect(security?.explicitDefaultPaths).toContain('checkExternalFile');
      const providers = await findOneSystemInstanceConfigDoc({ domain: 'providers' });
      expect(providers?.overrides).toEqual({});
      expect(providers?.explicitDefaultPaths).toContain('documentParse.customPdf.price');
      expect(await countSystemInstanceConfigDocs()).toBe(SYSTEM_INSTANCE_CONFIG_DOMAINS.length);

      const readFileSpy = vi.spyOn(fs, 'readFile');
      await expect(defaultConfig.ensureDefaultInstanceConfigInitialized(filePath)).resolves.toEqual(
        []
      );
      expect(readFileSpy).not.toHaveBeenCalled();
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('skips the initial file import as soon as any existing domain is present', async () => {
    await seedSystemInstanceConfigDocs({ domain: 'site', overrides: { name: 'Existing' } });
    const created = await defaultConfig.initializeEmptyInstanceConfig({
      overrides: { site: { name: 'File title' }, feature: { enableTeamModel: true } }
    });
    expect(created).toEqual([]);
    expect(await countSystemInstanceConfigDocs()).toBe(1);
    const site = await findOneSystemInstanceConfigDoc({ domain: 'site' });
    expect(site?.overrides).toEqual({ name: 'Existing' });
  });

  it('initializes all domains once when multiple App instances start concurrently', async () => {
    const plan = defaultConfig.buildDefaultInstanceConfigInitialization({
      site: { name: 'File title' }
    });
    const results = await Promise.all([
      defaultConfig.initializeEmptyInstanceConfig(plan),
      defaultConfig.initializeEmptyInstanceConfig(plan)
    ]);
    expect(results.flat()).toHaveLength(SYSTEM_INSTANCE_CONFIG_DOMAINS.length);
    expect(await countSystemInstanceConfigDocs()).toBe(SYSTEM_INSTANCE_CONFIG_DOMAINS.length);
  });

  it('imports file defaults atomically when Pro creates its scope before App starts', async () => {
    await seedSystemInstanceConfigDocs({
      domain: 'proEnv',
      revision: 7,
      overrides: ProEnvConfigSchema.parse({ teamMode: 'multi' })
    });
    const proBefore = await findOneSystemInstanceConfigDoc({ domain: 'proEnv' });
    expect(proBefore).toMatchObject({
      domain: 'proEnv',
      revision: 7,
      updatedAt: expect.any(Date),
      overrides: {
        teamMode: 'multi',
        ssoUrl: '',
        login2faEnabled: false,
        show_workorder: false,
        show_enterprise_auth: false,
        showWecomConfig: false
      }
    });

    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fastgpt-pro-first-'));
    const filePath = path.join(directory, 'defaultConfig.json');
    try {
      await fs.writeFile(
        filePath,
        JSON.stringify({ site: { docUrl: 'https://docs.example.test' } })
      );

      // 多个 App 同时启动时只能提交一套完整业务域，文件默认值也必须保留且不触碰 Pro scope。
      const results = await Promise.all([
        defaultConfig.ensureDefaultInstanceConfigInitialized(filePath),
        defaultConfig.ensureDefaultInstanceConfigInitialized(filePath)
      ]);
      expect(results.flat()).toHaveLength(SYSTEM_INSTANCE_CONFIG_DOMAINS.length);
      expect(results.flat()).toEqual(expect.arrayContaining([...SYSTEM_INSTANCE_CONFIG_DOMAINS]));
      const docs = await findSystemInstanceConfigDocs();
      expect(docs).toHaveLength(SYSTEM_INSTANCE_CONFIG_DOMAINS.length + 1);
      expect(docs.map((doc) => doc.domain)).toEqual(
        expect.arrayContaining([...SYSTEM_INSTANCE_CONFIG_DOMAINS, 'proEnv'])
      );
      expect(docs.find((doc) => doc.domain === 'site')?.overrides).toEqual({
        docUrl: 'https://docs.example.test'
      });
      expect(await findOneSystemInstanceConfigDoc({ domain: 'proEnv' })).toEqual(proBefore);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('rejects dirty defaultConfig before touching Mongo and accepts strict-type overrides without required consistency', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fastgpt-init-strict-'));
    const filePath = path.join(directory, 'defaultConfig.json');
    try {
      await fs.writeFile(
        filePath,
        JSON.stringify({
          providers: { documentParse: { customPdf: { price: -1, key: 'secret-value' } } }
        })
      );
      await expect(defaultConfig.ensureDefaultInstanceConfigInitialized(filePath)).rejects.toThrow(
        'Invalid defaultConfig.json'
      );
      expect(await countSystemInstanceConfigDocs()).toBe(0);

      expect(() =>
        defaultConfig.buildDefaultInstanceConfigInitialization({
          site: { name: 123 }
        })
      ).toThrow('Invalid defaultConfig.json');

      await expect(
        defaultConfig.initializeEmptyInstanceConfig({
          overrides: {
            auth: { loginProviders: { github: { secret: { secret: 'cipher' } } } }
          }
        })
      ).rejects.toThrow('Invalid defaultConfig.json');
      await expect(
        defaultConfig.initializeEmptyInstanceConfig(
          JSON.parse('{"overrides":{},"explicitDefaultPaths":{"feConfigs":["x"]}}')
        )
      ).rejects.toThrow('Invalid defaultConfig.json');
      expect(await countSystemInstanceConfigDocs()).toBe(0);

      await fs.writeFile(
        filePath,
        JSON.stringify({
          providers: { documentParse: { provider: 'customPdf' } },
          performance: { workflow: { parallelMaxConcurrency: 10000 } },
          subservice: { agentSandbox: { enabled: true } }
        })
      );
      const created = await defaultConfig.ensureDefaultInstanceConfigInitialized(filePath);
      expect(created).toHaveLength(SYSTEM_INSTANCE_CONFIG_DOMAINS.length);
      expect((await findOneSystemInstanceConfigDoc({ domain: 'providers' }))?.overrides).toEqual({
        documentParse: { provider: 'customPdf' }
      });
      expect((await findOneSystemInstanceConfigDoc({ domain: 'performance' }))?.overrides).toEqual({
        workflow: { parallelMaxConcurrency: 10000 }
      });
      expect((await findOneSystemInstanceConfigDoc({ domain: 'subservice' }))?.overrides).toEqual({
        agentSandbox: { enabled: true }
      });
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
    // 初始化失败只回滚新增业务域，不影响事务前已有的 Pro 配置。
    expect(await countSystemInstanceConfigDocs()).toBe(1);
    expect(await findOneSystemInstanceConfigDoc({ domain: 'proEnv' })).toEqual(proBefore);
    await expect(defaultConfig.initializeEmptyInstanceConfig(plan)).resolves.toHaveLength(
      SYSTEM_INSTANCE_CONFIG_DOMAINS.length
    );
    expect(await findOneSystemInstanceConfigDoc({ domain: 'proEnv' })).toEqual(proBefore);
  });
});
