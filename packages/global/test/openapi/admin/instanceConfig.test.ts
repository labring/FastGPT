import { describe, expect, it } from 'vitest';
import { SystemInstanceConfigUpdatedBySchema } from '../../../common/system/config/schema';
import {
  GetDomainConfigQuerySchema,
  GetDomainConfigResponseSchema,
  UpdateDomainConfigBodySchema
} from '../../../openapi/admin/system/instanceConfig/api';
import {
  ProbeConnectionBodySchema,
  ProbeConnectionResponseSchema
} from '../../../openapi/admin/system/instanceConfig/probe';
import {
  TestDocumentParseBodySchema,
  TestDocumentParseProviderSchema
} from '../../../openapi/admin/system/instanceConfig/testDocumentParse';
import { TestSandboxPvcResizeResponseSchema } from '../../../openapi/admin/system/instanceConfig/testSandboxPvcResize';
import { openAPIDocument } from '../../../openapi/provider/devapi';

describe('Instance config OpenAPI schemas', () => {
  it('validates GetDomainConfigQuerySchema', () => {
    expect(GetDomainConfigQuerySchema.parse({ domain: 'site' })).toEqual({ domain: 'site' });
    expect(GetDomainConfigQuerySchema.parse({ domain: 'performance' })).toEqual({
      domain: 'performance'
    });

    expect(GetDomainConfigQuerySchema.safeParse({ domain: 'non_existent' }).success).toBe(false);
  });

  it('validates UpdateDomainConfigBodySchema for one or more domains', () => {
    const valid = UpdateDomainConfigBodySchema.parse({
      items: [
        {
          domain: 'site',
          expectedRevision: 1,
          overrides: {
            name: 'New Site Name'
          }
        },
        {
          domain: 'auth',
          expectedRevision: 0,
          overrides: { openApiKeyMaxCount: 100 }
        }
      ],
      subPlans: { standard: { price: 1 } },
      subPlansExpectedRevision: 3
    });

    expect(valid.items).toHaveLength(2);
    expect(valid.items[0]).toMatchObject({
      domain: 'site',
      expectedRevision: 1,
      overrides: { name: 'New Site Name' }
    });
    expect(valid.subPlans).toEqual({ standard: { price: 1 } });
    expect(valid.subPlansExpectedRevision).toBe(3);

    // 套餐必须携带 commercial revision，且 revision 不能脱离套餐单独出现
    expect(
      UpdateDomainConfigBodySchema.safeParse({
        items: [{ domain: 'site', expectedRevision: 0, overrides: {} }],
        subPlans: { standard: { price: 1 } }
      }).success
    ).toBe(false);
    expect(
      UpdateDomainConfigBodySchema.safeParse({
        items: [{ domain: 'site', expectedRevision: 0, overrides: {} }],
        subPlansExpectedRevision: 1
      }).success
    ).toBe(false);

    // Negative revision should fail
    expect(
      UpdateDomainConfigBodySchema.safeParse({
        items: [
          {
            domain: 'site',
            expectedRevision: -1,
            overrides: {}
          }
        ]
      }).success
    ).toBe(false);

    // 至少需要一个配置域
    expect(UpdateDomainConfigBodySchema.safeParse({ items: [] }).success).toBe(false);
  });

  it('validates GetDomainConfigResponseSchema', () => {
    const response = GetDomainConfigResponseSchema.parse({
      domain: 'site',
      revision: 2,
      effectiveConfig: {
        name: 'FastGPT',
        description: 'AI platform'
      },
      overrides: {
        name: 'FastGPT'
      },
      updatedAt: new Date(),
      updatedBy: {
        actor: 'admin',
        username: 'root'
      }
    });

    expect(response.domain).toBe('site');
    expect(response.revision).toBe(2);
    expect(response).not.toHaveProperty('configuredSecretKeys');
    expect(response.updatedBy?.username).toBe('root');

    // 管理端 GET 响应容纳未来版本新增修改来源并降级为 unknown，写契约仍拒绝未知来源。
    const futureActorResponse = GetDomainConfigResponseSchema.parse({
      domain: 'site',
      revision: 3,
      effectiveConfig: { name: 'Future Site' },
      overrides: { name: 'Future Site' },
      updatedBy: {
        actor: 'future_actor',
        userId: 'u-future',
        username: 'future-bot'
      }
    });
    expect(futureActorResponse.updatedBy).toEqual({
      actor: 'unknown',
      userId: 'u-future',
      username: 'future-bot'
    });
    expect(SystemInstanceConfigUpdatedBySchema.safeParse({ actor: 'future_actor' }).success).toBe(
      false
    );
    expect(SystemInstanceConfigUpdatedBySchema.safeParse({ actor: 'unknown' }).success).toBe(false);
  });

  it('validates ProbeConnection schemas', () => {
    const validBody = ProbeConnectionBodySchema.parse({
      url: 'https://example.com'
    });
    expect(validBody.url).toBe('https://example.com');
    expect(validBody.timeoutMs).toBe(5000); // default

    expect(ProbeConnectionBodySchema.safeParse({ url: 'not-a-valid-url' }).success).toBe(false);

    for (const service of ['codeSandbox', 'opensandbox', 'volumeManager', 'mcpSse'] as const) {
      expect(
        ProbeConnectionBodySchema.safeParse({ service, url: 'https://example.com/base' }).success
      ).toBe(true);
      for (const url of [
        'ftp://example.com',
        'https://u:p@example.com',
        'https://example.com?x=1',
        'https://example.com#x'
      ]) {
        expect(ProbeConnectionBodySchema.safeParse({ service, url }).success).toBe(false);
      }
    }
    for (const service of ['codeSandbox', 'opensandbox', 'volumeManager'] as const) {
      expect(
        ProbeConnectionBodySchema.safeParse({
          service,
          url: 'https://example.com',
          token: 'draft-secret'
        }).success
      ).toBe(true);
      expect(
        ProbeConnectionBodySchema.safeParse({
          service,
          url: 'https://example.com',
          useStoredToken: true
        }).success
      ).toBe(true);
      expect(
        ProbeConnectionBodySchema.safeParse({
          service,
          url: 'https://example.com',
          token: 'draft-secret',
          useStoredToken: true
        }).success
      ).toBe(false);
    }
    // 通用探测仍接收含参数的目标 URL。
    expect(ProbeConnectionBodySchema.safeParse({ url: 'https://example.com?x=1' }).success).toBe(
      true
    );

    const validRes = ProbeConnectionResponseSchema.parse({
      connected: true,
      status: 200,
      statusText: 'OK',
      responseTimeMs: 35
    });
    expect(validRes.connected).toBe(true);
    expect(validRes.responseTimeMs).toBe(35);
    expect(validRes.errorCode).toBeUndefined();

    // 请求服务类型强校验拒绝未知值；响应错误码允许未知新旧值降级为 unknown 而不虚构缺省错误码。
    expect(
      ProbeConnectionBodySchema.safeParse({
        service: 'unknown-service',
        url: 'https://example.com'
      }).success
    ).toBe(false);
    expect(
      ProbeConnectionResponseSchema.parse({
        connected: false,
        responseTimeMs: 12,
        errorCode: 'legacy_probe_error'
      }).errorCode
    ).toBe('unknown');
  });

  it('registers bodyless testSandboxPvcResize path and validates its simplified response schema', () => {
    const operation =
      openAPIDocument.paths?.['/api/admin/system/config/testSandboxPvcResize']?.post;
    expect(operation).toBeDefined();
    expect(operation?.requestBody).toBeUndefined();

    expect(
      TestSandboxPvcResizeResponseSchema.parse({
        supported: true,
        responseTimeMs: 4200,
        initialBytes: 1_038_090_240,
        resizedBytes: 2_095_054_848
      })
    ).toEqual({
      supported: true,
      responseTimeMs: 4200,
      initialBytes: 1_038_090_240,
      resizedBytes: 2_095_054_848
    });

    const failure = TestSandboxPvcResizeResponseSchema.parse({
      supported: false,
      responseTimeMs: 1200,
      error: 'StorageClass does not allow volume expansion',
      errorCode: 'expansion_not_allowed'
    });
    expect(failure).toEqual({
      supported: false,
      responseTimeMs: 1200,
      error: 'StorageClass does not allow volume expansion'
    });
  });

  it('strictly validates TestDocumentParseProviderSchema and TestDocumentParseBodySchema', () => {
    expect(TestDocumentParseProviderSchema.parse('somark')).toBe('somark');
    expect(TestDocumentParseBodySchema.parse({ provider: 'sangfor' }).provider).toBe('sangfor');
    for (const invalid of ['', 'unknown', 'mineru', null, undefined]) {
      expect(TestDocumentParseProviderSchema.safeParse(invalid).success).toBe(false);
      expect(TestDocumentParseBodySchema.safeParse({ provider: invalid }).success).toBe(false);
    }
  });
});
