import { describe, expect, it } from 'vitest';
import {
  CreateMcpToolsBodySchema,
  GetMcpToolsBodySchema,
  McpServerUrlSchema,
  RunMcpToolBodySchema,
  UpdateMcpToolsBodySchema
} from '@fastgpt/global/openapi/core/app/mcpTools/api';

describe('MCP tools URL validation schemas', () => {
  it('accepts valid http and https URLs and trims surrounding whitespace', () => {
    expect(McpServerUrlSchema.parse('https://example.com/mcp')).toBe('https://example.com/mcp');
    expect(McpServerUrlSchema.parse('  http://mcp.example.com:8080/sse  ')).toBe(
      'http://mcp.example.com:8080/sse'
    );
  });

  it.each([
    '',
    '   ',
    'not-a-url',
    'https://',
    'https:example.com/mcp',
    'ftp://example.com/mcp',
    'file:///etc/passwd'
  ])('rejects invalid MCP server URL: %j', (url) => {
    expect(McpServerUrlSchema.safeParse(url).success).toBe(false);
    expect(GetMcpToolsBodySchema.safeParse({ url, headerSecret: {} }).success).toBe(false);
    expect(
      CreateMcpToolsBodySchema.safeParse({
        name: 'MCP Tool',
        url,
        toolList: []
      }).success
    ).toBe(false);
    expect(
      UpdateMcpToolsBodySchema.safeParse({
        appId: '68ad85a7463006c963799a05',
        url,
        toolList: []
      }).success
    ).toBe(false);
    expect(
      RunMcpToolBodySchema.safeParse({
        url,
        toolName: 'search',
        params: {}
      }).success
    ).toBe(false);
  });
});
