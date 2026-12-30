import { vi, describe, expect, it } from 'vitest';
import { ZodError } from 'zod';
import { AuthConfigSchema } from '@fastgpt/global/common/system/config/schemas/auth';
import { SystemEnvSchema } from '@fastgpt/global/common/system/types';
import {
  clampLlmTraceRetentionHours,
  PerformanceConfigSchema
} from '@fastgpt/global/common/system/config/schemas/performance';
import {
  getSomarkRegionPreset,
  resolveSomarkBaseUrl,
  SOMARK_BASE_URL_CN,
  SOMARK_BASE_URL_GLOBAL
} from '@fastgpt/global/common/system/config/schemas/providers';
import { ResourceConfigSchema } from '@fastgpt/global/common/system/config/schemas/resource';
import {
  AgentSandboxProxyConfigSchema,
  isValidAgentSandboxProxyUrl
} from '@fastgpt/global/common/system/config/schemas/subservice';
import {
  getDomainDefaultConfig,
  parseAdminDomainOverrides,
  parseDomainOverrides,
  resolveDomainEffectiveConfig,
  resolveSystemInstanceConfig,
  parseSystemInstanceConfig,
  parseSystemInstanceDomainDocument
} from '@fastgpt/global/common/system/config/schema';
import { deepMergeConfig, pruneDefaultOverrides } from '@fastgpt/global/common/system/config/merge';
import {
  getSystemInstanceConfigRegistry,
  systemInstanceConfigRegistry
} from '@fastgpt/global/common/system/config/registry';

