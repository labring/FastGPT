import { toPlainRecord as asRecord } from '@fastgpt/global/common/system/utils';
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import {
  decryptDomainSecrets,
  encryptDomainSecrets
} from '@fastgpt/service/common/system/systemInstanceConfig/secrets';
import {
  clearSystemInstanceConfigCollection,
  findOneSystemInstanceConfigDoc,
  getSystemInstanceConfigCollection,
  seedSystemInstanceConfigDocs
} from '@test/utils/systemInstanceConfigFixture';
import { ProEnvConfigSchema } from '@fastgpt/global/common/system/config/proEnv';
import {
  SYSTEM_INSTANCE_CONFIG_DOMAINS,
  resolveDomainEffectiveConfig,
  type SystemInstanceConfigDomainKey
} from '@fastgpt/global/common/system/config/schema';
import {
  applyInstanceConfigMigration,
  buildLegacyDomainOverrides,
  buildLegacyProOverrides,
  inspectInstanceConfigMigration,
  sanitizeOverridesForSchema,
  type SchemaSanitizedIssue
} from '@/migration/tasks/4180/20261116_migrate_system_configs/service';
import { migrateSystemConfigs } from '@/migration/tasks/4180/20261116_migrate_system_configs';
import { readLegacyInstanceConfigEnv } from '@/migration/tasks/4180/20261116_migrate_system_configs/env';
const getCollection = () => getSystemInstanceConfigCollection();

const logger = {
  info: () => {},
  warn: () => {},
  error: () => {}
};

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('legacy numeric configuration migration', () => {
  it('converts numeric strings across App and Pro sources before domain validation', () => {
    const overrides = buildLegacyDomainOverrides({
      feConfigs: {
        limit: {
          uploadFileMaxSize: '900',
          workflowParallelRunMaxConcurrency: '3',
          exportDatasetLimitMinutes: '0.1'
        }
      },
      systemEnv: {
        datasetParseMaxProcess: ' 4 ',
        vectorMaxProcess: '5',
        qaMaxProcess: '6',
        vlmMaxProcess: '7',
        hnswEfSearch: '80',
        customPdfParse: { price: '0.5' },
        agentSandboxMaxPerTeam: '8'
      },
      legacyEnv: readLegacyInstanceConfigEnv()
    });
    const pro = buildLegacyProOverrides({ auth: { email: { port: '465' } } });
    const warnings: string[] = [];
    const sanitized = sanitizeOverridesForSchema({
      overrides: { ...overrides, auth: pro.auth },
      warnings
    });

    expect(sanitized.performance).toMatchObject({
      dataset: { parseMaxProcess: 4, vectorMaxProcess: 5, qaMaxProcess: 6, vlmMaxProcess: 7 },
      workflow: { parallelMaxConcurrency: 3 }
    });
    expect(sanitized.resource).toMatchObject({
      uploadFileMaxSize: 900,
      exportDatasetLimitMinutes: 0.1
    });
    expect(sanitized.vector).toMatchObject({ hnswEfSearch: 80 });
    expect(sanitized.providers?.documentParse?.customPdf?.price).toBe(0.5);
    expect(sanitized.subservice?.agentSandbox?.common?.maxPerTeam).toBe(8);
    expect(sanitized.auth?.loginProviders?.email?.port).toBe(465);
    expect(warnings).toEqual([]);
  });

  it('preserves numeric zero and explicit null without treating either as missing', () => {
    const overrides = buildLegacyDomainOverrides({
      feConfigs: { limit: { exportDatasetLimitMinutes: '0' } },
      systemEnv: { customPdfParse: { price: 0 }, agentSandboxMaxPerTeam: null }
    });
    expect(overrides.resource?.exportDatasetLimitMinutes).toBe(0);
    expect(overrides.providers?.documentParse?.customPdf?.price).toBe(0);
    expect(overrides.subservice?.agentSandbox?.common?.maxPerTeam).toBeNull();
  });

  it.each([undefined, null, '', '  '])('skips absent numeric configuration: %j', (value) => {
    const overrides = buildLegacyDomainOverrides({
      feConfigs: { limit: { exportDatasetLimitMinutes: value } },
      systemEnv: { customPdfParse: { price: value } }
    });
    expect(overrides.resource?.exportDatasetLimitMinutes).toBeUndefined();
    expect(overrides.providers?.documentParse?.customPdf?.price).toBeUndefined();
  });

  it.each(['invalid', 'NaN', 'Infinity', NaN, Infinity, true, [], ['4'], {}])(
    'retains malformed numeric values without coercing them to zero: %j',
    (value) => {
      const overrides = buildLegacyDomainOverrides({
        feConfigs: { limit: { exportDatasetLimitMinutes: value } },
        systemEnv: { customPdfParse: { price: value } }
      });
      expect(overrides.resource?.exportDatasetLimitMinutes).toEqual(value);
      expect(overrides.providers?.documentParse?.customPdf?.price).toEqual(value);
    }
  );

  it('still reports converted numeric values that violate target domain constraints', () => {
    const overrides = buildLegacyDomainOverrides({
      feConfigs: {},
      systemEnv: { datasetParseMaxProcess: '1.5', customPdfParse: { price: '-1' } }
    });
    const issues: SchemaSanitizedIssue[] = [];
    const sanitized = sanitizeOverridesForSchema({ overrides, warnings: [], issues });
    expect(issues).toEqual(
      expect.arrayContaining([
        { domain: 'performance', path: 'dataset.parseMaxProcess' },
        { domain: 'providers', path: 'documentParse.customPdf.price' }
      ])
    );
    expect(sanitized.performance?.dataset?.parseMaxProcess).toBe(1.5);
    expect(sanitized.providers?.documentParse?.customPdf?.price).toBe(-1);
  });
});

