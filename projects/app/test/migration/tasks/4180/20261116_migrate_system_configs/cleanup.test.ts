import { toPlainRecord as asRecord } from '@fastgpt/global/common/system/utils';
import { readMigrationDomainConfig } from '@/migration/tasks/4180/20261116_migrate_system_configs/validation';
import { describe, expect, it, beforeEach, vi } from 'vitest';
import {
  deprecatedOverridePaths,
  hasDeprecatedOverrides,
  stripDeprecatedOverrides,
  cleanupInstanceConfigDeprecatedFields,
  verifyInstanceConfigDeprecatedFields
} from '@/migration/tasks/4180/20261116_migrate_system_configs/cleanup';
import {
  clearSystemInstanceConfigCollection,
  findOneSystemInstanceConfigDoc,
  getSystemInstanceConfigCollection,
  withSystemInstanceConfigRepoOverride
} from '@test/utils/systemInstanceConfigFixture';
import {
  decryptDomainSecrets,
  encryptDomainSecrets
} from '@fastgpt/service/common/system/systemInstanceConfig/secrets';

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/container')>();
  const { createSystemInstanceConfigContainerMock } =
    await import('@test/utils/systemInstanceConfigFixture');
  return createSystemInstanceConfigContainerMock(actual);
});
const getCollection = () => getSystemInstanceConfigCollection();

const logger = { info: () => {}, warn: () => {}, error: () => {} };

describe('deprecatedOverridePaths', () => {
  it('covers every field removed from the instance config schemas', () => {
    const paths = Object.entries(deprecatedOverridePaths).flatMap(([domain, list]) =>
      (list ?? []).map((path) => `${domain}.${path.join('.')}`)
    );

    expect(paths).toEqual(
      expect.arrayContaining([
        'site.chineseRedirectUrl',
        'site.systemTitle',
        'site.marketplaceUrl',
        'site.openApiDocUrl',
        'security.useIpLimit',
        'performance.streamResume',
        'performance.channel',
        'performance.tracking.batchUpdateTime',
        'performance.dataset.retrievalResultsLimit',
        'performance.chat.logUrl',
        'performance.chat.logInterval',
        'performance.chat.logSourceIdPrefix',
        'storage.downloadRedirectTtlSeconds',
        'storage.redirectTtlSeconds',
        'storage.downloadRedirectEndpoint',
        'feature.showWorkflowBuilder',
        'feature.disableCache',
        'feature.showWorkorder',
        'feature.showEnterpriseAuth',
        'feature.showGit',
        'vector.vqLevel',
        'vector.languageIdentifier',
        'vector.hnswMaxScanTuples',
        'providers.chunk',
        'providers.crm',
        'auth.defaultTeamBasicPermissionsEnabled',
        'auth.loginProviders.dingtalk',
        'auth.loginProviders.sms.login.en',
        'auth.accountCancellation.cancellationSm.en',
        'commercial.payment.alipay.notifyUrl',
        'commercial.billingNotify.paymentReceived',
        'subservice.plugin',
        'subservice.codeSandbox.baseUrl',
        'subservice.aiProxy',
        'subservice.agentSandbox.sealosdevbox',
        'subservice.agentSandbox.provider'
      ])
    );
  });
});

