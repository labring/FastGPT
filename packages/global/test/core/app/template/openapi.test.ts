import { describe, expect, it } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  GetAppTemplateDetailResponseSchema,
  ListAppTemplateQuerySchema,
  ListAppTemplateResponseSchema
} from '@fastgpt/global/openapi/core/app/template/api';

describe('ListAppTemplateQuerySchema', () => {
  it('should treat empty template type query as all templates', () => {
    expect(ListAppTemplateQuerySchema.parse({ type: '' }).type).toBe('all');
  });

  it('should keep omitted type as unspecified for handler defaults', () => {
    expect(ListAppTemplateQuerySchema.parse({})).toEqual({});
  });

  it('should accept app type and all filters', () => {
    expect(ListAppTemplateQuerySchema.parse({ type: AppTypeEnum.workflow }).type).toBe(
      AppTypeEnum.workflow
    );
    expect(ListAppTemplateQuerySchema.parse({ type: 'all' }).type).toBe('all');
  });

  it('rejects unknown template query type while degrading unknown read response fields', () => {
    expect(ListAppTemplateQuerySchema.safeParse({ type: 'future_app_type' }).success).toBe(false);

    const listRes = ListAppTemplateResponseSchema.parse({
      total: 1,
      list: [
        {
          templateId: 'tpl-future',
          name: 'Future Template',
          intro: 'desc',
          avatar: '/a.png',
          tags: ['agent'],
          type: 'future_app_type',
          userGuide: { type: 'video', link: 'https://example.com/guide' },
          workflow: {}
        }
      ]
    });
    expect(listRes.list[0].type).toBe(UNKNOWN_ENUM_VALUE);
    expect(listRes.list[0].userGuide).toEqual({
      type: UNKNOWN_ENUM_VALUE,
      link: 'https://example.com/guide'
    });

    const detailRes = GetAppTemplateDetailResponseSchema.parse({
      templateId: 'tpl-future',
      name: 'Future Template',
      intro: 'desc',
      avatar: '/a.png',
      tags: ['agent'],
      type: 'future_app_type',
      userGuide: { type: 'video', content: '# Video Guide' },
      workflow: { nodes: [], edges: [] }
    });
    expect(detailRes?.type).toBe(UNKNOWN_ENUM_VALUE);
    expect(detailRes?.userGuide).toEqual({
      type: UNKNOWN_ENUM_VALUE,
      content: '# Video Guide'
    });
  });
});
