import type { LookupAllOptions, LookupAddress } from 'node:dns';
import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import type { AppRepository } from '@fastgpt/dal/db/repos/app/repo.type';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import http from 'http';
import net from 'net';
import os from 'os';
import dns from 'dns/promises';
import { Agent, ProxyAgent, fetch as undiciFetch } from 'undici';

// --- Hoisted mocks ---
const { mockDereference, appRepoOverrides } = vi.hoisted(() => ({
  mockDereference: vi.fn(),
  appRepoOverrides: {} as Partial<AppRepository>
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'AppRepository',
    overrides: appRepoOverrides
  });
});

vi.mock('@apidevtools/json-schema-ref-parser', () => ({
  default: {
    dereference: (...args: any[]) => mockDereference(...args)
  }
}));

import { StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport, SseError } from '@modelcontextprotocol/sdk/client/sse.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  MCPClient,
  assertMCPUrlNotInternal,
  createMcpSseFetch,
  createMcpSafeFetch,
  getMCPChildren
} from '../../../core/app/mcp';
import type { AppSchemaType } from '@fastgpt/global/core/app/type';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { AppPublishedWorkflow } from '../../../core/app/version/controller';
import { PRIVATE_URL_TEXT } from '../../../common/system/utils';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { getLogger, LogCategories } from '../../../common/logger';

// Access private client via prototype for spying
const getPrivateClient = (mcpClient: MCPClient) =>
  (mcpClient as any).client as {
    connect: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
    listTools: ReturnType<typeof vi.fn>;
    callTool: ReturnType<typeof vi.fn>;
  };

beforeEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

const originalCheckInternalIp = getTestInstanceConfig().security.checkInternalIp;

afterEach(() => {
  resetDalRepoOverrides(appRepoOverrides);
  getTestInstanceConfig().security.checkInternalIp = originalCheckInternalIp;
  vi.unstubAllEnvs();
});

const listen = (handler: http.RequestListener, host = '127.0.0.1') =>
  new Promise<http.Server>((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, host, () => resolve(server));
  });

const closeServer = (server: http.Server) =>
  new Promise<void>((resolve, reject) => {
    server.closeAllConnections?.();
    server.close((err) => (err ? reject(err) : resolve()));
  });

const getServerPort = (server: http.Server): number => {
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Invalid test server address');
  }
  return address.port;
};

/**
 * 构造一个非 loopback 的本机访问地址,用于模拟“初始 MCP URL 通过 SSRF 校验”。
 * CHECK_INTERNAL_IP=false 时私网地址会放行,但 loopback/metadata 仍然恒拦截。
 */
const getReachablePrivateHost = () => {
  const interfaces = os.networkInterfaces();
  for (const items of Object.values(interfaces)) {
    for (const item of items || []) {
      if (item.family === 'IPv4' && !item.internal) {
        return item.address;
      }
    }
  }
  return undefined;
};

// 显式选择 all: true 对应的重载，Vitest 默认推导为单地址返回值。
const resolver: {
  lookup: (host: string, options: LookupAllOptions) => Promise<LookupAddress[]>;
} = dns;

