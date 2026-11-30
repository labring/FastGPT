import { describe, expect, it } from 'vitest';
import {
  getHTTPToolSetRuntimeNode,
  getHTTPToolRuntimeNode,
  getHTTPToolRuntimeSchemas,
  completeOpenAPIRequestSchema,
  isHttpToolInputAgentGenerated,
  isLegacyManualHttpToolArrayType,
  jsonSchemaProperty2ManualHttpToolValueType,
  manualHttpToolValueType2JsonSchema,
  parseHttpToolConfig,
  pathData2ToolList,
  updateHttpToolInputProperty
} from '@fastgpt/global/core/app/tool/httpTool/utils';
import {
  FlowNodeTypeEnum,
  FlowNodeOutputTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import {
  NodeOutputKeyEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import { AppToolSourceEnum } from '@fastgpt/global/core/app/tool/constants';
import {
  HttpToolConfigTypeSchema,
  type HttpToolConfigType,
  type PathDataType
} from '@fastgpt/global/core/app/tool/httpTool/type';
import { str2OpenApiSchema } from '@fastgpt/global/core/app/jsonschema';

describe('HTTP request schema compatibility', () => {
  it('preserves an explicit request schema without adding editor fields or empty required', () => {
    const requestSchema = { type: 'object', properties: { body: { type: 'object' } } };
    const inputSchema = {
      type: 'object',
      properties: { keyword: { type: 'string' } },
      required: ['keyword']
    };
    expect(getHTTPToolRuntimeSchemas({ requestSchema, inputSchema }).requestSchema).toBe(
      requestSchema
    );
    expect(requestSchema).not.toHaveProperty('required');
    expect(requestSchema.properties).not.toHaveProperty('keyword');
  });

  it('adds only explicitly declared OpenAPI parameters and preserves body constraints', () => {
    const requestSchema = {
      type: 'object',
      properties: { body: { type: 'object' } },
      required: ['body'],
      additionalProperties: false
    };
    const result = completeOpenAPIRequestSchema({
      requestSchema,
      parameters: [
        { in: 'query', name: 'q', schema: { type: 'string' } },
        {
          in: 'header',
          name: 'X-Trace',
          required: true,
          description: 'Trace ID',
          schema: { type: 'string' }
        },
        { in: 'path', name: 'id', schema: { type: 'string' } },
        { name: 'editorOnly', required: true, schema: { type: 'string' } }
      ]
    });
    expect(result).toMatchObject({
      additionalProperties: false,
      properties: {
        body: { type: 'object' },
        q: { type: 'string' },
        'X-Trace': { type: 'string', description: 'Trace ID' },
        id: { type: 'string' }
      },
      required: ['body', 'X-Trace', 'id']
    });
    expect(result?.properties).not.toHaveProperty('editorOnly');
    expect(requestSchema.required).toEqual(['body']);
    expect(requestSchema.properties).toEqual({ body: { type: 'object' } });
  });

  it('does not create required when adding only optional query parameters', () => {
    const result = completeOpenAPIRequestSchema({
      requestSchema: { type: 'object', properties: {} },
      parameters: [{ in: 'query', name: 'q', schema: { type: 'string' } }]
    });
    expect(result?.properties).toHaveProperty('q');
    expect(result).not.toHaveProperty('required');
  });

  it('keeps an existing empty required list and deduplicates declared requirements', () => {
    const parameter = { in: 'query', name: 'q', required: true, schema: { type: 'string' } };
    expect(
      completeOpenAPIRequestSchema({
        requestSchema: { type: 'object', properties: {}, required: [] },
        parameters: [{ ...parameter, required: false }]
      })?.required
    ).toEqual([]);
    expect(
      completeOpenAPIRequestSchema({
        requestSchema: { type: 'object', properties: {}, required: ['q'] },
        parameters: [parameter]
      })?.required
    ).toEqual(['q']);
  });

  it('does not alter schemas without explicit OpenAPI parameter declarations', () => {
    const requestSchema = { type: 'object', properties: { body: { type: 'object' } } };
    expect(completeOpenAPIRequestSchema({ requestSchema })).toBe(requestSchema);
    expect(
      completeOpenAPIRequestSchema({
        requestSchema,
        parameters: [{ in: 'body', name: 'body', schema: { type: 'object' } }]
      })
    ).toBe(requestSchema);
    expect(
      completeOpenAPIRequestSchema({
        parameters: [{ in: 'query', name: 'q', schema: { type: 'string' } }]
      })
    ).toBeUndefined();
  });
});

describe('httpTool utils', () => {
  describe('HTTP tool input mode', () => {
    it.each([
      {
        name: 'explicitly disabled input',
        property: {
          type: 'string',
          description: 'Query',
          'x-tool-description': 'Query',
          isToolParam: false
        },
        expected: false
      },
      {
        name: 'explicitly enabled input',
        property: {
          type: 'string',
          'x-tool-description': '',
          isToolParam: true
        },
        expected: true
      },
      {
        name: 'legacy manual input',
        property: { type: 'string', 'x-tool-description': '' },
        expected: false
      },
      {
        name: 'legacy agent input',
        property: { type: 'string', 'x-tool-description': 'Query' },
        expected: true
      }
    ])('$name', ({ property, expected }) => {
      expect(isHttpToolInputAgentGenerated(property)).toBe(expected);
    });

    it.each([
      { enabled: true, expectedDescription: 'Query' },
      { enabled: false, expectedDescription: '' }
    ])('persists the enabled state ($enabled)', ({ enabled, expectedDescription }) => {
      const property = updateHttpToolInputProperty({
        key: 'query',
        property: {
          type: 'string',
          description: 'Query',
          pattern: '^[a-z]+$',
          'x-tool-description': 'Old description',
          isToolParam: !enabled
        },
        enabled
      });

      expect(property).toMatchObject({
        type: 'string',
        description: 'Query',
        pattern: '^[a-z]+$',
        'x-tool-description': expectedDescription,
        isToolParam: enabled
      });
    });

    it('uses the parameter key when an enabled input has no description', () => {
      expect(
        updateHttpToolInputProperty({
          key: 'query',
          property: { type: 'string', description: '' },
          enabled: true
        })
      ).toMatchObject({
        'x-tool-description': 'query',
        isToolParam: true
      });
    });
  });

  describe('manual HTTP tool schema conversion', () => {
    it.each([
      [
        WorkflowIOValueTypeEnum.arrayString,
        {
          type: 'array',
          items: { type: 'string' }
        }
      ],
      [
        WorkflowIOValueTypeEnum.arrayNumber,
        {
          type: 'array',
          items: { type: 'number' }
        }
      ],
      [
        WorkflowIOValueTypeEnum.arrayBoolean,
        {
          type: 'array',
          items: { type: 'boolean' }
        }
      ]
    ] as const)('converts %s to a standard JSON Schema array', (valueType, expectedSchema) => {
      expect(manualHttpToolValueType2JsonSchema(valueType)).toEqual(expectedSchema);
      expect(jsonSchemaProperty2ManualHttpToolValueType(expectedSchema)).toBe(valueType);
    });

    it('keeps legacy array value types available for editing before migration', () => {
      expect(isLegacyManualHttpToolArrayType('arrayString')).toBe(true);
      expect(isLegacyManualHttpToolArrayType('array')).toBe(false);
      expect(
        jsonSchemaProperty2ManualHttpToolValueType({
          type: WorkflowIOValueTypeEnum.arrayString
        })
      ).toBe(WorkflowIOValueTypeEnum.arrayString);
    });
  });

  describe('getHTTPToolSetRuntimeNode', () => {
    it('should create runtime node with minimal params', () => {
      const result = getHTTPToolSetRuntimeNode({});

      expect(result.flowNodeType).toBe(FlowNodeTypeEnum.toolSet);
      expect(result.intro).toBe('HTTP Tools');
      expect(result.inputs).toEqual([]);
      expect(result.outputs).toEqual([]);
      expect(result.name).toBe('');
      expect(result.nodeId).toHaveLength(16);
      expect(result.toolConfig?.httpToolSet).toBeDefined();
    });

    it('should create runtime node with all params', () => {
      const toolList: HttpToolConfigType[] = [
        {
          name: 'testTool',
          description: 'Test tool',
          inputSchema: { type: 'object', properties: {}, required: [] },
          outputSchema: { type: 'object', properties: {}, required: [] },
          path: '/test',
          method: 'get'
        }
      ];

      const result = getHTTPToolSetRuntimeNode({
        name: 'My HTTP Tools',
        avatar: 'custom-avatar',
        baseUrl: 'https://api.example.com',
        customHeaders: 'Authorization: Bearer token',
        apiSchemaStr: '{"openapi": "3.0.0"}',
        toolList,
        headerSecret: {
          id: { value: 'secret-1' },
          key: { value: 'X-API-Key' }
        }
      });

      expect(result.name).toBe('My HTTP Tools');
      expect(result.avatar).toBe('custom-avatar');
      expect(result.toolConfig?.httpToolSet?.baseUrl).toBe('https://api.example.com');
      expect(result.toolConfig?.httpToolSet?.customHeaders).toBe('Authorization: Bearer token');
      expect(result.toolConfig?.httpToolSet?.apiSchemaStr).toBe('{"openapi": "3.0.0"}');
      expect(result.toolConfig?.httpToolSet?.toolList).toEqual(toolList);
      expect(result.toolConfig?.httpToolSet?.headerSecret).toEqual({
        id: { value: 'secret-1' },
        key: { value: 'X-API-Key' }
      });
    });

    it('should not include undefined optional fields', () => {
      const result = getHTTPToolSetRuntimeNode({
        name: 'Test',
        toolList: []
      });

      expect(result.toolConfig?.httpToolSet?.baseUrl).toBeUndefined();
      expect(result.toolConfig?.httpToolSet?.customHeaders).toBeUndefined();
      expect(result.toolConfig?.httpToolSet?.apiSchemaStr).toBeUndefined();
      expect(result.toolConfig?.httpToolSet?.headerSecret).toBeUndefined();
    });
  });

  describe('getHTTPToolRuntimeNode', () => {
    it('should create tool runtime node with required params', () => {
      const tool: any = {
        name: 'searchTool',
        description: 'Search for items',
        inputSchema: {
          type: 'object' as const,
          properties: {
            query: { type: 'string', description: 'Search query' }
          },
          required: ['query']
        },
        outputSchema: {
          type: 'object' as const,
          properties: {
            results: { type: 'array', description: 'Search results' }
          },
          required: []
        }
      };

      const result = getHTTPToolRuntimeNode({
        tool,
        nodeId: 'node-123',
        toolSetId: 'toolset-456',
        toolsetName: 'toolsetName'
      });

      expect(result.nodeId).toBe('node-123');
      expect(result.flowNodeType).toBe(FlowNodeTypeEnum.tool);
      expect(result.avatar).toBe('core/app/type/httpToolsFill');
      expect(result.intro).toBe('Search for items');
      expect(result.name).toBe('toolsetName/searchTool');
      expect(result.toolConfig?.httpTool).toMatchObject({
        toolId: `${AppToolSourceEnum.http}-toolset-456/searchTool`
      });
    });

    it('should create tool runtime node with custom avatar', () => {
      const tool = {
        name: 'customTool',
        description: 'Custom tool',
        inputSchema: { type: 'object' as const, properties: {}, required: [] },
        outputSchema: { type: 'object' as const, properties: {}, required: [] }
      };

      const result = getHTTPToolRuntimeNode({
        tool,
        nodeId: 'node-789',
        avatar: 'custom-icon',
        toolSetId: 'toolset-abc',
        toolsetName: 'toolsetName'
      });

      expect(result.avatar).toBe('custom-icon');
    });

    it('should include rawResponse output', () => {
      const tool = {
        name: 'apiTool',
        description: 'API tool',
        inputSchema: { type: 'object' as const, properties: {}, required: [] },
        outputSchema: { type: 'object' as const, properties: {}, required: [] }
      };

      const result = getHTTPToolRuntimeNode({
        tool,
        nodeId: 'node-001',
        toolSetId: 'toolset-002',
        toolsetName: 'toolsetName'
      });

      const rawResponseOutput = result.outputs.find((o) => o.key === NodeOutputKeyEnum.rawResponse);
      expect(rawResponseOutput).toBeDefined();
      expect(rawResponseOutput?.valueType).toBe(WorkflowIOValueTypeEnum.any);
      expect(rawResponseOutput?.type).toBe(FlowNodeOutputTypeEnum.static);
      expect(rawResponseOutput?.required).toBe(true);
    });

    it('should preserve legacy manual HTTP params and fall back from empty request schemas', () => {
      const result = getHTTPToolRuntimeNode({
        tool: {
          name: 'legacyTool',
          description: 'Legacy tool',
          inputSchema: {
            type: 'object',
            properties: {
              query: { type: 'string', 'x-tool-description': '' }
            },
            required: ['query']
          },
          requestSchema: { type: 'object' },
          outputSchema: { type: 'object', properties: {} }
        },
        nodeId: 'node-legacy',
        toolSetId: 'toolset-legacy',
        toolsetName: 'toolsetName'
      });

      expect(result.inputs[0]).toMatchObject({
        key: 'query',
        defaultToAgentGenerated: false
      });
      expect(result.jsonSchema).toEqual({
        type: 'object',
        properties: {
          query: { type: 'string', 'x-tool-description': '' }
        },
        required: ['query']
      });
    });

    it('should honor an explicit disabled mode for HTTP input properties', () => {
      const result = getHTTPToolRuntimeNode({
        tool: {
          name: 'openApiTool',
          description: 'OpenAPI tool',
          inputSchema: {
            type: 'object',
            properties: {
              query: {
                type: 'string',
                description: 'Query',
                'x-tool-description': 'Query',
                isToolParam: false
              }
            },
            required: ['query']
          },
          outputSchema: { type: 'object', properties: {} }
        },
        nodeId: 'node-openapi-disabled',
        toolSetId: 'toolset-openapi',
        toolsetName: 'toolsetName'
      });

      expect(result.inputs[0]).toMatchObject({
        key: 'query',
        defaultToAgentGenerated: false
      });
    });

    it('should use request schema properties when the input schema is empty', () => {
      const result = getHTTPToolRuntimeNode({
        tool: {
          name: 'legacyTool',
          description: 'Legacy tool',
          inputSchema: { type: 'object' },
          requestSchema: {
            type: 'object',
            properties: {
              query: { type: 'string', description: 'Query', isToolParam: true }
            },
            required: ['query']
          },
          outputSchema: { type: 'object', properties: {} }
        },
        nodeId: 'node-legacy-request',
        toolSetId: 'toolset-legacy',
        toolsetName: 'toolsetName'
      });

      expect(result.inputs).toEqual([
        expect.objectContaining({
          key: 'query',
          defaultToAgentGenerated: true,
          required: true
        })
      ]);
    });
  });

  describe('parseHttpToolConfig', () => {
    it('should parse toolsetId and toolName from a valid toolId', () => {
      const result = parseHttpToolConfig({
        toolId: 'http-toolset-456/someTool'
      });

      expect(result).toEqual({ toolsetId: 'toolset-456', toolName: 'someTool' });
    });

    it('should return undefined when toolId does not match http- prefix pattern', () => {
      const result = parseHttpToolConfig({
        toolId: 'mcp-foo/bar'
      });

      expect(result).toBeUndefined();
    });

    it('should return undefined when toolId has no slash separator', () => {
      const result = parseHttpToolConfig({
        toolId: 'http-toolset-no-tool'
      });

      expect(result).toBeUndefined();
    });

    it('should return undefined when toolsetId segment is empty in toolId', () => {
      const result = parseHttpToolConfig({
        toolId: 'http-/toolName'
      });

      expect(result).toBeUndefined();
    });

    it('should return undefined when toolName segment is empty in toolId', () => {
      const result = parseHttpToolConfig({
        toolId: 'http-toolset-abc/'
      });

      expect(result).toBeUndefined();
    });

    it('should return undefined when toolId is empty string', () => {
      const result = parseHttpToolConfig({
        toolId: ''
      });

      expect(result).toBeUndefined();
    });

    it('should preserve slashes inside tool name', () => {
      const result = parseHttpToolConfig({
        toolId: 'http-toolset-abc/namespace/nestedTool'
      });

      expect(result).toEqual({ toolsetId: 'toolset-abc', toolName: 'namespace/nestedTool' });
    });

    it('should preserve multiple slashes inside tool name', () => {
      const result = parseHttpToolConfig({
        toolId: 'http-toolset-xyz/a/b/c/d'
      });

      expect(result).toEqual({ toolsetId: 'toolset-xyz', toolName: 'a/b/c/d' });
    });

    it('should preserve leading slash in tool name', () => {
      const result = parseHttpToolConfig({
        toolId: 'http-69e20f48dbec7c6ece77556b//test'
      });

      expect(result).toEqual({
        toolsetId: '69e20f48dbec7c6ece77556b',
        toolName: '/test'
      });
    });
  });

  describe('pathData2ToolList', () => {
    it('should convert simple path data to tool list', async () => {
      const pathData: PathDataType[] = [
        {
          name: 'getUsers',
          description: 'Get all users',
          method: 'GET',
          path: '/users',
          params: [],
          request: {},
          response: {}
        }
      ];

      const result = await pathData2ToolList(pathData);

      expect(result).toHaveLength(1);
      expect(result[0].name).toBe('getUsers');
      expect(result[0].description).toBe('Get all users');
      expect(result[0].method).toBe('get');
      expect(result[0].path).toBe('/users');
    });

    it('should extract params from path data', async () => {
      const pathData: PathDataType[] = [
        {
          name: 'getUserById',
          description: 'Get user by ID',
          method: 'GET',
          path: '/users/{id}',
          params: [
            {
              name: 'id',
              description: 'User ID',
              required: true,
              schema: { type: 'string' }
            },
            {
              name: 'fields',
              description: 'Fields to return',
              required: false,
              schema: { type: 'string' }
            }
          ],
          request: {},
          response: {}
        }
      ];

      const result = await pathData2ToolList(pathData);

      expect(result[0].inputSchema.properties).toHaveProperty('id');
      expect(result[0].inputSchema.properties?.id.type).toBe('string');
      expect(result[0].inputSchema.properties?.id.description).toBe('User ID');
      expect(result[0].inputSchema.properties?.id['x-tool-description']).toBe('User ID');
      expect(result[0].inputSchema.properties?.fields['x-tool-description']).toBe(
        'Fields to return'
      );
      expect(result[0].inputSchema.required).toContain('id');
      expect(result[0].inputSchema.required).not.toContain('fields');
      expect(result[0].requestSchema).toEqual({
        type: 'object',
        properties: {
          id: { type: 'string', description: 'User ID', isToolParam: true },
          fields: { type: 'string', description: 'Fields to return', isToolParam: true }
        },
        required: ['id']
      });
    });

    it('should fallback x-tool-description to param name when description missing', async () => {
      const pathData: PathDataType[] = [
        {
          name: 'noDescTool',
          description: '',
          method: 'GET',
          path: '/x',
          params: [{ name: 'foo', schema: { type: 'string' } }],
          request: {},
          response: {}
        }
      ];

      const result = await pathData2ToolList(pathData);

      expect(result[0].inputSchema.properties?.foo['x-tool-description']).toBe('foo');
    });

    it('should extract request body schema', async () => {
      const pathData: PathDataType[] = [
        {
          name: 'createUser',
          description: 'Create a new user',
          method: 'POST',
          path: '/users',
          params: [],
          request: {
            content: {
              'application/json': {
                schema: {
                  properties: {
                    name: { type: 'string', description: 'User name' },
                    email: { type: 'string', description: 'User email' }
                  },
                  required: ['name', 'email']
                }
              }
            }
          },
          response: {}
        }
      ];

      const result = await pathData2ToolList(pathData);

      expect(result[0].inputSchema.properties).toHaveProperty('name');
      expect(result[0].inputSchema.properties).toHaveProperty('email');
      expect(result[0].inputSchema.properties?.name['x-tool-description']).toBe('User name');
      expect(result[0].inputSchema.properties?.email['x-tool-description']).toBe('User email');
      expect(result[0].inputSchema.required).toContain('name');
      expect(result[0].inputSchema.required).toContain('email');
    });

    it('should extract response schema from 200 status', async () => {
      const pathData: PathDataType[] = [
        {
          name: 'getUser',
          description: 'Get user',
          method: 'GET',
          path: '/user',
          params: [],
          request: {},
          response: {
            '200': {
              content: {
                'application/json': {
                  schema: {
                    properties: {
                      id: { type: 'string', description: 'User ID' },
                      name: { type: 'string', description: 'User name' }
                    },
                    required: ['id']
                  }
                }
              }
            }
          }
        }
      ];

      const result = await pathData2ToolList(pathData);

      expect(result[0].outputSchema.properties).toHaveProperty('id');
      expect(result[0].outputSchema.properties).toHaveProperty('name');
      expect(result[0].outputSchema.required).toContain('id');
    });

    it('should fallback to 201, 202, or default response', async () => {
      const pathData: PathDataType[] = [
        {
          name: 'createResource',
          description: 'Create resource',
          method: 'POST',
          path: '/resources',
          params: [],
          request: {},
          response: {
            '201': {
              content: {
                'application/json': {
                  schema: {
                    properties: {
                      resourceId: { type: 'string' }
                    },
                    required: ['resourceId']
                  }
                }
              }
            }
          }
        }
      ];

      const result = await pathData2ToolList(pathData);

      expect(result[0].outputSchema.properties).toHaveProperty('resourceId');
    });

    it('should handle empty path data', async () => {
      const result = await pathData2ToolList([]);
      expect(result).toEqual([]);
    });

    it('should use name as description fallback', async () => {
      const pathData: PathDataType[] = [
        {
          name: 'noDescriptionTool',
          description: '',
          method: 'GET',
          path: '/test',
          params: [],
          request: {},
          response: {}
        }
      ];

      const result = await pathData2ToolList(pathData);

      expect(result[0].description).toBe('noDescriptionTool');
    });

    it('should handle params without schema', async () => {
      const pathData: PathDataType[] = [
        {
          name: 'testTool',
          description: 'Test',
          method: 'GET',
          path: '/test',
          params: [
            { name: 'validParam', schema: { type: 'string' } },
            { name: 'invalidParam' } // no schema
          ],
          request: {},
          response: {}
        }
      ];

      const result = await pathData2ToolList(pathData);

      expect(result[0].inputSchema.properties).toHaveProperty('validParam');
      expect(result[0].inputSchema.properties).not.toHaveProperty('invalidParam');
    });

    it('should handle type fallback to any', async () => {
      const pathData: PathDataType[] = [
        {
          name: 'anyTypeTool',
          description: 'Tool with any type',
          method: 'GET',
          path: '/test',
          params: [{ name: 'param1', schema: {}, description: 'No type specified' }],
          request: {},
          response: {}
        }
      ];

      const result = await pathData2ToolList(pathData);

      expect(result[0].inputSchema.properties?.param1.type).toBe('any');
    });

    it('should convert YAML OpenAPI schemas with booleans, numbers, and null into valid HttpToolConfigType entries', async () => {
      const yamlSchema = [
        'openapi: 3.0.0',
        'info:',
        '  title: YAML Tool API',
        '  version: 1.0',
        'paths:',
        '  /items:',
        '    post:',
        '      operationId: createItem',
        '      deprecated: false',
        '      parameters:',
        '        - name: dryRun',
        '          in: query',
        '          required: false',
        '          schema:',
        '            type: boolean',
        '            default: false',
        '        - name: X-Tenant',
        '          in: header',
        '          required: true',
        '          schema:',
        '            type: string',
        '            minLength: 2',
        '      requestBody:',
        '        required: true',
        '        content:',
        '          application/json:',
        '            schema:',
        '              type: object',
        '              additionalProperties: false',
        '              required: [count]',
        '              properties:',
        '                count:',
        '                  type: integer',
        '                  minimum: 1',
        '                  maximum: 100',
        '                  default: 10',
        '                tags:',
        '                  type: array',
        '                  minItems: 1',
        '                  uniqueItems: true',
        '                  items:',
        '                    type: string',
        '                note:',
        '                  type: string',
        '                  default: null',
        '      responses:',
        '        200:',
        '          description: OK',
        '          content:',
        '            application/json:',
        '              schema:',
        '                type: object',
        '                properties:',
        '                  ok:',
        '                    type: boolean'
      ].join('\n');

      const { pathData } = await str2OpenApiSchema(yamlSchema);
      const tools = await pathData2ToolList(pathData);
      const parsedTools = HttpToolConfigTypeSchema.array().parse(tools);

      expect(parsedTools).toHaveLength(1);
      expect(parsedTools[0].requestSchema).toMatchObject({
        additionalProperties: false,
        required: ['count', 'X-Tenant'],
        properties: {
          dryRun: { type: 'boolean', default: false },
          'X-Tenant': { type: 'string', minLength: 2 },
          count: { type: 'integer', minimum: 1, maximum: 100, default: 10 },
          tags: { type: 'array', minItems: 1, uniqueItems: true },
          note: { type: 'string', default: null }
        }
      });
      expect(parsedTools[0].inputSchema?.required).toEqual(['X-Tenant', 'count']);
      expect(parsedTools[0].outputSchema?.properties).toEqual({
        ok: { type: 'boolean', description: '' }
      });
    });

    it('should return empty array on error', async () => {
      // Pass invalid data that would cause an error
      const result = await pathData2ToolList(null as any);
      expect(result).toEqual([]);
    });
  });
});
