import {
  getTestInstanceConfig,
  createDefaultInstanceConfig
} from '@test/utils/instanceConfigSnapshot';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

(global as any).systemInstanceConfig = createDefaultInstanceConfig();

import { getHTTPToolList, runHTTPTool } from '@fastgpt/service/core/app/http';
import { normalizeAppWorkflow } from '@fastgpt/service/core/app/version/controller';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { getHTTPToolSetRuntimeNode } from '@fastgpt/global/core/app/tool/httpTool/utils';
import { AppSchemaTypeSchema } from '@fastgpt/global/core/app/type';
import { GetAppDetailResponseSchema } from '@fastgpt/global/openapi/core/app/common/api';
import { AppPermission } from '@fastgpt/global/support/permission/app/controller';
import { PRIVATE_URL_TEXT } from '@fastgpt/service/common/system/utils';

import { ContentTypes } from '@fastgpt/global/core/workflow/constants';

const { axiosMock } = vi.hoisted(() => ({ axiosMock: vi.fn() }));
vi.mock('@fastgpt/service/common/api/axios', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/common/api/axios')>()),
  axios: axiosMock
}));

describe('runHTTPTool request routing', () => {
  const originalCheckInternalIp = getTestInstanceConfig().security.checkInternalIp;
  beforeEach(() => {
    getTestInstanceConfig().security.checkInternalIp = false;
    axiosMock.mockReset();
    axiosMock.mockImplementation(async (request) => ({
      data: { json: request.data, query: request.params }
    }));
  });
  afterEach(() => {
    getTestInstanceConfig().security.checkInternalIp = originalCheckInternalIp;
  });

  it.each(['POST', 'PUT', 'PATCH'])(
    'sends imported %s JSON rather than an empty object',
    async (method) => {
      const params = {
        marker: 'verification',
        profile: { name: '张三', count: 7 },
        tags: ['alpha', 'beta'],
        enabled: false,
        empty: null
      };
      const apiSchemaStr = JSON.stringify({
        openapi: '3.0.0',
        info: { title: 'Echo', version: '1' },
        paths: {
          '/echo': {
            [method.toLowerCase()]: {
              requestBody: {
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      properties: {
                        marker: { type: 'string' },
                        profile: { type: 'object' },
                        tags: { type: 'array', items: { type: 'string' } },
                        enabled: { type: 'boolean' },
                        empty: {}
                      }
                    }
                  }
                }
              },
              responses: { '200': { description: 'OK' } }
            }
          }
        }
      });
      expect(
        await runHTTPTool({
          baseUrl: 'https://example.com',
          toolPath: '/echo',
          method,
          params,
          apiSchemaStr,
          customHeaders: { Authorization: 'Bearer synthetic-test' }
        })
      ).toEqual({ data: { json: params, query: undefined } });
      expect(axiosMock).toHaveBeenCalledWith(
        expect.objectContaining({
          data: params,
          headers: expect.objectContaining({
            'Content-Type': 'application/json',
            Authorization: 'Bearer synthetic-test'
          })
        })
      );
    }
  );

  it.each([undefined, { type: ContentTypes.none }])(
    'preserves manual no-body behavior (%s)',
    async (staticBody) => {
      await runHTTPTool({
        baseUrl: 'https://example.com',
        toolPath: '/echo',
        method: 'POST',
        params: { privateValue: 'not-for-body' },
        staticBody
      });
      expect(axiosMock).toHaveBeenCalledWith(
        expect.objectContaining({ data: {}, params: undefined })
      );
    }
  );

  it('sends exact combined URL and idempotency header when baseUrl has a path prefix like /v1 and toolPath starts with /', async () => {
    await runHTTPTool({
      baseUrl: 'https://example.com/v1',
      toolPath: '/items',
      method: 'GET',
      params: { q: 'hello' },
      idempotencyKey: 'idem-prefix-1'
    });

    expect(axiosMock).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'GET',
        url: 'https://example.com/v1/items',
        params: { q: 'hello' },
        headers: expect.objectContaining({
          'X-FastGPT-Idempotency-Key': 'idem-prefix-1'
        })
      })
    );
    expect(axiosMock.mock.calls[0][0]).not.toHaveProperty('baseURL');
  });

  it('preserves manual JSON templates and GET query inputs', async () => {
    await runHTTPTool({
      baseUrl: 'https://example.com',
      toolPath: '/echo',
      method: 'POST',
      params: { value: 'test', ignored: 'not-for-body' },
      staticBody: { type: ContentTypes.json, content: '{"value":"{{value}}"}' }
    });
    expect(axiosMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: { value: 'test' } })
    );
    await runHTTPTool({
      baseUrl: 'https://example.com',
      toolPath: '/echo',
      method: 'GET',
      params: { value: 'test' }
    });
    expect(axiosMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: undefined, params: { value: 'test' } })
    );
  });

  it('does not send a request when OpenAPI resolution fails', async () => {
    const result = await runHTTPTool({
      baseUrl: 'https://example.com',
      toolPath: '/missing',
      method: 'POST',
      params: {},
      apiSchemaStr: '{"openapi":"3.0.0","info":{"title":"Test","version":"1"},"paths":{}}'
    });
    expect(result.errorMsg).toContain('OpenAPI operation not found');
    expect(axiosMock).not.toHaveBeenCalled();
  });

  it('includes the HTTP response body in the error text', async () => {
    axiosMock.mockRejectedValueOnce({
      message: 'Request failed with status code 400',
      response: {
        status: 400,
        data: { code: 'E_DETAIL', detail: 'invalid payload' }
      }
    });

    const result = await runHTTPTool({
      baseUrl: 'https://example.com',
      toolPath: '/echo',
      method: 'POST',
      params: {}
    });

    expect(result.errorMsg).toContain('Request failed with status code 400');
    expect(result.errorMsg).toContain('invalid payload');
  });

  it('fails closed without sending an HTTP request when staticBody.type is unknown', async () => {
    const result = await runHTTPTool({
      baseUrl: 'https://example.com',
      toolPath: '/echo',
      method: 'POST',
      params: { q: 'test' },
      staticBody: {
        type: UNKNOWN_ENUM_VALUE,
        content: '{"q":"{{q}}"}'
      }
    });

    expect(result.errorMsg).toContain('Unsupported HTTP tool staticBody content type');
    expect(result.data).toBeUndefined();
    expect(axiosMock).not.toHaveBeenCalled();
  });

  it('reads real persisted HTTP toolset root through normalizeAppWorkflow, detail schema, list, and run isolation', async () => {
    const app = AppSchemaTypeSchema.parse({
      _id: '507f1f77bcf86cd799439011',
      teamId: '507f1f77bcf86cd799439012',
      tmbId: '507f1f77bcf86cd799439013',
      name: 'HTTP tools',
      intro: '',
      type: AppTypeEnum.httpToolSet,
      updateTime: new Date('2026-01-01T00:00:00Z'),
      modules: [],
      edges: []
    });

    const baseRootNode = getHTTPToolSetRuntimeNode({
      name: 'HTTP tools',
      baseUrl: 'https://api.example.com',
      toolList: [
        {
          name: 'validJson',
          description: 'Valid JSON tool',
          path: '/valid',
          method: 'POST',
          staticBody: { type: ContentTypes.json, content: '{"ok":true}' }
        },
        {
          name: 'futureGraphql',
          description: 'Future GraphQL tool',
          path: '/graphql',
          method: 'POST',
          staticBody: { type: ContentTypes.json, content: '{ viewer { id } }' }
        }
      ]
    });
    const baseHttpToolSet = baseRootNode.toolConfig?.httpToolSet;
    if (!baseHttpToolSet || !('toolList' in baseHttpToolSet) || !baseHttpToolSet.toolList) {
      throw new Error('Expected runtime HTTP toolset node');
    }
    const persistedRootNode = {
      ...baseRootNode,
      toolConfig: {
        ...baseRootNode.toolConfig,
        httpToolSet: {
          ...baseHttpToolSet,
          toolList: baseHttpToolSet.toolList.map((tool, index) =>
            index === 1
              ? {
                  ...tool,
                  staticBody: { type: 'graphql', content: '{ viewer { id } }' }
                }
              : tool
          )
        }
      }
    };

    // 1. 版本归一化（读路径）不因第二条未知 staticBody.type 在根节点抛错
    const normalized = normalizeAppWorkflow(
      { nodes: [persistedRootNode], edges: [] },
      AppTypeEnum.httpToolSet
    );

    // 2. 应用详情响应 Schema 接受降级后的节点，不阻断整组工具集详情读取
    const detail = GetAppDetailResponseSchema.parse({
      ...app,
      nodes: normalized.nodes,
      edges: normalized.edges,
      chatConfig: normalized.chatConfig,
      referenceSnapshots: normalized.referenceSnapshots,
      permission: new AppPermission({ isOwner: true })
    });
    expect(detail.nodes).toHaveLength(1);

    // 3. 工具列表保留兄弟合法工具，并将未知工具 staticBody.type 降级为 unknown
    const tools = await getHTTPToolList(app, normalized);
    expect(tools.map((item) => [item.name, item.staticBody?.type])).toEqual([
      ['validJson', ContentTypes.json],
      ['futureGraphql', UNKNOWN_ENUM_VALUE]
    ]);

    // 4. 兄弟合法工具可正常发出 HTTP 请求
    const validResult = await runHTTPTool({
      baseUrl: 'https://api.example.com',
      toolPath: tools[0].path,
      method: tools[0].method,
      params: {},
      staticBody: tools[0].staticBody
    });
    expect(validResult.errorMsg).toBeUndefined();
    expect(validResult.data).toEqual({ json: { ok: true }, query: undefined });
    expect(axiosMock).toHaveBeenCalledTimes(1);

    // 5. 未知 staticBody.type 工具执行时 fail-closed，绝不发出任何 HTTP 请求
    axiosMock.mockClear();
    const unknownResult = await runHTTPTool({
      baseUrl: 'https://api.example.com',
      toolPath: tools[1].path,
      method: tools[1].method,
      params: {},
      staticBody: tools[1].staticBody
    });
    expect(unknownResult.data).toBeUndefined();
    expect(unknownResult.errorMsg).toContain('Unsupported HTTP tool staticBody content type');
    expect(axiosMock).not.toHaveBeenCalled();
  });
});

