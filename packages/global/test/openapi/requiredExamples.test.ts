import { ChatAuthProxySchema } from '../../support/permission/chat';
import { openAPIDocument } from '../../openapi/provider/devapi';
import { CollaboratorItemSchema } from '../../support/permission/collaborator.schema';
import { SearchDatasetTestBodySchema } from '../../openapi/core/dataset/api';
import { UpdateTrainingDataBodySchema } from '../../openapi/core/dataset/training/api';
import {
  UpdateDatasetCollectionBodySchema,
  ExportCollectionBodyRawSchema
} from '../../openapi/core/dataset/collection/api';
import { UpdateApiKeyBodySchema } from '../../openapi/support/openapi/api';
import { UpdateOpenApiTagBodySchema } from '../../openapi/support/openapi/tag';
import { McpAuthProxySchema } from '../../openapi/support/mcpServer/api';
import {
  GetPaginationRecordsBodyRawSchema,
  GetRecordsV2BodyRawSchema,
  GetResDataQueryRawSchema
} from '../../openapi/core/chat/record/api';
import {
  ClearChatHistoriesRawSchema,
  DelChatHistoryRawSchema
} from '../../openapi/core/chat/history/api';
import { InitChatQueryRawSchema } from '../../openapi/core/chat/controler/api';
import { ResumeStreamParamsRawSchema } from '../../openapi/core/ai/api';
import { SandboxUploadQueryRawSchema } from '../../openapi/core/ai/sandbox/api';
import { describe, expect, it } from 'vitest';
import { createDocument, createSchema, type oas31 } from 'zod-openapi';
import z from 'zod';
import { setRequiredRequestExamples } from '../../openapi/requiredExamples';
import { openApiDocumentOptions } from '../../openapi/generation';
import {
  createChatTargetInputSchema,
  createOutLinkChatTargetInputSchema,
  createOptionalChatTargetInputSchema,
  createPaginatedChatTargetInputSchema
} from '../../openapi/core/chat/api';

const expectSchemaObject = (
  node: oas31.SchemaObject | oas31.ReferenceObject | undefined
): oas31.SchemaObject => {
  if (!node || '$ref' in node) throw new Error('Expected SchemaObject');
  return node;
};

/** 用真实 zod-openapi 输出验证示例处理，确保文档约束和响应不被修改。 */
const build = (schema: z.ZodType) => {
  const document = createDocument(
    {
      openapi: '3.1.0',
      info: { title: 'test', version: '1' },
      paths: {
        '/test': {
          post: {
            requestBody: { content: { 'application/json': { schema } } },
            responses: { '200': { description: 'ok' } }
          }
        }
      }
    },
    openApiDocumentOptions
  );
  const original = structuredClone(document);
  setRequiredRequestExamples(document);
  const body = document.paths!['/test']!.post!.requestBody;
  if (!body || '$ref' in body) throw new Error('Missing request body');
  const media = body.content['application/json'];
  expect(media.schema).toEqual(
    (original.paths!['/test']!.post!.requestBody as typeof body).content['application/json'].schema
  );
  expect(document.paths!['/test']!.post!.responses).toEqual(
    original.paths!['/test']!.post!.responses
  );
  return media.example;
};

