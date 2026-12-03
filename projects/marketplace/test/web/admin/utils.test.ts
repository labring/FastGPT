import { describe, expect, it } from 'vitest';
import { buildAdminApiUrl } from '../../../src/web/admin/api';
import {
  extractChildTools,
  extractJsonSchemaFields,
  extractLocalizedText,
  formatBytes
} from '../../../src/web/admin/utils';

describe('admin web helpers', () => {
  it('builds absolute API URLs respecting optional basePath', () => {
    expect(buildAdminApiUrl({ path: '/api/admin/plugins' })).toBe('/api/admin/plugins');
    expect(buildAdminApiUrl({ basePath: '/marketplace/', path: 'api/admin/plugins' })).toBe(
      '/marketplace/api/admin/plugins'
    );
  });

  it('formats byte sizes cleanly', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(2 * 1024 * 1024)).toBe('2.0 MB');
  });

  it('extracts localized text with graceful fallbacks', () => {
    expect(extractLocalizedText({ value: { en: 'Search', 'zh-CN': '搜索' } })).toBe('搜索');
    expect(extractLocalizedText({ value: { en: 'Search' } })).toBe('Search');
    expect(extractLocalizedText({ value: 'Plain text' })).toBe('Plain text');
  });

  it('parses JSON schema properties and child tools', () => {
    const fields = extractJsonSchemaFields({
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', description: 'Search query' },
        tags: { type: 'array', items: { type: 'string' }, default: [] },
        mode: { type: 'string', enum: ['fast', 'deep'] }
      }
    });

    expect(fields).toEqual([
      {
        key: 'query',
        type: 'string',
        required: true,
        description: 'Search query',
        defaultValue: undefined,
        enumValues: undefined
      },
      {
        key: 'tags',
        type: 'array<string>',
        required: false,
        description: undefined,
        defaultValue: '[]',
        enumValues: undefined
      },
      {
        key: 'mode',
        type: 'string',
        required: false,
        description: undefined,
        defaultValue: undefined,
        enumValues: ['fast', 'deep']
      }
    ]);

    expect(
      extractChildTools({
        children: [
          { id: 'sub-1', name: { en: 'Sub 1' }, inputSchema: { type: 'object' } },
          { name: { en: 'Invalid without id' } }
        ]
      })
    ).toHaveLength(1);
  });
});
