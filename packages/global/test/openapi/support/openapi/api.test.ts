import { describe, expect, it } from 'vitest';
import {
  ApiKeyListSortBySchema,
  CreateApiKeyBodySchema,
  GetApiKeyListQuerySchema
} from '@fastgpt/global/openapi/support/openapi/api';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { ApiKeyTypeSchema } from '@fastgpt/global/support/openapi/schema';

describe('openapi support enum contracts', () => {
  it('strictly validates ApiKeyTypeSchema across create and list query boundaries', () => {
    expect(ApiKeyTypeSchema.parse(ApiKeyTypeEnum.personal)).toBe(ApiKeyTypeEnum.personal);
    expect(ApiKeyTypeSchema.parse(ApiKeyTypeEnum.app)).toBe(ApiKeyTypeEnum.app);
    for (const invalid of ['unknown', 'pat', '', null, undefined]) {
      expect(ApiKeyTypeSchema.safeParse(invalid).success).toBe(false);
    }

    expect(CreateApiKeyBodySchema.safeParse({ name: 'test key', type: 'pat' }).success).toBe(false);
    expect(GetApiKeyListQuerySchema.safeParse({ type: 'pat' }).success).toBe(false);
  });

  it('defaults omitted sortBy to createTime and rejects unknown sortBy values', () => {
    expect(ApiKeyListSortBySchema.parse('remainingPoints')).toBe('remainingPoints');
    expect(ApiKeyListSortBySchema.safeParse('name').success).toBe(false);

    expect(GetApiKeyListQuerySchema.parse({}).sortBy).toBe('createTime');
    expect(GetApiKeyListQuerySchema.parse({ sortBy: 'lastUsedTime' }).sortBy).toBe('lastUsedTime');
    expect(GetApiKeyListQuerySchema.safeParse({ sortBy: 'unknown' }).success).toBe(false);
  });
});
