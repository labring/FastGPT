import { describe, expect, it } from 'vitest';
import {
  hasCompleteLangfuseCredentials,
  TracingConfigSchema
} from '@fastgpt/global/common/system/config/schemas/tracing';
import { adminConfigPageFieldsMap } from '@fastgpt/global/common/system/config/pageFields';
import {
  SYSTEM_INSTANCE_CONFIG_DOMAINS,
  parseDomainOverrides,
  resolveDomainEffectiveConfig,
  resolveSystemInstanceConfig,
  systemInstanceConfigDomainOverrideSchemaMap
} from '@fastgpt/global/common/system/config/schema';
import {
  systemInstanceConfigRegistry,
  systemInstanceConfigSectionList
} from '@fastgpt/global/common/system/config/registry';

/**
 * Langfuse 追踪域：Admin 热配置凭据。
 *
 * 空串语义 = 未配置，由 backend 回落到部署侧 LANGFUSE_* 环境变量；
 * secretKey 必须标记为 secret，否则明文会随 get 接口回传。
 */
describe('tracing domain', () => {
  it('is registered as a first-class instance config domain', () => {
    expect(SYSTEM_INSTANCE_CONFIG_DOMAINS).toContain('tracing');
    expect(systemInstanceConfigSectionList).toContain('tracing');
    expect(adminConfigPageFieldsMap['/admin/settings/tracing']).toEqual([
      'tracing.langfuse.secretKey',
      'tracing.langfuse.publicKey',
      'tracing.langfuse.baseUrl'
    ]);
  });

  it('defaults to empty credentials so deployment ENV keeps taking effect', () => {
    expect(TracingConfigSchema.parse({})).toEqual({
      langfuse: { secretKey: '', publicKey: '', baseUrl: '' }
    });
  });

  it('fills missing keys with empty strings when overrides are partial', () => {
    expect(TracingConfigSchema.parse({ langfuse: { publicKey: 'pk-lf-1' } })).toEqual({
      langfuse: { secretKey: '', publicKey: 'pk-lf-1', baseUrl: '' }
    });
  });

  it('rejects unknown keys so typos cannot be silently persisted', () => {
    expect(
      systemInstanceConfigDomainOverrideSchemaMap.tracing.safeParse({
        langfuse: { unknownKey: 'x' }
      }).success
    ).toBe(false);
  });

  it('marks secretKey as secret and applies without restart', () => {
    const byKey = new Map(systemInstanceConfigRegistry.map((item) => [item.key, item]));

    expect(byKey.get('tracing.langfuse.secretKey')?.secret).toBe(true);
    expect(byKey.get('tracing.langfuse.publicKey')?.secret).toBe(false);
    expect(byKey.get('tracing.langfuse.baseUrl')?.secret).toBe(false);

    // 凭据改动后必须能被热替换，否则只能重启才生效。
    for (const key of [
      'tracing.langfuse.secretKey',
      'tracing.langfuse.publicKey',
      'tracing.langfuse.baseUrl'
    ]) {
      expect(byKey.get(key)?.applyMode).toBe('reload');
    }
  });

  it('resolves through the instance snapshot', () => {
    const overrides = parseDomainOverrides({
      domain: 'tracing',
      overrides: { langfuse: { publicKey: 'pk-lf-1', baseUrl: 'https://lf.example.com' } }
    });
    const effective = resolveDomainEffectiveConfig({ domain: 'tracing', overrides });
    expect(effective).toEqual({
      langfuse: { secretKey: '', publicKey: 'pk-lf-1', baseUrl: 'https://lf.example.com' }
    });

    const snapshot = resolveSystemInstanceConfig({ tracing: overrides });
    expect(snapshot.tracing).toEqual(effective);
  });
});

describe('hasCompleteLangfuseCredentials', () => {
  it('requires both keys: one alone falls back to deployment ENV', () => {
    expect(
      hasCompleteLangfuseCredentials({ langfuse: { secretKey: 'sk-lf-1', publicKey: 'pk-lf-1' } })
    ).toBe(true);
    expect(hasCompleteLangfuseCredentials({ langfuse: { secretKey: 'sk-lf-1' } })).toBe(false);
    expect(hasCompleteLangfuseCredentials({ langfuse: { publicKey: 'pk-lf-1' } })).toBe(false);
    expect(hasCompleteLangfuseCredentials({ langfuse: {} })).toBe(false);
    expect(hasCompleteLangfuseCredentials(undefined)).toBe(false);
  });

  it('treats whitespace-only values as unset', () => {
    expect(
      hasCompleteLangfuseCredentials({ langfuse: { secretKey: '   ', publicKey: 'pk-lf-1' } })
    ).toBe(false);
  });
});