describe('setRequiredRequestExamples', () => {
  it('includes required fields with documented defaults but omits actual runtime defaults', () => {
    const schema = z.object({
      required: z.string().meta({ default: 'documented' }),
      optional: z.string().default('runtime')
    });
    const example = build(schema);
    expect(example).toEqual({ required: 'documented' });
    expect(schema.safeParse(example).success).toBe(true);
  });

  it.each([createChatTargetInputSchema, createOutLinkChatTargetInputSchema])(
    'generates a single target example while accepting a higher-priority skill at runtime',
    (createSchema) => {
      const schema = createSchema({ chatId: z.string().meta({ example: 'chat' }) });
      const example = build(schema);
      expect(example).toEqual({ appId: '68ad85a7463006c963799a05', chatId: 'chat' });
      expect(schema.safeParse(example).success).toBe(true);
      const selected = schema.parse({ ...example, skillId: '68ad85a7463006c963799a06' });
      expect(selected.skillId).toBe('68ad85a7463006c963799a06');
      expect(selected.appId).toBeUndefined();
    }
  );

  it('names authentication and pagination choices and hides incompatible fields', () => {
    const schema = expectSchemaObject(
      createSchema(createPaginatedChatTargetInputSchema({ chatId: z.string() }), {
        io: 'input',
        opts: openApiDocumentOptions
      }).schema
    );
    const branches = (schema.anyOf ?? []).map(expectSchemaObject);
    expect(branches.map((branch) => branch.title)).toEqual([
      '应用会话',
      'Skill 调试会话',
      '外链会话',
      '应用 API Key（无需 appId）'
    ]);
    const app = branches[0];
    const identities = (app.anyOf ?? []).map(expectSchemaObject);
    expect(identities.map((branch) => branch.title)).toEqual([
      '默认身份',
      '自定义使用者',
      '代理团队成员'
    ]);
    for (const identity of identities) {
      const field =
        identity.title === '默认身份'
          ? undefined
          : identity.title === '自定义使用者'
            ? 'customUid'
            : 'authProxy';
      if (field) {
        expect(Object.keys(identity.properties!)).toEqual([field]);
        expect(identity.properties![field]).toHaveProperty('x-fastgpt-union-parameter', true);
      }
      const pagination = field ? expectSchemaObject(identity.allOf?.[0]) : identity;
      const pages = (pagination.anyOf ?? []).map(expectSchemaObject);
      expect(pages.map((branch) => branch.title)).toEqual(['按偏移量获取', '按页码获取']);
      for (const [index, pageField] of ['offset', 'pageNum'].entries()) {
        const page = pages[index];
        expect(Object.keys(page.properties!)[0]).toBe(pageField);
        expect(page.properties![pageField]).toHaveProperty('x-fastgpt-union-parameter', true);
        expect(page.properties).toHaveProperty('appId');
        expect(page.required).toContain('appId');
        for (const unsupported of ['skillId', 'outLinkAuthData', 'customUid', 'authProxy'])
          expect(page.properties).not.toHaveProperty(unsupported);
        expect(page.description).not.toBe(identity.description);
      }
    }
    for (const [index, field] of [
      [1, 'skillId'],
      [2, 'outLinkAuthData']
    ] as const) {
      const [target, pagination] = (branches[index].allOf ?? []).map(expectSchemaObject);
      expect(Object.keys(target.properties!)[0]).toBe(field);
      expect(target.properties).not.toHaveProperty('appId');
      expect(target.required).toContain(field);
      const pages = (pagination.anyOf ?? []).map(expectSchemaObject);
      for (const [pageIndex, pageField] of ['offset', 'pageNum'].entries()) {
        const properties = pages[pageIndex].properties!;
        expect(Object.keys(properties)[0]).toBe(pageField);
        expect(properties).not.toHaveProperty(field);
      }
    }
    expect((branches[3].anyOf ?? []).map((branch) => expectSchemaObject(branch).title)).toEqual([
      '默认身份',
      '自定义使用者'
    ]);
  });

  it('does not select a target when the entire choice is optional', () => {
    expect(build(createOptionalChatTargetInputSchema({}))).toEqual({});
  });
  it('omits defaults wrapped in preprocess even when exported as required', () => {
    expect(
      build(
        z.object({
          id: z.string().meta({ example: 'id' }),
          stream: z.preprocess((value) => value ?? undefined, z.boolean().default(false))
        })
      )
    ).toEqual({ id: 'id' });
  });
  it('keeps primitive union branches as primitive values', () => {
    expect(build(z.object({ value: z.union([z.string(), z.array(z.string())]) }))).toEqual({
      value: 'string'
    });
  });
  it('omits optional fields recursively even when explicitly included in examples', () => {
    expect(
      build(
        z
          .object({
            id: z.string().meta({ example: 'id' }),
            optional: z.string().optional().meta({ example: 'omit' }),
            nested: z.object({ required: z.boolean(), optional: z.string().optional() }),
            rows: z.array(z.object({ id: z.number(), optional: z.string().optional() }))
          })
          .meta({
            example: {
              id: 'supplied',
              optional: 'omit',
              nested: { required: true, optional: 'omit' },
              rows: [{ id: 3, optional: 'omit' }]
            }
          })
      )
    ).toEqual({ id: 'supplied', nested: { required: true }, rows: [{ id: 3 }] });
  });

  it('uses the first union branch and enum value', () => {
    expect(
      build(
        z.union([
          z.object({
            kind: z.literal('first'),
            value: z.enum(['a', 'b']),
            optional: z.string().optional()
          }),
          z.object({ kind: z.literal('second'), other: z.string() })
        ])
      )
    ).toEqual({ kind: 'first', value: 'a' });
  });

  it('merges required fields from intersections', () => {
    expect(
      build(
        z.intersection(
          z.object({ left: z.string().meta({ example: 'left' }), optional: z.string().optional() }),
          z.object({ right: z.number().meta({ example: 1 }) })
        )
      )
    ).toEqual({ left: 'left', right: 1 });
  });

  it('preserves the selected branch from each independent union in an intersection', () => {
    const schema = z.intersection(
      z.union([
        z.object({ appId: z.string().meta({ example: 'app' }) }),
        z.object({ skillId: z.string().meta({ example: 'skill' }) })
      ]),
      z.union([
        z.object({ prevId: z.string().meta({ example: 'before' }) }),
        z.object({ nextId: z.string().meta({ example: 'after' }) })
      ])
    );
    const example = build(schema);
    expect(example).toEqual({ appId: 'app', prevId: 'before' });
    expect(schema.safeParse(example).success).toBe(true);
  });

  it('keeps an empty body when every field is optional', () => {
    expect(build(z.object({ optional: z.string().default('omit') }))).toEqual({});
  });
});