describe('legacy Alipay configuration migration', () => {
  it('ignores the unused V3 endpoint while preserving V2 payment credentials', () => {
    const alipay = {
      APP_ID: 'synthetic-app',
      APP_PRIVATE_KEY: 'synthetic-key',
      APP_CERT_CONTENT: 'synthetic-app-cert',
      ALIPAY_GATEWAY: 'https://gateway.example.test/gateway.do',
      ALIPAY_ROOT_CERT_CONTENT: 'synthetic-root-cert',
      ALIPAY_PUBLIC_CERT_CONTENT: 'synthetic-public-cert',
      ALIPAY_ENDPOINT: 'https://unused.example.test'
    };
    const raw = buildLegacyProOverrides({ pay: { alipay } });
    const warnings: string[] = [];
    const sanitized = sanitizeOverridesForSchema({ overrides: raw, warnings });

    expect(sanitized.commercial?.payment?.alipay).toEqual({
      appId: alipay.APP_ID,
      appPrivateKey: alipay.APP_PRIVATE_KEY,
      appCertContent: alipay.APP_CERT_CONTENT,
      gateway: alipay.ALIPAY_GATEWAY,
      rootCertContent: alipay.ALIPAY_ROOT_CERT_CONTENT,
      publicCertContent: alipay.ALIPAY_PUBLIC_CERT_CONTENT
    });
    expect(warnings).toEqual([]);
  });
});

describe('legacy CORS allowlist migration', () => {
  beforeEach(async () => {
    await clearSystemInstanceConfigCollection();
  });

  it.each([100, 101])(
    'preserves all %i configured origins instead of allowing every origin',
    async (count) => {
      const origins = Array.from(
        { length: count },
        (_, index) => `https://origin-${index}.example.test`
      );
      const warnings: string[] = [];
      const raw = buildLegacyDomainOverrides({
        feConfigs: {},
        systemEnv: {},
        legacyEnv: { ...readLegacyInstanceConfigEnv(), ALLOWED_ORIGINS: origins.join(',') }
      });
      const overrides = sanitizeOverridesForSchema({ overrides: raw, warnings });
      await applyInstanceConfigMigration({ overrides, logger });
      const doc = await findOneSystemInstanceConfigDoc({ domain: 'security' });
      const effective = resolveDomainEffectiveConfig({
        domain: 'security',
        overrides: doc?.overrides
      });
      expect(effective.allowedOrigins).toEqual(origins);
      expect(warnings).toEqual([]);
    }
  );
});