describe('Domain default config and overrides validation', () => {
  it('读取历史积分短信模板时忽略扩展字段，配置写入仍拒绝未知字段', () => {
    const overrides = {
      billingNotify: { pointsLow: { zh: 'SMS_LOW', legacy: 1 }, retired: { zh: 'SMS_OLD' } }
    };
    const { billingNotify } = parseSystemInstanceConfig({ commercial: overrides }).commercial;
    expect(billingNotify.pointsLow).toEqual({ zh: 'SMS_LOW' });
    expect(billingNotify).not.toHaveProperty('retired');
    expect(() => parseAdminDomainOverrides({ domain: 'commercial', overrides })).toThrow(ZodError);
  });

  it('requires a positive per-channel link count and defaults to 100', () => {
    expect(getDomainDefaultConfig('resource').outLinkMaxCount).toBe(100);
    for (const outLinkMaxCount of [0, -1, 1.5, null, '']) {
      expect(() =>
        parseDomainOverrides({ domain: 'resource', overrides: { outLinkMaxCount } })
      ).toThrow(ZodError);
    }
  });

  it('defaults evaluation rows to 1000 and preserves explicit limits including zero', () => {
    expect(getDomainDefaultConfig('resource').evaluationMaxRows).toBe(1000);
    for (const evaluationMaxRows of [0, 1, 2000]) {
      expect(
        resolveDomainEffectiveConfig({ domain: 'resource', overrides: { evaluationMaxRows } })
          .evaluationMaxRows
      ).toBe(evaluationMaxRows);
    }
    for (const evaluationMaxRows of [-1, 1.5, NaN, Infinity]) {
      expect(() =>
        parseDomainOverrides({ domain: 'resource', overrides: { evaluationMaxRows } })
      ).toThrow();
    }
  });
  it('defaults the model deprecation SMS template to empty and accepts a Chinese template ID', () => {
    expect(getDomainDefaultConfig('auth').loginProviders.sms.modelDeprecation.zh).toBe('');
    const overrides = { loginProviders: { sms: { modelDeprecation: { zh: 'SMS_MODEL_ID' } } } };
    expect(parseDomainOverrides({ domain: 'auth', overrides })).toEqual(overrides);
    expect(
      resolveDomainEffectiveConfig({ domain: 'auth', overrides }).loginProviders.sms
        .modelDeprecation.zh
    ).toBe('SMS_MODEL_ID');
  });
  it('validates only the sandbox and MCP connection base URLs', () => {
    for (const key of ['codeSandbox', 'mcp'] as const) {
      const field = key === 'codeSandbox' ? 'url' : 'sseProxyUrl';
      for (const url of [
        'ftp://example.com',
        'https://u:p@example.com',
        'https://example.com?x=1',
        'https://example.com#x'
      ]) {
        expect(() =>
          parseDomainOverrides({ domain: 'subservice', overrides: { [key]: { [field]: url } } })
        ).toThrow();
      }
      const config = resolveDomainEffectiveConfig({
        domain: 'subservice',
        overrides: { [key]: { [field]: '  https://example.com/base/  ' } }
      });
      expect(key === 'codeSandbox' ? config.codeSandbox.url : config.mcp.sseProxyUrl).toBe(
        'https://example.com/base/'
      );
    }
    expect(resolveDomainEffectiveConfig({ domain: 'subservice' }).codeSandbox.url).toBe('');
    expect(resolveDomainEffectiveConfig({ domain: 'subservice' }).mcp.sseProxyUrl).toBe('');
  });
  it('returns complete default config for any domain', () => {
    const siteConfig = getDomainDefaultConfig('site');
    expect(siteConfig.name).toBe('AI');
    expect(siteConfig.docUrl).toBe('https://doc.fastgpt.io');

    const performanceConfig = getDomainDefaultConfig('performance');
    expect(performanceConfig.workflow.parallelMaxConcurrency).toBe(10);
    expect(performanceConfig.dataset).not.toHaveProperty('retrievalResultsLimit');

    expect(getDomainDefaultConfig('resource').datasetArchive).toEqual({
      maxFiles: 2000,
      maxSourceSizeMiB: 2048,
      maxConcurrency: 4,
      prepareTimeoutSeconds: 300
    });

    const vectorConfig = getDomainDefaultConfig('vector');
    expect(vectorConfig.hnswEfSearch).toBe(200);
    expect(vectorConfig).not.toHaveProperty('hnswMaxScanTuples');
  });

  it('validates sparse overrides and rejects unknown fields in root and nested objects', () => {
    // Valid sparse override
    const parsed = parseDomainOverrides({ domain: 'site', overrides: { name: 'Custom Site' } });
    expect(parsed.name).toBe('Custom Site');
    expect(parsed.description).toBeUndefined();

    // Rejects unknown field on top level of domain
    expect(() =>
      parseDomainOverrides({ domain: 'site', overrides: { unknownKey: true } })
    ).toThrow();

    // Rejects unknown field in deep nested object
    expect(() =>
      parseDomainOverrides({
        domain: 'performance',
        overrides: {
          workflow: {
            unknownWorkflowKey: 123
          }
        }
      })
    ).toThrow();

    expect(() =>
      parseDomainOverrides({
        domain: 'providers',
        overrides: {
          documentParse: {
            customPdf: {
              unknownPdfKey: 'foo'
            }
          }
        }
      })
    ).toThrow();
  });

  it('ignores retired feature overrides on read and rejects configuring them again', () => {
    const overrides = {
      showWorkflowBuilder: false,
      disableCache: true,
      enableTeamModel: true
    };
    const effective = resolveDomainEffectiveConfig({
      domain: 'feature',
      overrides,
      options: { strict: false }
    });
    expect(effective.enableTeamModel).toBe(true);
    for (const key of ['showWorkflowBuilder', 'disableCache']) {
      expect(effective).not.toHaveProperty(key);
      expect(systemInstanceConfigRegistry.some((item) => item.key === `feature.${key}`)).toBe(
        false
      );
      expect(() =>
        parseDomainOverrides({ domain: 'feature', overrides: { [key]: false } })
      ).toThrow();
    }
  });

  it('ignores the retired new-team permission override and rejects writing it again', () => {
    const overrides = { defaultTeamBasicPermissionsEnabled: true };
    expect(parseDomainOverrides({ domain: 'auth', overrides, options: { strict: false } })).toEqual(
      {}
    );
    expect(() => parseDomainOverrides({ domain: 'auth', overrides })).toThrow();
  });

  it('ignores the retired IP rate-limit switch on read and rejects configuring it again', () => {
    const overrides = { useIpLimit: false, checkInternalIp: true };
    expect(
      parseDomainOverrides({ domain: 'security', overrides, options: { strict: false } })
    ).toEqual({
      checkInternalIp: true
    });
    expect(() => parseDomainOverrides({ domain: 'security', overrides })).toThrow();
  });

  it('ignores the retired tracking interval while preserving retention settings', () => {
    const overrides = { tracking: { batchUpdateTime: 1, retentionHours: 12 } };
    expect(
      parseDomainOverrides({ domain: 'performance', overrides, options: { strict: false } })
    ).toEqual({
      tracking: { retentionHours: 12 }
    });
    expect(() => parseDomainOverrides({ domain: 'performance', overrides })).toThrow();
  });

  it('ignores the retired retrieval log limit while preserving deprecated dataset concurrency fields', () => {
    const overrides = { dataset: { retrievalResultsLimit: 20, vectorMaxProcess: 3 } };
    expect(PerformanceConfigSchema.parse(overrides).dataset).toEqual({
      ...getDomainDefaultConfig('performance').dataset,
      vectorMaxProcess: 3
    });
    expect(
      parseDomainOverrides({ domain: 'performance', overrides, options: { strict: false } })
    ).toEqual({
      dataset: { vectorMaxProcess: 3 }
    });
    expect(() => parseDomainOverrides({ domain: 'performance', overrides })).toThrow();
    const datasetShape = PerformanceConfigSchema.shape.dataset.unwrap().shape;
    for (const legacyField of [
      'parseMaxProcess',
      'vectorMaxProcess',
      'qaMaxProcess',
      'vlmMaxProcess'
    ] as const) {
      expect(datasetShape[legacyField].meta()?.deprecated).toBe(true);
    }
  });

  it('resolves document and per-document chunk concurrency independently', () => {
    expect(getDomainDefaultConfig('performance').dataset).toMatchObject({
      documentMaxProcess: 10,
      documentChunkMaxProcess: 2
    });
    const overrides = { dataset: { documentMaxProcess: 4, documentChunkMaxProcess: 3 } };
    expect(
      resolveDomainEffectiveConfig({ domain: 'performance', overrides }).dataset
    ).toMatchObject(overrides.dataset);
    expect(() =>
      parseDomainOverrides({
        domain: 'performance',
        overrides: { dataset: { documentChunkMaxProcess: 0 } }
      })
    ).toThrow();
  });

  it('ignores retired stream resume settings and rejects configuring them again', () => {
    const overrides = {
      streamResume: {
        ttlSeconds: 1,
        postCompleteTtlSeconds: 1,
        redisMaxmemoryRatio: 1,
        redisMemoryCheckIntervalMs: 1
      }
    };
    expect(
      parseDomainOverrides({ domain: 'performance', overrides, options: { strict: false } })
    ).toEqual({});
    expect(() => parseDomainOverrides({ domain: 'performance', overrides })).toThrow();
  });

  it('strips unknown fields in lenient mode (strict: false) to prevent startup deadlocks', () => {
    // 模拟数据库中包含废弃字段时（清理迁移前），lenient 模式剥离未知字段并安全解析
    const parsed = parseDomainOverrides({
      domain: 'site',
      overrides: { name: 'Custom Site', legacyDeprecatedField: 'ignored' },
      options: { strict: false }
    });
    expect(parsed.name).toBe('Custom Site');
    expect((parsed as any).legacyDeprecatedField).toBeUndefined();

    const effective = resolveDomainEffectiveConfig({
      domain: 'site',
      overrides: { name: 'Custom Site', legacyDeprecatedField: 'ignored' },
      options: { strict: false }
    });
    expect(effective.name).toBe('Custom Site');

    // 递归支持：数组元素内的废弃字段同样在 lenient 模式下被安全剥离（如 navbarItems）
    const parsedArray = parseDomainOverrides({
      domain: 'site',
      overrides: {
        navbarItems: [
          { id: 'nav1', name: 'Nav', avatar: '', url: 'https://nav.com', legacyKey: 'drop_me' }
        ]
      },
      options: { strict: false }
    });
    expect(parsedArray.navbarItems?.[0]).toEqual({
      id: 'nav1',
      name: 'Nav',
      avatar: '',
      url: 'https://nav.com'
    });

    // 默认 strict 模式下，数组元素内的未知字段依然被严格拒绝
    expect(() =>
      parseDomainOverrides({
        domain: 'site',
        overrides: {
          navbarItems: [{ id: 'nav1', name: 'Nav', avatar: '', url: 'https://nav.com', badKey: 1 }]
        }
      })
    ).toThrow();
  });
});