describe('MCPClient', () => {
  const config = { url: 'https://example.com/mcp', headers: { Authorization: 'Bearer test' } };

  describe('assertMCPUrlNotInternal', () => {
    it('should reject localhost MCP endpoints', async () => {
      const promise = assertMCPUrlNotInternal('http://localhost:3000/mcp');
      await expect(promise).rejects.toBeInstanceOf(UserConfigError);
      await expect(promise).rejects.toThrow(`MCP URL: ${PRIVATE_URL_TEXT}`);
    });

    it.each(['b06d0e0366e7b7d43bc9b109e19f4691', '', '   ', 'https://'])(
      'should reject invalid MCP URL %j as UserConfigError without leaking raw input',
      async (invalidUrl) => {
        const promise = assertMCPUrlNotInternal(invalidUrl);
        await expect(promise).rejects.toBeInstanceOf(UserConfigError);
        await expect(promise).rejects.toThrow('MCP URL must be a valid URL');
        if (invalidUrl.trim()) {
          await promise.catch((error: unknown) => {
            expect(error instanceof Error ? error.message : String(error)).not.toContain(
              invalidUrl
            );
          });
        }
      }
    );

    it.each(['ftp://example.com/mcp', 'file:///etc/passwd'])(
      'should reject unsupported MCP protocol %j as UserConfigError',
      async (unsupportedUrl) => {
        const promise = assertMCPUrlNotInternal(unsupportedUrl);
        await expect(promise).rejects.toBeInstanceOf(UserConfigError);
        await expect(promise).rejects.toThrow('MCP URL must use http or https protocol');
      }
    );

    it('should allow public MCP endpoints', async () => {
      await expect(assertMCPUrlNotInternal('https://example.com/mcp')).resolves.toBeUndefined();
    });
  });

  // Helper: stub getConnection to avoid real network calls
  const stubConnection = (mcpClient: MCPClient) => {
    const client = getPrivateClient(mcpClient);
    client.connect = vi.fn().mockResolvedValue(undefined);
    client.close = vi.fn().mockResolvedValue(undefined);
    client.listTools = vi.fn();
    client.callTool = vi.fn();
    // Stub getConnection to skip real transport creation
    (mcpClient as any).getConnection = vi.fn().mockResolvedValue(client);
    return client;
  };

  describe('constructor', () => {
    it('should create client with url and headers', () => {
      const client = new MCPClient(config);
      expect(client).toBeDefined();
      expect((client as any).url).toBe(config.url);
      expect((client as any).headers).toEqual(config.headers);
    });
  });

  describe('closeConnection', () => {
    it('should close connection successfully', async () => {
      const mcpClient = new MCPClient(config);
      const client = getPrivateClient(mcpClient);
      client.close = vi.fn().mockResolvedValue(undefined);

      await mcpClient.closeConnection();
      expect(client.close).toHaveBeenCalled();
    });

    it('should not throw when close fails', async () => {
      const mcpClient = new MCPClient(config);
      const client = getPrivateClient(mcpClient);
      client.close = vi.fn().mockRejectedValue(new Error('close failed'));

      await expect(mcpClient.closeConnection()).resolves.toBeUndefined();
    });

    it('should close the MCP fetch dispatcher with the client', async () => {
      const mcpClient = new MCPClient(config);
      const client = getPrivateClient(mcpClient);
      client.close = vi.fn().mockResolvedValue(undefined);
      client.connect = vi.fn().mockResolvedValue(undefined);

      await (mcpClient as any).getConnection();
      const safeFetch = (mcpClient as any).safeFetch;
      const close = vi.spyOn(safeFetch, 'close');

      await mcpClient.closeConnection();

      expect(close).toHaveBeenCalledOnce();
      expect((mcpClient as any).safeFetch).toBeNull();
    });
  });

  describe('getTools', () => {
    it('should return processed tools list', async () => {
      const mcpClient = new MCPClient(config);
      const client = stubConnection(mcpClient);

      const rawTools = [
        {
          name: 'tool1',
          description: 'desc1',
          inputSchema: { type: 'object', properties: { a: { type: 'string' } } }
        },
        {
          name: 'tool2',
          description: '',
          inputSchema: undefined
        }
      ];
      client.listTools.mockResolvedValue({ tools: rawTools });
      mockDereference.mockImplementation((schema: any) => Promise.resolve(schema));

      const tools = await mcpClient.getTools();

      expect(tools).toHaveLength(2);
      expect(tools[0]).toEqual({
        name: 'tool1',
        description: 'desc1',
        inputSchema: { type: 'object', properties: { a: { type: 'string' } } }
      });
      expect(tools[1]).toEqual({
        name: 'tool2',
        description: '',
        inputSchema: { type: 'object', properties: {} }
      });
    });

    it('should reject when tools response is not an array', async () => {
      const mcpClient = new MCPClient(config);
      const client = stubConnection(mcpClient);
      client.listTools.mockResolvedValue({ tools: 'not-array' });

      await expect(mcpClient.getTools()).rejects.toThrow('Get tools response is not an array');
    });

    it('preserves configuration errors for the centralized logger', async () => {
      const mcpClient = new MCPClient(config);
      const client = stubConnection(mcpClient);
      const logger = getLogger(LogCategories.MODULE.APP.MCP_TOOLS);
      const errorLog = vi.spyOn(logger, 'error');
      const warnLog = vi.spyOn(logger, 'warn');
      client.listTools.mockRejectedValue(new StreamableHTTPError(401, 'Invalid MCP credentials'));

      await expect(mcpClient.getTools()).rejects.toMatchObject({
        name: 'UserConfigError'
      });

      expect(errorLog).not.toHaveBeenCalled();
      expect(warnLog).toHaveBeenCalledWith(
        'MCP client failed to get tools',
        expect.objectContaining({
          urlHost: 'example.com',
          error: expect.objectContaining({
            name: 'UserConfigError',
            cause: expect.objectContaining({ code: 401 })
          })
        })
      );
    });

    it('should fallback to original schema when dereference fails', async () => {
      const mcpClient = new MCPClient(config);
      const client = stubConnection(mcpClient);

      const rawTools = [
        {
          name: 'tool1',
          description: 'desc',
          inputSchema: { type: 'object', properties: { x: { $ref: '#/bad' } } }
        }
      ];
      client.listTools.mockResolvedValue({ tools: rawTools });
      mockDereference.mockRejectedValue(new Error('dereference failed'));

      const tools = await mcpClient.getTools();

      expect(tools).toHaveLength(1);
      expect(tools[0].inputSchema).toEqual({
        type: 'object',
        properties: { x: { $ref: '#/bad' } }
      });
    });

    it('should resolve internal $ref in definitions', async () => {
      const mcpClient = new MCPClient(config);
      const client = stubConnection(mcpClient);

      const schemaWithRef = {
        type: 'object',
        definitions: {
          Address: {
            type: 'object',
            properties: {
              street: { type: 'string' },
              city: { type: 'string' }
            }
          }
        },
        properties: {
          home: { $ref: '#/definitions/Address' }
        }
      };
      client.listTools.mockResolvedValue({
        tools: [{ name: 'refTool', description: 'has ref', inputSchema: schemaWithRef }]
      });

      // Simulate what $RefParser.dereference would return
      const dereferenced = {
        type: 'object',
        definitions: {
          Address: {
            type: 'object',
            properties: { street: { type: 'string' }, city: { type: 'string' } }
          }
        },
        properties: {
          home: {
            type: 'object',
            properties: { street: { type: 'string' }, city: { type: 'string' } }
          }
        }
      };
      mockDereference.mockResolvedValue(dereferenced);

      const tools = await mcpClient.getTools();

      expect(tools[0]).toBeDefined();
      const inputSchema = tools[0]!.inputSchema!;
      const homeSchema = inputSchema.properties!['home'] as any;
      expect(homeSchema).toEqual({
        type: 'object',
        properties: { street: { type: 'string' }, city: { type: 'string' } }
      });
      expect(homeSchema).not.toHaveProperty('$ref');
    });

    it('should resolve nested $ref references', async () => {
      const mcpClient = new MCPClient(config);
      const client = stubConnection(mcpClient);

      const schemaWithNestedRef = {
        type: 'object',
        definitions: {
          Name: {
            type: 'object',
            properties: { first: { type: 'string' }, last: { type: 'string' } }
          },
          Person: {
            type: 'object',
            properties: {
              name: { $ref: '#/definitions/Name' },
              age: { type: 'number' }
            }
          }
        },
        properties: {
          owner: { $ref: '#/definitions/Person' }
        }
      };
      client.listTools.mockResolvedValue({
        tools: [{ name: 'nestedRef', description: 'nested', inputSchema: schemaWithNestedRef }]
      });

      const fullyDereferenced = {
        type: 'object',
        definitions: {
          Name: {
            type: 'object',
            properties: { first: { type: 'string' }, last: { type: 'string' } }
          },
          Person: {
            type: 'object',
            properties: {
              name: {
                type: 'object',
                properties: { first: { type: 'string' }, last: { type: 'string' } }
              },
              age: { type: 'number' }
            }
          }
        },
        properties: {
          owner: {
            type: 'object',
            properties: {
              name: {
                type: 'object',
                properties: { first: { type: 'string' }, last: { type: 'string' } }
              },
              age: { type: 'number' }
            }
          }
        }
      };
      mockDereference.mockResolvedValue(fullyDereferenced);

      const tools = await mcpClient.getTools();

      // Verify nested refs are fully resolved
      expect(tools[0]).toBeDefined();
      const inputSchema = tools[0]!.inputSchema!;
      const ownerProps = (inputSchema.properties!['owner'] as any).properties;
      expect(ownerProps.name.properties).toEqual({
        first: { type: 'string' },
        last: { type: 'string' }
      });
      expect(ownerProps.age).toEqual({ type: 'number' });
    });

    it('should resolve $ref in array items', async () => {
      const mcpClient = new MCPClient(config);
      const client = stubConnection(mcpClient);

      const schemaWithArrayRef = {
        type: 'object',
        definitions: {
          Tag: { type: 'object', properties: { label: { type: 'string' } } }
        },
        properties: {
          tags: { type: 'array', items: { $ref: '#/definitions/Tag' } }
        }
      };
      client.listTools.mockResolvedValue({
        tools: [{ name: 'arrayRef', description: 'array ref', inputSchema: schemaWithArrayRef }]
      });

      mockDereference.mockResolvedValue({
        type: 'object',
        definitions: {
          Tag: { type: 'object', properties: { label: { type: 'string' } } }
        },
        properties: {
          tags: {
            type: 'array',
            items: { type: 'object', properties: { label: { type: 'string' } } }
          }
        }
      });

      const tools = await mcpClient.getTools();

      expect(tools[0]).toBeDefined();
      const inputSchema = tools[0]!.inputSchema!;
      const tagsSchema = inputSchema.properties!['tags'] as any;
      expect(tagsSchema.items).toEqual({
        type: 'object',
        properties: { label: { type: 'string' } }
      });
      expect(tagsSchema.items).not.toHaveProperty('$ref');
    });

    it('should keep recursive $ref schema JSON-serializable', async () => {
      const mcpClient = new MCPClient(config);
      const client = stubConnection(mcpClient);

      // 递归 $ref：request -> properties -> children -> items -> 回到根
      const recursiveSchema = {
        type: 'object',
        properties: {
          request: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              children: { type: 'array', items: { $ref: '#' } }
            }
          }
        }
      };
      client.listTools.mockResolvedValue({
        tools: [{ name: 'recursive', description: 'recursive ref', inputSchema: recursiveSchema }]
      });

      // 交给真实解析器执行 getTools 传入的选项，验证递归 $ref 不会产出循环引用对象
      const actual = await vi.importActual<typeof import('@apidevtools/json-schema-ref-parser')>(
        '@apidevtools/json-schema-ref-parser'
      );
      mockDereference.mockImplementation((schema, options) =>
        actual.default.dereference(schema, options)
      );

      const tools = await mcpClient.getTools();

      expect(() => JSON.stringify(tools)).not.toThrow();
      expect(tools[0]!.inputSchema!.properties!['request']).toEqual({
        type: 'object',
        properties: {
          name: { type: 'string' },
          children: { type: 'array', items: { $ref: '#' } }
        }
      });
    });

    it('should handle tool with no description', async () => {
      const mcpClient = new MCPClient(config);
      const client = stubConnection(mcpClient);
      client.listTools.mockResolvedValue({
        tools: [{ name: 'noDesc', inputSchema: undefined }]
      });

      const tools = await mcpClient.getTools();
      expect(tools[0].description).toBe('');
    });

    it('should close connection in finally block', async () => {
      const mcpClient = new MCPClient(config);
      const client = stubConnection(mcpClient);
      client.listTools.mockResolvedValue({ tools: [] });

      const closeSpy = vi.spyOn(mcpClient, 'closeConnection').mockResolvedValue(undefined);
      await mcpClient.getTools();
      expect(closeSpy).toHaveBeenCalled();
    });

    it('should close connection even on error', async () => {
      const mcpClient = new MCPClient(config);
      const client = stubConnection(mcpClient);
      client.listTools.mockRejectedValue(new Error('list failed'));

      const closeSpy = vi.spyOn(mcpClient, 'closeConnection').mockResolvedValue(undefined);
      await expect(mcpClient.getTools()).rejects.toThrow('list failed');
      expect(closeSpy).toHaveBeenCalled();
    });

    it('should deep clone schema before dereference', async () => {
      const mcpClient = new MCPClient(config);
      const client = stubConnection(mcpClient);

      const originalSchema = {
        type: 'object',
        properties: { a: { type: 'string' } },
        definitions: { Foo: { type: 'number' } }
      };
      client.listTools.mockResolvedValue({
        tools: [{ name: 't', description: 'd', inputSchema: originalSchema }]
      });
      mockDereference.mockImplementation((schema: any) => {
        schema.mutated = true;
        return Promise.resolve(schema);
      });

      await mcpClient.getTools();
      // Original schema should not be mutated
      expect(originalSchema).not.toHaveProperty('mutated');
    });

    it('should follow nextCursor across multiple tools/list pages including empty intermediate pages', async () => {
      const mcpClient = new MCPClient(config);
      const client = stubConnection(mcpClient);
      const closeSpy = vi.spyOn(mcpClient, 'closeConnection').mockResolvedValue(undefined);
      mockDereference.mockImplementation((schema: any) => Promise.resolve(schema));

      client.listTools
        .mockResolvedValueOnce({
          tools: [
            {
              name: 'tool_1',
              description: 'first',
              inputSchema: { type: 'object', properties: { a: { type: 'string' } } }
            },
            {
              name: 'tool_2',
              description: 'second',
              inputSchema: { type: 'object', properties: {} }
            }
          ],
          nextCursor: 'cursor-1'
        })
        .mockResolvedValueOnce({
          tools: [],
          nextCursor: 'cursor-2'
        })
        .mockResolvedValueOnce({
          tools: [
            {
              name: 'tool_3',
              description: 'third',
              inputSchema: { type: 'object', properties: { b: { type: 'number' } } }
            }
          ]
        });

      const tools = await mcpClient.getTools();

      expect(client.listTools).toHaveBeenCalledTimes(3);
      expect(client.listTools.mock.calls[0]).toEqual([]);
      expect(client.listTools.mock.calls[1]).toEqual([{ cursor: 'cursor-1' }]);
      expect(client.listTools.mock.calls[2]).toEqual([{ cursor: 'cursor-2' }]);
      expect(tools.map((tool) => tool.name)).toEqual(['tool_1', 'tool_2', 'tool_3']);
      expect(tools[2]?.inputSchema).toEqual({
        type: 'object',
        properties: { b: { type: 'number' } }
      });
      expect(closeSpy).toHaveBeenCalledOnce();
    });

    it('should stop pagination when nextCursor is an empty string', async () => {
      const mcpClient = new MCPClient(config);
      const client = stubConnection(mcpClient);
      mockDereference.mockImplementation((schema: any) => Promise.resolve(schema));

      client.listTools.mockResolvedValueOnce({
        tools: [{ name: 'only_tool', description: 'single', inputSchema: { type: 'object' } }],
        nextCursor: ''
      });

      const tools = await mcpClient.getTools();

      expect(client.listTools).toHaveBeenCalledTimes(1);
      expect(tools.map((tool) => tool.name)).toEqual(['only_tool']);
    });

    it('should reject with UserConfigError when a subsequent page returns non-array tools', async () => {
      const mcpClient = new MCPClient(config);
      const client = stubConnection(mcpClient);
      const closeSpy = vi.spyOn(mcpClient, 'closeConnection').mockResolvedValue(undefined);

      client.listTools
        .mockResolvedValueOnce({
          tools: [{ name: 'tool_1', description: 'first' }],
          nextCursor: 'cursor-1'
        })
        .mockResolvedValueOnce({
          tools: 'not-array'
        });

      const request = mcpClient.getTools();
      await expect(request).rejects.toBeInstanceOf(UserConfigError);
      await expect(request).rejects.toThrow('Get tools response is not an array');
      expect(client.listTools).toHaveBeenCalledTimes(2);
      expect(closeSpy).toHaveBeenCalledOnce();
    });

    it.each([
      {
        label: 'direct self-loop cursor',
        pages: [
          { tools: [{ name: 'tool_1' }], nextCursor: 'cursor-1' },
          { tools: [{ name: 'tool_2' }], nextCursor: 'cursor-1' }
        ],
        expectedCalls: 2
      },
      {
        label: 'multi-hop cyclic cursor',
        pages: [
          { tools: [{ name: 'tool_1' }], nextCursor: 'cursor-1' },
          { tools: [{ name: 'tool_2' }], nextCursor: 'cursor-2' },
          { tools: [{ name: 'tool_3' }], nextCursor: 'cursor-1' }
        ],
        expectedCalls: 3
      }
    ])('should reject with UserConfigError on $label', async ({ pages, expectedCalls }) => {
      const mcpClient = new MCPClient(config);
      const client = stubConnection(mcpClient);
      const closeSpy = vi.spyOn(mcpClient, 'closeConnection').mockResolvedValue(undefined);

      for (const page of pages) {
        client.listTools.mockResolvedValueOnce(page);
      }

      const request = mcpClient.getTools();
      await expect(request).rejects.toBeInstanceOf(UserConfigError);
      await expect(request).rejects.toThrow('Duplicate pagination cursor');
      expect(client.listTools).toHaveBeenCalledTimes(expectedCalls);
      expect(closeSpy).toHaveBeenCalledOnce();
    });

    it.each([
      { label: 'number cursor', nextCursor: 123 },
      { label: 'explicit null cursor', nextCursor: null }
    ])('should reject with UserConfigError when nextCursor is $label', async ({ nextCursor }) => {
      const mcpClient = new MCPClient(config);
      const client = stubConnection(mcpClient);
      const closeSpy = vi.spyOn(mcpClient, 'closeConnection').mockResolvedValue(undefined);

      client.listTools.mockResolvedValueOnce({
        tools: [{ name: 'tool_1' }],
        nextCursor
      });

      const request = mcpClient.getTools();
      await expect(request).rejects.toBeInstanceOf(UserConfigError);
      await expect(request).rejects.toThrow('Invalid tools pagination cursor');
      expect(client.listTools).toHaveBeenCalledTimes(1);
      expect(mockDereference).not.toHaveBeenCalled();
      expect(closeSpy).toHaveBeenCalledOnce();
    });

    it('should allow up to 100 pages and reject with UserConfigError when page cap is exceeded', async () => {
      mockDereference.mockImplementation((schema: any) => Promise.resolve(schema));

      // Exactly 100 pages (last page has no nextCursor) should succeed
      const exactClient = new MCPClient(config);
      const exactSdkClient = stubConnection(exactClient);
      let exactPage = 0;
      exactSdkClient.listTools.mockImplementation(async () => {
        exactPage += 1;
        return {
          tools: [{ name: `tool_${exactPage}`, description: '' }],
          ...(exactPage < 100 ? { nextCursor: `cursor_${exactPage}` } : {})
        };
      });

      const exactTools = await exactClient.getTools();
      expect(exactSdkClient.listTools).toHaveBeenCalledTimes(100);
      expect(exactTools).toHaveLength(100);
      expect(exactTools[99]?.name).toBe('tool_100');

      // 100th page still returning a nextCursor should be rejected without fetching page 101
      const cappedClient = new MCPClient(config);
      const cappedSdkClient = stubConnection(cappedClient);
      const closeSpy = vi.spyOn(cappedClient, 'closeConnection').mockResolvedValue(undefined);
      let cappedPage = 0;
      cappedSdkClient.listTools.mockImplementation(async () => {
        cappedPage += 1;
        return {
          tools: [{ name: `tool_${cappedPage}`, description: '' }],
          nextCursor: `cursor_${cappedPage}`
        };
      });

      const request = cappedClient.getTools();
      await expect(request).rejects.toBeInstanceOf(UserConfigError);
      await expect(request).rejects.toThrow('Maximum tools/list pages exceeded: 100');
      expect(cappedSdkClient.listTools).toHaveBeenCalledTimes(100);
      expect(closeSpy).toHaveBeenCalledOnce();
    });

    it('should stop pagination and close connection when cumulative raw tools size exceeds budget', async () => {
      const mcpClient = new MCPClient(config);
      const client = stubConnection(mcpClient);
      const closeSpy = vi.spyOn(mcpClient, 'closeConnection').mockResolvedValue(undefined);
      mockDereference.mockImplementation((schema: any) => Promise.resolve(schema));

      const twoMiBText = 'a'.repeat(2 * 1024 * 1024);
      client.listTools
        .mockResolvedValueOnce({
          tools: [
            {
              name: 'tool_page_1',
              description: twoMiBText,
              inputSchema: { type: 'object', properties: {} }
            }
          ],
          nextCursor: 'cursor-1'
        })
        .mockResolvedValueOnce({
          tools: [
            {
              name: 'tool_page_2',
              description: twoMiBText,
              inputSchema: { type: 'object', properties: {} }
            }
          ],
          nextCursor: 'cursor-2'
        })
        .mockResolvedValueOnce({
          tools: [{ name: 'tool_page_3', description: 'should not be fetched' }]
        });

      const request = mcpClient.getTools();
      await expect(request).rejects.toBeInstanceOf(UserConfigError);
      await expect(request).rejects.toThrow('Maximum tools/list payload size exceeded');
      expect(client.listTools).toHaveBeenCalledTimes(2);
      // Page 2 failed the raw size budget before dereferencing its schemas
      expect(mockDereference).toHaveBeenCalledTimes(1);
      expect(closeSpy).toHaveBeenCalledOnce();
    });

    it('should stop pagination and close connection when dereferenced tools size exceeds budget', async () => {
      const mcpClient = new MCPClient(config);
      const client = stubConnection(mcpClient);
      const closeSpy = vi.spyOn(mcpClient, 'closeConnection').mockResolvedValue(undefined);

      const expandedPayload = 'x'.repeat(2.5 * 1024 * 1024);
      mockDereference.mockImplementation(async () => ({
        type: 'object',
        properties: {
          blob: { type: 'string', description: expandedPayload }
        }
      }));

      client.listTools
        .mockResolvedValueOnce({
          tools: [
            {
              name: 'expanded_page_1',
              description: 'small raw',
              inputSchema: { type: 'object', properties: {} }
            }
          ],
          nextCursor: 'cursor-1'
        })
        .mockResolvedValueOnce({
          tools: [
            {
              name: 'expanded_page_2',
              description: 'small raw',
              inputSchema: { type: 'object', properties: {} }
            }
          ],
          nextCursor: 'cursor-2'
        })
        .mockResolvedValueOnce({
          tools: [{ name: 'expanded_page_3', description: 'should not be fetched' }]
        });

      const request = mcpClient.getTools();
      await expect(request).rejects.toBeInstanceOf(UserConfigError);
      await expect(request).rejects.toThrow('Maximum tools/list payload size exceeded');
      expect(client.listTools).toHaveBeenCalledTimes(2);
      expect(closeSpy).toHaveBeenCalledOnce();
    });

    it('should bound schema dereference concurrency across pages while preserving tool order', async () => {
      const mcpClient = new MCPClient(config);
      const client = stubConnection(mcpClient);
      const closeSpy = vi.spyOn(mcpClient, 'closeConnection').mockResolvedValue(undefined);

      const totalPages = 20;
      const toolsPerPage = 50;
      const expectedNames: string[] = [];

      for (let page = 0; page < totalPages; page++) {
        const pageTools = Array.from({ length: toolsPerPage }, (_, offset) => {
          const index = page * toolsPerPage + offset;
          const name = `tool_${index}`;
          expectedNames.push(name);
          return {
            name,
            description: `Tool ${index}`,
            inputSchema: {
              type: 'object',
              properties: {
                seq: { type: 'number', default: index }
              }
            }
          };
        });
        client.listTools.mockResolvedValueOnce({
          tools: pageTools,
          ...(page + 1 < totalPages ? { nextCursor: `cursor_${page + 1}` } : {})
        });
      }

      let inFlight = 0;
      let maxInFlight = 0;
      mockDereference.mockImplementation(async (schema: any) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        // 故意让靠前工具比靠后工具晚完成，验证并发受限时仍严格保持服务端工具顺序
        const seq = schema?.properties?.seq?.default ?? 0;
        const delayTicks = 3 - (seq % 4);
        for (let tick = 0; tick <= delayTicks; tick++) {
          await Promise.resolve();
        }
        inFlight -= 1;
        return schema;
      });

      const tools = await mcpClient.getTools();

      expect(client.listTools).toHaveBeenCalledTimes(totalPages);
      expect(mockDereference).toHaveBeenCalledTimes(totalPages * toolsPerPage);
      expect(maxInFlight).toBe(8);
      expect(inFlight).toBe(0);
      expect(tools.map((tool) => tool.name)).toEqual(expectedNames);
      expect(closeSpy).toHaveBeenCalledOnce();
    });

    it('should fetch all paginated tools end-to-end over real Streamable HTTP MCP server', async () => {
      getTestInstanceConfig().security.checkInternalIp = true;
      vi.spyOn(dns, 'resolve4').mockRejectedValue(new Error('DNS unavailable'));
      vi.spyOn(dns, 'resolve6').mockRejectedValue(new Error('DNS unavailable'));
      mockDereference.mockImplementation((schema: any) => Promise.resolve(schema));

      const allTools = Array.from({ length: 5 }, (_, index) => ({
        name: `tool_${index + 1}`,
        description: `Tool ${index + 1}`,
        inputSchema: { type: 'object' as const, properties: {} }
      }));
      const receivedCursors: Array<string | undefined> = [];

      const httpServer = await listen(async (req, res) => {
        if (req.url?.startsWith('http://') || req.url?.startsWith('https://')) {
          const parsedUrl = new URL(req.url);
          req.url = `${parsedUrl.pathname}${parsedUrl.search}`;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const rawBody = Buffer.concat(chunks).toString('utf8');
        const parsedBody = rawBody ? JSON.parse(rawBody) : undefined;

        const mcpServer = new Server(
          { name: 'paged-test-server', version: '1.0.0' },
          { capabilities: { tools: {} } }
        );
        mcpServer.setRequestHandler(ListToolsRequestSchema, async (request) => {
          const cursor = request.params?.cursor;
          receivedCursors.push(cursor);
          const start = cursor ? Number(cursor) : 0;
          const nextCursor = start + 2 < allTools.length ? String(start + 2) : undefined;
          return {
            tools: allTools.slice(start, start + 2),
            ...(nextCursor ? { nextCursor } : {})
          };
        });

        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true
        });
        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, parsedBody);
        await transport.close();
        await mcpServer.close();
      });

      try {
        for (const key of [
          'http_proxy',
          'HTTPS_PROXY',
          'https_proxy',
          'ALL_PROXY',
          'all_proxy',
          'npm_config_http_proxy',
          'npm_config_https_proxy',
          'npm_config_proxy'
        ]) {
          vi.stubEnv(key, '');
        }
        vi.stubEnv('HTTP_PROXY', `http://127.0.0.1:${getServerPort(httpServer)}`);
        vi.stubEnv('NO_PROXY', '');
        vi.stubEnv('no_proxy', '');

        const mcpClient = new MCPClient({
          url: 'http://paged-mcp.example.test/mcp',
          headers: {}
        });

        const tools = await mcpClient.getTools();

        expect(receivedCursors).toEqual([undefined, '2', '4']);
        expect(tools.map((tool) => tool.name)).toEqual([
          'tool_1',
          'tool_2',
          'tool_3',
          'tool_4',
          'tool_5'
        ]);
      } finally {
        await closeServer(httpServer);
      }
    });
  });

  describe('toolCall', () => {
    it('should call tool and return result', async () => {
      const mcpClient = new MCPClient(config);
      const client = stubConnection(mcpClient);
      const result = { content: [{ type: 'text', text: 'hello' }] };
      client.callTool.mockResolvedValue(result);

      const res = await mcpClient.toolCall({ toolName: 'myTool', params: { key: 'val' } });

      expect(res).toEqual(result);
      expect(client.callTool).toHaveBeenCalledWith(
        { name: 'myTool', arguments: { key: 'val' } },
        undefined,
        { timeout: 300000 }
      );
    });

    it('should close connection by default', async () => {
      const mcpClient = new MCPClient(config);
      const client = stubConnection(mcpClient);
      client.callTool.mockResolvedValue({ ok: true });

      const closeSpy = vi.spyOn(mcpClient, 'closeConnection').mockResolvedValue(undefined);
      await mcpClient.toolCall({ toolName: 'tool', params: {} });
      expect(closeSpy).toHaveBeenCalled();
    });

    it('should not close connection when closeConnection=false', async () => {
      const mcpClient = new MCPClient(config);
      const client = stubConnection(mcpClient);
      client.callTool.mockResolvedValue({ ok: true });

      const closeSpy = vi.spyOn(mcpClient, 'closeConnection').mockResolvedValue(undefined);
      await mcpClient.toolCall({ toolName: 'tool', params: {}, closeConnection: false });
      expect(closeSpy).not.toHaveBeenCalled();
    });

    it('should reject when tool call fails', async () => {
      const mcpClient = new MCPClient(config);
      const client = stubConnection(mcpClient);
      client.callTool.mockRejectedValue(new Error('tool error'));

      const closeSpy = vi.spyOn(mcpClient, 'closeConnection').mockResolvedValue(undefined);
      await expect(mcpClient.toolCall({ toolName: 'bad', params: {} })).rejects.toThrow(
        'tool error'
      );
      expect(closeSpy).toHaveBeenCalled();
    });

    it.each([
      { code: 410, message: 'Url is expired', protocol: false },
      { code: 404, message: 'Session not found', protocol: false },
      { code: -32003, message: 'MCP error -32003: unsupported protocol version', protocol: true }
    ])(
      'preserves external failure $code for centralized log classification',
      async ({ code, message, protocol }) => {
        const mcpClient = new MCPClient(config);
        const client = stubConnection(mcpClient);
        const logger = getLogger(LogCategories.MODULE.APP.MCP_TOOLS);
        const errorLog = vi.spyOn(logger, 'error');
        const warnLog = vi.spyOn(logger, 'warn');
        const error = protocol
          ? Object.assign(new Error(message), { name: 'McpError', code })
          : new StreamableHTTPError(code, message);
        client.callTool.mockRejectedValue(error);

        await expect(mcpClient.toolCall({ toolName: 'bad', params: {} })).rejects.toMatchObject({
          name: 'UserConfigError',
          cause: error
        });
        expect(errorLog).not.toHaveBeenCalled();
        expect(warnLog).toHaveBeenCalledWith(
          'MCP client tool call failed',
          expect.objectContaining({
            error: expect.objectContaining({ name: 'UserConfigError', cause: error })
          })
        );
      }
    );

    it('treats unexpected internal error without MCP codes as system error without double error logging', async () => {
      const mcpClient = new MCPClient(config);
      const client = stubConnection(mcpClient);
      const logger = getLogger(LogCategories.MODULE.APP.MCP_TOOLS);
      const errorLog = vi.spyOn(logger, 'error');
      const warnLog = vi.spyOn(logger, 'warn');
      const error = new Error('unexpected internal runtime bug');
      client.callTool.mockRejectedValue(error);

      await expect(mcpClient.toolCall({ toolName: 'bad', params: {} })).rejects.toBe(error);

      expect(errorLog).not.toHaveBeenCalled();
      expect(warnLog).toHaveBeenCalledWith(
        'MCP client tool call failed',
        expect.objectContaining({
          urlHost: 'example.com',
          error
        })
      );
    });
  });

  describe('getConnection', () => {
    it('should fallback to SSE when server rejects Streamable HTTP with a 4xx', async () => {
      const mcpClient = new MCPClient(config);
      const client = getPrivateClient(mcpClient);
      const logger = getLogger(LogCategories.MODULE.APP.MCP_TOOLS);
      const errorLog = vi.spyOn(logger, 'error');
      const warnLog = vi.spyOn(logger, 'warn');
      // StreamableHTTP rejected with 405 (server speaks legacy SSE), SSE succeeds
      client.connect = vi
        .fn()
        .mockRejectedValueOnce(new StreamableHTTPError(405, 'Method Not Allowed'))
        .mockResolvedValueOnce(undefined);

      const result = await (mcpClient as any).getConnection();
      expect(client.connect).toHaveBeenCalledTimes(2);
      expect(result).toBe(client);
      expect(errorLog).not.toHaveBeenCalled();
      expect(warnLog).not.toHaveBeenCalled();
    });

    it('should pass custom headers once to the SSE fallback transport', async () => {
      const mcpClient = new MCPClient(config);
      const client = getPrivateClient(mcpClient);
      client.connect = vi
        .fn()
        .mockRejectedValueOnce(new StreamableHTTPError(405, 'Method Not Allowed'))
        .mockResolvedValueOnce(undefined);

      await (mcpClient as any).getConnection();

      const sseTransport = client.connect.mock.calls[1][0] as {
        _requestInit?: RequestInit;
        _eventSourceInit?: EventSourceInit;
      };
      expect(sseTransport._requestInit?.headers).toEqual(config.headers);
      expect(sseTransport._eventSourceInit).toBeUndefined();
    });

    it('should not fallback to SSE on a non-HTTP (e.g. network) error', async () => {
      const mcpClient = new MCPClient(config);
      const client = getPrivateClient(mcpClient);
      client.connect = vi.fn().mockRejectedValue(new Error('network unreachable'));

      await expect((mcpClient as any).getConnection()).rejects.toThrow('network unreachable');
      // Original error surfaces as-is, SSE transport is not attempted
      expect(client.connect).toHaveBeenCalledTimes(1);
    });

    it.each([
      {
        kind: 'external server',
        error: new StreamableHTTPError(500, 'Internal Server Error'),
        external: true
      },
      { kind: 'internal', error: new TypeError('Internal connection failure'), external: false }
    ])(
      'keeps $kind connection diagnostics without attempting SSE fallback',
      async ({ error, external }) => {
        const mcpClient = new MCPClient(config);
        const client = getPrivateClient(mcpClient);
        const infoLog = vi.spyOn(getLogger(LogCategories.MODULE.APP.MCP_TOOLS), 'info');
        client.connect = vi.fn().mockRejectedValue(error);

        await expect((mcpClient as any).getConnection()).rejects.toBe(error);
        expect(client.connect).toHaveBeenCalledTimes(1);
        expect(infoLog).toHaveBeenCalledWith('Streamable HTTP error', {
          error,
          ...(external ? { otel: false } : {})
        });
      }
    );

    it('should not hide Streamable HTTP 429 behind an SSE probe', async () => {
      const mcpClient = new MCPClient(config);
      const client = getPrivateClient(mcpClient);
      client.connect = vi
        .fn()
        .mockRejectedValueOnce(new StreamableHTTPError(429, 'Too Many Requests'))
        .mockRejectedValueOnce(new StreamableHTTPError(404, 'Not Found'));

      await expect((mcpClient as any).getConnection()).rejects.toMatchObject({ code: 429 });
      expect(client.connect).toHaveBeenCalledTimes(1);
    });

    it('surfaces both errors as user config error when SSE fallback also fails with handshake error', async () => {
      const mcpClient = new MCPClient(config);
      const client = getPrivateClient(mcpClient);
      client.connect = vi
        .fn()
        .mockRejectedValueOnce(new StreamableHTTPError(404, 'Not Found'))
        .mockRejectedValueOnce(new Error('SSE handshake failed'));

      const request = (mcpClient as any).getConnection();

      await expect(request).rejects.toMatchObject({ name: 'UserConfigError' });
      await expect(request).rejects.toThrow(
        /Streamable HTTP:.*Not Found.*SSE:.*SSE handshake failed/s
      );
      expect(client.connect).toHaveBeenCalledTimes(2);
    });

    it('classifies network unreachable SSE failure as a user config error', async () => {
      const mcpClient = new MCPClient(config);
      const client = getPrivateClient(mcpClient);
      client.connect = vi
        .fn()
        .mockRejectedValueOnce(new StreamableHTTPError(410, 'Url is expired'))
        .mockRejectedValueOnce(new Error('SSE network unreachable'));

      await expect((mcpClient as any).getConnection()).rejects.toMatchObject({
        name: 'UserConfigError'
      });
      expect(client.connect).toHaveBeenCalledTimes(2);
    });

    it('classifies HTTP 405 Method Not Allowed as a user config error', async () => {
      const mcpClient = new MCPClient(config);
      const client = getPrivateClient(mcpClient);
      client.connect = vi
        .fn()
        .mockRejectedValueOnce(new StreamableHTTPError(405, 'Method Not Allowed'))
        .mockRejectedValueOnce(
          new Error('SSE error: Invalid content type, expected "text/event-stream"')
        );

      await expect((mcpClient as any).getConnection()).rejects.toMatchObject({
        name: 'UserConfigError'
      });
      expect(client.connect).toHaveBeenCalledTimes(2);
    });

    it('should classify the final SSE failure as a user config error', async () => {
      const mcpClient = new MCPClient(config);
      const client = getPrivateClient(mcpClient);
      client.connect = vi
        .fn()
        .mockRejectedValueOnce(new StreamableHTTPError(404, 'Not Found'))
        .mockRejectedValueOnce(new StreamableHTTPError(410, 'Url is expired'));

      await expect((mcpClient as any).getConnection()).rejects.toMatchObject({
        name: 'UserConfigError'
      });
      expect(client.connect).toHaveBeenCalledTimes(2);
    });

    it.each(['Not Found', 'fetch failed during protocol probe'])(
      'keeps the final internal SSE failure observable after an HTTP probe returns %s',
      async (probeMessage) => {
        const mcpClient = new MCPClient(config);
        const client = getPrivateClient(mcpClient);
        const logger = getLogger(LogCategories.MODULE.APP.MCP_TOOLS);
        const warnLog = vi.spyOn(logger, 'warn');
        const internalError = new TypeError(
          'Cannot read properties of undefined (reading capabilities)'
        );
        client.connect = vi
          .fn()
          .mockRejectedValueOnce(new StreamableHTTPError(404, probeMessage))
          .mockRejectedValueOnce(internalError);

        const request = mcpClient.toolCall({ toolName: 'test', params: {} });
        await expect(request).rejects.toBe(internalError);
        await expect(request).rejects.not.toMatchObject({ name: 'UserConfigError' });
        expect(client.connect).toHaveBeenCalledTimes(2);
        expect(warnLog).toHaveBeenCalledWith(
          'MCP client tool call failed',
          expect.objectContaining({ error: internalError })
        );
      }
    );

    it.each([
      { code: 'EMFILE', external: false },
      { code: 'ECONNREFUSED', external: true },
      { code: 'ENOTFOUND', external: true },
      { code: undefined, external: false },
      { code: 'EMFILE', outerCode: 'UND_ERR_SOCKET', external: false }
    ])(
      'classifies fetch cause $code under wrapper $outerCode',
      async ({ code, outerCode, external }) => {
        // 使用真实 fetch 包装连接器异常，验证通用 TypeError 文案不会覆盖结构化原因。
        const rootCause = Object.assign(new Error(code ?? 'unknown local failure'), { code });
        const dispatcher = new Agent({
          connect: (_options, callback) => callback(rootCause, null)
        });
        const fetchError = await undiciFetch('http://example.com/mcp', { dispatcher }).catch(
          (error: unknown) => error
        );
        await dispatcher.close();
        expect(fetchError).toBeInstanceOf(TypeError);
        expect(fetchError).toMatchObject({ message: 'fetch failed', cause: rootCause });
        const error = outerCode
          ? Object.assign(new Error('network unreachable', { cause: fetchError }), {
              code: outerCode
            })
          : fetchError;

        const mcpClient = new MCPClient(config);
        const client = getPrivateClient(mcpClient);
        const logger = getLogger(LogCategories.MODULE.APP.MCP_TOOLS);
        const warnLog = vi.spyOn(logger, 'warn');
        const infoLog = vi.spyOn(logger, 'info');
        client.connect = vi.fn().mockRejectedValue(error);

        const request = mcpClient.toolCall({ toolName: 'test', params: {} });
        if (external) {
          await expect(request).rejects.toMatchObject({ name: 'UserConfigError', cause: error });
        } else {
          await expect(request).rejects.toBe(error);
        }
        expect(warnLog).toHaveBeenCalledWith(
          'MCP client tool call failed',
          expect.objectContaining({
            error: external
              ? expect.objectContaining({ name: 'UserConfigError', cause: error })
              : error
          })
        );
        expect(infoLog).toHaveBeenCalledWith('Streamable HTTP error', {
          error,
          ...(external ? { otel: false } : {})
        });
      }
    );

    it('should return client on StreamableHTTP success', async () => {
      const mcpClient = new MCPClient(config);
      const client = getPrivateClient(mcpClient);
      client.connect = vi.fn().mockResolvedValue(undefined);

      const result = await (mcpClient as any).getConnection();
      expect(client.connect).toHaveBeenCalledTimes(1);
      expect(result).toBe(client);
    });

    it('should convert ZodError to UserConfigError when MCP server returns invalid JSON-RPC response', async () => {
      const mcpClient = new MCPClient(config);
      const client = getPrivateClient(mcpClient);
      // 模拟 MCP SDK 在收到不合规响应时抛出的 ZodError
      const zodError = new Error('Invalid input: unrecognized_keys: "status", "info", "infocode"');
      zodError.name = 'ZodError';
      client.connect = vi.fn().mockRejectedValue(zodError);

      await expect((mcpClient as any).getConnection()).rejects.toMatchObject({
        name: 'UserConfigError',
        message: 'MCP server returned invalid response',
        displayMessage: expect.stringContaining('JSON-RPC 2.0'),
        cause: zodError
      });
      expect(client.connect).toHaveBeenCalledTimes(1);
    });

    it('should convert protocol error in SSE fallback to UserConfigError', async () => {
      const mcpClient = new MCPClient(config);
      const client = getPrivateClient(mcpClient);
      // Streamable HTTP 失败但 fallback 条件满足
      const httpError = new StreamableHTTPError(405, 'Method Not Allowed');
      // SSE fallback 也遇到协议错误
      const zodError = new Error('Invalid input: invalid_union');
      zodError.name = 'ZodError';
      client.connect = vi.fn().mockRejectedValueOnce(httpError).mockRejectedValueOnce(zodError);

      await expect((mcpClient as any).getConnection()).rejects.toMatchObject({
        name: 'UserConfigError',
        message: 'MCP server returned invalid response',
        cause: zodError
      });
      expect(client.connect).toHaveBeenCalledTimes(2);
    });
  });

  describe('URL safety validation before connect', () => {
    it.each([
      {
        label: 'invalid URL string (e.g. token pasted as URL)',
        url: 'b06d0e0366e7b7d43bc9b109e19f4691',
        expectedMessage: 'MCP URL must be a valid URL',
        expectedLogHost: 'invalid-url'
      },
      {
        label: 'non-http/https protocol',
        url: 'ftp://example.com/mcp',
        expectedMessage: 'MCP URL must use http or https protocol',
        expectedLogHost: 'example.com'
      },
      {
        label: 'internal host',
        url: 'http://localhost:3000/mcp',
        expectedMessage: `MCP URL: ${PRIVATE_URL_TEXT}`,
        expectedLogHost: 'localhost:3000'
      }
    ])(
      'rejects $label with UserConfigError before connecting in getTools and toolCall',
      async ({ url, expectedMessage, expectedLogHost }) => {
        const logger = getLogger(LogCategories.MODULE.APP.MCP_TOOLS);
        const errorLog = vi.spyOn(logger, 'error');
        const warnLog = vi.spyOn(logger, 'warn');

        const mcpClientForGetTools = new MCPClient({ url, headers: {} });
        const connectForGetTools = vi.spyOn(getPrivateClient(mcpClientForGetTools), 'connect');

        const getToolsPromise = mcpClientForGetTools.getTools();
        await expect(getToolsPromise).rejects.toBeInstanceOf(UserConfigError);
        await expect(getToolsPromise).rejects.toThrow(expectedMessage);
        expect(connectForGetTools).not.toHaveBeenCalled();

        const mcpClientForToolCall = new MCPClient({ url, headers: {} });
        const connectForToolCall = vi.spyOn(getPrivateClient(mcpClientForToolCall), 'connect');

        const toolCallPromise = mcpClientForToolCall.toolCall({ toolName: 'search', params: {} });
        await expect(toolCallPromise).rejects.toBeInstanceOf(UserConfigError);
        await expect(toolCallPromise).rejects.toThrow(expectedMessage);
        expect(connectForToolCall).not.toHaveBeenCalled();

        expect(errorLog).not.toHaveBeenCalled();
        expect(warnLog).toHaveBeenCalledWith(
          'MCP client failed to get tools',
          expect.objectContaining({
            urlHost: expectedLogHost,
            error: expect.objectContaining({
              name: 'UserConfigError',
              message: expectedMessage
            })
          })
        );
        expect(warnLog).toHaveBeenCalledWith(
          'MCP client tool call failed',
          expect.objectContaining({
            urlHost: expectedLogHost,
            toolName: 'search',
            error: expect.objectContaining({
              name: 'UserConfigError',
              message: expectedMessage
            })
          })
        );
        if (expectedLogHost === 'invalid-url') {
          expect(JSON.stringify(warnLog.mock.calls)).not.toContain(url);
        }
      }
    );
  });
});