describe('sanitizeOverridesForSchema', () => {
  it('retains invalid legacy subservice URLs with path-only warnings', () => {
    const warnings: string[] = [];
    const issues: SchemaSanitizedIssue[] = [];
    const overrides = sanitizeOverridesForSchema({
      overrides: {
        subservice: {
          codeSandbox: { enabled: true, url: 'https://user:secret@sandbox.test', token: 'secret' },
          mcp: { enabled: true, sseProxyUrl: 'https://mcp.test?private=secret' }
        }
      },
      warnings,
      issues
    });
    expect(overrides.subservice?.codeSandbox?.url).toBe('https://user:secret@sandbox.test');
    expect(overrides.subservice?.mcp?.sseProxyUrl).toBe('https://mcp.test?private=secret');
    expect(issues).toEqual(
      expect.arrayContaining([
        { domain: 'subservice', path: 'codeSandbox.url' },
        { domain: 'subservice', path: 'mcp.sseProxyUrl' }
      ])
    );
    expect(JSON.stringify(warnings)).not.toContain('secret');
  });
  it('retains undersized sandbox storage alongside valid siblings', () => {
    const warnings: string[] = [];
    const issues: SchemaSanitizedIssue[] = [];
    const overrides = sanitizeOverridesForSchema({
      overrides: {
        subservice: {
          agentSandbox: { common: { storageSizeGi: 0.1, memoryMiB: 4096 } }
        }
      },
      warnings,
      issues
    });

    expect(issues).toContainEqual({
      domain: 'subservice',
      path: 'agentSandbox.common.storageSizeGi'
    });
    expect(warnings.some((warning) => warning.includes('agentSandbox.common.storageSizeGi'))).toBe(
      true
    );
    const config = resolveDomainEffectiveConfig({
      domain: 'subservice',
      overrides: overrides.subservice,
      options: { strict: false }
    });
    expect(config.agentSandbox.common.storageSizeGi).toBe(0.1);
    expect(config.agentSandbox.common.memoryMiB).toBe(4096);
  });

  it('rounds legacy fractional AGENT_SANDBOX_STORAGE_SIZE_GI >= 1 up to integer GiB for both storage limits', () => {
    const overrides = buildLegacyDomainOverrides({
      feConfigs: {},
      systemEnv: {},
      legacyEnv: { AGENT_SANDBOX_STORAGE_SIZE_GI: '1.5' }
    });
    expect(overrides.subservice?.agentSandbox?.common).toEqual({
      storageSizeGi: 2,
      devStorageSizeGi: 2
    });
    const warnings: string[] = [];
    const issues: SchemaSanitizedIssue[] = [];
    const sanitized = sanitizeOverridesForSchema({ overrides, warnings, issues });
    expect(warnings).toEqual([]);
    expect(issues).toEqual([]);
    expect(sanitized.subservice?.agentSandbox?.common).toEqual({
      storageSizeGi: 2,
      devStorageSizeGi: 2
    });
  });

  it('preserves enabled subservice provider settings during 4.17 sanitization before proxy backfill', () => {
    const warnings: string[] = [];
    const issues: SchemaSanitizedIssue[] = [];
    const overrides = sanitizeOverridesForSchema({
      overrides: {
        subservice: {
          agentSandbox: {
            enabled: true,
            opensandbox: { baseUrl: 'https://sandbox.example.test' }
          }
        }
      },
      warnings,
      issues
    });

    expect(issues.length).toBeGreaterThan(0);
    expect(warnings.length).toBeGreaterThan(0);
    expect(overrides.subservice).toEqual({
      agentSandbox: {
        enabled: true,
        opensandbox: { baseUrl: 'https://sandbox.example.test' }
      }
    });
  });

  it('retains values that violate tightened constraints and reports their paths', () => {
    const warnings: string[] = [];
    const issues: SchemaSanitizedIssue[] = [];
    // maxLoginSession 收紧为 positiveInteger，历史 env 允许 0
    const result = sanitizeOverridesForSchema({
      overrides: {
        security: { maxLoginSession: 0, csrfEnabled: false }
      },
      warnings,
      issues
    });

    expect(result.security?.maxLoginSession).toBe(0);
    // 合法项保留
    expect(result.security?.csrfEnabled).toBe(false);
    expect(warnings.some((w) => w.includes('maxLoginSession'))).toBe(true);
    expect(issues).toContainEqual({ domain: 'security', path: 'maxLoginSession' });
  });

  it('keeps valid overrides untouched with no warnings', () => {
    const warnings: string[] = [];
    const issues: SchemaSanitizedIssue[] = [];
    const result = sanitizeOverridesForSchema({
      overrides: { security: { maxLoginSession: 20, csrfEnabled: true } },
      warnings,
      issues
    });

    expect(result.security).toEqual({ maxLoginSession: 20, csrfEnabled: true });
    expect(warnings).toEqual([]);
    expect(issues).toEqual([]);
  });

  it('reports cross-field conflicts without deleting either leaf', () => {
    const warnings: string[] = [];
    const issues: SchemaSanitizedIssue[] = [];
    // performance superRefine：parallelMaxConcurrency 不得大于 maxLoopTimes。
    // maxLoopTimes=200 合法（默认并发 10 仍满足约束），仅提交的 500 越界。
    const result = sanitizeOverridesForSchema({
      overrides: {
        performance: { workflow: { maxLoopTimes: 200, parallelMaxConcurrency: 500 } }
      },
      warnings,
      issues
    });

    const workflow = (result.performance as any)?.workflow ?? {};
    expect(workflow.maxLoopTimes).toBe(200);
    // 历史值保留，管理员在保存时修复关联约束。
    expect(workflow.parallelMaxConcurrency).toBe(500);
    expect(warnings.some((w) => w.includes('parallelMaxConcurrency'))).toBe(true);
    expect(issues).toContainEqual({
      domain: 'performance',
      path: 'workflow.parallelMaxConcurrency'
    });
  });

  it('retains a malformed domain and reports its path', () => {
    const warnings: string[] = [];
    const issues: SchemaSanitizedIssue[] = [];
    const result = sanitizeOverridesForSchema({
      overrides: { site: 'not-an-object' } as any,
      warnings,
      issues
    });

    expect(result.site).toBe('not-an-object');
    expect(issues).toEqual([{ domain: 'site' }]);
    expect(warnings.some((w) => w.includes('site'))).toBe(true);
  });
});

