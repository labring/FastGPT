import { describe, expect, it } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { HttpToolTypeEnum } from '@fastgpt/global/core/app/tool/httpTool/constants';
import {
  OpenApiJsonSchemaSchema,
  HttpToolConfigReadSchema,
  HttpToolConfigTypeSchema,
  HttpToolStaticBodyContentTypeReadSchema,
  HttpToolStaticBodyContentTypeWriteSchema
} from '@fastgpt/global/core/app/tool/httpTool/type';
import {
  CreateHttpToolsBodySchema,
  RunHttpToolBodySchema,
  UpdateHttpToolsBodySchema
} from '@fastgpt/global/openapi/core/app/httpTools/api';
import { HttpToolSetRuntimeConfigReadSchema } from '@fastgpt/global/core/workflow/type/node';
import { ContentTypes } from '@fastgpt/global/core/workflow/constants';

describe('httpTool type schemas', () => {
  describe('OpenApiJsonSchemaSchema', () => {
    it('should validate valid OpenAPI schema', () => {
      const validSchema = {
        pathData: [
          {
            name: 'getUser',
            description: 'Get user by ID',
            method: 'GET',
            path: '/users/{id}',
            params: [],
            request: {},
            response: {}
          }
        ],
        serverPath: 'https://api.example.com'
      };

      const result = OpenApiJsonSchemaSchema.safeParse(validSchema);
      expect(result.success).toBe(true);
    });

    it('should validate schema with multiple paths', () => {
      const validSchema = {
        pathData: [
          {
            name: 'getUser',
            description: 'Get user',
            method: 'GET',
            path: '/users/{id}',
            params: [{ name: 'id', in: 'path', required: true }],
            request: null,
            response: { '200': { description: 'Success' } }
          },
          {
            name: 'createUser',
            description: 'Create user',
            method: 'POST',
            path: '/users',
            params: [],
            request: { content: { 'application/json': {} } },
            response: { '201': { description: 'Created' } }
          }
        ],
        serverPath: 'https://api.example.com/v1'
      };

      const result = OpenApiJsonSchemaSchema.safeParse(validSchema);
      expect(result.success).toBe(true);
    });

    it('should reject schema without pathData', () => {
      const invalidSchema = {
        serverPath: 'https://api.example.com'
      };

      const result = OpenApiJsonSchemaSchema.safeParse(invalidSchema);
      expect(result.success).toBe(false);
    });

    it('should reject schema without serverPath', () => {
      const invalidSchema = {
        pathData: []
      };

      const result = OpenApiJsonSchemaSchema.safeParse(invalidSchema);
      expect(result.success).toBe(false);
    });

    it('should validate empty pathData array', () => {
      const validSchema = {
        pathData: [],
        serverPath: 'https://api.example.com'
      };

      const result = OpenApiJsonSchemaSchema.safeParse(validSchema);
      expect(result.success).toBe(true);
    });
  });

  describe('HttpToolConfigTypeSchema', () => {
    it('should validate minimal valid config', () => {
      const validConfig = {
        name: 'testTool',
        description: 'A test tool',
        inputSchema: {
          type: 'object',
          properties: {},
          required: []
        },
        outputSchema: {
          type: 'object',
          properties: {},
          required: []
        },
        path: '/api/test',
        method: 'GET'
      };

      const result = HttpToolConfigTypeSchema.safeParse(validConfig);
      expect(result.success).toBe(true);
    });

    it('should validate config with all optional fields', () => {
      const validConfig = {
        name: 'fullTool',
        description: 'A full tool config',
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Search query' }
          },
          required: ['query']
        },
        outputSchema: {
          type: 'object',
          properties: {
            result: { type: 'string' }
          },
          required: []
        },
        path: '/api/search',
        method: 'POST',
        staticParams: [{ key: 'apiKey', value: 'xxx' }],
        staticHeaders: [{ key: 'Authorization', value: 'Bearer token' }],
        staticBody: {
          type: ContentTypes.json,
          content: '{"default": true}'
        },
        headerSecret: {
          'X-API-Key': {
            value: 'secret-value'
          }
        }
      };

      const result = HttpToolConfigTypeSchema.safeParse(validConfig);
      expect(result.success).toBe(true);
    });

    it('should validate config with form-data body', () => {
      const validConfig = {
        name: 'formTool',
        description: 'Form data tool',
        inputSchema: { type: 'object', properties: {}, required: [] },
        outputSchema: { type: 'object', properties: {}, required: [] },
        path: '/api/upload',
        method: 'POST',
        staticBody: {
          type: ContentTypes.formData,
          formData: [
            { key: 'file', value: 'test.txt' },
            { key: 'name', value: 'document' }
          ]
        }
      };

      const result = HttpToolConfigTypeSchema.safeParse(validConfig);
      expect(result.success).toBe(true);
    });

    it('should reject config without required fields', () => {
      const invalidConfig = {
        name: 'incompleteTool',
        description: 'Missing fields'
      };

      const result = HttpToolConfigTypeSchema.safeParse(invalidConfig);
      expect(result.success).toBe(false);
    });

    it('should reject config with invalid body type', () => {
      const invalidConfig = {
        name: 'invalidTool',
        description: 'Invalid body type',
        inputSchema: { type: 'object', properties: {}, required: [] },
        outputSchema: { type: 'object', properties: {}, required: [] },
        path: '/api/test',
        method: 'POST',
        staticBody: {
          type: 'invalid-type',
          content: '{}'
        }
      };

      const result = HttpToolConfigTypeSchema.safeParse(invalidConfig);
      expect(result.success).toBe(false);
    });
  });

  describe('HTTP tool read/write enum boundaries', () => {
    const baseTool = {
      name: 'postTool',
      description: 'Post tool',
      path: '/api/post',
      method: 'POST'
    };

    it('rejects unknown staticBody.type on write/execute boundaries while degrading on read boundaries', () => {
      expect(HttpToolStaticBodyContentTypeWriteSchema.parse(ContentTypes.json)).toBe(
        ContentTypes.json
      );
      expect(HttpToolStaticBodyContentTypeWriteSchema.safeParse('graphql').success).toBe(false);
      expect(HttpToolStaticBodyContentTypeWriteSchema.safeParse(UNKNOWN_ENUM_VALUE).success).toBe(
        false
      );

      expect(HttpToolStaticBodyContentTypeReadSchema.parse(ContentTypes.xml)).toBe(
        ContentTypes.xml
      );
      expect(HttpToolStaticBodyContentTypeReadSchema.parse('graphql')).toBe(UNKNOWN_ENUM_VALUE);

      const readParsed = HttpToolConfigReadSchema.parse({
        ...baseTool,
        staticBody: { type: 'graphql', content: '{ viewer { id } }' }
      });
      expect(readParsed.staticBody?.type).toBe(UNKNOWN_ENUM_VALUE);

      const toolSetRead = HttpToolSetRuntimeConfigReadSchema.parse({
        baseUrl: 'https://api.example.com',
        toolList: [
          {
            ...baseTool,
            name: 'validTool',
            staticBody: { type: ContentTypes.json, content: '{}' }
          },
          { ...baseTool, name: 'futureTool', staticBody: { type: 'graphql', content: '{}' } }
        ]
      });
      expect(toolSetRead.toolList.map((item) => item.staticBody?.type)).toEqual([
        ContentTypes.json,
        UNKNOWN_ENUM_VALUE
      ]);

      expect(
        UpdateHttpToolsBodySchema.safeParse({
          appId: '68ad85a7463006c963799a05',
          toolList: [{ ...baseTool, staticBody: { type: UNKNOWN_ENUM_VALUE, content: '{}' } }]
        }).success
      ).toBe(false);
      expect(
        RunHttpToolBodySchema.safeParse({
          params: {},
          baseUrl: 'https://api.example.com',
          toolPath: '/api/post',
          staticBody: { type: 'graphql', content: '{}' }
        }).success
      ).toBe(false);
    });

    it('strictly validates CreateHttpToolsBodySchema createType', () => {
      expect(
        CreateHttpToolsBodySchema.parse({
          name: 'HTTP Tools',
          createType: HttpToolTypeEnum.batch
        }).createType
      ).toBe(HttpToolTypeEnum.batch);
      expect(
        CreateHttpToolsBodySchema.parse({
          name: 'HTTP Tools',
          createType: HttpToolTypeEnum.manual
        }).createType
      ).toBe(HttpToolTypeEnum.manual);

      for (const invalid of ['openapi', UNKNOWN_ENUM_VALUE, '', undefined]) {
        expect(
          CreateHttpToolsBodySchema.safeParse({
            name: 'HTTP Tools',
            createType: invalid
          }).success
        ).toBe(false);
      }
    });
  });
});