describe('resolveDomainEffectiveConfig (Two-Phase Validation & Merge)', () => {
  it.each(['maxFiles', 'maxSourceSizeMiB', 'maxConcurrency', 'prepareTimeoutSeconds'])(
    '归档参数 %s 允许稀疏保存且必须为正整数',
    (field) => {
      const config = resolveDomainEffectiveConfig({
        domain: 'resource',
        overrides: { datasetArchive: { [field]: 1 } }
      });
      expect(config.datasetArchive).toEqual({
        ...getDomainDefaultConfig('resource').datasetArchive,
        [field]: 1
      });
      for (const value of [0, 1.5]) {
        expect(() =>
          parseDomainOverrides({
            domain: 'resource',
            overrides: { datasetArchive: { [field]: value } }
          })
        ).toThrow();
      }
    }
  );

  it('merges overrides with defaults while preserving untouched default fields', () => {
    const effective = resolveDomainEffectiveConfig({
      domain: 'site',
      overrides: {
        name: 'Custom FastGPT',
        description: 'Modified description'
      }
    });

    expect(effective.name).toBe('Custom FastGPT');
    expect(effective.description).toBe('Modified description');
    // untouched fields retain code defaults
    expect(effective.docUrl).toBe('https://doc.fastgpt.io');
    expect(effective.name).toBe('Custom FastGPT');
  });

  it('enforces cross-field superRefine constraints on merged result', () => {
    // parallelMaxConcurrency (default 10) > maxLoopTimes (override to 5) -> must fail!
    expect(() =>
      resolveDomainEffectiveConfig({
        domain: 'performance',
        overrides: {
          workflow: {
            maxLoopTimes: 5
          }
        }
      })
    ).toThrowError(/parallelMaxConcurrency cannot exceed maxLoopTimes/);

    // Both updated compatibly -> must succeed
    const valid = resolveDomainEffectiveConfig({
      domain: 'performance',
      overrides: {
        workflow: {
          maxLoopTimes: 5,
          parallelMaxConcurrency: 5
        }
      }
    });
    expect(valid.workflow.maxLoopTimes).toBe(5);
    expect(valid.workflow.parallelMaxConcurrency).toBe(5);
  });

  it('supports skipConsistencyCheck to enforce strict types while skipping cross-field superRefine rules', () => {
    expect(
      resolveDomainEffectiveConfig({
        domain: 'performance',
        overrides: { workflow: { parallelMaxConcurrency: 10000 } },
        options: { skipConsistencyCheck: true }
      }).workflow.parallelMaxConcurrency
    ).toBe(10000);
    expect(
      resolveDomainEffectiveConfig({
        domain: 'providers',
        overrides: { documentParse: { provider: 'customPdf' } },
        options: { skipConsistencyCheck: true }
      }).documentParse.provider
    ).toBe('customPdf');
    expect(
      resolveDomainEffectiveConfig({
        domain: 'subservice',
        overrides: { agentSandbox: { enabled: true } },
        options: { skipConsistencyCheck: true }
      }).agentSandbox.enabled
    ).toBe(true);

    expect(() =>
      resolveDomainEffectiveConfig({
        domain: 'feature',
        overrides: { unknownFeatureFlag: true } as any,
        options: { skipConsistencyCheck: true }
      })
    ).toThrow();
    expect(() =>
      resolveDomainEffectiveConfig({
        domain: 'site',
        overrides: { navbarItems: [{}] as any },
        options: { skipConsistencyCheck: true }
      })
    ).toThrow();
  });

  it('requires evaluation concurrency to be an integer of at least one', () => {
    for (const evalConcurrency of [0, -1, 1.5]) {
      expect(() =>
        parseDomainOverrides({
          domain: 'performance',
          overrides: { task: { evalConcurrency } }
        })
      ).toThrow();
    }
    expect(
      resolveDomainEffectiveConfig({
        domain: 'performance',
        overrides: { task: { evalConcurrency: 1 } }
      }).task.evalConcurrency
    ).toBe(1);
  });

  it('accepts legacy zero values that mean disable/unlimited at the consumer', () => {
    // 旧 env IntSchema 允许 0，且这些字段的消费点对 0 有明确"禁用/不限"语义
    // （maxRunTimes<=0 停止工作流、maxLoopTimes=0 拒绝循环输入、!qpm 放行限流），
    // 迁移必须原样保留 0，否则会把客户的禁用配置静默改回默认启用值。
    const zeroed = resolveDomainEffectiveConfig({
      domain: 'performance',
      overrides: {
        workflow: { maxRunTimes: 0, maxLoopTimes: 0 },
        chat: { maxQpm: 0 },
        parse: { maxHtmlTransformChars: 0 }
      }
    });
    expect(zeroed.workflow.maxRunTimes).toBe(0);
    expect(zeroed.workflow.maxLoopTimes).toBe(0);
    expect(zeroed.chat.maxQpm).toBe(0);
    expect(zeroed.parse.maxHtmlTransformChars).toBe(0);

    // maxLoopTimes=0 表示禁用循环，并行约束此时无意义，不得连带拒绝整个 performance 域
    expect(() =>
      resolveDomainEffectiveConfig({
        domain: 'performance',
        overrides: {
          workflow: { maxLoopTimes: 0 }
        }
      })
    ).not.toThrow();
  });

  it('still rejects negative values for zero-tolerant fields', () => {
    expect(() =>
      parseDomainOverrides({ domain: 'performance', overrides: { workflow: { maxRunTimes: -1 } } })
    ).toThrowError();
    expect(() =>
      parseDomainOverrides({ domain: 'performance', overrides: { chat: { maxQpm: -5 } } })
    ).toThrowError();
  });

  it('validates documentParse providers and constraints', () => {
    // somark does not require customPdf.url
    const somarkConfig = resolveDomainEffectiveConfig({
      domain: 'providers',
      overrides: {
        documentParse: {
          provider: 'somark',
          customPdf: {
            somarkApiKey: 'sk-somark-xxx'
          }
        }
      }
    });
    expect(somarkConfig.documentParse.provider).toBe('somark');
    expect(somarkConfig.documentParse.customPdf.somarkApiKey).toBe('sk-somark-xxx');
    expect(somarkConfig.documentParse.customPdf.somarkBaseUrl).toBe(SOMARK_BASE_URL_GLOBAL);
    expect(somarkConfig.documentParse.customPdf.timeoutSeconds).toBe(600);

    for (const timeoutSeconds of [60, 600, 7200]) {
      expect(
        resolveDomainEffectiveConfig({
          domain: 'providers',
          overrides: { documentParse: { customPdf: { timeoutSeconds } } }
        }).documentParse.customPdf.timeoutSeconds
      ).toBe(timeoutSeconds);
    }
    for (const invalidTimeout of [0, 59, 7201, 12.5]) {
      expect(() =>
        parseDomainOverrides({
          domain: 'providers',
          overrides: { documentParse: { customPdf: { timeoutSeconds: invalidTimeout } } }
        })
      ).toThrow();
    }

    // 已移除独立的 sangfor.timeoutSeconds，宽松读取应剥离历史字段且严格保存应拒绝再次写入。
    expect(
      resolveDomainEffectiveConfig({
        domain: 'providers',
        overrides: { documentParse: { sangfor: { timeoutSeconds: 45 } } } as any,
        options: { strict: false }
      }).documentParse.sangfor
    ).not.toHaveProperty('timeoutSeconds');
    expect(() =>
      parseDomainOverrides({
        domain: 'providers',
        overrides: { documentParse: { sangfor: { timeoutSeconds: 45 } } } as any
      })
    ).toThrow();

    // somarkBaseUrl supports global, CN, custom HTTP(S) base URLs, and legacy empty string
    for (const somarkBaseUrl of [
      '',
      SOMARK_BASE_URL_GLOBAL,
      SOMARK_BASE_URL_CN,
      'https://oxr.example.com/api/v1'
    ]) {
      expect(
        resolveDomainEffectiveConfig({
          domain: 'providers',
          overrides: { documentParse: { customPdf: { somarkBaseUrl } } }
        }).documentParse.customPdf.somarkBaseUrl
      ).toBe(somarkBaseUrl);
    }
    for (const invalid of [
      'ftp://somark.example.com/api/v1',
      'https://user:pass@somark.example.com/api/v1',
      'https://somark.example.com/api/v1?x=1',
      'https://somark.example.com/api/v1#frag'
    ]) {
      expect(() =>
        parseDomainOverrides({
          domain: 'providers',
          overrides: { documentParse: { customPdf: { somarkBaseUrl: invalid } } }
        })
      ).toThrow();
    }
    expect(resolveSomarkBaseUrl('')).toBe(SOMARK_BASE_URL_GLOBAL);
    expect(resolveSomarkBaseUrl('  https://somark.cn/api/v1/  ')).toBe(SOMARK_BASE_URL_CN);
    expect(getSomarkRegionPreset('')).toBe('global');
    expect(getSomarkRegionPreset('https://somark.ai/api/v1/')).toBe('global');
    expect(getSomarkRegionPreset('https://somark.cn/api/v1/')).toBe('cn');
    expect(getSomarkRegionPreset('https://oxr.example.com/api/v1')).toBe('custom');

    // doc2x does not require customPdf.url
    const doc2xConfig = resolveDomainEffectiveConfig({
      domain: 'providers',
      overrides: {
        documentParse: {
          provider: 'doc2x',
          customPdf: {
            doc2xKey: 'doc2x-xxx'
          }
        }
      }
    });
    expect(doc2xConfig.documentParse.provider).toBe('doc2x');

    // textln & textin are supported
    const textlnConfig = resolveDomainEffectiveConfig({
      domain: 'providers',
      overrides: {
        documentParse: {
          provider: 'textln',
          customPdf: {
            textinAppId: 'app-id',
            textinSecretCode: 'secret-code'
          }
        }
      }
    });
    expect(textlnConfig.documentParse.provider).toBe('textln');

    // customPdf requires url
    expect(() =>
      resolveDomainEffectiveConfig({
        domain: 'providers',
        overrides: {
          documentParse: {
            provider: 'customPdf',
            customPdf: {
              url: ''
            }
          }
        }
      })
    ).toThrow();

    // custom requires url
    expect(() =>
      resolveDomainEffectiveConfig({
        domain: 'providers',
        overrides: {
          documentParse: {
            provider: 'custom',
            customPdf: {
              url: ''
            }
          }
        }
      })
    ).toThrow();

    // valid customPdf
    const customConfig = resolveDomainEffectiveConfig({
      domain: 'providers',
      overrides: {
        documentParse: {
          provider: 'customPdf',
          customPdf: {
            url: 'https://pdf.example.com',
            key: 'key-123'
          }
        }
      }
    });
    expect(customConfig.documentParse.provider).toBe('customPdf');
    expect(customConfig.documentParse.customPdf.url).toBe('https://pdf.example.com');
  });
});