describe('applyInstanceConfigMigration (per-domain idempotency)', () => {
  beforeEach(async () => {
    await clearSystemInstanceConfigCollection();
  });

  afterEach(() => vi.unstubAllEnvs());

  it('creates missing domains and never overwrites existing documents on rerun', async () => {
    const overrides = {
      site: { name: 'Migrated Site' },
      auth: { teamMode: 'multi' as const }
    };

    const first = await applyInstanceConfigMigration({ overrides, logger });
    expect(first.migratedCount).toBe(SYSTEM_INSTANCE_CONFIG_DOMAINS.length);

    // 模拟管理员在首次迁移后修改了 site 配置
    await getCollection().updateOne(
      { domain: 'site' },
      { $set: { 'overrides.name': 'Admin Edited' }, $inc: { revision: 1 } }
    );

    // 重跑：绝不覆盖已存在文档，返回值只统计真正新建的域
    const rerun = await applyInstanceConfigMigration({ overrides, logger });
    expect(rerun.migratedCount).toBe(0);
    expect(rerun.domains).toEqual([]);

    const siteDoc = await findOneSystemInstanceConfigDoc({ domain: 'site' });
    expect(asRecord(siteDoc?.overrides).name).toBe('Admin Edited');
    expect(siteDoc?.revision).toBe(2);
  });

  it('backfills domains left missing by a partial write failure', async () => {
    const overrides = {
      site: { name: 'Migrated Site' },
      auth: { teamMode: 'multi' as const }
    };

    // 模拟部分写入失败：仅 site 落库
    await seedSystemInstanceConfigDocs({
      domain: 'site',
      schemaVersion: 1,
      revision: 1,
      overrides: overrides.site,
      updatedBy: { actor: 'migration' }
    });

    const inspection = await inspectInstanceConfigMigration();
    expect(inspection.existingDomainCount).toBe(1);

    // apply 按域补写缺失的 auth，而不是整体跳过；其余空 domain 也要初始化，满足 Pro 启动断言。
    const result = await applyInstanceConfigMigration({ overrides, logger });
    expect(result.domains).toHaveLength(SYSTEM_INSTANCE_CONFIG_DOMAINS.length - 1);
    expect(result.domains).toContain('auth');

    const authDoc = await findOneSystemInstanceConfigDoc({ domain: 'auth' });
    expect(asRecord(authDoc?.overrides).teamMode).toBe('multi');
    expect(asRecord(authDoc?.updatedBy).actor).toBe('migration');
  });

  it('counts only business domains and preserves Pro configuration when backfilling', async () => {
    await seedSystemInstanceConfigDocs({
      domain: 'proEnv',
      revision: 7,
      overrides: ProEnvConfigSchema.parse({
        teamMode: 'multi',
        ssoUrl: 'https://sso.example.test',
        show_workorder: true
      })
    });
    const proBefore = await findOneSystemInstanceConfigDoc({ domain: 'proEnv' });
    await seedSystemInstanceConfigDocs({
      domain: 'site',
      revision: 1,
      overrides: { name: 'Admin Site' }
    });

    const before = await inspectInstanceConfigMigration();
    expect(before.existingDomainCount).toBe(1);
    expect(before.missingDomainCount).toBe(SYSTEM_INSTANCE_CONFIG_DOMAINS.length - 1);
    expect(before.initialization).toBeUndefined();

    const overrides = {
      site: { name: 'Legacy Site', docUrl: 'https://docs.example.test' },
      auth: { teamMode: 'multi' as const }
    };
    const result = await applyInstanceConfigMigration({ overrides, logger });
    expect(result.createdDomains).toHaveLength(SYSTEM_INSTANCE_CONFIG_DOMAINS.length - 1);
    expect(result.backfilledDomains).toEqual(['site']);
    expect(result.backfilledPaths).toEqual(['site.docUrl']);
    const site = await findOneSystemInstanceConfigDoc({ domain: 'site' });
    expect(site?.overrides).toEqual({ name: 'Admin Site', docUrl: 'https://docs.example.test' });

    const rerun = await applyInstanceConfigMigration({ overrides, logger });
    expect(rerun.domains).toEqual([]);
    const after = await inspectInstanceConfigMigration();
    expect(after.existingDomainCount).toBe(SYSTEM_INSTANCE_CONFIG_DOMAINS.length);
    expect(after.missingDomainCount).toBe(0);
    expect(await findOneSystemInstanceConfigDoc({ domain: 'proEnv' })).toEqual(proBefore);
  });

  it('inspect reports missingDomainCount against migration target domains', async () => {
    // 显式提供待迁移连接，避免测试依赖运行环境里的可选配置。
    vi.stubEnv('CODE_SANDBOX_URL', 'https://sandbox.example.test');
    const before = await inspectInstanceConfigMigration();
    expect(before.existingDomainCount).toBe(0);
    const targetDomainCount = Object.keys(before.overrides).length;
    expect(targetDomainCount).toBeGreaterThan(0);
    // 完成条件按全部 Domain 判断：没有 legacy overrides 的默认域也必须落库，
    // 否则 Pro 的 11 域启动断言会失败。
    expect(before.missingDomainCount).toBe(SYSTEM_INSTANCE_CONFIG_DOMAINS.length);

    // 写入目标集合为空时 inspect 统计出的缺失域
    await applyInstanceConfigMigration({ overrides: before.overrides, logger });
    const after = await inspectInstanceConfigMigration();
    expect(after.existingDomainCount).toBe(SYSTEM_INSTANCE_CONFIG_DOMAINS.length);
    expect(after.missingDomainCount).toBe(0);
    // 迁移写完后不应再有待补字段，否则任务每轮启动都会重复写入
    expect(after.pendingBackfillDomainCount).toBe(0);
    expect(after.pendingBackfillPaths).toEqual([]);
  });

  it('inspect reports field-level gaps inside an existing domain', async () => {
    vi.stubEnv('CODE_SANDBOX_URL', 'https://sandbox.example.test');
    const target = await inspectInstanceConfigMigration();
    const [domain] = Object.keys(target.overrides) as SystemInstanceConfigDomainKey[];
    expect(domain).toBeDefined();

    // 该域已落库但 overrides 为空：客户已配置的环境变量还没进库
    await seedSystemInstanceConfigDocs({
      domain,
      schemaVersion: 1,
      revision: 1,
      overrides: {}
    });

    const inspection = await inspectInstanceConfigMigration();
    // 该域已存在，但其余默认域仍未落库：缺失域计数覆盖全部 Domain
    expect(inspection.missingDomainCount).toBe(SYSTEM_INSTANCE_CONFIG_DOMAINS.length - 1);
    expect(inspection.pendingBackfillDomainCount).toBe(1);
    expect(inspection.pendingBackfillPaths.length).toBeGreaterThan(0);
    expect(inspection.pendingBackfillPaths.every((path) => path.startsWith(`${domain}.`))).toBe(
      true
    );
  });
});