describe('stripDeprecatedOverrides', () => {
  it('removes fixed sandbox limits without changing resources and is idempotent', () => {
    const overrides = {
      agentSandbox: {
        common: {
          entrypointTimeoutSeconds: 5,
          wsMaxMessageBytes: 1024,
          wsMaxFrameBytes: 512,
          cpuCount: 2
        }
      }
    };
    const cleaned = stripDeprecatedOverrides('subservice', overrides);
    expect(cleaned).toEqual({
      overrides: { agentSandbox: { common: { cpuCount: 2 } } },
      removedFieldCount: 3
    });
    expect(overrides.agentSandbox.common.entrypointTimeoutSeconds).toBe(5);
    expect(stripDeprecatedOverrides('subservice', cleaned.overrides)).toEqual({
      overrides: cleaned.overrides,
      removedFieldCount: 0
    });
  });

  it('removes development datasource scope values now managed exclusively by ENV', () => {
    const result = stripDeprecatedOverrides('providers', {
      dataSource: { feishuBaseUrl: 'https://old.example.com' },
      externalProviderWorkflowVariables: []
    });
    expect(result.overrides).toEqual({ externalProviderWorkflowVariables: [] });
    expect(result.removedFieldCount).toBe(1);
  });

  it('removes deprecated leaf fields and keeps the rest untouched', () => {
    const { overrides, removedFieldCount } = stripDeprecatedOverrides('vector', {
      vqLevel: 16,
      languageIdentifier: 'whatlang',
      hnswMaxScanTuples: 100000,
      hnswEfSearch: 200
    });

    expect(overrides).toEqual({ hnswEfSearch: 200 });
    expect(removedFieldCount).toBe(3);
  });

  it('removes retired feature switches while preserving supported settings', () => {
    const input = { showWorkflowBuilder: false, disableCache: true, enableTeamModel: true };
    const first = stripDeprecatedOverrides('feature', input);
    expect(first).toEqual({ overrides: { enableTeamModel: true }, removedFieldCount: 2 });
    expect(input).toEqual({
      showWorkflowBuilder: false,
      disableCache: true,
      enableTeamModel: true
    });
    expect(stripDeprecatedOverrides('feature', first.overrides)).toEqual({
      overrides: { enableTeamModel: true },
      removedFieldCount: 0
    });
  });

  it('drops parent objects that become empty after cleanup', () => {
    const { overrides } = stripDeprecatedOverrides('performance', {
      channel: { wechatConcurrency: 20 },
      chat: { maxQpm: 100, logUrl: 'http://log', logInterval: 5000, logSourceIdPrefix: 'p-' },
      workflow: { maxRunTimes: 700 }
    });

    expect(overrides).toEqual({
      chat: { maxQpm: 100 },
      workflow: { maxRunTimes: 700 }
    });
  });

  it('removes an emptied nested chain across multiple deprecated siblings', () => {
    const { overrides, removedFieldCount } = stripDeprecatedOverrides('auth', {
      loginProviders: {
        sms: {
          login: { zh: '登录', en: 'login' },
          register: { zh: '注册', en: 'register' }
        }
      }
    });

    expect(overrides).toEqual({
      loginProviders: { sms: { login: { zh: '登录' }, register: { zh: '注册' } } }
    });
    expect(removedFieldCount).toBe(2);
  });

  it('removes the whole branch when nothing remains', () => {
    const { overrides } = stripDeprecatedOverrides('providers', {
      chunk: { url: 'https://chunk.example.com', timeoutMinutes: 60 },
      crm: { apiUrl: 'https://crm.example.com' }
    });

    expect(overrides).toEqual({});
  });

  it('is idempotent and does not mutate the input', () => {
    const input = { vqLevel: 32, hnswEfSearch: 100 };

    const first = stripDeprecatedOverrides('vector', input);
    const second = stripDeprecatedOverrides('vector', first.overrides);

    expect(input).toEqual({ vqLevel: 32, hnswEfSearch: 100 });
    expect(second).toEqual({ overrides: { hnswEfSearch: 100 }, removedFieldCount: 0 });
  });

  it('keeps supported fields when no deprecated overrides are present', () => {
    const { overrides, removedFieldCount } = stripDeprecatedOverrides('security', {
      csrfEnabled: true
    });

    expect(overrides).toEqual({ csrfEnabled: true });
    expect(removedFieldCount).toBe(0);
  });
});

describe('hasDeprecatedOverrides', () => {
  it('detects deprecated fields at any depth', () => {
    expect(hasDeprecatedOverrides('storage', { downloadRedirectTtlSeconds: 300 })).toBe(true);
    expect(hasDeprecatedOverrides('storage', { redirectTtlSeconds: 300 })).toBe(true);
    expect(
      hasDeprecatedOverrides('commercial', { billingNotify: { expired: { zh: 'x', en: 'y' } } })
    ).toBe(true);
  });

  it('returns false when only supported fields remain', () => {
    expect(hasDeprecatedOverrides('storage', { fileUrlExpiredDays: 90 })).toBe(false);
    expect(hasDeprecatedOverrides('site', { name: 'AI' })).toBe(false);
    expect(hasDeprecatedOverrides('site', {})).toBe(false);
  });

  it('ignores deprecated fields listed for a different domain', () => {
    // vqLevel 属于 vector，不应在 site 下被判定为残留
    expect(hasDeprecatedOverrides('site', { vqLevel: 32 })).toBe(false);
  });
});

