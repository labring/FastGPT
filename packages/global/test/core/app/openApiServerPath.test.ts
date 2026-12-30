import { describe, expect, it } from 'vitest';
import { getOpenApiServerPathFromDocument } from '@fastgpt/global/core/app/jsonschema';

describe('getOpenApiServerPathFromDocument', () => {
  it('extracts OpenAPI 3 servers[0].url with trimming and ignores malformed first server', () => {
    expect(
      getOpenApiServerPathFromDocument({
        servers: [{ url: ' https://api.example.com/v1 ' }, { url: 'https://backup.example.com' }]
      })
    ).toBe('https://api.example.com/v1');
    expect(
      getOpenApiServerPathFromDocument({
        servers: [{ description: 'missing url' }],
        host: 'ignored.example.com'
      })
    ).toBe('');
  });

  it('extracts Swagger 2 scheme/host/basePath and defaults scheme to https', () => {
    expect(
      getOpenApiServerPathFromDocument({
        schemes: ['http'],
        host: 'api.example.com',
        basePath: '/v2'
      })
    ).toBe('http://api.example.com/v2');
    expect(
      getOpenApiServerPathFromDocument({
        host: 'api.example.com',
        basePath: '/v2'
      })
    ).toBe('https://api.example.com/v2');
  });

  it('returns empty string for empty or non-record inputs', () => {
    expect(getOpenApiServerPathFromDocument(null)).toBe('');
    expect(getOpenApiServerPathFromDocument([])).toBe('');
    expect(getOpenApiServerPathFromDocument({})).toBe('');
  });
});