describe('deepMergeConfig and pruneDefaultOverrides', () => {
  it('deep merges nested objects without altering unmodified fields or concatenating arrays', () => {
    const defaults = {
      nested: { a: 1, b: 2 },
      list: ['orig1', 'orig2'],
      flag: false
    };

    const overrides = {
      nested: { b: 20 },
      list: ['new1'],
      flag: true
    };

    const merged = deepMergeConfig(defaults, overrides);
    expect(merged).toEqual({
      nested: { a: 1, b: 20 },
      list: ['new1'],
      flag: true
    });
  });

  it('prunes redundant overrides that equal defaults', () => {
    const defaults = {
      a: 1,
      nested: { b: 2, c: 3 }
    };

    const overrides = {
      a: 1, // redundant
      nested: {
        b: 2, // redundant
        c: 30 // kept
      }
    };

    const pruned = pruneDefaultOverrides(overrides, defaults);
    expect(pruned).toEqual({
      nested: { c: 30 }
    });
  });
});

describe('resolveSystemInstanceConfig', () => {
  it('aggregates all 11 domains into a complete instance configuration', () => {
    const fullConfig = resolveSystemInstanceConfig({
      site: { name: 'My AI' },
      performance: { workflow: { maxRunTimes: 800 } }
    });

    expect(fullConfig.site.name).toBe('My AI');
    expect(fullConfig.site.openApiPrefix).toBe('fastgpt');
    expect(fullConfig.performance.workflow.maxRunTimes).toBe(800);
    expect(fullConfig.subservice.agentSandbox.enabled).toBe(false);
    expect(fullConfig.security.csrfEnabled).toBe(true);
  });
});