describe('cleanupInstanceConfigDeprecatedFields (integration)', () => {
  // 集合 schema validator 会拒绝含废弃字段的写入，测试必须走原生驱动插入脏数据，
  // 模拟旧版本遗留记录。
  const seedDirtyDoc = async (doc: {
    _id?: string;
    domain?: string;
    revision: number;
    overrides: Record<string, unknown>;
    explicitDefaultPaths?: string[];
  }) => {
    const domain = doc.domain ?? doc._id;
    await getCollection().insertOne({
      domain,
      schemaVersion: 1,
      revision: doc.revision,
      overrides: doc.overrides,
      ...(doc.explicitDefaultPaths ? { explicitDefaultPaths: doc.explicitDefaultPaths } : {}),
      updatedBy: { actor: 'system' },
      createdAt: new Date(),
      updatedAt: new Date()
    });
  };

  beforeEach(async () => {
    await clearSystemInstanceConfigCollection();
  });

  it('removes the unused Alipay endpoint without losing payment credentials or rewriting on replay', async () => {
    const alipay = {
      appId: 'synthetic-app',
      gateway: 'https://gateway.example.test/gateway.do',
      appPrivateKey: 'synthetic-key'
    };
    const stored = encryptDomainSecrets({ domain: 'commercial', data: { payment: { alipay } } });
    await seedDirtyDoc({
      domain: 'commercial',
      revision: 4,
      overrides: {
        payment: { alipay: { ...stored.payment.alipay, endpoint: 'https://unused.example.test' } }
      }
    });

    expect((await cleanupInstanceConfigDeprecatedFields({ logger })).removedFieldCount).toBe(1);
    const first = await getCollection().findOne({ domain: 'commercial' });
    expect(first?.overrides).toEqual(stored);
    expect(decryptDomainSecrets('commercial', first?.overrides)).toEqual({ payment: { alipay } });
    expect(first?.revision).toBe(5);
    expect((await verifyInstanceConfigDeprecatedFields()).invalidDomains).toEqual([]);

    expect((await cleanupInstanceConfigDeprecatedFields({ logger })).removedFieldCount).toBe(0);
    expect(await getCollection().findOne({ domain: 'commercial' })).toEqual(first);
  });

  it('cleans deprecated fields and passes verification', async () => {
    await seedDirtyDoc({
      domain: 'vector',
      revision: 1,
      overrides: { vqLevel: 32, hnswEfSearch: 200 }
    });

    const result = await cleanupInstanceConfigDeprecatedFields({ logger });
    expect(result.updatedDomains).toEqual(['vector']);
    expect(result.removedFieldCount).toBe(1);

    const doc = await findOneSystemInstanceConfigDoc({ domain: 'vector' });
    expect(doc?.overrides).toEqual({ hnswEfSearch: 200 });

    const verification = await verifyInstanceConfigDeprecatedFields();
    expect(verification.remainingDocuments).toEqual([]);
    expect(verification.invalidDomains).toEqual([]);
  });

  it('removes retired channel overrides and default markers while preserving task concurrency', async () => {
    await getCollection().insertOne({
      domain: 'performance',
      schemaVersion: 1,
      revision: 4,
      overrides: { channel: { wechatConcurrency: 20 }, task: { evalConcurrency: 7 } },
      explicitDefaultPaths: ['channel.wechatConcurrency', 'tracking.retentionHours']
    });

    expect((await cleanupInstanceConfigDeprecatedFields({ logger })).updatedDomains).toEqual([
      'performance'
    ]);
    const cleaned = await findOneSystemInstanceConfigDoc({ domain: 'performance' });
    expect(cleaned).toMatchObject({
      revision: 5,
      overrides: { task: { evalConcurrency: 7 } },
      explicitDefaultPaths: ['tracking.retentionHours']
    });
    expect((await verifyInstanceConfigDeprecatedFields()).invalidDomains).toEqual([]);
    expect((await cleanupInstanceConfigDeprecatedFields({ logger })).updatedDomains).toEqual([]);
  });

  it('cleans a legacy string-id security document without a domain field', async () => {
    await getCollection().insertOne({
      _id: 'security',
      revision: 3,
      overrides: {
        useIpLimit: false,
        checkExternalFile: false,
        fileUrlWhitelist: ['cdn.example.com']
      },
      explicitDefaultPaths: ['csrfEnabled']
    });

    expect((await cleanupInstanceConfigDeprecatedFields({ logger })).updatedDomains).toEqual([
      'security'
    ]);
    const doc = await getCollection().findOne({ _id: 'security' });
    expect(doc).toMatchObject({
      _id: 'security',
      revision: 4,
      overrides: { checkExternalFile: false, fileUrlWhitelist: ['cdn.example.com'] },
      explicitDefaultPaths: ['csrfEnabled']
    });
    expect(doc).not.toHaveProperty('domain');
    expect((await verifyInstanceConfigDeprecatedFields()).remainingDocuments).toEqual([]);
    expect((await cleanupInstanceConfigDeprecatedFields({ logger })).updatedDomains).toEqual([]);
  });

  it('cleans deprecated fields while retaining invalid current fields with warnings', async () => {
    // logUrl 属废弃字段会被剔除，但残留的 maxRunTimes=-1 违反 nonNegativeInteger
    // （0 是合法的"禁用"取值，不能用作非法样例）；
    // 后台任务的终审错误必须能定位到具体域，便于管理员修复后重试。
    await seedDirtyDoc({
      domain: 'performance',
      revision: 1,
      overrides: { workflow: { maxRunTimes: -1 }, chat: { logUrl: 'http://legacy' } }
    });

    await cleanupInstanceConfigDeprecatedFields({ logger });
    const doc = await findOneSystemInstanceConfigDoc({ domain: 'performance' });
    expect(asRecord(asRecord(doc?.overrides).workflow).maxRunTimes).toBe(-1);
    expect(asRecord(asRecord(doc?.overrides).chat).logUrl).toBeUndefined();
  });

  it('retries cleanup against the latest doc after a concurrent revision bump', async () => {
    await seedDirtyDoc({
      domain: 'vector',
      revision: 1,
      overrides: { vqLevel: 32, hnswEfSearch: 200 }
    });

    // 首次 CAS 前真实推进版本并修改保留字段，重试必须保留并发写入的值。
    const vectorBefore = await findOneSystemInstanceConfigDoc({ domain: 'vector' });
    let casCalled = 0;
    const result = await withSystemInstanceConfigRepoOverride({
      method: 'updateRawByCas',
      override: async (params, original) => {
        casCalled += 1;
        if (casCalled === 1 && vectorBefore?._id) {
          await getCollection().updateOne(
            { _id: vectorBefore._id },
            { $set: { 'overrides.hnswEfSearch': 250 }, $inc: { revision: 1 } }
          );
        }
        return original(params);
      },
      run: () => cleanupInstanceConfigDeprecatedFields({ logger })
    });
    expect(casCalled).toBe(2);

    // 重试分支成功补齐清理，域仍计入 updatedDomains
    expect(result.updatedDomains).toEqual(['vector']);
    expect(result.removedFieldCount).toBe(1);

    const doc = await findOneSystemInstanceConfigDoc({ domain: 'vector' });
    expect(doc?.overrides).toEqual({ hnswEfSearch: 250 });
    expect(doc?.revision).toBe(3);

    const verification = await verifyInstanceConfigDeprecatedFields();
    expect(verification.remainingDocuments).toEqual([]);
  });

  it('removes retired security.censor subtree while preserving valid security overrides', async () => {
    await seedDirtyDoc({
      domain: 'security',
      revision: 1,
      overrides: {
        checkInternalIp: true,
        censor: {
          baiduClientId: 'legacy-id',
          baiduClientSecret: 'legacy-secret',
          customCensorUrl: 'https://censor.example.com'
        }
      }
    });

    const result = await cleanupInstanceConfigDeprecatedFields({ logger });
    expect(result.updatedDomains).toEqual(['security']);
    expect(result.removedFieldCount).toBe(1);

    const doc = await findOneSystemInstanceConfigDoc({ domain: 'security' });
    expect(doc?.overrides).toEqual({ checkInternalIp: true });
    expect((await verifyInstanceConfigDeprecatedFields()).remainingDocuments).toEqual([]);
  });

  it('cleans deprecated entries from explicitDefaultPaths while preserving valid default markers', async () => {
    await getCollection().insertOne({
      domain: 'security',
      schemaVersion: 1,
      revision: 1,
      overrides: { checkInternalIp: true },
      explicitDefaultPaths: [
        'useIpLimit',
        'censor.baiduClientId',
        'censor.customCensorUrl',
        'checkExternalFile'
      ]
    });

    const beforeVerify = await verifyInstanceConfigDeprecatedFields();
    expect(beforeVerify.remainingDocuments).toEqual(['security']);

    const result = await cleanupInstanceConfigDeprecatedFields({ logger });
    expect(result.updatedDomains).toEqual(['security']);
    expect(result.removedFieldCount).toBe(3);

    const doc = await findOneSystemInstanceConfigDoc({ domain: 'security' });
    expect(doc?.explicitDefaultPaths).toEqual(['checkExternalFile']);
    expect((await verifyInstanceConfigDeprecatedFields()).remainingDocuments).toEqual([]);
  });

  it('cleans deprecated subservice fields for an enabled sandbox before proxy backfill', async () => {
    await seedDirtyDoc({
      domain: 'subservice',
      revision: 1,
      overrides: {
        plugin: { remoteDebug: true },
        agentSandbox: {
          enabled: true,
          opensandbox: { baseUrl: 'https://sandbox.example.test' },
          proxy: { httpUrl: 'https://legacy-http-proxy.example.test' }
        }
      }
    });

    const result = await cleanupInstanceConfigDeprecatedFields({ logger });
    expect(result.updatedDomains).toEqual(['subservice']);
    expect(result.removedFieldCount).toBe(2);

    const doc = await findOneSystemInstanceConfigDoc({ domain: 'subservice' });
    expect(doc?.overrides).toEqual({
      agentSandbox: {
        enabled: true,
        opensandbox: { baseUrl: 'https://sandbox.example.test' }
      }
    });

    const beforeProxyBackfill = await verifyInstanceConfigDeprecatedFields();
    expect(beforeProxyBackfill.remainingDocuments).toEqual([]);
    expect(beforeProxyBackfill.invalidDomains).toEqual([]);
  });

  it('does not reject invalid opensandbox baseUrl or proxy secret length on migration reads', () => {
    expect(() =>
      readMigrationDomainConfig({
        domain: 'subservice',
        overrides: {
          agentSandbox: {
            enabled: true,
            opensandbox: { baseUrl: '' }
          }
        }
      })
    ).not.toThrow();

    expect(() =>
      readMigrationDomainConfig({
        domain: 'subservice',
        overrides: {
          agentSandbox: {
            enabled: true,
            opensandbox: { baseUrl: 'https://sandbox.example.test' },
            proxy: { secret: 'too-short' }
          }
        }
      })
    ).not.toThrow();
  });

  it('promotes provider=opensandbox to enabled=true while stripping provider and leaves disabled/incomplete providers off', async () => {
    const storedSecret = 'proxy_secret_32_characters_minimum';
    await seedDirtyDoc({
      domain: 'subservice',
      revision: 2,
      overrides: encryptDomainSecrets({
        domain: 'subservice',
        data: {
          agentSandbox: {
            provider: 'opensandbox',
            proxy: {
              wsUrl: 'wss://proxy.example.test',
              previewUrl: 'https://preview.example.test',
              secret: storedSecret
            },
            opensandbox: {
              baseUrl: 'https://sandbox.example.test',
              apiKey: 'opensandbox-api-key',
              image: 'fastgpt-agent-sandbox:latest',
              volumeManagerUrl: 'https://volume.example.test',
              volumeManagerToken: 'vm-token'
            }
          }
        }
      })
    });

    const result = await cleanupInstanceConfigDeprecatedFields({ logger });
    expect(result.updatedDomains).toEqual(['subservice']);

    const cleanedDoc = await findOneSystemInstanceConfigDoc({ domain: 'subservice' });
    expect(decryptDomainSecrets('subservice', cleanedDoc?.overrides)).toEqual({
      agentSandbox: {
        enabled: true,
        proxy: {
          wsUrl: 'wss://proxy.example.test',
          previewUrl: 'https://preview.example.test',
          secret: storedSecret
        },
        opensandbox: {
          baseUrl: 'https://sandbox.example.test',
          apiKey: 'opensandbox-api-key',
          image: 'fastgpt-agent-sandbox:latest',
          volumeManagerUrl: 'https://volume.example.test',
          volumeManagerToken: 'vm-token'
        }
      }
    });
    expect((await verifyInstanceConfigDeprecatedFields()).remainingDocuments).toEqual([]);

    // 缺少必填 opensandbox 凭据（apiKey/image/volumeManagerUrl/volumeManagerToken）时不自动开启 enabled=true。
    await clearSystemInstanceConfigCollection();
    await seedDirtyDoc({
      domain: 'subservice',
      revision: 1,
      overrides: {
        agentSandbox: {
          provider: 'opensandbox',
          proxy: {
            wsUrl: 'wss://proxy.example.test',
            previewUrl: 'https://preview.example.test',
            secret: storedSecret
          },
          opensandbox: { baseUrl: 'https://sandbox.example.test' }
        }
      }
    });

    await cleanupInstanceConfigDeprecatedFields({ logger });
    const incompleteDoc = await findOneSystemInstanceConfigDoc({ domain: 'subservice' });
    expect(incompleteDoc?.overrides).not.toHaveProperty('agentSandbox.enabled');

    await clearSystemInstanceConfigCollection();
    await seedDirtyDoc({
      domain: 'subservice',
      revision: 1,
      overrides: {
        agentSandbox: {
          provider: 'none',
          opensandbox: { baseUrl: 'https://sandbox.example.test' }
        }
      }
    });

    await cleanupInstanceConfigDeprecatedFields({ logger });
    const disabledDoc = await findOneSystemInstanceConfigDoc({ domain: 'subservice' });
    expect(disabledDoc?.overrides).toEqual({
      agentSandbox: { opensandbox: { baseUrl: 'https://sandbox.example.test' } }
    });
    expect((await verifyInstanceConfigDeprecatedFields()).invalidDomains).toEqual([]);
  });

  it('strips legacy proxy.httpUrl before ENV proxy fallback and honors explicitDefaultPaths', async () => {
    vi.stubEnv('AGENT_SANDBOX_PROXY_URL', 'wss://env-proxy.example.test');
    vi.stubEnv('AGENT_SANDBOX_PREVIEW_PROXY_URL', 'https://env-preview.example.test');
    vi.stubEnv('AGENT_SANDBOX_PROXY_SECRET', 'env_proxy_secret_32_characters_min');
    try {
      await seedDirtyDoc({
        domain: 'subservice',
        revision: 1,
        overrides: encryptDomainSecrets({
          domain: 'subservice',
          data: {
            agentSandbox: {
              provider: 'opensandbox',
              proxy: { httpUrl: 'https://legacy-http-proxy.example.test' },
              opensandbox: {
                baseUrl: 'https://sandbox.example.test',
                apiKey: 'opensandbox-api-key',
                image: 'fastgpt-agent-sandbox:latest',
                volumeManagerUrl: 'https://volume.example.test',
                volumeManagerToken: 'vm-token'
              }
            }
          }
        })
      });

      await cleanupInstanceConfigDeprecatedFields({ logger });
      const promotedDoc = await findOneSystemInstanceConfigDoc({ domain: 'subservice' });
      expect(decryptDomainSecrets('subservice', promotedDoc?.overrides)).toEqual({
        agentSandbox: {
          enabled: true,
          proxy: {
            wsUrl: 'wss://env-proxy.example.test',
            previewUrl: 'https://env-preview.example.test',
            secret: 'env_proxy_secret_32_characters_min'
          },
          opensandbox: {
            baseUrl: 'https://sandbox.example.test',
            apiKey: 'opensandbox-api-key',
            image: 'fastgpt-agent-sandbox:latest',
            volumeManagerUrl: 'https://volume.example.test',
            volumeManagerToken: 'vm-token'
          }
        }
      });

      // 若管理员曾显式清空 proxy.secret，不得在清理阶段从 ENV 复活代理配置或自动开启。
      await clearSystemInstanceConfigCollection();
      await seedDirtyDoc({
        domain: 'subservice',
        revision: 1,
        explicitDefaultPaths: ['agentSandbox.proxy.secret'],
        overrides: encryptDomainSecrets({
          domain: 'subservice',
          data: {
            agentSandbox: {
              provider: 'opensandbox',
              proxy: { httpUrl: 'https://legacy-http-proxy.example.test' },
              opensandbox: {
                baseUrl: 'https://sandbox.example.test',
                apiKey: 'opensandbox-api-key',
                image: 'fastgpt-agent-sandbox:latest',
                volumeManagerUrl: 'https://volume.example.test'
              }
            }
          }
        })
      });

      await cleanupInstanceConfigDeprecatedFields({ logger });
      const clearedProxyDoc = await findOneSystemInstanceConfigDoc({
        domain: 'subservice'
      });
      expect(decryptDomainSecrets('subservice', clearedProxyDoc?.overrides)).toEqual({
        agentSandbox: {
          opensandbox: {
            baseUrl: 'https://sandbox.example.test',
            apiKey: 'opensandbox-api-key',
            image: 'fastgpt-agent-sandbox:latest',
            volumeManagerUrl: 'https://volume.example.test'
          }
        }
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