describe('createMcpSseFetch', () => {
  const url = new URL('https://example.com/mcp');

  it.each([401, 403, 404, 410])(
    'preserves SSE GET handshake status %s through the real SDK',
    async (status) => {
      const fetchImpl = vi.fn().mockResolvedValue(
        new Response('expired', {
          status,
          statusText: 'MCP request rejected'
        })
      );
      const transport = new SSEClientTransport(url, {
        fetch: createMcpSseFetch(fetchImpl)
      });

      await expect(transport.start()).rejects.toMatchObject({
        code: status
      });
      await transport.close();
    }
  );

  it.each([401, 403, 410])(
    'preserves SSE POST status %s for MCP error classification',
    async (status) => {
      const fetchImpl = vi.fn().mockResolvedValue(
        new Response('expired', {
          status,
          statusText: 'MCP request rejected'
        })
      );
      const transport = new SSEClientTransport(url, {
        fetch: createMcpSseFetch(fetchImpl)
      });
      (transport as any)._endpoint = url;

      await expect(
        (transport as any).send({
          jsonrpc: '2.0',
          id: 'status-test',
          method: 'ping'
        })
      ).rejects.toMatchObject({
        code: status,
        responseBody: 'expired',
        message: expect.stringContaining('expired')
      });
    }
  );

  it('tracks only GET handshake errors and clears stale error on the next GET', async () => {
    const handshakeError = new UserConfigError('MCP redirect target must be a valid URL');
    const postError = new Error('post failed');
    const fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(handshakeError)
      .mockResolvedValueOnce(new Response('ok', { status: 200 }))
      .mockRejectedValueOnce(postError);

    const sseFetch = createMcpSseFetch(fetchImpl);

    await expect(sseFetch(url)).rejects.toBe(handshakeError);
    expect(sseFetch.getLastHandshakeError()).toBe(handshakeError);

    await expect(sseFetch(url)).resolves.toBeInstanceOf(Response);
    expect(sseFetch.getLastHandshakeError()).toBeUndefined();

    await expect(sseFetch(url, { method: 'POST' })).rejects.toBe(postError);
    expect(sseFetch.getLastHandshakeError()).toBeUndefined();
  });
});