describe('SystemInstanceDomainDocumentSchema', () => {
  it('validates a domain document structure', () => {
    const doc = parseSystemInstanceDomainDocument({
      domain: 'site',
      overrides: { name: 'Custom Name' }
    });

    expect(doc.domain).toBe('site');
    expect(doc.schemaVersion).toBe(1);
    expect(doc.revision).toBe(0);
    expect(doc.overrides).toEqual({ name: 'Custom Name' });
    expect(doc.createdAt).toBeInstanceOf(Date);
  });

  it('rejects an invalid domain key', () => {
    expect(() =>
      parseSystemInstanceDomainDocument({
        domain: 'non-existing-domain',
        overrides: {}
      })
    ).toThrow();
  });

  it('rejects a document missing the domain field', () => {
    // _id 由 MongoDB 自动生成，domain 是唯一寻址键，缺失必须拒绝
    expect(() =>
      parseSystemInstanceDomainDocument({
        overrides: {}
      })
    ).toThrow();
  });

  it('defaults and validates resource.teamModel quota bounds', () => {
    const defaults = parseSystemInstanceConfig({});
    expect(defaults.resource.teamModel).toEqual({
      maxModelsPerMember: 100,
      maxChannelsPerMember: 20
    });

    const minConfig = parseSystemInstanceConfig({
      resource: { teamModel: { maxModelsPerMember: 1, maxChannelsPerMember: 1 } }
    });
    expect(minConfig.resource.teamModel).toEqual({
      maxModelsPerMember: 1,
      maxChannelsPerMember: 1
    });

    const maxConfig = parseSystemInstanceConfig({
      resource: { teamModel: { maxModelsPerMember: 1000, maxChannelsPerMember: 200 } }
    });
    expect(maxConfig.resource.teamModel).toEqual({
      maxModelsPerMember: 1000,
      maxChannelsPerMember: 200
    });

    for (const { overrides, path, code } of [
      {
        overrides: { maxModelsPerMember: 0 },
        path: ['teamModel', 'maxModelsPerMember'],
        code: 'too_small'
      },
      {
        overrides: { maxModelsPerMember: -1 },
        path: ['teamModel', 'maxModelsPerMember'],
        code: 'too_small'
      },
      {
        overrides: { maxModelsPerMember: 1001 },
        path: ['teamModel', 'maxModelsPerMember'],
        code: 'too_big'
      },
      {
        overrides: { maxModelsPerMember: 1.5 },
        path: ['teamModel', 'maxModelsPerMember'],
        code: 'invalid_type'
      },
      {
        overrides: { maxChannelsPerMember: 0 },
        path: ['teamModel', 'maxChannelsPerMember'],
        code: 'too_small'
      },
      {
        overrides: { maxChannelsPerMember: -1 },
        path: ['teamModel', 'maxChannelsPerMember'],
        code: 'too_small'
      },
      {
        overrides: { maxChannelsPerMember: 201 },
        path: ['teamModel', 'maxChannelsPerMember'],
        code: 'too_big'
      },
      {
        overrides: { maxChannelsPerMember: 2.5 },
        path: ['teamModel', 'maxChannelsPerMember'],
        code: 'invalid_type'
      }
    ]) {
      let caught: unknown;
      try {
        parseDomainOverrides({ domain: 'resource', overrides: { teamModel: overrides } });
      } catch (error) {
        caught = error;
      }
      expect(caught, JSON.stringify(overrides)).toBeInstanceOf(ZodError);
      if (caught instanceof ZodError) {
        expect(caught.issues, JSON.stringify(overrides)).toContainEqual(
          expect.objectContaining({ path, code })
        );
      }
    }

    // 读取侧允许未来新增字段向前兼容，管理端写入仍由 makeDomainOverrideSchema 保持严格校验。
    expect(
      ResourceConfigSchema.parse({
        teamModel: { maxModelsPerMember: 150, futureQuotaField: 99 }
      }).teamModel
    ).toEqual({
      maxModelsPerMember: 150,
      maxChannelsPerMember: 20
    });

    let unknownKeyError: unknown;
    try {
      parseDomainOverrides({
        domain: 'resource',
        overrides: { teamModel: { futureQuotaField: 99 } }
      });
    } catch (error) {
      unknownKeyError = error;
    }
    expect(unknownKeyError).toBeInstanceOf(ZodError);
    if (unknownKeyError instanceof ZodError) {
      expect(unknownKeyError.issues).toContainEqual(
        expect.objectContaining({
          code: 'unrecognized_keys',
          path: ['teamModel'],
          keys: ['futureQuotaField']
        })
      );
    }
  });
});

