import { describe, expect, it } from 'vitest';
import { openAPIDocument } from '../../../../openapi/provider/devapi';
import {
  GetTeamPlanStatusApiResponseSchema,
  GetTeamPlanStatusQuerySchema
} from '../../../../openapi/support/user/team/api';

describe('outlink branding OpenAPI', () => {
  it('uses the plan status and outlink APIs without a separate branding query', () => {
    expect(openAPIDocument.paths?.['/support/outLink/branding']).toBeUndefined();
    expect(openAPIDocument.paths?.['/support/outLink/list']?.get).toBeDefined();
    expect(openAPIDocument.paths?.['/support/outLink/update']?.put).toBeDefined();
    expect(openAPIDocument.paths?.['/support/user/team/plan/getTeamPlanStatus']?.get).toBeDefined();
  });

  it('supports the entitlement response without requiring a standard plan or usage data', () => {
    expect(GetTeamPlanStatusQuerySchema.parse({ scope: 'entitlements' })).toEqual({
      scope: 'entitlements'
    });
    expect(
      GetTeamPlanStatusApiResponseSchema.parse({
        scope: 'entitlements',
        canHideShareBrand: true
      })
    ).toEqual({ scope: 'entitlements', canHideShareBrand: true });
    for (const canUseTeamModel of [true, false]) {
      expect(
        GetTeamPlanStatusApiResponseSchema.parse({
          scope: 'entitlements',
          canHideShareBrand: false,
          canUseTeamModel
        })
      ).toEqual({ scope: 'entitlements', canHideShareBrand: false, canUseTeamModel });
    }
    expect(GetTeamPlanStatusQuerySchema.safeParse({ scope: 'invalid' }).success).toBe(false);
  });

  it('keeps OpenAPI request enums strict/required while allowing unknown fallbacks on read responses', () => {
    const listParams = openAPIDocument.paths?.['/support/outLink/list']?.get?.parameters ?? [];
    const typeParam = listParams.find(
      (param) => !('$ref' in param) && param.in === 'query' && param.name === 'type'
    );
    expect(typeParam).toBeDefined();
    if (!typeParam || '$ref' in typeParam || !typeParam.schema || '$ref' in typeParam.schema) {
      throw new Error('Expected inline query type schema');
    }
    expect(typeParam.required).toBe(true);
    expect(typeParam.schema.enum).toContain('share');
    expect(typeParam.schema.enum).not.toContain('unknown');

    const createDomainBody =
      openAPIDocument.paths?.['/proApi/support/customDomain/create']?.post?.requestBody;
    if (!createDomainBody || '$ref' in createDomainBody) {
      throw new Error('Expected inline customDomain create body');
    }
    const createDomainSchema = createDomainBody.content['application/json'].schema;
    if (!createDomainSchema || '$ref' in createDomainSchema) {
      throw new Error('Expected inline customDomain create schema');
    }
    expect(createDomainSchema.properties?.provider).toMatchObject({
      enum: ['aliyun', 'tencent', 'volcengine']
    });

    const listDomainRes =
      openAPIDocument.paths?.['/proApi/support/customDomain/list']?.get?.responses?.['200'];
    if (!listDomainRes || '$ref' in listDomainRes) {
      throw new Error('Expected inline customDomain list response');
    }
    const listDomainSchema = listDomainRes.content?.['application/json']?.schema;
    if (
      !listDomainSchema ||
      '$ref' in listDomainSchema ||
      !listDomainSchema.items ||
      '$ref' in listDomainSchema.items
    ) {
      throw new Error('Expected inline customDomain list items schema');
    }
    expect(listDomainSchema.items.properties?.status).toMatchObject({
      enum: ['active', 'inactive', 'unknown']
    });
    expect(listDomainSchema.items.properties?.provider).toMatchObject({
      enum: ['aliyun', 'tencent', 'volcengine', 'unknown']
    });
  });
});