describe('SSRF Vulnerability Fix Tests', () => {
  const originalCheckInternalIp = getTestInstanceConfig().security.checkInternalIp;

  beforeEach(() => {
    // 确保测试环境启用内部 IP 检查
    getTestInstanceConfig().security.checkInternalIp = true;
  });

  afterEach(() => {
    getTestInstanceConfig().security.checkInternalIp = originalCheckInternalIp;
  });

  describe('getHTTPToolList', () => {
    const createHttpWorkflow = (toolSet: Record<string, unknown>) => ({
      nodes: [{ toolConfig: { httpToolSet: toolSet } }]
    });

    it('preserves stored schemas when legacy OpenAPI text cannot be parsed', async () => {
      const requestSchema = { type: 'object', properties: { q: { type: 'string' } } };
      const toolSet = {
        apiSchemaStr: '{"openapi":"3.1.0"}',
        toolList: [
          {
            name: 'search',
            description: 'Search',
            path: '/search',
            method: 'GET',
            requestSchema
          }
        ]
      };
      const [tool] = await getHTTPToolList(
        {
          _id: '507f1f77bcf86cd799439011',
          type: AppTypeEnum.httpToolSet
        } as any,
        createHttpWorkflow(toolSet) as any
      );
      expect(tool.requestSchema).toEqual(requestSchema);
      expect(tool.requestSchema).not.toHaveProperty('required');
    });
    it('repairs historical Body-only schemas from OpenAPI rather than editor-only fields', async () => {
      const requestSchema = {
        type: 'object',
        additionalProperties: false,
        properties: { body: { type: 'object' } },
        required: ['body']
      };
      const inputSchema = {
        type: 'object',
        properties: { editorOnly: { type: 'string' } },
        required: ['editorOnly']
      };
      const apiSchemaStr = JSON.stringify({
        openapi: '3.0.0',
        info: { title: 'Mixed', version: '1' },
        paths: {
          '/echo/{id}': {
            post: {
              parameters: [
                { in: 'query', name: 'q', schema: { type: 'string' } },
                { in: 'path', name: 'id', required: true, schema: { type: 'string' } }
              ],
              requestBody: { content: { 'application/json': { schema: requestSchema } } },
              responses: { '200': { description: 'OK' } }
            }
          }
        }
      });
      const app = {
        _id: '507f1f77bcf86cd799439011',
        type: AppTypeEnum.httpToolSet,
        name: 'HTTP tools'
      };
      const toolSet = {
        apiSchemaStr,
        toolList: [
          {
            name: 'echo',
            description: 'Echo',
            path: '/echo/{id}',
            method: 'POST',
            inputSchema,
            requestSchema
          }
        ]
      };
      const [tool] = await getHTTPToolList(app as any, createHttpWorkflow(toolSet) as any);
      expect(tool.requestSchema).toEqual({
        ...requestSchema,
        properties: { q: { type: 'string' }, id: { type: 'string' }, ...requestSchema.properties },
        required: ['body', 'id']
      });
      expect(tool.inputSchema).toEqual(inputSchema);
      expect(toolSet.toolList[0].requestSchema).toEqual(requestSchema);
      expect(
        (
          await getHTTPToolList(
            app as any,
            createHttpWorkflow({ ...toolSet, apiSchemaStr: undefined }) as any
          )
        )[0].requestSchema
      ).toEqual(requestSchema);
    });

    it('should read tools when legacy customHeaders has a non-string value', async () => {
      const result = await getHTTPToolList(
        {
          _id: '507f1f77bcf86cd799439011',
          type: AppTypeEnum.httpToolSet
        } as any,
        createHttpWorkflow({
          customHeaders: false,
          toolList: [
            {
              name: 'search',
              description: 'Search',
              path: '/search',
              method: 'GET'
            }
          ]
        }) as any
      );

      expect(result).toMatchObject([
        {
          name: 'search',
          id: 'http-507f1f77bcf86cd799439011/search'
        }
      ]);
    });
  });

  describe('AWS Metadata Endpoint Protection', () => {
    it('should block AWS metadata endpoint (169.254.169.254)', async () => {
      const result = await runHTTPTool({
        baseUrl: 'http://169.254.169.254',
        toolPath: '/latest/meta-data/iam/security-credentials/',
        method: 'GET',
        params: {}
      });

      expect(result.errorMsg).toBe(PRIVATE_URL_TEXT);
      expect(result.data).toBeUndefined();
    });

    it('should block AWS metadata endpoint with IPv6', async () => {
      const result = await runHTTPTool({
        baseUrl: 'http://[fd00:ec2::254]',
        toolPath: '/latest/meta-data/',
        method: 'GET',
        params: {}
      });

      expect(result.errorMsg).toBe(PRIVATE_URL_TEXT);
      expect(result.data).toBeUndefined();
    });
  });

  describe('Kubernetes Service Protection', () => {
    it('should block Kubernetes default service', async () => {
      const result = await runHTTPTool({
        baseUrl: 'http://kubernetes.default.svc',
        toolPath: '/api/v1/namespaces/default/secrets/',
        method: 'GET',
        params: {}
      });

      expect(result.errorMsg).toBe(PRIVATE_URL_TEXT);
      expect(result.data).toBeUndefined();
    });

    it('should block Kubernetes HTTPS endpoint', async () => {
      const result = await runHTTPTool({
        baseUrl: 'https://kubernetes.default.svc',
        toolPath: '/api/v1/pods',
        method: 'GET',
        params: {}
      });

      expect(result.errorMsg).toBe(PRIVATE_URL_TEXT);
      expect(result.data).toBeUndefined();
    });
  });

  describe('Private IP Range Protection', () => {
    it('should block 10.0.0.0/8 private network', async () => {
      const result = await runHTTPTool({
        baseUrl: 'http://10.0.0.1',
        toolPath: '/admin',
        method: 'GET',
        params: {}
      });

      expect(result.errorMsg).toBe(PRIVATE_URL_TEXT);
      expect(result.data).toBeUndefined();
    });

    it('should block 172.16.0.0/12 private network', async () => {
      const result = await runHTTPTool({
        baseUrl: 'http://172.16.0.1',
        toolPath: '/internal',
        method: 'GET',
        params: {}
      });

      expect(result.errorMsg).toBe(PRIVATE_URL_TEXT);
      expect(result.data).toBeUndefined();
    });

    it('should block 192.168.0.0/16 private network', async () => {
      const result = await runHTTPTool({
        baseUrl: 'http://192.168.1.1',
        toolPath: '/router',
        method: 'GET',
        params: {}
      });

      expect(result.errorMsg).toBe(PRIVATE_URL_TEXT);
      expect(result.data).toBeUndefined();
    });
  });

  describe('Localhost Protection', () => {
    it('should block localhost', async () => {
      const result = await runHTTPTool({
        baseUrl: 'http://localhost',
        toolPath: '/admin',
        method: 'GET',
        params: {}
      });

      expect(result.errorMsg).toBe(PRIVATE_URL_TEXT);
      expect(result.data).toBeUndefined();
    });

    it('should block 127.0.0.1', async () => {
      const result = await runHTTPTool({
        baseUrl: 'http://127.0.0.1',
        toolPath: '/admin',
        method: 'GET',
        params: {}
      });

      expect(result.errorMsg).toBe(PRIVATE_URL_TEXT);
      expect(result.data).toBeUndefined();
    });

    it('should block IPv6 localhost (::1)', async () => {
      const result = await runHTTPTool({
        baseUrl: 'http://[::1]',
        toolPath: '/admin',
        method: 'GET',
        params: {}
      });

      expect(result.errorMsg).toBe(PRIVATE_URL_TEXT);
      expect(result.data).toBeUndefined();
    });
  });

  describe('Cloud Provider Metadata Endpoints', () => {
    it('should block GCP metadata endpoint', async () => {
      const result = await runHTTPTool({
        baseUrl: 'http://metadata.google.internal',
        toolPath: '/computeMetadata/v1/',
        method: 'GET',
        params: {}
      });

      expect(result.errorMsg).toBe(PRIVATE_URL_TEXT);
      expect(result.data).toBeUndefined();
    });

    it('should block Alibaba Cloud metadata endpoint', async () => {
      const result = await runHTTPTool({
        baseUrl: 'http://100.100.100.200',
        toolPath: '/latest/meta-data/',
        method: 'GET',
        params: {}
      });

      expect(result.errorMsg).toBe(PRIVATE_URL_TEXT);
      expect(result.data).toBeUndefined();
    });

    it('should block Tencent Cloud metadata endpoint', async () => {
      const result = await runHTTPTool({
        baseUrl: 'http://metadata.tencentyun.com',
        toolPath: '/latest/meta-data/',
        method: 'GET',
        params: {}
      });

      expect(result.errorMsg).toBe(PRIVATE_URL_TEXT);
      expect(result.data).toBeUndefined();
    });
  });

  describe('Link-Local Address Protection', () => {
    it('should block 169.254.0.0/16 link-local addresses', async () => {
      const result = await runHTTPTool({
        baseUrl: 'http://169.254.1.1',
        toolPath: '/metadata',
        method: 'GET',
        params: {}
      });

      expect(result.errorMsg).toBe(PRIVATE_URL_TEXT);
      expect(result.data).toBeUndefined();
    });

    it('should block IPv6 link-local addresses (fe80::)', async () => {
      const result = await runHTTPTool({
        baseUrl: 'http://[fe80::1]',
        toolPath: '/admin',
        method: 'GET',
        params: {}
      });

      expect(result.errorMsg).toBe(PRIVATE_URL_TEXT);
      expect(result.data).toBeUndefined();
    });
  });

  describe('URL Construction Edge Cases', () => {
    it('should handle baseUrl without protocol', async () => {
      const result = await runHTTPTool({
        baseUrl: '169.254.169.254',
        toolPath: '/latest/meta-data/',
        method: 'GET',
        params: {}
      });

      expect(result.errorMsg).toBe(PRIVATE_URL_TEXT);
      expect(result.data).toBeUndefined();
    });

    it('should handle relative toolPath', async () => {
      const result = await runHTTPTool({
        baseUrl: 'http://localhost:8080',
        toolPath: 'api/admin',
        method: 'GET',
        params: {}
      });

      expect(result.errorMsg).toBe(PRIVATE_URL_TEXT);
      expect(result.data).toBeUndefined();
    });

    it('should handle absolute toolPath', async () => {
      const result = await runHTTPTool({
        baseUrl: 'http://localhost',
        toolPath: '/api/admin',
        method: 'GET',
        params: {}
      });

      expect(result.errorMsg).toBe(PRIVATE_URL_TEXT);
      expect(result.data).toBeUndefined();
    });
  });

  describe('Environment Variable Control', () => {
    it('should always block cloud metadata endpoints even when CHECK_INTERNAL_IP=false', async () => {
      getTestInstanceConfig().security.checkInternalIp = false;

      // 云服务商元数据端点应该始终被阻止，这是安全的关键
      const result = await runHTTPTool({
        baseUrl: 'http://169.254.169.254',
        toolPath: '/latest/meta-data/',
        method: 'GET',
        params: {}
      });

      expect(result.errorMsg).toBe(PRIVATE_URL_TEXT);
    });

    it('should always block localhost even when CHECK_INTERNAL_IP=false', async () => {
      getTestInstanceConfig().security.checkInternalIp = false;

      // localhost 应该始终被阻止
      const result = await runHTTPTool({
        baseUrl: 'http://localhost',
        toolPath: '/test',
        method: 'GET',
        params: {}
      });

      expect(result.errorMsg).toBe(PRIVATE_URL_TEXT);
    });

    it('should block internal addresses by default (no env var)', async () => {
      getTestInstanceConfig().security.checkInternalIp = false;

      const result = await runHTTPTool({
        baseUrl: 'http://localhost',
        toolPath: '/test',
        method: 'GET',
        params: {}
      });

      expect(result.errorMsg).toBe(PRIVATE_URL_TEXT);
    });

    it('should block internal addresses when CHECK_INTERNAL_IP=true', async () => {
      getTestInstanceConfig().security.checkInternalIp = true;

      const result = await runHTTPTool({
        baseUrl: 'http://localhost',
        toolPath: '/test',
        method: 'GET',
        params: {}
      });

      expect(result.errorMsg).toBe(PRIVATE_URL_TEXT);
    });
  });

  describe('Empty BaseUrl with Complete URL in toolPath', () => {
    it('should block internal address when baseUrl is empty and toolPath is complete URL', async () => {
      const result = await runHTTPTool({
        baseUrl: '',
        toolPath: 'http://localhost:8080/api/test',
        method: 'GET',
        params: {}
      });

      expect(result.errorMsg).toBe(PRIVATE_URL_TEXT);
      expect(result.data).toBeUndefined();
    });

    it('should block AWS metadata when baseUrl is empty', async () => {
      const result = await runHTTPTool({
        baseUrl: '',
        toolPath: 'http://169.254.169.254/latest/meta-data/',
        method: 'GET',
        params: {}
      });

      expect(result.errorMsg).toBe(PRIVATE_URL_TEXT);
      expect(result.data).toBeUndefined();
    });

    it('should block private IP when baseUrl is empty', async () => {
      const result = await runHTTPTool({
        baseUrl: '',
        toolPath: 'http://192.168.1.1/admin',
        method: 'GET',
        params: {}
      });

      expect(result.errorMsg).toBe(PRIVATE_URL_TEXT);
      expect(result.data).toBeUndefined();
    });

    it('omits baseURL and sends full validated URL to axios when baseUrl is empty', async () => {
      getTestInstanceConfig().security.checkInternalIp = false;
      axiosMock.mockResolvedValueOnce({ data: { ok: true } });

      const result = await runHTTPTool({
        baseUrl: '',
        toolPath: 'https://8.8.8.8/api/test',
        method: 'GET',
        params: {}
      });

      expect(result).toEqual({ data: { ok: true } });
      expect(axiosMock).toHaveBeenCalledWith(
        expect.objectContaining({
          url: 'https://8.8.8.8/api/test'
        })
      );
      expect(axiosMock.mock.calls[0][0]?.baseURL).toBeUndefined();
      expect(axiosMock.mock.calls[0][0]).not.toHaveProperty('baseURL');
    });
  });
});