describe('systemInstanceConfigRegistry', () => {
  it('keeps keys unique and marks secret fields', () => {
    const keys = systemInstanceConfigRegistry.map((item) => item.key);

    expect(new Set(keys).size).toBe(keys.length);
    expect(systemInstanceConfigRegistry).toContainEqual(
      expect.objectContaining({
        key: 'subservice.agentSandbox.opensandbox.apiKey',
        secret: true
      })
    );
  });

  it('covers all leaf configuration fields in the registry', () => {
    // 可选开关没有默认值，显式提供后才能纳入叶子字段覆盖检查。
    const config = parseSystemInstanceConfig({
      security: { allowedOriginsEnabled: false }
    });

    const getLeafPaths = (obj: Record<string, unknown>, prefix = ''): string[] => {
      const paths: string[] = [];
      for (const [key, value] of Object.entries(obj)) {
        const currentPath = prefix ? `${prefix}.${key}` : key;
        if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
          paths.push(...getLeafPaths(value as Record<string, unknown>, currentPath));
        } else {
          paths.push(currentPath);
        }
      }
      return paths;
    };

    // 旧团队模式、旧注册短信模板与旧训练队列并发仅保留 Schema 标记 deprecated: true 兼容历史读取；套餐使用专用输入，均不属于通用配置字段注册表。
    expect(AuthConfigSchema.shape.teamMode.meta()?.deprecated).toBe(true);
    expect(
      AuthConfigSchema.shape.loginProviders.unwrap().shape.sms.unwrap().shape.register.meta()
        ?.deprecated
    ).toBe(true);
    for (const legacyEnvKey of [
      'datasetParseMaxProcess',
      'vectorMaxProcess',
      'qaMaxProcess',
      'vlmMaxProcess'
    ] as const) {
      expect(SystemEnvSchema.shape[legacyEnvKey].meta()?.deprecated).toBe(true);
    }
    const editableConfig = Object.fromEntries(
      Object.entries(config).filter(([key]) =>
        systemInstanceConfigRegistry.some((item) => item.section === key)
      )
    );
    const retiredPaths = new Set([
      'auth.teamMode',
      'auth.loginProviders.sms.register.zh',
      'performance.dataset.parseMaxProcess',
      'performance.dataset.vectorMaxProcess',
      'performance.dataset.qaMaxProcess',
      'performance.dataset.vlmMaxProcess',
      'commercial.subPlans'
    ]);
    const leafPaths = getLeafPaths(editableConfig).filter((path) => !retiredPaths.has(path));
    const registryKeys = new Set(systemInstanceConfigRegistry.map((item) => item.key));

    for (const retiredKey of retiredPaths) {
      if (retiredKey !== 'commercial.subPlans') {
        expect(registryKeys.has(retiredKey)).toBe(false);
      }
    }
    for (const leafPath of leafPaths) {
      expect(registryKeys.has(leafPath), `Missing registry entry for ${leafPath}`).toBe(true);
    }
    expect(registryKeys.size).toBe(leafPaths.length);
    expect(() =>
      parseDomainOverrides({ domain: 'feature', overrides: { datasetSynonymEnabled: true } })
    ).toThrow();
    expect(() =>
      parseAdminDomainOverrides({ domain: 'auth', overrides: { teamMode: 'multi' } })
    ).toThrow(ZodError);
    expect(() =>
      parseAdminDomainOverrides({
        domain: 'auth',
        overrides: { loginProviders: { sms: { register: { zh: 'SMS_REG' } } } }
      })
    ).toThrow(ZodError);
    for (const legacyField of [
      'parseMaxProcess',
      'vectorMaxProcess',
      'qaMaxProcess',
      'vlmMaxProcess'
    ] as const) {
      expect(() =>
        parseAdminDomainOverrides({
          domain: 'performance',
          overrides: { dataset: { [legacyField]: 3 } }
        })
      ).toThrow(ZodError);
    }
    // 非 Admin 合并/存储路径仍保留解析既有弃用字段的能力
    expect(
      parseDomainOverrides({
        domain: 'auth',
        overrides: { teamMode: 'multi', loginProviders: { sms: { register: { zh: 'SMS_REG' } } } }
      })
    ).toEqual({
      teamMode: 'multi',
      loginProviders: { sms: { register: { zh: 'SMS_REG' } } }
    });
  });

  it('filters commercial fields by edition and SaaS boundary', () => {
    const communityKeys = getSystemInstanceConfigRegistry('community').map((item) => item.key);
    // 私有化 Pro 不展示 SaaS 运营专用字段，需 ENABLE_SAAS_ADMIN_CONFIG 才进入表单
    const proKeys = getSystemInstanceConfigRegistry('pro').map((item) => item.key);
    const saasProKeys = getSystemInstanceConfigRegistry('pro', {
      enableSaasAdminConfig: true
    }).map((item) => item.key);

    expect(communityKeys).toContain('site.publicUrl');
    expect(communityKeys).not.toContain('site.name');
    expect(communityKeys).not.toContain('site.favicon');
    expect(proKeys).toContain('site.name');
    expect(proKeys).toContain('site.favicon');
    expect(communityKeys).not.toContain('commercial.showCoupon');
    expect(proKeys).not.toContain('commercial.showCoupon');
    expect(saasProKeys).toContain('commercial.showCoupon');
    const wecomKeys = saasProKeys.filter((key) => key.startsWith('auth.loginProviders.wecom.'));
    expect(wecomKeys.length).toBeGreaterThan(0);
    for (const key of wecomKeys) {
      expect(proKeys).not.toContain(key);
      expect(communityKeys).not.toContain(key);
    }

    // 深信服专用字段默认隐藏，仅开启 ENABLE_SANGFOR_ADMIN_CONFIG 后进入展示集合
    const sangforKeys = [
      'providers.documentParse.sangfor.url',
      'providers.documentParse.sangfor.extensions',
      'providers.documentParse.sangfor.key'
    ];
    const sangforEnabledKeys = getSystemInstanceConfigRegistry('community', {
      enableSangforAdminConfig: true
    }).map((item) => item.key);
    for (const key of sangforKeys) {
      expect(communityKeys).not.toContain(key);
      expect(proKeys).not.toContain(key);
      expect(saasProKeys).not.toContain(key);
      expect(sangforEnabledKeys).toContain(key);
    }
  });
  it('checks subservice resolveDomainEffectiveConfig errors and rejects retired provider field', () => {
    expect(() =>
      resolveDomainEffectiveConfig({
        domain: 'subservice',
        overrides: {
          agentSandbox: {
            provider: 'sealosdevbox'
          } as any
        }
      })
    ).toThrow();

    expect(() =>
      resolveDomainEffectiveConfig({
        domain: 'subservice',
        overrides: {
          agentSandbox: {
            enabled: true,
            opensandbox: {
              baseUrl: '',
              apiKey: '',
              image: '',
              volumeManagerToken: '',
              volumeManagerUrl: ''
            }
          }
        }
      })
    ).toThrow();

    const baseEnabled = {
      enabled: true,
      proxy: {
        wsUrl: 'wss://proxy.example.test',
        previewUrl: 'https://preview.example.test',
        secret: 'proxy_secret_32_characters_minimum'
      },
      opensandbox: {
        baseUrl: 'https://opensandbox.example.test',
        apiKey: 'osb-key',
        image: 'fastgpt/agent-sandbox:v0.5.0',
        volumeManagerUrl: 'http://volume-manager:8081',
        volumeManagerToken: 'vm-token'
      }
    };
    expect(() =>
      resolveDomainEffectiveConfig({
        domain: 'subservice',
        overrides: { agentSandbox: baseEnabled }
      })
    ).not.toThrow();

    // 启用时 previewUrl 允许留空，且 wsUrl / previewUrl 均支持合法子路径，写侧拒绝凭据/query/hash。
    for (const previewUrl of ['', 'https://app.example.test/sandbox']) {
      expect(
        resolveDomainEffectiveConfig({
          domain: 'subservice',
          overrides: {
            agentSandbox: {
              ...baseEnabled,
              proxy: { ...baseEnabled.proxy, wsUrl: 'wss://app.example.test/sandbox', previewUrl }
            }
          }
        }).agentSandbox.proxy
      ).toMatchObject({ wsUrl: 'wss://app.example.test/sandbox', previewUrl });
    }
    expect(
      AgentSandboxProxyConfigSchema.parse({
        wsUrl: 'wss://proxy.example.test/ws?legacy=1',
        previewUrl: 'https://preview.example.test/p?legacy=1',
        unknownFutureKey: true
      })
    ).toEqual({
      wsUrl: 'wss://proxy.example.test/ws?legacy=1',
      previewUrl: 'https://preview.example.test/p?legacy=1',
      secret: ''
    });
    for (const overrides of [
      { agentSandbox: { proxy: { unknownKey: true } } },
      { agentSandbox: { proxy: { wsUrl: 'https://wrong-proto.example.test' } } },
      { agentSandbox: { proxy: { previewUrl: 'wss://wrong-proto.example.test' } } }
    ]) {
      expect(() => parseAdminDomainOverrides({ domain: 'subservice', overrides })).toThrow(
        ZodError
      );
    }
    for (const [field, badUrl] of [
      ['wsUrl', 'wss://u:p@proxy.example.test'],
      ['wsUrl', 'wss://proxy.example.test/sandbox?x=1'],
      ['previewUrl', 'https://u:p@preview.example.test'],
      ['previewUrl', 'https://preview.example.test/sandbox#h']
    ] as const) {
      expect(isValidAgentSandboxProxyUrl(field, badUrl), badUrl).toBe(false);
    }
    expect(isValidAgentSandboxProxyUrl('previewUrl', '')).toBe(true);
    expect(isValidAgentSandboxProxyUrl('wsUrl', 'wss://app.example.test/sandbox')).toBe(true);

    for (const missingField of [
      'baseUrl',
      'apiKey',
      'image',
      'volumeManagerUrl',
      'volumeManagerToken'
    ] as const) {
      expect(() =>
        resolveDomainEffectiveConfig({
          domain: 'subservice',
          overrides: {
            agentSandbox: {
              ...baseEnabled,
              opensandbox: { ...baseEnabled.opensandbox, [missingField]: '' }
            }
          }
        })
      ).toThrow();
    }
    for (const invalidUrl of ['ftp://opensandbox.test', 'https://u:p@opensandbox.test']) {
      expect(() =>
        resolveDomainEffectiveConfig({
          domain: 'subservice',
          overrides: {
            agentSandbox: {
              ...baseEnabled,
              opensandbox: { ...baseEnabled.opensandbox, volumeManagerUrl: invalidUrl }
            }
          }
        })
      ).toThrow();
    }
    for (const invalidImage of [
      ':v2',
      '@sha256:abcdef',
      'repo/img:',
      'repo/img@sha256:',
      'repo img:v1'
    ]) {
      expect(() =>
        resolveDomainEffectiveConfig({
          domain: 'subservice',
          overrides: {
            agentSandbox: {
              ...baseEnabled,
              opensandbox: { ...baseEnabled.opensandbox, image: invalidImage }
            }
          }
        })
      ).toThrow();
    }
    expect(() =>
      resolveDomainEffectiveConfig({
        domain: 'subservice',
        overrides: {
          agentSandbox: {
            ...baseEnabled,
            opensandbox: { ...baseEnabled.opensandbox, image: '  fastgpt/agent-sandbox:v0.5.0  ' }
          }
        }
      })
    ).not.toThrow();
    expect(() =>
      resolveDomainEffectiveConfig({
        domain: 'subservice',
        overrides: {
          agentSandbox: {
            ...baseEnabled,
            enabled: false,
            opensandbox: { ...baseEnabled.opensandbox, image: ':v2' }
          }
        }
      })
    ).not.toThrow();
  });
});