describe('createMcpSafeFetch', () => {
  beforeEach(() => {
    // pnpm may inject npm_config_*_proxy into the test process; isolate direct-connect tests.
    for (const key of [
      'HTTP_PROXY',
      'http_proxy',
      'HTTPS_PROXY',
      'https_proxy',
      'ALL_PROXY',
      'all_proxy',
      'npm_config_http_proxy',
      'npm_config_https_proxy',
      'npm_config_proxy'
    ]) {
      vi.stubEnv(key, '');
    }
  });

  it('白名单只在当前 MCP 目标生效，跳转到其他私网服务前停止', async () => {
    const security = getTestInstanceConfig().security;
    const previous = security.internalIpAllowlist;
    security.checkInternalIp = true;
    security.internalIpAllowlist = ['https://*.apps.example.org'];
    vi.spyOn(dns, 'resolve4').mockResolvedValue(['10.20.30.40']);
    vi.spyOn(dns, 'resolve6').mockResolvedValue([]);
    vi.spyOn(resolver, 'lookup').mockResolvedValue([{ address: '10.20.30.40', family: 4 }]);
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(null, {
        status: 307,
        headers: { location: 'https://other.example.org/mcp' }
      })
    );
    const safeFetch = createMcpSafeFetch({ fetchImpl });
    try {
      await expect(
        safeFetch('https://mcp.apps.example.org/mcp', {
          headers: { Host: 'other.example.org', Accept: 'application/json' }
        })
      ).rejects.toThrow(PRIVATE_URL_TEXT);
      expect(fetchImpl.mock.calls[0]?.[1].headers).toEqual({ Accept: 'application/json' });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally {
      security.internalIpAllowlist = previous;
      await safeFetch.close();
    }
  });

  it('should reject a DNS rebinding answer before sending the request', async () => {
    getTestInstanceConfig().security.checkInternalIp = true;
    vi.spyOn(dns, 'resolve4').mockResolvedValue(['8.8.8.8']);
    vi.spyOn(dns, 'resolve6').mockResolvedValue([]);
    vi.spyOn(resolver, 'lookup').mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
    const fetchImpl = vi.fn();
    const safeFetch = createMcpSafeFetch({ fetchImpl });

    try {
      await expect(safeFetch('http://rebind.example.test/mcp')).rejects.toThrow(PRIVATE_URL_TEXT);
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      await safeFetch.close();
    }
  });

  it('should reject mixed public and private DNS answers', async () => {
    getTestInstanceConfig().security.checkInternalIp = true;
    vi.spyOn(dns, 'resolve4').mockResolvedValue(['8.8.8.8']);
    vi.spyOn(dns, 'resolve6').mockResolvedValue([]);
    vi.spyOn(resolver, 'lookup').mockResolvedValue([
      { address: '198.51.100.12', family: 4 },
      { address: '169.254.169.254', family: 4 }
    ]);
    const fetchImpl = vi.fn();
    const safeFetch = createMcpSafeFetch({ fetchImpl });

    try {
      await expect(safeFetch('http://mixed.example.test/mcp')).rejects.toThrow(PRIVATE_URL_TEXT);
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      await safeFetch.close();
    }
  });

  it('should validate the socket address again for every redirect target', async () => {
    getTestInstanceConfig().security.checkInternalIp = true;
    vi.spyOn(dns, 'resolve4').mockResolvedValue(['8.8.8.8']);
    vi.spyOn(dns, 'resolve6').mockResolvedValue([]);
    vi.spyOn(resolver, 'lookup')
      .mockResolvedValueOnce([{ address: '8.8.8.8', family: 4 }])
      .mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }]);
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response('redirect', {
        status: 302,
        headers: { Location: 'http://redirected.example.test/mcp' }
      })
    );
    const safeFetch = createMcpSafeFetch({ fetchImpl });

    try {
      await expect(safeFetch('http://initial.example.test/mcp')).rejects.toThrow(PRIVATE_URL_TEXT);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally {
      await safeFetch.close();
    }
  });

  it('should reject unexpected non-IP lookup results rather than resolving them again', async () => {
    vi.spyOn(dns, 'resolve4').mockResolvedValue(['8.8.8.8']);
    vi.spyOn(dns, 'resolve6').mockResolvedValue([]);
    vi.spyOn(resolver, 'lookup').mockResolvedValue([
      { address: 'unexpected.example.test', family: 4 }
    ]);
    const fetchImpl = vi.fn();
    const safeFetch = createMcpSafeFetch({ fetchImpl });

    try {
      await expect(safeFetch('http://invalid.example.test/mcp')).rejects.toThrow(
        'DNS lookup returned an invalid address'
      );
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      await safeFetch.close();
    }
  });

  it('should connect using the validated IP without another DNS lookup', async () => {
    getTestInstanceConfig().security.checkInternalIp = false;
    const carrierHost = getReachablePrivateHost();
    if (!carrierHost) return;

    vi.spyOn(dns, 'resolve4').mockResolvedValue(['8.8.8.8']);
    vi.spyOn(dns, 'resolve6').mockResolvedValue([]);
    const lookup = vi
      .spyOn(resolver, 'lookup')
      .mockResolvedValue([{ address: carrierHost, family: 4 }]);
    const server = await listen((req, res) => res.end(req.headers.host), '0.0.0.0');
    const safeFetch = createMcpSafeFetch();
    const hostname = 'pinned.example.test';

    try {
      const response = await safeFetch(`http://${hostname}:${getServerPort(server)}/mcp`);
      expect(await response.text()).toBe(`${hostname}:${getServerPort(server)}`);
      expect(lookup).toHaveBeenCalledTimes(1);
    } finally {
      await safeFetch.close();
      await closeServer(server);
    }
  });

  it('should delegate proxied requests to ProxyAgent without requiring local DNS resolution', async () => {
    vi.spyOn(dns, 'resolve4').mockRejectedValue(new Error('DNS unavailable'));
    vi.spyOn(dns, 'resolve6').mockRejectedValue(new Error('DNS unavailable'));
    const lookup = vi.spyOn(resolver, 'lookup');
    const proxyRequests: Array<{ url?: string; host?: string }> = [];
    const proxyServer = await listen((req, res) => {
      proxyRequests.push({ url: req.url, host: req.headers.host });
      res.end(JSON.stringify({ ok: true, proxiedUrl: req.url }));
    });
    const safeFetch = createMcpSafeFetch();

    try {
      vi.stubEnv('HTTP_PROXY', `http://127.0.0.1:${getServerPort(proxyServer)}`);
      vi.stubEnv('NO_PROXY', '');
      vi.stubEnv('no_proxy', '');

      const response = await safeFetch('http://proxy-only.example.test/mcp');
      expect(await response.json()).toEqual({
        ok: true,
        proxiedUrl: 'http://proxy-only.example.test/mcp'
      });
      expect(proxyRequests).toEqual([
        {
          url: 'http://proxy-only.example.test/mcp',
          host: 'proxy-only.example.test'
        }
      ]);
      expect(lookup).not.toHaveBeenCalled();
    } finally {
      await safeFetch.close();
      await closeServer(proxyServer);
    }
  });

  it('should still reject private or loopback targets when an HTTP proxy is configured', async () => {
    getTestInstanceConfig().security.checkInternalIp = true;
    vi.stubEnv('HTTP_PROXY', 'http://127.0.0.1:3128');
    vi.stubEnv('NO_PROXY', '');
    vi.stubEnv('no_proxy', '');
    vi.spyOn(dns, 'resolve4').mockResolvedValue(['10.0.0.8']);
    vi.spyOn(dns, 'resolve6').mockResolvedValue([]);
    const fetchImpl = vi.fn();
    const safeFetch = createMcpSafeFetch({ fetchImpl });

    try {
      for (const target of [
        'http://127.0.0.1/mcp',
        'http://169.254.169.254/latest/meta-data',
        'http://private.example.test/mcp'
      ]) {
        const promise = safeFetch(target);
        await expect(promise).rejects.toBeInstanceOf(UserConfigError);
        await expect(promise).rejects.toThrow(PRIVATE_URL_TEXT);
      }
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      await safeFetch.close();
    }
  });

  it('should block redirects to internal targets when using an HTTP proxy', async () => {
    getTestInstanceConfig().security.checkInternalIp = true;
    vi.spyOn(dns, 'resolve4').mockRejectedValue(new Error('DNS unavailable'));
    vi.spyOn(dns, 'resolve6').mockRejectedValue(new Error('DNS unavailable'));
    const proxyServer = await listen((_req, res) => {
      res.statusCode = 302;
      res.setHeader('Location', 'http://127.0.0.1:8080/mcp');
      res.end('redirect');
    });
    const safeFetch = createMcpSafeFetch();

    try {
      vi.stubEnv('HTTP_PROXY', `http://127.0.0.1:${getServerPort(proxyServer)}`);
      vi.stubEnv('NO_PROXY', '');
      vi.stubEnv('no_proxy', '');

      const promise = safeFetch('http://proxy.example.test/mcp');
      await expect(promise).rejects.toBeInstanceOf(UserConfigError);
      await expect(promise).rejects.toThrow(PRIVATE_URL_TEXT);
    } finally {
      await safeFetch.close();
      await closeServer(proxyServer);
    }
  });

  it('should bypass the HTTP proxy and keep pinned-DNS direct fetch when NO_PROXY matches', async () => {
    getTestInstanceConfig().security.checkInternalIp = true;
    vi.stubEnv('HTTP_PROXY', 'http://127.0.0.1:3128');
    vi.stubEnv('NO_PROXY', 'direct.example.test');
    vi.stubEnv('no_proxy', '');
    vi.spyOn(dns, 'resolve4').mockResolvedValue(['8.8.8.8']);
    vi.spyOn(dns, 'resolve6').mockResolvedValue([]);
    const lookup = vi
      .spyOn(resolver, 'lookup')
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    const fetchImpl = vi.fn().mockResolvedValue(new Response('ok'));
    const safeFetch = createMcpSafeFetch({ fetchImpl });

    try {
      const response = await safeFetch('http://direct.example.test/mcp');
      expect(await response.text()).toBe('ok');
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      const dispatcher = fetchImpl.mock.calls[0]?.[1]?.dispatcher;
      expect(dispatcher).toBeInstanceOf(Agent);
      expect(dispatcher).not.toBeInstanceOf(ProxyAgent);
      expect(lookup).toHaveBeenCalledTimes(1);
    } finally {
      await safeFetch.close();
    }
  });

  it('should evaluate NO_PROXY per hop across redirects from proxied host to NO_PROXY host', async () => {
    getTestInstanceConfig().security.checkInternalIp = false;
    const carrierHost = getReachablePrivateHost();
    if (!carrierHost) return;

    const directTarget = await listen((req, res) => {
      res.end(JSON.stringify({ direct: true, host: req.headers.host }));
    }, '0.0.0.0');
    const directPort = getServerPort(directTarget);

    let proxyHits = 0;
    const proxyServer = await listen((_req, res) => {
      proxyHits += 1;
      res.statusCode = 302;
      res.setHeader('Location', `http://${carrierHost}:${directPort}/mcp`);
      res.end('redirect');
    });

    vi.spyOn(dns, 'resolve4').mockRejectedValue(new Error('DNS unavailable'));
    vi.spyOn(dns, 'resolve6').mockRejectedValue(new Error('DNS unavailable'));

    const safeFetch = createMcpSafeFetch();
    try {
      vi.stubEnv('HTTP_PROXY', `http://127.0.0.1:${getServerPort(proxyServer)}`);
      vi.stubEnv('NO_PROXY', carrierHost);
      vi.stubEnv('no_proxy', '');

      const response = await safeFetch('http://proxied.example.test/mcp');
      expect(await response.json()).toEqual({
        direct: true,
        host: `${carrierHost}:${directPort}`
      });
      expect(proxyHits).toBe(1);
    } finally {
      await safeFetch.close();
      await Promise.all([closeServer(proxyServer), closeServer(directTarget)]);
    }
  });

  it.each([
    {
      name: 'HTTPS proxy CONNECT 407 Proxy Authentication Required',
      targetUrl: 'https://auth-required.example.test/mcp',
      envKey: 'HTTPS_PROXY',
      statusCode: 407,
      statusText: 'Proxy Authentication Required',
      viaConnect: true
    },
    {
      name: 'HTTPS proxy CONNECT 403 Forbidden',
      targetUrl: 'https://blocked.example.test/mcp',
      envKey: 'HTTPS_PROXY',
      statusCode: 403,
      statusText: 'Forbidden',
      viaConnect: true
    },
    {
      name: 'HTTP forward proxy 407 Proxy Authentication Required',
      targetUrl: 'http://auth-required.example.test/mcp',
      envKey: 'HTTP_PROXY',
      statusCode: 407,
      statusText: 'Proxy Authentication Required',
      viaConnect: false
    }
  ])(
    'should classify $name as UserConfigError without otel alerting in MCPClient',
    async ({ targetUrl, envKey, statusCode, statusText, viaConnect }) => {
      vi.spyOn(dns, 'resolve4').mockRejectedValue(new Error('DNS unavailable'));
      vi.spyOn(dns, 'resolve6').mockRejectedValue(new Error('DNS unavailable'));
      const proxyServer = await listen((_req, res) => {
        res.writeHead(statusCode, statusText);
        res.end();
      });
      if (viaConnect) {
        proxyServer.on('connect', (_req, socket) => {
          socket.end(`HTTP/1.1 ${statusCode} ${statusText}\r\n\r\n`);
        });
      }
      const logger = getLogger(LogCategories.MODULE.APP.MCP_TOOLS);
      const infoLog = vi.spyOn(logger, 'info');

      try {
        vi.stubEnv(envKey, `http://127.0.0.1:${getServerPort(proxyServer)}`);
        vi.stubEnv('NO_PROXY', '');
        vi.stubEnv('no_proxy', '');

        const mcpClient = new MCPClient({
          url: targetUrl,
          headers: {}
        });

        await expect(mcpClient.getTools()).rejects.toMatchObject({
          name: 'UserConfigError',
          cause: expect.objectContaining({
            code: 'MCP_PROXY_TUNNEL_ERROR',
            statusCode
          })
        });
        expect(infoLog).toHaveBeenCalledWith(
          'Streamable HTTP error',
          expect.objectContaining({
            otel: false,
            error: expect.objectContaining({
              code: 'MCP_PROXY_TUNNEL_ERROR',
              statusCode
            })
          })
        );
      } finally {
        await closeServer(proxyServer);
      }
    }
  );

  it.each(['socks5', 'socks5h'] as const)(
    'should route MCP requests via %s:// proxy without local target DNS resolution',
    async (scheme) => {
      vi.spyOn(dns, 'resolve4').mockRejectedValue(new Error('DNS unavailable'));
      vi.spyOn(dns, 'resolve6').mockRejectedValue(new Error('DNS unavailable'));
      const lookup = vi.spyOn(resolver, 'lookup').mockRejectedValue(new Error('DNS unavailable'));

      const targetServer = await listen((req, res) => {
        res.end(JSON.stringify({ ok: true, host: req.headers.host, url: req.url }));
      });
      const targetPort = getServerPort(targetServer);

      const socksTargets: Array<{ atyp: number; host: string; port: number }> = [];
      const socksSockets = new Set<net.Socket>();
      const socksServer = net.createServer((client) => {
        socksSockets.add(client);
        let stage = 0;
        client.on('data', (chunk) => {
          if (stage === 0) {
            stage = 1;
            client.write(Buffer.from([0x05, 0x00]));
          } else if (stage === 1) {
            stage = 2;
            const atyp = chunk[3];
            const hostLen = atyp === 0x03 ? chunk[4] : 0;
            const host = atyp === 0x03 ? chunk.subarray(5, 5 + hostLen).toString('utf8') : '';
            const port = chunk.readUInt16BE(5 + hostLen);
            socksTargets.push({ atyp, host, port });
            const upstream = net.connect(targetPort, '127.0.0.1', () => {
              socksSockets.add(upstream);
              client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
              upstream.pipe(client);
              client.pipe(upstream);
            });
            upstream.on('error', () => client.destroy());
            client.on('close', () => {
              socksSockets.delete(client);
              socksSockets.delete(upstream);
              upstream.destroy();
            });
          }
        });
      });
      await new Promise<void>((resolve) => socksServer.listen(0, '127.0.0.1', resolve));
      const socksAddress = socksServer.address();
      if (!socksAddress || typeof socksAddress === 'string') {
        throw new Error('Invalid SOCKS5 server address');
      }

      const safeFetch = createMcpSafeFetch();
      try {
        vi.stubEnv('ALL_PROXY', `${scheme}://127.0.0.1:${socksAddress.port}`);
        vi.stubEnv('NO_PROXY', '');
        vi.stubEnv('no_proxy', '');

        const response = await safeFetch('http://mcp-socks.example.test/mcp');
        expect(await response.json()).toEqual({
          ok: true,
          host: 'mcp-socks.example.test',
          url: '/mcp'
        });
        expect(socksTargets).toEqual([{ atyp: 0x03, host: 'mcp-socks.example.test', port: 80 }]);
        expect(lookup).not.toHaveBeenCalled();
      } finally {
        await safeFetch.close();
        for (const s of socksSockets) s.destroy();
        await Promise.all([
          new Promise<void>((resolve) => socksServer.close(() => resolve())),
          closeServer(targetServer)
        ]);
      }
    }
  );

  it('should follow safe redirects hop by hop', async () => {
    getTestInstanceConfig().security.checkInternalIp = false;
    const carrierHost = getReachablePrivateHost();
    if (!carrierHost) {
      return;
    }

    const targetServer = await listen((req, res) => {
      res.end(JSON.stringify({ ok: true, url: req.url }));
    }, '0.0.0.0');
    const targetPort = getServerPort(targetServer);

    const redirectServer = await listen((req, res) => {
      res.statusCode = 302;
      res.setHeader('Location', `http://${carrierHost}:${targetPort}/mcp-target`);
      res.end('redirect');
    }, '0.0.0.0');
    const redirectPort = getServerPort(redirectServer);

    try {
      const response = await createMcpSafeFetch()(`http://${carrierHost}:${redirectPort}/mcp`);

      expect(await response.json()).toEqual({ ok: true, url: '/mcp-target' });
    } finally {
      await closeServer(redirectServer);
      await closeServer(targetServer);
    }
  });

  it('should block redirects to loopback addresses', async () => {
    getTestInstanceConfig().security.checkInternalIp = false;
    const carrierHost = getReachablePrivateHost();
    if (!carrierHost) {
      return;
    }

    const protectedServer = await listen((req, res) => {
      res.end('INTERNAL-ONLY-RESPONSE');
    });
    const protectedPort = getServerPort(protectedServer);

    const redirectServer = await listen((req, res) => {
      res.statusCode = 302;
      res.setHeader('Location', `http://127.0.0.1:${protectedPort}/mcp`);
      res.end('redirect');
    }, '0.0.0.0');
    const redirectPort = getServerPort(redirectServer);

    try {
      const promise = createMcpSafeFetch()(`http://${carrierHost}:${redirectPort}/mcp`);
      await expect(promise).rejects.toBeInstanceOf(UserConfigError);
      await expect(promise).rejects.toThrow(PRIVATE_URL_TEXT);
    } finally {
      await closeServer(redirectServer);
      await closeServer(protectedServer);
    }
  });

  it('should enforce max redirect count', async () => {
    getTestInstanceConfig().security.checkInternalIp = false;
    const carrierHost = getReachablePrivateHost();
    if (!carrierHost) {
      return;
    }

    let redirectPort = 0;
    const redirectServer = await listen((req, res) => {
      res.statusCode = 302;
      res.setHeader('Location', `http://${carrierHost}:${redirectPort}/loop`);
      res.end('redirect');
    }, '0.0.0.0');
    redirectPort = getServerPort(redirectServer);

    try {
      await expect(
        createMcpSafeFetch({ maxRedirects: 1 })(`http://${carrierHost}:${redirectPort}/loop`)
      ).rejects.toThrow('Maximum MCP redirects exceeded');
    } finally {
      await closeServer(redirectServer);
    }
  });

  it('should drop sensitive headers when redirect target changes', async () => {
    getTestInstanceConfig().security.checkInternalIp = false;
    const carrierHost = getReachablePrivateHost();
    if (!carrierHost) {
      return;
    }

    let receivedAuthorization: string | undefined;
    let receivedCookie: string | undefined;
    const targetServer = await listen((req, res) => {
      receivedAuthorization = req.headers.authorization;
      receivedCookie = req.headers.cookie;
      res.end('ok');
    }, '0.0.0.0');
    const targetPort = getServerPort(targetServer);

    const redirectServer = await listen((req, res) => {
      res.statusCode = 302;
      res.setHeader('Location', `http://${carrierHost}:${targetPort}/mcp-target`);
      res.end('redirect');
    }, '0.0.0.0');
    const redirectPort = getServerPort(redirectServer);

    try {
      const response = await createMcpSafeFetch()(`http://${carrierHost}:${redirectPort}/mcp`, {
        headers: {
          Authorization: 'Bearer secret',
          Cookie: 'token=secret'
        }
      });

      expect(await response.text()).toBe('ok');
      expect(receivedAuthorization).toBeUndefined();
      expect(receivedCookie).toBeUndefined();
    } finally {
      await closeServer(redirectServer);
      await closeServer(targetServer);
    }
  });

  it('should reject invalid or unsupported initial URLs with UserConfigError before fetch', async () => {
    const fetchImpl = vi.fn();
    const safeFetch = createMcpSafeFetch({ fetchImpl });

    try {
      const invalidPromise = safeFetch('b06d0e0366e7b7d43bc9b109e19f4691');
      await expect(invalidPromise).rejects.toBeInstanceOf(UserConfigError);
      await expect(invalidPromise).rejects.toThrow('MCP URL must be a valid URL');

      const protocolPromise = safeFetch('ftp://example.com/mcp');
      await expect(protocolPromise).rejects.toBeInstanceOf(UserConfigError);
      await expect(protocolPromise).rejects.toThrow('MCP URL must use http or https protocol');

      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      await safeFetch.close();
    }
  });

  it.each([
    {
      label: 'invalid redirect Location URL',
      location: 'http://[invalid',
      expectedMessage: 'MCP redirect target must be a valid URL'
    },
    {
      label: 'non-http/https redirect Location protocol',
      location: 'file:///etc/passwd',
      expectedMessage: 'MCP redirect target only supports http/https protocol'
    }
  ])(
    'should reject $label as UserConfigError without leaking raw location',
    async ({ location, expectedMessage }) => {
      getTestInstanceConfig().security.checkInternalIp = true;
      vi.spyOn(dns, 'resolve4').mockResolvedValue(['8.8.8.8']);
      vi.spyOn(dns, 'resolve6').mockResolvedValue([]);
      vi.spyOn(resolver, 'lookup').mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
      const fetchImpl = vi.fn().mockResolvedValue(
        new Response('redirect', {
          status: 302,
          headers: { Location: location }
        })
      );
      const safeFetch = createMcpSafeFetch({ fetchImpl });

      try {
        const promise = safeFetch('https://example.com/mcp');
        await expect(promise).rejects.toBeInstanceOf(UserConfigError);
        await expect(promise).rejects.toThrow(expectedMessage);
        await promise.catch((error: unknown) => {
          if (error instanceof Error) {
            expect(error.message).not.toContain(location);
            expect(error.cause).toBeUndefined();
          }
        });
        expect(fetchImpl).toHaveBeenCalledTimes(1);
      } finally {
        await safeFetch.close();
      }
    }
  );
});