describe('applyInstanceConfigMigration (field-level backfill)', () => {
  beforeEach(async () => {
    await clearSystemInstanceConfigCollection();
  });

  it('backfills beside an encrypted secret without mistaking it for a missing object', async () => {
    const stored = encryptDomainSecrets({
      domain: 'auth',
      data: {
        loginProviders: { github: { secret: 'admin-secret' } }
      }
    });
    await seedSystemInstanceConfigDocs({ domain: 'auth', revision: 1, overrides: stored });

    await applyInstanceConfigMigration({
      overrides: {
        auth: {
          loginProviders: {
            github: { clientId: 'legacy-client', secret: 'legacy-secret' },
            google: { secret: 'legacy-google-secret' }
          }
        }
      },
      logger
    });
    const after = await findOneSystemInstanceConfigDoc({ domain: 'auth' });
    expect(asRecord(asRecord(asRecord(after?.overrides).loginProviders).github).secret).toEqual(
      stored.loginProviders.github.secret
    );
    expect(asRecord(asRecord(asRecord(after?.overrides).loginProviders).google).secret).toEqual({
      secret: expect.any(String)
    });
    expect(decryptDomainSecrets('auth', after?.overrides).loginProviders).toEqual({
      github: { clientId: 'legacy-client', secret: 'admin-secret' },
      google: { secret: 'legacy-google-secret' }
    });
    await applyInstanceConfigMigration({
      overrides: { auth: { loginProviders: { github: { secret: 'legacy-secret' } } } },
      logger
    });
    const replayed = await findOneSystemInstanceConfigDoc({ domain: 'auth' });
    expect(replayed?.overrides).toEqual(after?.overrides);
    expect(replayed?.revision).toBe(after?.revision);
  });

  it('backfills only missing fields into an existing domain and keeps existing values', async () => {
    await seedSystemInstanceConfigDocs({
      domain: 'site',
      schemaVersion: 1,
      revision: 1,
      overrides: { name: 'Admin Site', favicon: '/admin.ico' },
      updatedBy: { actor: 'admin' }
    });

    const result = await applyInstanceConfigMigration({
      overrides: {
        site: { name: 'Env Site', favicon: '/env.ico', docUrl: 'https://env.example.com' },
        auth: { teamMode: 'multi' }
      },
      logger
    });

    // site 只补缺，auth 与其他空 domain 初始化
    expect(result.createdDomains).toHaveLength(SYSTEM_INSTANCE_CONFIG_DOMAINS.length - 1);
    expect(result.createdDomains).toContain('auth');
    expect(result.backfilledDomains).toEqual(['site']);
    expect(result.backfilledPaths).toEqual(['site.docUrl']);

    const siteDoc = await findOneSystemInstanceConfigDoc({ domain: 'site' });
    expect(siteDoc?.overrides).toEqual({
      name: 'Admin Site',
      favicon: '/admin.ico',
      docUrl: 'https://env.example.com'
    });
    expect(siteDoc?.revision).toBe(2);
    // 回填不抢署名：该域最后仍是管理员保存的
    expect(asRecord(siteDoc?.updatedBy).actor).toBe('admin');
  });

  it('backfills nested missing leaves and treats arrays as atomic values', async () => {
    await seedSystemInstanceConfigDocs({
      domain: 'auth',
      schemaVersion: 1,
      revision: 1,
      overrides: {
        sso: { title: 'Admin SSO' },
        fastLogin: []
      }
    });

    await applyInstanceConfigMigration({
      overrides: {
        auth: {
          sso: { title: 'Env SSO', autoLogin: true },
          fastLogin: [{ key: 'sso', authUrl: 'https://sso.example.com' }],
          openApiKeyMaxCount: 200
        }
      },
      logger
    });

    const doc = await findOneSystemInstanceConfigDoc({ domain: 'auth' });
    // 嵌套对象逐叶子补缺：已有叶子保持原值，缺失叶子补写
    expect(asRecord(doc?.overrides).sso).toEqual({
      title: 'Admin SSO',
      autoLogin: true
    });
    // 数组按原子值处理：管理员显式清空后不会被迁移重新填回
    expect(asRecord(doc?.overrides).fastLogin).toEqual([]);
    expect(asRecord(doc?.overrides).openApiKeyMaxCount).toBe(200);
  });

  it('does not touch a domain when nothing is missing (no revision bump)', async () => {
    await seedSystemInstanceConfigDocs({
      domain: 'site',
      schemaVersion: 1,
      revision: 7,
      overrides: { name: 'Keep', docUrl: 'https://keep.example.com' }
    });

    const result = await applyInstanceConfigMigration({
      overrides: { site: { name: 'Env', docUrl: 'https://env.example.com' } },
      logger
    });

    // site 无写入；其余空 domain 只做初始化，不影响该域的 revision 与幂等判定。
    expect(result.domains).toHaveLength(SYSTEM_INSTANCE_CONFIG_DOMAINS.length - 1);
    expect(result.domains).not.toContain('site');
    expect(result.backfilledPaths).toEqual([]);

    const doc = await findOneSystemInstanceConfigDoc({ domain: 'site' });
    // 无写入就不递增 revision，避免无意义地打断管理员的乐观锁
    expect(doc?.revision).toBe(7);
    expect(doc?.overrides).toEqual({ name: 'Keep', docUrl: 'https://keep.example.com' });
  });

  it('backfills conflicting legacy leaves without overwriting administrator values', async () => {
    // 冲突由保存边界约束；迁移补齐旧值并保留管理员的并发配置。
    await seedSystemInstanceConfigDocs({
      domain: 'performance',
      schemaVersion: 1,
      revision: 1,
      overrides: { workflow: { parallelMaxConcurrency: 100 } }
    });

    const warn = vi.fn();
    const inspection = await inspectInstanceConfigMigration();
    const result = await applyInstanceConfigMigration({
      overrides: {
        ...inspection.overrides,
        performance: {
          ...inspection.overrides.performance,
          workflow: { maxRunTimes: 600, maxLoopTimes: 20 },
          dataset: { parseMaxProcess: 12 }
        }
      },
      logger: { ...logger, warn }
    });

    // 所有缺失字段均回填，告警不作为显式清空标记。
    expect(result.backfilledDomains).toEqual(['performance']);
    expect(result.backfilledPaths).toContain('performance.workflow.maxRunTimes');
    expect(result.backfilledPaths).toContain('performance.dataset.parseMaxProcess');
    expect(result.backfilledPaths).toContain('performance.workflow.maxLoopTimes');
    expect(result.backfillSkippedPaths).toEqual([]);

    const doc = await findOneSystemInstanceConfigDoc({ domain: 'performance' });
    expect(asRecord(doc?.overrides).workflow).toEqual({
      parallelMaxConcurrency: 100,
      maxRunTimes: 600,
      maxLoopTimes: 20
    });
    expect(asRecord(asRecord(doc?.overrides).dataset).parseMaxProcess).toBe(12);
    expect(doc?.explicitDefaultPaths).not.toContain('workflow.maxLoopTimes');
    expect(doc?.explicitDefaultPaths).not.toContain('workflow.maxRunTimes');

    // 终验：inspect 不再认为该字段缺失
    const inspect = await inspectInstanceConfigMigration();
    expect(inspect.pendingBackfillDomainCount).toBe(0);
    expect(inspect.pendingBackfillPaths).toEqual([]);
  });

  it('is idempotent: rerunning after a backfill writes nothing', async () => {
    await seedSystemInstanceConfigDocs({
      domain: 'site',
      schemaVersion: 1,
      revision: 1,
      overrides: { name: 'Admin' }
    });

    const first = await applyInstanceConfigMigration({
      overrides: { site: { name: 'Env', docUrl: 'https://env.example.com' } },
      logger
    });
    expect(first.backfilledDomains).toEqual(['site']);

    const afterFirst = await findOneSystemInstanceConfigDoc({ domain: 'site' });
    const second = await applyInstanceConfigMigration({
      overrides: { site: { name: 'Env', docUrl: 'https://env.example.com' } },
      logger
    });

    expect(second.domains).toEqual([]);
    const afterSecond = await findOneSystemInstanceConfigDoc({ domain: 'site' });
    expect(afterSecond?.revision).toBe(afterFirst?.revision);
    expect(afterSecond?.overrides).toEqual(afterFirst?.overrides);
  });

  it('preserves explicit default metadata past 200 entries while retaining conflicting values', async () => {
    const legacyMarkers = Array.from({ length: 205 }, (_, i) => `legacy.marker.${i}`);
    await seedSystemInstanceConfigDocs({
      domain: 'performance',
      schemaVersion: 1,
      revision: 1,
      overrides: { workflow: { parallelMaxConcurrency: 100 } },
      explicitDefaultPaths: legacyMarkers
    });

    await applyInstanceConfigMigration({
      overrides: {
        performance: {
          workflow: { maxLoopTimes: 20 }
        }
      },
      explicitDefaultPaths: {
        performance: ['dataset.parseMaxProcess']
      },
      logger
    });

    const doc = await findOneSystemInstanceConfigDoc({ domain: 'performance' });
    expect(doc?.explicitDefaultPaths).not.toContain('workflow.maxLoopTimes');
    expect(asRecord(asRecord(doc?.overrides).workflow).maxLoopTimes).toBe(20);
    expect(doc?.explicitDefaultPaths).toContain('dataset.parseMaxProcess');
    expect(doc?.explicitDefaultPaths).toHaveLength(206);

    // 重跑同一计划验证标记幂等；inspect 只读取真实旧来源，不接受测试计划参数。
    const rerun = await applyInstanceConfigMigration({
      overrides: {
        performance: {
          workflow: { maxLoopTimes: 20 }
        }
      },
      explicitDefaultPaths: {
        performance: ['dataset.parseMaxProcess']
      },
      logger
    });
    expect(rerun.domains).toEqual([]);
  });

  it('inserts and backfills enabled subservice config before proxy backfill completes', async () => {
    const first = await applyInstanceConfigMigration({
      overrides: {
        subservice: {
          agentSandbox: {
            enabled: true,
            opensandbox: { baseUrl: 'https://opensandbox.example.test' }
          }
        }
      },
      logger
    });
    expect(first.domains).toContain('subservice');

    const backfill = await applyInstanceConfigMigration({
      overrides: {
        subservice: {
          codeSandbox: { url: 'https://code.example.test' },
          agentSandbox: {
            enabled: true,
            opensandbox: { baseUrl: 'https://opensandbox.example.test' }
          }
        }
      },
      logger
    });
    expect(backfill.backfilledDomains).toEqual(['subservice']);

    const doc = await findOneSystemInstanceConfigDoc({ domain: 'subservice' });
    expect(doc?.overrides).toMatchObject({
      codeSandbox: { url: 'https://code.example.test' },
      agentSandbox: {
        enabled: true,
        opensandbox: { baseUrl: 'https://opensandbox.example.test' }
      }
    });
    expect(doc?.explicitDefaultPaths ?? []).not.toContain('codeSandbox.url');
  });

  it('warns on invalid subservice proxy/enabled constraints while retaining all values for repair', () => {
    const overrides = {
      subservice: {
        codeSandbox: { enabled: true, url: 'https://code.example.test', token: 'code-token' },
        agentSandbox: {
          enabled: true,
          opensandbox: { baseUrl: 'https://opensandbox.example.test' },
          proxy: {
            wsUrl: 'https://wrong-protocol.test',
            previewUrl: 'https://preview.example.test',
            secret: 'proxy_secret_32_characters_minimum'
          }
        }
      }
    };
    const warnings: string[] = [];
    const issues: SchemaSanitizedIssue[] = [];
    const sanitized = sanitizeOverridesForSchema({ overrides, warnings, issues });

    expect(warnings).toContain(
      'subservice.agentSandbox.proxy.wsUrl 配置不满足保存校验，已保留原值'
    );
    expect(issues).toContainEqual({
      domain: 'subservice',
      path: 'agentSandbox.proxy.wsUrl'
    });
    expect(sanitized.subservice).toEqual(overrides.subservice);
  });
});