describe('agentSandbox subservice config validation', () => {
  const resolveSandbox = (agentSandbox: Record<string, unknown>) =>
    resolveDomainEffectiveConfig({ domain: 'subservice', overrides: { agentSandbox } })
      .agentSandbox;
  const parseSandbox = (agentSandbox: Record<string, unknown>) =>
    parseDomainOverrides({ domain: 'subservice', overrides: { agentSandbox } });

  it('validates defaults and bounds for storage, concurrency, overcommit, and dynamic PVC resize', () => {
    const defaults = getDomainDefaultConfig('subservice').agentSandbox;
    expect(defaults.common).toMatchObject({
      storageSizeGi: 1,
      devStorageSizeGi: 1,
      lifecycleConcurrency: 10
    });
    expect(defaults.opensandbox).toMatchObject({
      cpuOvercommitFactor: 1,
      memoryOvercommitFactor: 1,
      enableDynamicPvcResize: false
    });
    expect(
      systemInstanceConfigRegistry.find(
        (item) => item.key === 'subservice.agentSandbox.common.lifecycleConcurrency'
      )?.applyMode
    ).toBe('live');
    expect(
      resolveSandbox({ opensandbox: { enableDynamicPvcResize: true } }).opensandbox
        .enableDynamicPvcResize
    ).toBe(true);

    const numericCases = [
      { section: 'common', field: 'storageSizeGi', valid: [1, 10], invalid: [0, 0.1, 1.5, -2] },
      { section: 'common', field: 'devStorageSizeGi', valid: [1, 10], invalid: [0, 0.1, 1.5, -2] },
      {
        section: 'common',
        field: 'lifecycleConcurrency',
        valid: [1, 10, 100],
        invalid: [0, -1, 1.5, 101, NaN, Infinity]
      },
      {
        section: 'opensandbox',
        field: 'cpuOvercommitFactor',
        valid: [1, 1.5, 10],
        invalid: [0, 0.5, -1, NaN, Infinity]
      },
      {
        section: 'opensandbox',
        field: 'memoryOvercommitFactor',
        valid: [1, 1.5, 10],
        invalid: [0, 0.5, -1, NaN, Infinity]
      }
    ] as const;

    for (const { section, field, valid, invalid } of numericCases) {
      for (const value of valid) {
        expect(Reflect.get(resolveSandbox({ [section]: { [field]: value } })[section], field)).toBe(
          value
        );
      }
      for (const value of invalid) {
        expect(() => parseSandbox({ [section]: { [field]: value } })).toThrow();
      }
    }
  });

  it('validates volumeNamePrefix DNS label rules and outbound proxy settings', () => {
    const defaults = getDomainDefaultConfig('subservice').agentSandbox;
    expect(defaults.common).toMatchObject({ httpProxy: '', httpsProxy: '', noProxy: '' });
    expect(defaults.opensandbox.enableUpstreamProxy).toBe(false);

    const effective = resolveSandbox({
      common: {
        httpProxy: ' http://127.0.0.1:7890 ',
        httpsProxy: 'https://user:pass@10.1.2.3:8443/',
        noProxy: '.corp.local,10.0.0.0/8'
      },
      opensandbox: { volumeNamePrefix: 'fastgpt-session', enableUpstreamProxy: true }
    });
    expect(effective.common).toMatchObject({
      httpProxy: 'http://127.0.0.1:7890',
      httpsProxy: 'https://user:pass@10.1.2.3:8443/',
      noProxy: '.corp.local,10.0.0.0/8'
    });
    expect(effective.opensandbox).toMatchObject({
      volumeNamePrefix: 'fastgpt-session',
      enableUpstreamProxy: true
    });

    for (const badProxy of ['ftp://proxy.corp.local:21', 'not-a-url']) {
      expect(() => parseSandbox({ common: { httpProxy: badProxy } })).toThrow();
    }
    // 运行时 createSessionVolumeName 会对 `${prefix}-${id}` 做 DNS label 校验，管理端必须提前拒绝非法前缀。
    for (const badPrefix of ['FastGPT', 'fast_gpt', 'fast.gpt', 'fastgpt-']) {
      expect(() => resolveSandbox({ opensandbox: { volumeNamePrefix: badPrefix } })).toThrow();
    }
  });
});

