import { describe, expect, it } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  AppTemplateReadSchema,
  AppTemplateUnsettableFieldSchema
} from '@fastgpt/dal/db/repos/appTemplate/repo.type';

describe('AppTemplate DAL repo.type enum boundaries', () => {
  it('enforces write-strict unsettable field names', () => {
    for (const field of [
      'name',
      'intro',
      'avatar',
      'author',
      'tags',
      'type',
      'userGuide',
      'workflow'
    ] as const) {
      expect(AppTemplateUnsettableFieldSchema.parse(field)).toBe(field);
    }
    expect(AppTemplateUnsettableFieldSchema.safeParse('unknownField').success).toBe(false);
    expect(AppTemplateUnsettableFieldSchema.safeParse('templateId').success).toBe(false);
  });

  it('degrades unknown non-empty userGuide.type to unknown while dropping legacy empty {} userGuide', () => {
    const id = createEntityId();

    const withUnknownGuide = AppTemplateReadSchema.parse({
      _id: id,
      templateId: 'commercial-future-guide',
      name: 'Future Guide Template',
      type: 'future_app_type',
      promoteTags: ['wecom', 'future_tag'],
      hideTags: ['future_hide'],
      userGuide: { type: 'video', link: 'https://example.com/video-guide' },
      workflow: { nodes: [], edges: [] }
    });
    expect(withUnknownGuide).toMatchObject({
      templateId: 'commercial-future-guide',
      type: 'future_app_type',
      promoteTags: ['wecom'],
      hideTags: [],
      userGuide: {
        type: UNKNOWN_ENUM_VALUE,
        link: 'https://example.com/video-guide'
      }
    });

    const withEmptyGuide = AppTemplateReadSchema.parse({
      _id: id,
      templateId: 'commercial-empty-guide',
      name: 'Empty Guide Template',
      type: 'simple',
      userGuide: {},
      workflow: { nodes: [], edges: [] }
    });
    expect(withEmptyGuide.userGuide).toBeUndefined();
  });
});