describe('conditional required API examples', () => {
  it.each([
    ['collaborator', CollaboratorItemSchema, 'tmbId'],
    ['search', SearchDatasetTestBodySchema, 'text'],
    ['training', UpdateTrainingDataBodySchema, 'dataId'],
    ['collection update', UpdateDatasetCollectionBodySchema, 'id'],
    ['collection export', ExportCollectionBodyRawSchema, 'appId'],
    ['API key update', UpdateApiKeyBodySchema, 'name'],
    ['API key tag update', UpdateOpenApiTagBodySchema, 'name'],
    ['MCP proxy', McpAuthProxySchema, 'username'],
    ['chat proxy', ChatAuthProxySchema, 'tmbId'],
    ['pagination records', GetPaginationRecordsBodyRawSchema, 'appId'],
    ['records v2', GetRecordsV2BodyRawSchema, 'appId']
  ] as const)('produces a valid minimal example for %s', (_, schema, field) => {
    const example = build(schema);
    expect(example).toHaveProperty(field);
    expect(schema.safeParse(example).success).toBe(true);
  });

  it.each([
    ['/core/chat/history/clearHistories', 'delete', ClearChatHistoriesRawSchema, ['appId']],
    ['/core/chat/history/delHistory', 'delete', DelChatHistoryRawSchema, ['appId', 'chatId']],
    ['/core/chat/init', 'get', InitChatQueryRawSchema, ['appId', 'chatId']],
    ['/core/chat/record/getResData', 'get', GetResDataQueryRawSchema, ['appId', 'dataId']],
    ['/core/chat/resume', 'get', ResumeStreamParamsRawSchema, ['appId', 'chatId']],
    ['/core/ai/sandbox/upload', 'post', SandboxUploadQueryRawSchema, ['appId', 'chatId', 'path']]
  ] as const)(
    'preserves Query union fields and emits only the first branch example for %s',
    (path, method, schema, expectedFields) => {
      const parameters = openAPIDocument.paths![path]![method]!.parameters!;
      expect(parameters).toHaveLength(1);
      const parameter = parameters[0];
      if ('$ref' in parameter) throw new Error('Unexpected parameter reference');
      expect(parameter).toMatchObject({
        name: 'query',
        in: 'query',
        required: !schema.safeParse({}).success,
        style: 'form',
        explode: true
      });
      const parameterSchema = expectSchemaObject(parameter.schema);
      // 文档保留所有分支及字段说明，示例只选首个分支，不把其他身份拼进同一请求。
      expect(parameterSchema).toEqual(
        createSchema(schema, { io: 'input', opts: openApiDocumentOptions }).schema
      );
      const parameterBranches = (parameterSchema.anyOf ?? []).map(expectSchemaObject);
      if (path === '/core/ai/sandbox/upload') {
        expect(parameterBranches.map((branch) => branch.title)).toEqual([
          '应用会话',
          'Skill 调试会话'
        ]);
      } else if (path !== '/core/chat/init') {
        expect(parameterSchema).toHaveProperty('anyOf');
        expect(parameterBranches.find((branch) => branch.title === '外链会话')).toMatchObject({
          properties: { outLinkAuthData: { type: 'string' } }
        });
        expect(parameterSchema).not.toHaveProperty('anyOf.2.properties.outLinkAuthData.anyOf');
      }
      expect(Object.keys(parameter.examples!)).toEqual(['default']);
      const example = parameter.examples!.default;
      if ('$ref' in example) throw new Error('Unexpected example reference');
      expect(example['x-disabled']).toBe(schema.safeParse({}).success);
      expect(Object.keys(example.value).sort()).toEqual([...expectedFields].sort());
      expect(schema.safeParse(example.value).success).toBe(true);
    }
  );

  it('documents Body outLinkAuthData as an object without a transport format selector', () => {
    const schema = expectSchemaObject(
      createSchema(createOutLinkChatTargetInputSchema({ chatId: z.string() }), {
        io: 'input',
        opts: openApiDocumentOptions
      }).schema
    );
    expect(
      (schema.anyOf ?? []).map(expectSchemaObject).find((branch) => branch.title === '外链会话')
    ).toMatchObject({
      properties: {
        outLinkAuthData: {
          type: 'object',
          required: ['shareId', 'outLinkUid'],
          properties: { shareId: { type: 'string' }, outLinkUid: { type: 'string' } }
        }
      }
    });
    expect(schema).not.toHaveProperty('anyOf.2.properties.outLinkAuthData.anyOf');
  });

  it.each([
    ['/core/app/tool/getPreviewNode', 'get', ['appId', 'versionId']],
    ['/proApi/support/user/team/collaborator/delete', 'delete', ['tmbId']],
    ['/core/dataset/collection/delete', 'post', []],
    ['/core/ai/sandbox/verifyTicket', 'get', ['ticket', 'x-proxy-token']]
  ] as const)('enables only the first parameter alternative for %s', (path, method, expected) => {
    const operation = openAPIDocument.paths![path]![method]!;
    const parameters = operation.parameters!.map((parameter) => {
      if ('$ref' in parameter) throw new Error('Unexpected ref');
      return parameter;
    });
    const enabled = parameters.filter((parameter) => {
      const example = parameter.examples!.default;
      if ('$ref' in example) throw new Error('Unexpected ref');
      return example['x-disabled'] === false;
    });
    expect(enabled.map((parameter) => parameter.name).sort()).toEqual([...expected].sort());
    // A choice remains optional individually; only its example is selected.
    if (expected.length > 0 && path !== '/core/app/tool/getPreviewNode') {
      expect(parameters.find((parameter) => parameter.name === expected[0])?.required).not.toBe(
        true
      );
    }
  });
});