describe('unvalidated instance config reads and strict saves', () => {
  it('retains invalid known fields and incomplete opensandbox config on reads without warning while rejecting saves', () => {
    const raw = {
      agentSandbox: {
        enabled: true,
        common: { memoryMiB: -1 },
        opensandbox: { baseUrl: 'not-a-url' }
      }
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const read = resolveDomainEffectiveConfig({
        domain: 'subservice',
        overrides: raw,
        options: { strict: false }
      });
      expect(read.agentSandbox.enabled).toBe(true);
      expect(read.agentSandbox.opensandbox.baseUrl).toBe('not-a-url');
      expect(read.agentSandbox.common.memoryMiB).toBe(-1);
      expect(read.agentSandbox.proxy.wsUrl).toBe('');
      expect(warn).not.toHaveBeenCalled();
      expect(() =>
        resolveDomainEffectiveConfig({ domain: 'subservice', overrides: raw })
      ).toThrow();
    } finally {
      warn.mockRestore();
    }
  });

  it('strips retired unknown fields even when sibling known fields are invalid', () => {
    const parsed = parseDomainOverrides({
      domain: 'performance',
      overrides: {
        legacyTopLevelKey: true,
        tracking: { batchUpdateTime: 5, retentionHours: -1 }
      },
      options: { strict: false }
    });
    expect(parsed).toEqual({
      tracking: { retentionHours: -1 }
    });
  });

  it('rejects invalid enum overrides on strict save while retaining them on lenient reads', () => {
    const cases = [
      { domain: 'auth' as const, overrides: { teamMode: 'legacy_mode' } },
      { domain: 'storage' as const, overrides: { downloadMode: 'legacy_mode' } },
      {
        domain: 'providers' as const,
        overrides: { documentParse: { provider: 'legacy_provider' } }
      }
    ];
    for (const { domain, overrides } of cases) {
      expect(() => parseDomainOverrides({ domain, overrides })).toThrow(ZodError);
      expect(
        resolveDomainEffectiveConfig({ domain, overrides, options: { strict: false } })
      ).toMatchObject(overrides);
    }
  });

  it('constrains performance.tracking.retentionHours strictly to 1..1000', () => {
    expect(
      resolveDomainEffectiveConfig({
        domain: 'performance',
        overrides: { tracking: { retentionHours: 1 } }
      }).tracking.retentionHours
    ).toBe(1);
    expect(
      resolveDomainEffectiveConfig({
        domain: 'performance',
        overrides: { tracking: { retentionHours: 1000 } }
      }).tracking.retentionHours
    ).toBe(1000);

    const invalidInputs: unknown[] = [0, -1, 1001, 1.5, '48', null];
    for (const invalid of invalidInputs) {
      let caughtError: unknown;
      try {
        parseDomainOverrides({
          domain: 'performance',
          overrides: { tracking: { retentionHours: invalid } }
        });
      } catch (error) {
        caughtError = error;
      }
      expect(caughtError).toBeInstanceOf(ZodError);
      if (caughtError instanceof ZodError) {
        expect(caughtError.issues[0]?.path).toEqual(['tracking', 'retentionHours']);
      }
    }

    expect(clampLlmTraceRetentionHours(0)).toBe(1);
    expect(clampLlmTraceRetentionHours(-5)).toBe(1);
    expect(clampLlmTraceRetentionHours(1440)).toBe(1000);
    expect(clampLlmTraceRetentionHours(24.8)).toBe(24);
  });

  it('distinguishes unset domain overrides from corrupted non-object root values', () => {
    expect(
      resolveDomainEffectiveConfig({
        domain: 'security',
        overrides: undefined,
        options: { strict: false }
      }).checkExternalFile
    ).toBe(false);

    for (const corrupted of ['invalid-domain', ['unexpected-array'], null, 42]) {
      expect(
        parseDomainOverrides({
          domain: 'security',
          overrides: corrupted,
          options: { strict: false }
        })
      ).toEqual(corrupted);
      expect(
        resolveDomainEffectiveConfig({
          domain: 'security',
          overrides: corrupted,
          options: { strict: false }
        })
      ).toEqual(corrupted);
    }
  });

  it('fills missing element defaults for sparse array items while retaining invalid fields', () => {
    const site = resolveDomainEffectiveConfig({
      domain: 'site',
      overrides: {
        navbarItems: [
          { id: 'nav-1', name: 'Docs', url: 'https://docs.example.test' },
          { id: 'nav-2', name: 'Broken', isActive: 'invalid-flag' }
        ]
      },
      options: { strict: false }
    });
    expect(site.navbarItems).toEqual([
      {
        id: 'nav-1',
        name: 'Docs',
        avatar: '',
        url: 'https://docs.example.test',
        isActive: true
      },
      {
        id: 'nav-2',
        name: 'Broken',
        avatar: '',
        url: '',
        isActive: 'invalid-flag'
      }
    ]);

    const providers = resolveDomainEffectiveConfig({
      domain: 'providers',
      overrides: {
        externalProviderWorkflowVariables: [{ key: 'EXT_KEY', name: 'External Key' }]
      },
      options: { strict: false }
    });
    expect(providers.externalProviderWorkflowVariables).toEqual([
      {
        key: 'EXT_KEY',
        name: 'External Key',
        intro: '',
        url: '',
        isOpen: true
      }
    ]);
  });

  it('keeps valid sibling domains when a read contains wrong types without logging warnings', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const snapshot = resolveSystemInstanceConfig(
        {
          site: { name: 'Existing' },
          providers: {
            documentParse: { provider: 'custom', customPdf: { key: 'private-synthetic-secret' } }
          },
          performance: { dataset: { qaMaxProcess: 'invalid-number' } }
        },
        { strict: false }
      );
      expect(snapshot.site.name).toBe('Existing');
      expect(snapshot.providers.documentParse.customPdf.key).toBe('private-synthetic-secret');
      expect(snapshot.performance.dataset.qaMaxProcess).toBe('invalid-number');
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