describe('upgraded deployment migration end-to-end (process.env -> DB)', () => {
  beforeEach(async () => {
    await clearSystemInstanceConfigCollection();
  });

  const runFullMigration = () =>
    migrateSystemConfigs({
      migrationId: '20261116_migrate_system_configs',
      runId: 'service-test-run',
      signal: new AbortController().signal,
      getCheckpoint: async () => undefined,
      getFailedRecords: async () => [],
      reportFailedRecords: async () => undefined,
      saveCheckpoint: async () => undefined,
      reportProgress: async () => undefined,
      assertActive: async () => undefined,
      fail: async (error) => {
        throw new Error(error.message);
      },
      logger
    });

  it('preserves agentSandbox.enabled when upgrading via Helm/Compose env without AGENT_SANDBOX_PROVIDER', async () => {
    vi.stubEnv('AGENT_SANDBOX_PROVIDER', undefined);
    vi.stubEnv('AGENT_SANDBOX_OPENSANDBOX_BASEURL', 'http://fgc-opensandbox-server:8090');
    vi.stubEnv('AGENT_SANDBOX_OPENSANDBOX_API_KEY', 'osb_generated_key');
    vi.stubEnv('AGENT_SANDBOX_OPENSANDBOX_IMAGE', 'fastgpt-agent-sandbox:v0.5.0');
    vi.stubEnv('AGENT_SANDBOX_OPENSANDBOX_VOLUME_MANAGER_URL', 'http://volume-manager:8081');
    vi.stubEnv('AGENT_SANDBOX_OPENSANDBOX_VOLUME_MANAGER_TOKEN', 'vm_generated_token');
    vi.stubEnv('AGENT_SANDBOX_PROXY_URL', 'wss://proxy.upgraded.test');
    vi.stubEnv('AGENT_SANDBOX_PREVIEW_PROXY_URL', 'https://preview.upgraded.test');
    vi.stubEnv('AGENT_SANDBOX_PROXY_SECRET', 'proxy_generated_secret_32_characters_min');

    await runFullMigration();

    const doc = await findOneSystemInstanceConfigDoc({ domain: 'subservice' });
    const resolved = resolveDomainEffectiveConfig({
      domain: 'subservice',
      overrides: decryptDomainSecrets('subservice', doc?.overrides)
    });
    expect(resolved.agentSandbox.enabled).toBe(true);
    expect(resolved.agentSandbox.proxy).toEqual({
      wsUrl: 'wss://proxy.upgraded.test',
      previewUrl: 'https://preview.upgraded.test',
      secret: 'proxy_generated_secret_32_characters_min'
    });
    expect(resolved.agentSandbox.opensandbox.baseUrl).toBe('http://fgc-opensandbox-server:8090');
  });

  it('keeps agentSandbox disabled when required opensandbox credentials or image are missing in env', async () => {
    vi.stubEnv('AGENT_SANDBOX_PROVIDER', 'opensandbox');
    vi.stubEnv('AGENT_SANDBOX_OPENSANDBOX_BASEURL', 'http://fgc-opensandbox-server:8090');
    vi.stubEnv('AGENT_SANDBOX_OPENSANDBOX_API_KEY', '');
    vi.stubEnv('AGENT_SANDBOX_OPENSANDBOX_IMAGE', '');
    vi.stubEnv('AGENT_SANDBOX_OPENSANDBOX_VOLUME_MANAGER_URL', '');
    vi.stubEnv('AGENT_SANDBOX_OPENSANDBOX_VOLUME_MANAGER_TOKEN', '');
    vi.stubEnv('AGENT_SANDBOX_PROXY_URL', 'wss://proxy.upgraded.test');
    vi.stubEnv('AGENT_SANDBOX_PREVIEW_PROXY_URL', 'https://preview.upgraded.test');
    vi.stubEnv('AGENT_SANDBOX_PROXY_SECRET', 'proxy_generated_secret_32_characters_min');

    await runFullMigration();

    const doc = await findOneSystemInstanceConfigDoc({ domain: 'subservice' });
    const resolved = resolveDomainEffectiveConfig({
      domain: 'subservice',
      overrides: decryptDomainSecrets('subservice', doc?.overrides)
    });
    expect(resolved.agentSandbox.enabled).toBe(false);
  });

  it('keeps agentSandbox disabled when upgrading with legacy .env.template placeholder values', async () => {
    vi.stubEnv('AGENT_SANDBOX_PROVIDER', undefined);
    vi.stubEnv('AGENT_SANDBOX_OPENSANDBOX_BASEURL', 'http://localhost:8090');
    vi.stubEnv('AGENT_SANDBOX_OPENSANDBOX_API_KEY', 'osb_generated_key');
    vi.stubEnv('AGENT_SANDBOX_OPENSANDBOX_IMAGE', 'ghcr.io/fastgpt/sandbox:latest');
    vi.stubEnv('AGENT_SANDBOX_OPENSANDBOX_VOLUME_MANAGER_URL', 'http://fgc-volume-manager:3010');
    vi.stubEnv('AGENT_SANDBOX_OPENSANDBOX_VOLUME_MANAGER_TOKEN', 'vm_generated_token');
    vi.stubEnv('AGENT_SANDBOX_PROXY_URL', 'ws://localhost:3006');
    vi.stubEnv('AGENT_SANDBOX_PREVIEW_PROXY_URL', 'http://localhost:3006');
    vi.stubEnv('AGENT_SANDBOX_PROXY_SECRET', 'default_fastgpt_agent_sandbox_proxy_secret');

    await runFullMigration();

    const doc = await findOneSystemInstanceConfigDoc({ domain: 'subservice' });
    const resolved = resolveDomainEffectiveConfig({
      domain: 'subservice',
      overrides: decryptDomainSecrets('subservice', doc?.overrides)
    });
    expect(resolved.agentSandbox.enabled).toBe(false);
  });

  it('preserves disabled state when existing subservice doc had provider=none', async () => {
    await getCollection().insertOne({
      domain: 'subservice',
      schemaVersion: 1,
      revision: 1,
      overrides: {
        agentSandbox: {
          provider: 'none',
          opensandbox: { baseUrl: 'https://sandbox.example.test' }
        }
      },
      explicitDefaultPaths: []
    });

    vi.stubEnv('AGENT_SANDBOX_PROVIDER', undefined);
    vi.stubEnv('AGENT_SANDBOX_OPENSANDBOX_BASEURL', 'http://fgc-opensandbox-server:8090');
    vi.stubEnv('AGENT_SANDBOX_OPENSANDBOX_API_KEY', 'osb_generated_key');
    vi.stubEnv('AGENT_SANDBOX_OPENSANDBOX_IMAGE', 'ghcr.io/fastgpt/sandbox:latest');
    vi.stubEnv('AGENT_SANDBOX_OPENSANDBOX_VOLUME_MANAGER_URL', 'http://fgc-volume-manager:3010');
    vi.stubEnv('AGENT_SANDBOX_OPENSANDBOX_VOLUME_MANAGER_TOKEN', 'vm_generated_token');
    vi.stubEnv('AGENT_SANDBOX_PROXY_URL', 'wss://proxy.upgraded.test');
    vi.stubEnv('AGENT_SANDBOX_PREVIEW_PROXY_URL', 'https://preview.upgraded.test');
    vi.stubEnv('AGENT_SANDBOX_PROXY_SECRET', 'proxy_generated_secret_32_characters_min');

    await runFullMigration();

    const doc = await findOneSystemInstanceConfigDoc({ domain: 'subservice' });
    const resolved = resolveDomainEffectiveConfig({
      domain: 'subservice',
      overrides: decryptDomainSecrets('subservice', doc?.overrides)
    });
    expect(resolved.agentSandbox.enabled).toBe(false);
  });
});