describe('SSE fallback redirect and error classification', () => {
  beforeEach(() => {
    for (const key of [
      'HTTP_PROXY',
      'http_proxy',
      'HTTPS_PROXY',
      'https_proxy',
      'ALL_PROXY',
      'all_proxy',
      'npm_config_http_proxy',
      'npm_config_https_proxy',
      'npm_config_proxy'
    ]) {
      vi.stubEnv(key, '');
    }
  });

  it.each([
    {
      label: 'invalid redirect Location URL',
      location: 'http://[invalid',
      expectedMessage: 'MCP redirect target must be a valid URL',
      leakCheck: true
    },
    {
      label: 'non-http/https redirect Location protocol',
      location: 'file:///etc/passwd',
      expectedMessage: 'MCP redirect target only supports http/https protocol',
      leakCheck: true
    },
    {
      label: 'internal redirect Location target',
      location: 'http://127.0.0.1:8080/mcp',
      expectedMessage: PRIVATE_URL_TEXT,
      leakCheck: false
    }
  ])(
    'preserves UserConfigError across real SDK SSE fallback for $label',
    async ({ location, expectedMessage, leakCheck }) => {
      getTestInstanceConfig().security.checkInternalIp = true;
      vi.spyOn(dns, 'resolve4').mockRejectedValue(new Error('DNS unavailable'));
      vi.spyOn(dns, 'resolve6').mockRejectedValue(new Error('DNS unavailable'));

      const methods: string[] = [];
      const proxyServer = await listen((req, res) => {
        methods.push(req.method ?? '');
        if (req.method === 'POST') {
          res.writeHead(405, 'Method Not Allowed');
          res.end();
          return;
        }
        res.writeHead(302, 'Found', { Location: location });
        res.end('redirect');
      });

      const httpErrorLogger = getLogger(LogCategories.HTTP.ERROR);
      const errorLog = vi.spyOn(httpErrorLogger, 'error');
      const { processError } = await vi.importActual<typeof import('../../../common/response')>(
        '../../../common/response'
      );

      try {
        vi.stubEnv('HTTP_PROXY', `http://127.0.0.1:${getServerPort(proxyServer)}`);
        vi.stubEnv('NO_PROXY', '');
        vi.stubEnv('no_proxy', '');

        const mcpClient = new MCPClient({
          url: 'http://legacy-sse.example.test/mcp',
          headers: {}
        });

        let caughtError: unknown;
        try {
          await mcpClient.getTools();
        } catch (error) {
          caughtError = error;
        }

        expect(methods).toEqual(['POST', 'GET']);
        expect(caughtError).toBeInstanceOf(UserConfigError);
        if (!(caughtError instanceof UserConfigError)) {
          throw new Error('Expected UserConfigError');
        }
        expect(caughtError.message).toContain(expectedMessage);
        expect(caughtError.cause).toBeInstanceOf(UserConfigError);
        if (caughtError.cause instanceof UserConfigError) {
          expect(caughtError.cause.message).toContain(expectedMessage);
        }
        if (leakCheck) {
          expect(caughtError.message).not.toContain(location);
        }

        const processed = processError({
          error: caughtError,
          url: '/api/core/app/mcpTools/getTools'
        });
        expect(processed.httpStatus).toBe(400);
        expect(processed.message).toContain(expectedMessage);
        expect(errorLog).not.toHaveBeenCalled();
      } finally {
        await closeServer(proxyServer);
      }
    }
  );

  it('keeps real internal DNS errors as HTTP 500 with System unexpected error across SSE fallback', async () => {
    getTestInstanceConfig().security.checkInternalIp = true;
    vi.spyOn(dns, 'resolve4').mockImplementation(async (hostname) => {
      if (hostname === 'bad-dns.example.test') {
        return ['8.8.8.8'];
      }
      throw new Error('DNS unavailable');
    });
    vi.spyOn(dns, 'resolve6').mockResolvedValue([]);
    vi.spyOn(resolver, 'lookup').mockResolvedValue([
      { address: 'unexpected.example.test', family: 4 }
    ]);

    const methods: string[] = [];
    const proxyServer = await listen((req, res) => {
      methods.push(req.method ?? '');
      if (req.method === 'POST') {
        res.writeHead(405, 'Method Not Allowed');
        res.end();
        return;
      }
      res.writeHead(302, 'Found', { Location: 'http://bad-dns.example.test/mcp' });
      res.end('redirect');
    });

    const httpErrorLogger = getLogger(LogCategories.HTTP.ERROR);
    const errorLog = vi.spyOn(httpErrorLogger, 'error');
    const { processError } = await vi.importActual<typeof import('../../../common/response')>(
      '../../../common/response'
    );

    try {
      vi.stubEnv('HTTP_PROXY', `http://127.0.0.1:${getServerPort(proxyServer)}`);
      vi.stubEnv('NO_PROXY', 'bad-dns.example.test');
      vi.stubEnv('no_proxy', '');

      const mcpClient = new MCPClient({
        url: 'http://legacy-sse.example.test/mcp',
        headers: {}
      });

      let caughtError: unknown;
      try {
        await mcpClient.getTools();
      } catch (error) {
        caughtError = error;
      }

      expect(methods).toEqual(['POST', 'GET']);
      expect(caughtError).toBeInstanceOf(Error);
      expect(caughtError).not.toBeInstanceOf(UserConfigError);
      expect(caughtError instanceof Error ? caughtError.message : String(caughtError)).toBe(
        'DNS lookup returned an invalid address'
      );

      const processed = processError({
        error: caughtError,
        url: '/api/core/app/mcpTools/getTools'
      });
      expect(processed.httpStatus).toBe(500);
      expect(errorLog).toHaveBeenCalledWith(
        'System unexpected error',
        expect.objectContaining({
          url: '/api/core/app/mcpTools/getTools',
          error: caughtError
        })
      );
    } finally {
      await closeServer(proxyServer);
    }
  });

  it.each([
    {
      entry: 'getTools',
      invoke: (client: MCPClient) => client.getTools(),
      url: '/api/core/app/mcpTools/getTools'
    },
    {
      entry: 'toolCall',
      invoke: (client: MCPClient) => client.toolCall({ toolName: 'search', params: {} }),
      url: '/api/core/app/mcpTools/runTool'
    }
  ])(
    'classifies real SDK SSE fallback EOF before endpoint event as UserConfigError in $entry',
    async ({ invoke, url }) => {
      getTestInstanceConfig().security.checkInternalIp = true;
      vi.spyOn(dns, 'resolve4').mockRejectedValue(new Error('DNS unavailable'));
      vi.spyOn(dns, 'resolve6').mockRejectedValue(new Error('DNS unavailable'));

      const methods: string[] = [];
      const proxyServer = await listen((req, res) => {
        methods.push(req.method ?? '');
        if (req.method === 'POST') {
          res.writeHead(405, 'Method Not Allowed');
          res.end();
          return;
        }
        // 模拟远端返回 200 text/event-stream 后未下发 endpoint 事件直接干净关闭（EOF）。
        res.writeHead(200, 'OK', { 'Content-Type': 'text/event-stream' });
        res.end();
      });

      const mcpLogger = getLogger(LogCategories.MODULE.APP.MCP_TOOLS);
      const infoLog = vi.spyOn(mcpLogger, 'info');
      const httpErrorLogger = getLogger(LogCategories.HTTP.ERROR);
      const errorLog = vi.spyOn(httpErrorLogger, 'error');
      const { processError } = await vi.importActual<typeof import('../../../common/response')>(
        '../../../common/response'
      );

      try {
        vi.stubEnv('HTTP_PROXY', `http://127.0.0.1:${getServerPort(proxyServer)}`);
        vi.stubEnv('NO_PROXY', '');
        vi.stubEnv('no_proxy', '');

        const mcpClient = new MCPClient({
          url: 'http://eof-sse.example.test/mcp',
          headers: {}
        });

        let caughtError: unknown;
        try {
          await invoke(mcpClient);
        } catch (error) {
          caughtError = error;
        }

        expect(methods).toEqual(['POST', 'GET']);
        expect(caughtError).toBeInstanceOf(UserConfigError);
        if (!(caughtError instanceof UserConfigError)) {
          throw new Error('Expected UserConfigError');
        }
        expect(caughtError.message).toContain(
          'MCP SSE stream closed before returning an endpoint event'
        );
        expect(caughtError.message).not.toContain('SSE error: undefined');
        expect(caughtError.cause).toBeInstanceOf(UserConfigError);
        if (caughtError.cause instanceof UserConfigError) {
          expect(caughtError.cause.cause).toBeInstanceOf(SseError);
        }
        expect(infoLog).not.toHaveBeenCalledWith('SSE error', expect.anything());

        const processed = processError({
          error: caughtError,
          url
        });
        expect(processed.httpStatus).toBe(400);
        expect(processed.message).toContain(
          'MCP SSE stream closed before returning an endpoint event'
        );
        expect(processed.message).not.toContain('SSE error: undefined');
        expect(errorLog).not.toHaveBeenCalled();
      } finally {
        await closeServer(proxyServer);
      }
    }
  );

  it('normalizes late clean SSE EOF on an established connection as UserConfigError', async () => {
    const mcpClient = new MCPClient({
      url: 'https://example.com/mcp',
      headers: {}
    });
    const client = getPrivateClient(mcpClient);
    client.connect = vi
      .fn()
      .mockRejectedValueOnce(new StreamableHTTPError(405, 'Method Not Allowed'))
      .mockResolvedValueOnce(undefined);
    const warnLog = vi.spyOn(getLogger(LogCategories.MODULE.APP.MCP_TOOLS), 'warn');

    try {
      await (mcpClient as any).getConnection();
      const onError = (client as any).onerror as ((error: Error) => void) | undefined;
      expect(onError).toBeTypeOf('function');

      const eofError = new SseError(undefined, undefined, new Event('error'));
      onError?.(eofError);

      expect(warnLog).toHaveBeenCalledWith(
        'MCP client connection error',
        expect.objectContaining({
          urlHost: 'example.com',
          error: expect.objectContaining({
            name: 'UserConfigError',
            message: 'MCP SSE stream closed unexpectedly',
            cause: eofError
          })
        })
      );
    } finally {
      await mcpClient.closeConnection();
    }
  });

  it('times out a hanging SSE handshake, closes the remote stream, and classifies as UserConfigError', async () => {
    getTestInstanceConfig().security.checkInternalIp = true;
    vi.spyOn(dns, 'resolve4').mockRejectedValue(new Error('DNS unavailable'));
    vi.spyOn(dns, 'resolve6').mockRejectedValue(new Error('DNS unavailable'));

    const sseGetOpened = Promise.withResolvers<void>();
    const sseGetClosed = Promise.withResolvers<void>();
    const proxyServer = await listen((req, res) => {
      if (req.method === 'POST') {
        res.writeHead(405, 'Method Not Allowed');
        res.end();
        return;
      }
      // 保持 SSE 流打开但不下发 endpoint 事件，模拟远端握手挂起。
      res.writeHead(200, 'OK', { 'Content-Type': 'text/event-stream' });
      res.flushHeaders();
      req.once('close', () => sseGetClosed.resolve());
      sseGetOpened.resolve();
    });

    const httpErrorLogger = getLogger(LogCategories.HTTP.ERROR);
    const errorLog = vi.spyOn(httpErrorLogger, 'error');
    const { processError } = await vi.importActual<typeof import('../../../common/response')>(
      '../../../common/response'
    );

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      vi.stubEnv('HTTP_PROXY', `http://127.0.0.1:${getServerPort(proxyServer)}`);
      vi.stubEnv('NO_PROXY', '');
      vi.stubEnv('no_proxy', '');

      const mcpClient = new MCPClient({
        url: 'http://hanging-sse.example.test/mcp',
        headers: {}
      });

      const pendingTools = mcpClient.getTools().catch((error: unknown) => error);
      await sseGetOpened.promise;

      await vi.advanceTimersByTimeAsync(30_000);
      const caughtError = await pendingTools;
      await sseGetClosed.promise;

      expect(caughtError).toBeInstanceOf(UserConfigError);
      if (!(caughtError instanceof UserConfigError)) {
        throw new Error('Expected UserConfigError');
      }
      expect(caughtError.message).toContain('MCP SSE connection timed out after 30000ms');

      const processed = processError({
        error: caughtError,
        url: '/api/core/app/mcpTools/getTools'
      });
      expect(processed.httpStatus).toBe(400);
      expect(errorLog).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      await closeServer(proxyServer);
    }
  });

  it('aborts a hanging SSE handshake promptly when caller AbortSignal fires', async () => {
    getTestInstanceConfig().security.checkInternalIp = true;
    vi.spyOn(dns, 'resolve4').mockRejectedValue(new Error('DNS unavailable'));
    vi.spyOn(dns, 'resolve6').mockRejectedValue(new Error('DNS unavailable'));

    const sseGetOpened = Promise.withResolvers<void>();
    const sseGetClosed = Promise.withResolvers<void>();
    const proxyServer = await listen((req, res) => {
      if (req.method === 'POST') {
        res.writeHead(405, 'Method Not Allowed');
        res.end();
        return;
      }
      res.writeHead(200, 'OK', { 'Content-Type': 'text/event-stream' });
      res.flushHeaders();
      req.once('close', () => sseGetClosed.resolve());
      sseGetOpened.resolve();
    });

    const warnLog = vi.spyOn(getLogger(LogCategories.MODULE.APP.MCP_TOOLS), 'warn');

    try {
      vi.stubEnv('HTTP_PROXY', `http://127.0.0.1:${getServerPort(proxyServer)}`);
      vi.stubEnv('NO_PROXY', '');
      vi.stubEnv('no_proxy', '');

      const mcpClient = new MCPClient({
        url: 'http://abort-sse.example.test/mcp',
        headers: {}
      });
      const controller = new AbortController();

      const pendingTools = mcpClient
        .getTools({ signal: controller.signal })
        .catch((error: unknown) => error);
      await sseGetOpened.promise;

      controller.abort();
      const caughtError = await pendingTools;
      await sseGetClosed.promise;

      expect(caughtError).toBeInstanceOf(Error);
      expect(caughtError).not.toBeInstanceOf(UserConfigError);
      expect((caughtError as Error).name).toBe('AbortError');
      expect(warnLog).not.toHaveBeenCalled();
    } finally {
      await closeServer(proxyServer);
    }
  });
});

describe('getMCPChildren', () => {
  const createMcpWorkflow = (
    toolConfig?: NonNullable<AppPublishedWorkflow['nodes'][number]['toolConfig']>
  ): AppPublishedWorkflow => ({
    nodes: [
      {
        nodeId: 'mcp-toolset',
        flowNodeType: FlowNodeTypeEnum.toolSet,
        name: 'MCP toolset',
        toolConfig,
        inputs: [],
        outputs: []
      }
    ]
  });

  it('should return tool list from new MCP format', async () => {
    const app = {
      _id: 'app123',
      avatar: '/icon.png',
      teamId: 'team1',
      type: AppTypeEnum.mcpToolSet
    } as AppSchemaType;
    const workflow = createMcpWorkflow({
      mcpToolSet: {
        url: 'http://mcp.test',
        toolList: [
          {
            name: 'tool_a',
            description: 'A',
            inputSchema: { type: 'object', properties: {} }
          },
          {
            name: 'tool_b',
            description: 'B',
            inputSchema: { type: 'object', properties: {} }
          }
        ]
      }
    });

    const result = await getMCPChildren(app, workflow);

    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({
      name: 'tool_a',
      id: 'mcp-app123/tool_a',
      avatar: '/icon.png'
    });
    expect(result[1]).toMatchObject({
      name: 'tool_b',
      id: 'mcp-app123/tool_b',
      avatar: '/icon.png'
    });
  });

  it('should return empty array when new MCP toolList is missing', async () => {
    const app = {
      _id: 'app123',
      avatar: '/icon.png',
      teamId: 'team1',
      type: AppTypeEnum.mcpToolSet
    } as AppSchemaType;
    const workflow = createMcpWorkflow({
      mcpToolSet: {
        url: 'http://mcp.test',
        toolList: []
      }
    });

    const result = await getMCPChildren(app, workflow);
    expect(result).toEqual([]);
  });

  it('should query AppRepository for legacy MCP format when parent has no inline toolSet', async () => {
    const parentId = '65f000000000000000000081';
    const teamId = '65f000000000000000000082';
    const app = Object.assign(
      {
        _id: parentId,
        avatar: '/legacy-icon.png',
        teamId,
        type: AppTypeEnum.mcpToolSet
      } as AppSchemaType,
      { modules: [{ inputs: [], outputs: [] }] }
    );

    const childApps = [
      {
        name: 'child_tool_1',
        intro: 'Child Tool 1 Intro',
        modules: [
          {
            inputs: [
              {
                value: {
                  name: 'child_tool_1',
                  description: 'Desc 1',
                  url: 'http://child1.mcp',
                  headerSecret: { Authorization: { value: 'tok-1' } },
                  inputSchema: { type: 'object', properties: { q: { type: 'string' } } }
                }
              }
            ]
          }
        ]
      },
      {
        name: 'child_tool_2',
        intro: 'Child Tool 2 Intro',
        modules: [
          {
            inputs: [
              {
                value: {
                  name: 'child_tool_2',
                  description: 'Desc 2',
                  url: 'http://child1.mcp',
                  headerSecret: { value: 'single-legacy-token' },
                  inputSchema: { type: 'object', properties: {} }
                }
              }
            ]
          }
        ]
      },
      {
        name: 'child_tool_3',
        modules: [
          {
            inputs: [
              {
                value: {
                  name: 'child_tool_3',
                  url: 'http://child1.mcp',
                  headerSecret: { Authorization: { value: '', secret: 'encrypted-map-token' } },
                  inputSchema: { type: 'object', properties: {} }
                }
              }
            ]
          }
        ]
      },
      {
        name: 'child_tool_4',
        modules: [
          {
            inputs: [
              {
                value: {
                  name: 'child_tool_4',
                  url: 'http://child1.mcp',
                  headerSecret: { value: '', secret: 'encrypted-single-token' },
                  inputSchema: { type: 'object', properties: {} }
                }
              }
            ]
          }
        ]
      }
    ];

    const findSpy = vi
      .fn<AppRepository['listLegacyMcpChildApps']>()
      .mockResolvedValue(childApps as any);
    appRepoOverrides.listLegacyMcpChildApps = findSpy;

    const result = await getMCPChildren(app);

    expect(findSpy).toHaveBeenCalledWith({
      teamId,
      parentId
    });
    expect(result).toHaveLength(4);
    expect(result[0]).toEqual({
      name: 'child_tool_1',
      description: 'Desc 1',
      id: `mcp-${parentId}/child_tool_1`,
      avatar: '/legacy-icon.png',
      url: 'http://child1.mcp',
      headerSecret: { Authorization: { value: 'tok-1' } },
      inputSchema: { type: 'object', properties: { q: { type: 'string' } } }
    });
    expect(result[1]).toEqual({
      name: 'child_tool_2',
      description: 'Desc 2',
      id: `mcp-${parentId}/child_tool_2`,
      avatar: '/legacy-icon.png',
      url: 'http://child1.mcp',
      headerSecret: { Authorization: { value: 'single-legacy-token' } },
      inputSchema: { type: 'object', properties: {} }
    });
    expect(result[2].headerSecret).toEqual({
      Authorization: { secret: 'encrypted-map-token' }
    });
    expect(result[3].headerSecret).toEqual({
      Authorization: { secret: 'encrypted-single-token' }
    });
  });

  it('should return empty array for legacy MCP with no children in AppRepository', async () => {
    const parentId = '65f000000000000000000083';
    const teamId = '65f000000000000000000084';
    const app = Object.assign(
      {
        _id: parentId,
        avatar: '/icon.png',
        teamId,
        type: AppTypeEnum.mcpToolSet
      } as AppSchemaType,
      { modules: [{ inputs: [], outputs: [] }] }
    );

    appRepoOverrides.listLegacyMcpChildApps = vi
      .fn<AppRepository['listLegacyMcpChildApps']>()
      .mockResolvedValue([]);

    const result = await getMCPChildren(app);
    expect(result).toEqual([]);
  });
});
