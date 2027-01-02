import { describe, expect, expectTypeOf, it } from 'vitest';
import { openAPIDocument } from '../../../openapi/provider/devapi';
import { apiDocOpenAPIDocument } from '../../../openapi/provider/systemopenapi';
import { openAPITagGroups } from '../../../openapi/path';
import { DevApiTagsMap } from '../../../openapi/tag';
import {
  ChangeDatasetOwnerBodySchema,
  ChangeDatasetOwnerResponseSchema,
  CreateDatasetBodySchema,
  GetDatasetCollaboratorListQuerySchema,
  GetDatasetCollaboratorListResponseSchema,
  GetDatasetListBodySchema,
  GetDatasetPathsQuerySchema,
  UpdateDatasetCollaboratorBodySchema,
  UpdateDatasetCollaboratorResponseSchema,
  PostDatasetSyncBodySchema,
  SearchDatasetTestBodySchema,
  SearchDatasetTestResponseSchema
} from '../../../openapi/core/dataset/api';
import {
  CreateApiCollectionV2BodySchema,
  CreateCollectionBodySchema,
  CreateCollectionByFileIdBodySchema
} from '../../../openapi/core/dataset/collection/createApi';
import {
  GetApiDatasetCatalogResponseSchema,
  GetApiDatasetFileListResponseSchema
} from '../../../openapi/core/dataset/apiDataset/api';
import { GetPreviewChunksBodySchema } from '../../../openapi/core/dataset/file/api';
import {
  SearchDatasetBodySchema,
  SearchDatasetRequestBodySchema,
  type SearchDatasetBody
} from '../../../openapi/core/dataset/search/api';
import {
  BatchCollectionTagModeEnum,
  BatchSetCollectionTagsBodySchema,
  BatchUpsertTagsBodySchema,
  CreateDatasetCollectionTagBodySchema
} from '../../../openapi/core/dataset/collection/tagApi';
import { DatasetSearchResultSchema } from '../../../core/dataset/search/type';
import { SQL_FULL_TEXT_MAX_BYTES } from '../../../core/dataset/fullText/constants';
import {
  ChangeCollectionOwnerBodySchema,
  ChangeCollectionOwnerResponseSchema,
  DatasetCollectionsListItemSchema,
  DeleteCollectionBodySchema,
  GetCollectionCollaboratorListQuerySchema,
  GetCollectionCollaboratorListResponseSchema,
  GetCollectionTrainingDetailResponseSchema,
  ListCollectionV2BodySchema,
  ResumeCollectionInheritPermissionBodySchema,
  SyncCollectionResponseSchema,
  TrainingCountsSchema,
  UpdateCollectionCollaboratorBodySchema,
  UpdateCollectionCollaboratorResponseSchema
} from '../../../openapi/core/dataset/collection/api';
import {
  CreateDatasetDataIndexBodySchema,
  GetDatasetDataListResponseSchema,
  InsertDataBodySchema,
  PushDataBodySchema,
  UpdateDatasetDataIndexBodySchema
} from '../../../openapi/core/dataset/data/api';
import {
  GetDatasetTrainingErrorResponseSchema,
  GetTrainingDataDetailResponseSchema,
  GetTrainingErrorResponseSchema
} from '../../../openapi/core/dataset/training/api';
import {
  CollectionTrainingStatusSchema,
  CreateDatasetDataPropsSchema,
  DatasetCollectionItemSchema,
  DatasetDataIndexItemReadSchema,
  DatasetDataIndexItemSchema,
  DatasetDataItemSchema,
  DatasetItemSchema,
  DatasetListItemSchema,
  DatasetSchema,
  DatasetTagSchema,
  UpdateDatasetDataPropsSchema
} from '../../../core/dataset/type';
import { APIFileItemReadSchema, APIFileItemSchema } from '../../../core/dataset/apiDataset/type';
import {
  CollectionTrainingStatusEnum,
  DatasetCollectionTagTypeEnum
} from '../../../core/dataset/constants';
import { DatasetDataIndexTypeEnum } from '../../../core/dataset/data/constants';
import { UNKNOWN_ENUM_VALUE } from '../../../common/zod/enum';

const objectId = '68ad85a7463006c963799a05';

it('documents legacy scheduling fields in the collection training error response', () => {
  const response =
    openAPIDocument.paths?.['/core/dataset/training/getTrainingError']?.post?.responses?.[200];

  expect(response).toMatchObject({
    content: {
      'application/json': {
        schema: {
          properties: {
            list: {
              items: {
                required: expect.arrayContaining(['expireAt', 'lockTime', 'weight', 'retryCount']),
                properties: {
                  expireAt: { type: 'string', deprecated: true },
                  lockTime: {
                    type: 'string',
                    deprecated: true,
                    description: expect.stringContaining('2050-01-01T00:00:00.000Z')
                  },
                  weight: { type: 'number', deprecated: true },
                  retryCount: { type: 'number', deprecated: true }
                }
              }
            }
          }
        }
      }
    }
  });
});

it('preserves the chunk status contract in System OpenAPI', () => {
  const paths = apiDocOpenAPIDocument.paths;
  const knownStatuses = [
    'indexing',
    'indexed',
    'error',
    'rebuildIndexPending',
    'rebuildIndexRunning',
    'rebuildIndexFailed',
    'rebuildSynonymPending',
    'rebuildSynonymRunning',
    'rebuildSynonymFailed'
  ];
  expect(paths?.['/core/dataset/data/v2/list']?.post?.responses?.[200]).toMatchObject({
    content: {
      'application/json': {
        schema: {
          properties: {
            list: {
              items: {
                properties: {
                  indexStatus: { enum: [...knownStatuses, UNKNOWN_ENUM_VALUE] }
                }
              }
            }
          }
        }
      }
    }
  });
  expect(paths?.['/core/dataset/data/detail']?.get?.responses?.[200]).toMatchObject({
    content: {
      'application/json': {
        schema: {
          properties: {
            indexStatus: { enum: [...knownStatuses, UNKNOWN_ENUM_VALUE] }
          }
        }
      }
    }
  });
});

it.each([
  ['DevAPI', openAPIDocument],
  ['System OpenAPI', apiDocOpenAPIDocument]
] as const)('exposes dataset updates through PUT in %s', (_, document) => {
  const operation = document.paths?.['/core/dataset/update']?.put;
  expect(operation?.requestBody).toMatchObject({
    content: {
      'application/json': {
        schema: {
          required: ['id'],
          properties: {
            name: { type: 'string' },
            autoSync: { type: 'boolean' }
          }
        }
      }
    }
  });
  expect(operation?.responses?.[200]).toBeDefined();
  expect(document.paths?.['/core/dataset/update']?.post).toBeUndefined();
});

describe('structured dataset search OpenAPI', () => {
  it('rejects both budgets in the canonical input contract', () => {
    expectTypeOf<{ topk: number; maxTokens: number }>().not.toMatchTypeOf<
      NonNullable<SearchDatasetBody['result']>
    >();
    expect(
      SearchDatasetBodySchema.safeParse({
        scope: { datasetIds: [objectId] },
        query: { text: 'question' },
        result: { topk: 20, maxTokens: 5000 }
      }).success
    ).toBe(false);
    expect(
      SearchDatasetBodySchema.safeParse({
        scope: { datasetIds: [objectId] },
        query: { text: 'question\0invalid' }
      }).success
    ).toBe(false);
    expect(
      SearchDatasetBodySchema.safeParse({
        scope: { datasetIds: [objectId] },
        query: { text: 'question\0invalid', imageKeys: ['temp/teamId/search-image.png'] }
      }).success
    ).toBe(false);
  });

  it.each([undefined, {}, { similarity: 0.3 }])(
    'defaults missing result budgets to topk=20 without a token budget: %j',
    (result) => {
      const parsed = SearchDatasetBodySchema.parse({
        scope: { datasetIds: [objectId] },
        query: { text: 'question' },
        result
      });
      expect(parsed.result).toEqual({ topk: 20, similarity: result?.similarity ?? 0 });
    }
  );

  it.each([10, 100, undefined])(
    'accepts an optional rerank candidate count: %s',
    (candidateNum) => {
      const result = SearchDatasetBodySchema.parse({
        scope: { datasetIds: [objectId] },
        query: { text: 'question' },
        rerank: { enabled: true, candidateNum }
      });
      expect(result.rerank).toMatchObject({ enabled: true, weight: 0.5, candidateNum });
    }
  );

  it.each([9, 101, 10.5, '20', null])(
    'rejects an invalid structured candidate count: %s',
    (candidateNum) => {
      expect(
        SearchDatasetBodySchema.safeParse({
          scope: { datasetIds: [objectId] },
          query: { text: 'question' },
          rerank: { enabled: true, candidateNum }
        }).success
      ).toBe(false);
    }
  );

  it.each([
    { enabled: false, modelId: 'rerank-model' },
    { enabled: false, weight: 0.5 },
    { enabled: false, candidateNum: 20 }
  ])('rejects rerank parameters when rerank.enabled is false: %j', (rerank) => {
    expect(
      SearchDatasetBodySchema.safeParse({
        scope: { datasetIds: [objectId] },
        query: { text: 'question' },
        rerank
      }).success
    ).toBe(false);
  });

  it('strips unknown extension fields on both rerank union branches without rejecting', () => {
    const disabledParsed = SearchDatasetBodySchema.parse({
      scope: { datasetIds: [objectId] },
      query: { text: 'question' },
      rerank: { enabled: false, extraField: 'x' }
    });
    expect(disabledParsed.rerank).toEqual({ enabled: false });
    expect(disabledParsed.rerank).not.toHaveProperty('extraField');

    const enabledParsed = SearchDatasetBodySchema.parse({
      scope: { datasetIds: [objectId] },
      query: { text: 'question' },
      rerank: { enabled: true, extraField: 'x' }
    });
    expect(enabledParsed.rerank).toEqual({ enabled: true, weight: 0.5 });
    expect(enabledParsed.rerank).not.toHaveProperty('extraField');
  });

  it('strips unknown extension fields on both query union branches while still rejecting invalid known fields', () => {
    const imageKeys = ['temp/teamId/search-image.png'];
    for (const [query, expectedQuery] of [
      [
        { text: 'question', newField: true },
        { text: 'question', imageKeys: [] }
      ],
      [
        { imageKeys, newField: true },
        { text: '', imageKeys }
      ],
      [
        { text: 'question', imageKeys, newField: true },
        { text: 'question', imageKeys }
      ]
    ] as const) {
      const parsed = SearchDatasetRequestBodySchema.parse({
        scope: { datasetIds: [objectId] },
        query
      });
      expect(parsed.query).toEqual(expectedQuery);
      expect(parsed.query).not.toHaveProperty('newField');
    }

    for (const invalidQuery of [
      { text: 'question\0invalid', newField: true },
      { text: 'question\0invalid', imageKeys, newField: true },
      { text: 'q'.repeat(10001), imageKeys, newField: true },
      { imageKeys: [''], newField: true },
      { newField: true }
    ]) {
      expect(
        SearchDatasetRequestBodySchema.safeParse({
          scope: { datasetIds: [objectId] },
          query: invalidQuery
        }).success
      ).toBe(false);
    }
  });

  it('rejects unknown search/tag write enums, preserves defaults, and degrades searchMode on read', () => {
    // Search body defaults, strips unknown forward-compat fields on touched objects, and strictly rejects invalid enums
    const defaultedSearch = SearchDatasetBodySchema.parse({
      scope: {
        datasetIds: [objectId],
        filter: {
          tags: {
            and: [{ tag: 'department', op: '$eq', value: 'support', futureMeta: 'ignored' }]
          }
        }
      },
      query: { text: 'question' },
      retrieval: { futureOption: true },
      futureTopLevel: 'ignored'
    });
    expect(defaultedSearch.retrieval).toEqual({ mode: 'embedding', embeddingWeight: 0.5 });
    expect(defaultedSearch.usageScene).toBe('search');
    expect(defaultedSearch).not.toHaveProperty('futureTopLevel');
    expect(defaultedSearch.scope.filter?.tags?.and?.[0]).toEqual({
      tag: 'department',
      op: '$eq',
      value: 'support'
    });

    const invalidMode = SearchDatasetBodySchema.safeParse({
      scope: { datasetIds: [objectId] },
      query: { text: 'question' },
      retrieval: { mode: 'futureRecall' }
    });
    expect(invalidMode.success).toBe(false);
    if (!invalidMode.success) {
      expect(invalidMode.error.issues[0]?.path).toEqual(['retrieval', 'mode']);
    }

    const invalidScene = SearchDatasetBodySchema.safeParse({
      scope: { datasetIds: [objectId] },
      query: { text: 'question' },
      usageScene: 'futureScene'
    });
    expect(invalidScene.success).toBe(false);
    if (!invalidScene.success) {
      expect(invalidScene.error.issues[0]?.path).toEqual(['usageScene']);
    }

    const invalidOp = SearchDatasetBodySchema.safeParse({
      scope: {
        datasetIds: [objectId],
        filter: { tags: { and: [{ tag: 'department', op: '$futureOp', value: 'support' }] } }
      },
      query: { text: 'question' }
    });
    expect(invalidOp.success).toBe(false);
    if (!invalidOp.success) {
      expect(invalidOp.error.issues[0]?.path).toEqual(['scope', 'filter', 'tags', 'and', 0, 'op']);
    }

    // Tag write APIs reject unknown tagType and batch mode while keeping omitted defaults
    const invalidCreateTag = CreateDatasetCollectionTagBodySchema.safeParse({
      datasetId: objectId,
      tag: 'priority',
      tagType: 'boolean'
    });
    expect(invalidCreateTag.success).toBe(false);
    if (!invalidCreateTag.success) {
      expect(invalidCreateTag.error.issues[0]?.path).toEqual(['tagType']);
    }
    expect(
      CreateDatasetCollectionTagBodySchema.parse({ datasetId: objectId, tag: 'priority' }).tagType
    ).toBeUndefined();

    const invalidBatchUpsert = BatchUpsertTagsBodySchema.safeParse({
      datasetId: objectId,
      tags: [{ tag: 'priority', tagType: 'boolean' }]
    });
    expect(invalidBatchUpsert.success).toBe(false);
    if (!invalidBatchUpsert.success) {
      expect(invalidBatchUpsert.error.issues[0]?.path).toEqual(['tags', 0, 'tagType']);
    }

    const invalidBatchMode = BatchSetCollectionTagsBodySchema.safeParse({
      datasetId: objectId,
      collectionIds: [objectId],
      mode: 'replace',
      tags: []
    });
    expect(invalidBatchMode.success).toBe(false);
    if (!invalidBatchMode.success) {
      expect(invalidBatchMode.error.issues[0]?.path).toEqual(['mode']);
    }
    expect(
      BatchSetCollectionTagsBodySchema.parse({
        datasetId: objectId,
        collectionIds: [objectId],
        tags: []
      }).mode
    ).toBe(BatchCollectionTagModeEnum.add);

    // Search result degrades unknown searchMode to unknown
    expect(
      DatasetSearchResultSchema.parse({
        list: [],
        meta: {
          durationMs: 12,
          searchMode: 'futureSearchMode',
          similarity: 0,
          usingSimilarityFilter: true,
          usingReRank: false
        }
      }).meta.searchMode
    ).toBe(UNKNOWN_ENUM_VALUE);
  });

  it.each([
    ['DevAPI', openAPIDocument],
    ['System OpenAPI', apiDocOpenAPIDocument]
  ] as const)('documents grouped input and a valid request example in %s', (_, document) => {
    const operation = document.paths!['/core/dataset/search']!.post!;
    const body = operation.requestBody!;
    if ('$ref' in body) throw new Error('Unexpected body reference');
    const media = body.content['application/json'];
    expect(media.schema).toMatchObject({
      required: expect.arrayContaining(['scope', 'query']),
      properties: {
        usageScene: { enum: ['search', 'searchTest'], default: 'search' },
        scope: {
          required: ['datasetIds'],
          properties: { datasetIds: { minItems: 1, maxItems: 100 } }
        },
        query: {
          anyOf: [
            {
              required: ['text'],
              properties: {
                text: { minLength: 1, maxLength: 10000 },
                imageKeys: { maxItems: 10, default: [] }
              }
            },
            {
              required: ['imageKeys'],
              properties: { imageKeys: { minItems: 1 }, text: { default: '', maxLength: 10000 } }
            }
          ]
        },
        retrieval: { properties: { mode: { default: 'embedding' } } },
        rerank: {
          oneOf: expect.arrayContaining([
            expect.objectContaining({
              properties: expect.objectContaining({
                candidateNum: expect.objectContaining({
                  type: 'integer',
                  minimum: 10,
                  maximum: 100
                })
              })
            })
          ])
        },
        queryExtension: { default: { enabled: false } },
        result: {
          anyOf: [
            {
              required: ['maxTokens'],
              properties: { maxTokens: { minimum: 1, maximum: Number.MAX_SAFE_INTEGER } }
            },
            {
              properties: { topk: { minimum: 1, maximum: 100, default: 20 } }
            }
          ]
        }
      }
    });
    expect(SearchDatasetBodySchema.safeParse(media.example).success).toBe(true);
    expect(media.schema).not.toHaveProperty(['properties', 'rerank', 'default']);
    expect(media.schema).not.toHaveProperty([
      'properties',
      'result',
      'anyOf',
      0,
      'properties',
      'topk'
    ]);
    expect(media.schema).not.toHaveProperty([
      'properties',
      'result',
      'anyOf',
      1,
      'properties',
      'maxTokens'
    ]);
    for (const field of ['topk', 'maxTokens', 'similarity', 'searchMode']) {
      expect(operation.responses![200]).not.toHaveProperty([
        'content',
        'application/json',
        'schema',
        'properties',
        'meta',
        'properties',
        field
      ]);
    }
    expect(operation.responses![200]).toMatchObject({
      content: {
        'application/json': {
          schema: { properties: { list: { type: 'array' }, meta: { type: 'object' } } }
        }
      }
    });
  });
});

const expectedPaths = {
  '/proApi/core/dataset/changeOwner': 'post',
  '/proApi/core/dataset/collaborator/list': 'get',
  '/proApi/core/dataset/collaborator/update': 'post',
  '/proApi/core/dataset/datasetSync': 'post',
  '/proApi/core/dataset/collection/changeOwner': 'post',
  '/proApi/core/dataset/collection/collaborator/list': 'get',
  '/proApi/core/dataset/collection/collaborator/update': 'post',
  '/core/dataset/collection/resumeInheritPermission': 'put'
} as const;

describe('SearchDatasetTestBodySchema', () => {
  const imageKeys = ['temp/teamId/search-image.png'];

  it.each([
    [{ text: ' question ' }, { text: ' question ', queryImageUrls: [] }],
    [{ queryImageUrls: imageKeys }, { text: '', queryImageUrls: imageKeys }],
    [
      { text: 'question', queryImageUrls: imageKeys },
      { text: 'question', queryImageUrls: imageKeys }
    ],
    [
      { text: '  ', queryImageUrls: imageKeys },
      { text: '  ', queryImageUrls: imageKeys }
    ],
    [
      { queryImageUrls: Array(10).fill(imageKeys[0]) },
      { text: '', queryImageUrls: Array(10).fill(imageKeys[0]) }
    ]
  ])('accepts text, images or both without dropping either input: %j', (input, expected) => {
    expect(SearchDatasetTestBodySchema.parse({ datasetId: objectId, ...input })).toEqual({
      datasetId: objectId,
      ...expected
    });
  });

  it.each([
    [10, 10],
    [11, 11],
    [100, 100],
    ['20', 20],
    [undefined, undefined]
  ])('accepts a valid or omitted rerankCandidateNum: %s', (input, expected) => {
    expect(
      SearchDatasetTestBodySchema.parse({
        datasetId: objectId,
        text: 'question',
        queryImageUrls: [],
        rerankCandidateNum: input
      }).rerankCandidateNum
    ).toBe(expected);
  });

  it.each([0, 9, 101, 10.5, '20.5', '', null, Number.NaN, Infinity, 'invalid'])(
    'defaults an invalid rerankCandidateNum without rejecting either rerank mode: %s',
    (rerankCandidateNum) => {
      for (const usingReRank of [false, true]) {
        expect(
          SearchDatasetTestBodySchema.parse({
            datasetId: objectId,
            text: 'question',
            queryImageUrls: [],
            usingReRank,
            rerankCandidateNum
          })
        ).toMatchObject({ usingReRank, rerankCandidateNum: 100 });
      }
    }
  );

  it.each([
    {},
    { text: ' \n ', queryImageUrls: [] },
    { text: 'a\0b' },
    { text: '\0' },
    { text: 'a\0b', queryImageUrls: imageKeys },
    { text: 'a'.repeat(SQL_FULL_TEXT_MAX_BYTES + 1) },
    { text: '中'.repeat(Math.ceil(SQL_FULL_TEXT_MAX_BYTES / 3)) },
    { text: '中'.repeat(Math.ceil(SQL_FULL_TEXT_MAX_BYTES / 3)), queryImageUrls: imageKeys },
    { queryImageUrls: [] },
    { text: 'question', queryImageUrls: [''] },
    { text: 'question', queryImageUrls: Array(11).fill(imageKeys[0]) },
    { text: null, queryImageUrls: imageKeys },
    { queryImageUrls: imageKeys[0] }
  ])('rejects empty input, null chars, oversized text or malformed image lists: %j', (input) => {
    expect(SearchDatasetTestBodySchema.safeParse({ datasetId: objectId, ...input }).success).toBe(
      false
    );
  });

  it('keeps legacy long searchTest queries within 1 MiB UTF-8 valid', () => {
    const legacyLongText = 'a'.repeat(SQL_FULL_TEXT_MAX_BYTES);
    expect(
      SearchDatasetTestBodySchema.safeParse({ datasetId: objectId, text: legacyLongText }).success
    ).toBe(true);
  });

  it('documents the legacy searchTest contract in DevAPI', () => {
    const document = openAPIDocument;
    const operation = document.paths!['/core/dataset/searchTest']!.post!;
    const body = operation.requestBody!;
    if ('$ref' in body) throw new Error('Unexpected body reference');
    const media = body.content['application/json'];
    const schema = media.schema!;
    if ('$ref' in schema) throw new Error('Unexpected body schema reference');
    const branches = (schema.anyOf ?? []).filter(
      (branch): branch is Exclude<typeof branch, { $ref: string }> => !('$ref' in branch)
    );
    expect(branches.map((branch) => branch.title)).toEqual(['文本检索', '图片检索']);
    const [text, images] = branches;
    expect(Object.keys(text.properties!)[0]).toBe('text');
    expect(text.required).toEqual(expect.arrayContaining(['text', 'datasetId']));
    expect(text.required).not.toContain('queryImageUrls');
    expect(text.properties!.queryImageUrls).toMatchObject({ default: [], maxItems: 10 });
    expect(Object.keys(images.properties!)[0]).toBe('queryImageUrls');
    expect(images.required).toEqual(expect.arrayContaining(['queryImageUrls', 'datasetId']));
    expect(images.required).not.toContain('text');
    expect(images.properties!.queryImageUrls).toMatchObject({ minItems: 1, maxItems: 10 });
    expect(images.properties!.text).toMatchObject({ default: '' });
    for (const branch of [text, images]) {
      expect(branch.properties!.rerankCandidateNum).toMatchObject({
        type: 'integer',
        minimum: 10,
        maximum: 100,
        default: 100
      });
      expect(branch.required).not.toContain('rerankCandidateNum');
    }
    expect(media.example).toEqual({ text: 'FastGPT 是什么', datasetId: objectId });
    expect(media.examples).toBeUndefined();
    expect(SearchDatasetTestBodySchema.safeParse(media.example).success).toBe(true);
    expect(operation.responses![200]).toMatchObject({
      content: {
        'application/json': {
          schema: {
            properties: {
              list: { type: 'array' },
              duration: { type: 'string' },
              limit: { type: 'number' }
            }
          }
        }
      }
    });
  });

  it('excludes legacy searchTest from System OpenAPI', () => {
    expect(apiDocOpenAPIDocument.paths).not.toHaveProperty('/core/dataset/searchTest');
  });
});

describe('Dataset OpenAPI contracts', () => {
  it('keeps dataset search separate from management and hides unused index navigation', () => {
    expect(apiDocOpenAPIDocument.paths?.['/core/dataset/search']?.post).toMatchObject({
      summary: '知识库搜索',
      tags: ['知识库搜索']
    });
    const group = apiDocOpenAPIDocument['x-tagGroups'].find(
      (group: { name: string }) => group.name === '知识库'
    );
    expect(group.tags).toEqual(['知识库管理', '集合管理', '集合创建', '数据管理', '知识库搜索']);
    for (const action of ['create', 'update', 'delete']) {
      expect(apiDocOpenAPIDocument.paths).not.toHaveProperty(`/core/dataset/data/index/${action}`);
    }
  });

  it('keeps ancestor paths in storage types only and documents folder access modes', () => {
    expect(DatasetSchema.shape.ancestorIds).toBeDefined();
    expect(DatasetItemSchema.shape).not.toHaveProperty('ancestorIds');
    expect(DatasetListItemSchema.shape).not.toHaveProperty('ancestorIds');
    expect(DatasetListItemSchema.shape.folderAccessMode).toBeDefined();
    expect(
      openAPIDocument.paths?.['/core/dataset/folder/create']?.post?.responses?.[200]?.content
    ).toBeUndefined();
  });

  it.each([undefined, {}])('accepts a legacy empty delete collection body: %j', (body) => {
    expect(DeleteCollectionBodySchema.safeParse(body).success).toBe(true);
  });

  it.each([
    ['DevAPI', openAPIDocument],
    ['System OpenAPI', apiDocOpenAPIDocument]
  ] as const)('documents delete collection branches and legacy query.id in %s', (_, document) => {
    const operation = document.paths?.['/core/dataset/collection/delete']?.post;
    expect(operation?.['x-required-parameter-alternatives']).toEqual([
      [{ in: 'body', name: 'id' }],
      [{ in: 'body', name: 'collectionIds' }],
      [
        { in: 'body', name: 'datasetId' },
        { in: 'body', name: 'apiFileIds' }
      ],
      [{ in: 'query', name: 'id' }]
    ]);

    const body = operation?.requestBody;
    if (!body || '$ref' in body) throw new Error('Unexpected body reference');
    expect(body.required).toBe(false);
    const media = body.content['application/json'];
    const schema = media.schema;
    if (!schema || '$ref' in schema) throw new Error('Unexpected body schema reference');

    const branches = schema.anyOf?.map((branch) => {
      if ('$ref' in branch) throw new Error('Unexpected body branch reference');
      return branch;
    });
    expect(branches?.map((branch) => branch.title)).toEqual([
      '按集合 ID 删除',
      '按集合 ID 列表删除',
      '按 API 文件 ID 删除',
      '旧版 query.id 兼容'
    ]);
    expect(branches?.map((branch) => branch.required)).toEqual([
      ['id'],
      ['collectionIds'],
      ['datasetId', 'apiFileIds'],
      undefined
    ]);
    expect(branches?.[3]).toMatchObject({ properties: {}, additionalProperties: false });
    expect(media.example).toEqual({ id: objectId });

    const queryId = (operation?.parameters ?? []).find(
      (parameter) => !('$ref' in parameter) && parameter.in === 'query' && parameter.name === 'id'
    );
    if (!queryId || '$ref' in queryId) throw new Error('Unexpected query id parameter');
    expect(queryId.schema).toMatchObject({ deprecated: true });
  });

  it.each([undefined, null])('defaults a missing or null dataset avatar (%s)', (avatar) => {
    expect(DatasetItemSchema.shape.avatar.parse(avatar)).toBe('/icon/logo.svg');
    expect(DatasetListItemSchema.shape.avatar.parse(avatar)).toBe('/icon/logo.svg');
  });

  it('omits creation time from detail while retaining the list field', () => {
    expect(DatasetItemSchema.shape).not.toHaveProperty('createTime');
    expect(DatasetListItemSchema.shape).toHaveProperty('createTime');
    const response = openAPIDocument.paths?.['/core/dataset/detail']?.get?.responses?.[200];
    expect(response).toEqual(
      expect.objectContaining({
        content: expect.objectContaining({
          'application/json': expect.objectContaining({
            schema: expect.objectContaining({ properties: expect.any(Object) })
          })
        })
      })
    );
    if (response && 'content' in response) {
      const schema = response.content?.['application/json']?.schema;
      expect(schema).not.toHaveProperty('properties.createTime');
    }
  });

  it.each(Object.entries(expectedPaths))('registers %s as %s', (path, method) => {
    expect(openAPIDocument.paths?.[path]?.[method]).toBeDefined();
  });

  it('deprecates the legacy dataset list API and keeps V2 available', () => {
    expect(openAPIDocument.paths?.['/core/dataset/list']?.post).toMatchObject({
      deprecated: true,
      description: expect.stringContaining('/core/dataset/listV2')
    });
    expect(openAPIDocument.paths?.['/core/dataset/listV2']?.post).toBeDefined();
    expect(openAPIDocument.paths?.['/core/dataset/listV2']?.post?.deprecated).not.toBe(true);
  });

  it('groups Dataset permission APIs with dataset permission and shared permission tags', () => {
    expect(openAPIDocument.paths?.['/proApi/core/dataset/changeOwner']?.post?.tags).toEqual([
      DevApiTagsMap.permissionResource,
      DevApiTagsMap.datasetPermission
    ]);
    expect(openAPIDocument.paths?.['/proApi/core/dataset/collaborator/list']?.get?.tags).toEqual([
      DevApiTagsMap.permissionCollaborator,
      DevApiTagsMap.datasetPermission
    ]);
    expect(openAPIDocument.paths?.['/proApi/core/dataset/collaborator/update']?.post?.tags).toEqual(
      [DevApiTagsMap.permissionCollaborator, DevApiTagsMap.datasetPermission]
    );
    expect(openAPIDocument.paths?.['/proApi/core/dataset/datasetSync']?.post?.tags).toEqual([
      DevApiTagsMap.datasetCommon
    ]);

    expect(openAPITagGroups.find((group) => group.name === '核心-知识库')?.tags).toContain(
      DevApiTagsMap.datasetPermission
    );
  });

  it('documents and validates Dataset permission request and response contracts', () => {
    expect(ChangeDatasetOwnerBodySchema.parse({ datasetId: objectId, ownerId: objectId })).toEqual({
      datasetId: objectId,
      ownerId: objectId
    });
    expect(ChangeDatasetOwnerResponseSchema.parse(undefined)).toBeUndefined();

    expect(GetDatasetCollaboratorListQuerySchema.parse({ datasetId: objectId })).toEqual({
      datasetId: objectId
    });
    expect(GetDatasetCollaboratorListResponseSchema.parse({ clbs: [], parentClbs: [] })).toEqual({
      clbs: [],
      parentClbs: []
    });

    expect(() =>
      UpdateDatasetCollaboratorBodySchema.parse({ datasetId: objectId, collaborators: [] })
    ).toThrow();
    expect(
      UpdateDatasetCollaboratorBodySchema.parse({
        datasetId: objectId,
        collaborators: [{ tmbId: objectId, permission: 4 }]
      })
    ).toEqual({
      datasetId: objectId,
      collaborators: [{ tmbId: objectId, permission: 4 }]
    });
    expect(UpdateDatasetCollaboratorResponseSchema.parse(undefined)).toBeUndefined();

    expect(PostDatasetSyncBodySchema.parse({ datasetId: objectId })).toEqual({
      datasetId: objectId
    });
    expect(
      openAPIDocument.paths?.['/proApi/core/dataset/datasetSync']?.post?.responses?.[200]?.content
    ).toBeUndefined();
  });

  it('coerces collection chunk settings sent as numeric strings', () => {
    const params = CreateCollectionByFileIdBodySchema.parse({
      datasetId: objectId,
      fileId: 'dataset/example.pdf',
      chunkTriggerMinSize: '100',
      paragraphChunkDeep: '5',
      paragraphChunkMinSize: '100',
      chunkSize: '512',
      indexSize: '768'
    });

    expect(params).toMatchObject({
      chunkTriggerMinSize: 100,
      paragraphChunkDeep: 5,
      paragraphChunkMinSize: 100,
      chunkSize: 512,
      indexSize: 768
    });
  });

  it('allows list and detail responses to omit unavailable display models', () => {
    expect(DatasetListItemSchema.shape.vectorModel.safeParse(undefined).success).toBe(true);
    expect(DatasetItemSchema.shape.vectorModel.safeParse(undefined).success).toBe(true);
    expect(DatasetItemSchema.shape.agentModel.safeParse(undefined).success).toBe(true);
  });

  it('documents that Dataset collaborator updates require at least one collaborator', () => {
    const requestBody =
      openAPIDocument.paths?.['/proApi/core/dataset/collaborator/update']?.post?.requestBody;
    const requestSchema =
      requestBody && 'content' in requestBody
        ? requestBody.content?.['application/json']?.schema
        : undefined;

    expect(requestSchema).toEqual(
      expect.objectContaining({
        properties: expect.objectContaining({
          collaborators: expect.objectContaining({ minItems: 1 })
        })
      })
    );
  });

  it('groups collection permission APIs and validates their contracts', () => {
    expect(
      openAPIDocument.paths?.['/proApi/core/dataset/collection/changeOwner']?.post?.tags
    ).toEqual([DevApiTagsMap.permissionResource, DevApiTagsMap.datasetPermission]);
    expect(
      openAPIDocument.paths?.['/proApi/core/dataset/collection/collaborator/list']?.get?.tags
    ).toEqual([DevApiTagsMap.permissionCollaborator, DevApiTagsMap.datasetPermission]);
    expect(
      openAPIDocument.paths?.['/proApi/core/dataset/collection/collaborator/update']?.post?.tags
    ).toEqual([DevApiTagsMap.permissionCollaborator, DevApiTagsMap.datasetPermission]);
    expect(
      openAPIDocument.paths?.['/core/dataset/collection/resumeInheritPermission']?.put?.tags
    ).toEqual([DevApiTagsMap.datasetPermission]);

    expect(GetCollectionCollaboratorListQuerySchema.parse({ collectionId: objectId })).toEqual({
      collectionId: objectId
    });
    expect(GetCollectionCollaboratorListResponseSchema.parse({ clbs: [] })).toEqual({ clbs: [] });

    expect(() =>
      UpdateCollectionCollaboratorBodySchema.parse({ collectionId: objectId, collaborators: [] })
    ).toThrow();
    expect(
      UpdateCollectionCollaboratorBodySchema.parse({
        collectionId: objectId,
        collaborators: [{ tmbId: objectId, permission: 4 }]
      })
    ).toEqual({
      collectionId: objectId,
      collaborators: [{ tmbId: objectId, permission: 4 }]
    });
    expect(UpdateCollectionCollaboratorResponseSchema.parse(undefined)).toBeUndefined();

    expect(ResumeCollectionInheritPermissionBodySchema.parse({ collectionId: objectId })).toEqual({
      collectionId: objectId
    });

    expect(
      ChangeCollectionOwnerBodySchema.parse({ collectionId: objectId, ownerId: objectId })
    ).toEqual({ collectionId: objectId, ownerId: objectId });
    expect(ChangeCollectionOwnerResponseSchema.parse(undefined)).toBeUndefined();
  });

  it('enforces strict write enums while degrading unknown read enums safely', () => {
    const now = new Date('2026-01-01T00:00:00.000Z');
    const permission = {
      role: 4,
      isOwner: true,
      hasManagePer: true,
      hasWritePer: true,
      hasReadPer: true,
      hasManageRole: true,
      hasWriteRole: true,
      hasReadRole: true
    };

    // Strict write inputs reject unknown values
    expect(
      CreateDatasetBodySchema.safeParse({
        parentId: null,
        type: 'futureDatasetType',
        name: 'n',
        intro: ''
      }).success
    ).toBe(false);
    expect(GetDatasetListBodySchema.safeParse({ type: 'futureDatasetType' }).success).toBe(false);
    expect(GetDatasetPathsQuerySchema.safeParse({ type: 'futurePathType' }).success).toBe(false);
    expect(
      SearchDatasetTestBodySchema.safeParse({
        datasetId: objectId,
        text: 'hi',
        searchMode: 'futureSearchMode'
      }).success
    ).toBe(false);
    expect(
      ListCollectionV2BodySchema.safeParse({
        datasetId: objectId,
        sortBy: 'futureColumn',
        sortOrder: 'sideways'
      }).success
    ).toBe(false);
    expect(
      CreateCollectionBodySchema.safeParse({
        datasetId: objectId,
        name: 'n',
        type: 'file'
      }).success
    ).toBe(false);
    expect(
      GetPreviewChunksBodySchema.safeParse({
        datasetId: objectId,
        type: 'futureSource',
        sourceId: 's1',
        overlapRatio: 0.2
      }).success
    ).toBe(false);

    // Dataset & collection read schemas degrade unknown enum fields without crashing
    expect(
      DatasetListItemSchema.parse({
        _id: objectId,
        tmbId: objectId,
        createTime: now,
        updateTime: now,
        name: 'ds',
        intro: '',
        type: 'futureDatasetType',
        permission,
        inheritPermission: true
      }).type
    ).toBe(UNKNOWN_ENUM_VALUE);

    const parsedDetail = DatasetItemSchema.parse({
      _id: objectId,
      parentId: null,
      teamId: objectId,
      tmbId: objectId,
      updateTime: now,
      inheritPermission: true,
      name: 'ds',
      intro: '',
      type: 'futureDatasetType',
      status: 'futureStatus',
      permissionSyncStatus: 'futureSyncStatus',
      hasTrainingTask: false,
      chunkSettings: {
        trainingType: 'futureProcessMode',
        chunkSplitMode: 'futureSplitMode'
      },
      permission
    });
    expect(parsedDetail.type).toBe(UNKNOWN_ENUM_VALUE);
    expect(parsedDetail.status).toBe(UNKNOWN_ENUM_VALUE);
    expect(parsedDetail.permissionSyncStatus).toBe(UNKNOWN_ENUM_VALUE);
    expect(parsedDetail.chunkSettings?.trainingType).toBeUndefined();
    expect(parsedDetail.chunkSettings?.chunkSplitMode).toBeUndefined();

    // CollectionTrainingStatusSchema preserves undefined -> ready, degrades unknown -> unknown
    expect(CollectionTrainingStatusSchema.parse({}).slowestTrainingStatus).toBe(
      CollectionTrainingStatusEnum.ready
    );
    const parsedTrainingStatus = CollectionTrainingStatusSchema.parse({
      slowestTrainingMode: 'futureMode',
      slowestTrainingStatus: 'futureStatus',
      pausedStatus: 'futurePause'
    });
    expect(parsedTrainingStatus.slowestTrainingMode).toBe(UNKNOWN_ENUM_VALUE);
    expect(parsedTrainingStatus.slowestTrainingStatus).toBe(UNKNOWN_ENUM_VALUE);
    expect(parsedTrainingStatus.pausedStatus).toBeUndefined();

    // Collection list & detail degrade unknown types safely
    expect(
      DatasetCollectionsListItemSchema.parse({
        _id: objectId,
        parentId: null,
        tmbId: objectId,
        name: 'col',
        type: 'futureColType',
        createTime: now,
        updateTime: now,
        trainingType: 'futureTrainingType',
        permission,
        dataAmount: 1
      })
    ).toMatchObject({
      type: UNKNOWN_ENUM_VALUE,
      trainingType: undefined
    });
    expect(
      DatasetCollectionItemSchema.parse({
        _id: objectId,
        teamId: objectId,
        tmbId: objectId,
        datasetId: objectId,
        parentId: null,
        name: 'col',
        type: 'futureColType',
        createTime: now,
        updateTime: now,
        sourceName: 'col',
        permission,
        indexAmount: 0,
        dataset: {
          _id: objectId,
          parentId: null,
          teamId: objectId,
          tmbId: objectId,
          createTime: now,
          updateTime: now,
          inheritPermission: true,
          name: 'ds',
          intro: '',
          type: 'futureDatasetType'
        }
      })
    ).toMatchObject({
      type: UNKNOWN_ENUM_VALUE,
      dataset: { type: UNKNOWN_ENUM_VALUE }
    });

    // TrainingCountsSchema folds multiple unknown modes into `unknown` and rejects malformed values
    expect(TrainingCountsSchema.parse({ parse: 2, futureModeA: 1, futureModeB: 3 })).toMatchObject({
      parse: 2,
      index: 0,
      [UNKNOWN_ENUM_VALUE]: 4
    });
    expect(TrainingCountsSchema.safeParse({ futureMode: 'bad' }).success).toBe(false);
    expect(TrainingCountsSchema.safeParse(null).success).toBe(false);
    expect(
      GetCollectionTrainingDetailResponseSchema.parse({
        trainingType: 'futureProcessMode',
        advancedTraining: { customPdfParse: false, imageIndex: false, autoIndexes: false },
        queuedCounts: { futureMode: 2 },
        trainingCounts: {},
        errorCounts: { futureModeA: 1, futureModeB: 2 },
        trainedCount: 5
      })
    ).toMatchObject({
      trainingType: undefined,
      queuedCounts: { [UNKNOWN_ENUM_VALUE]: 2 },
      errorCounts: { [UNKNOWN_ENUM_VALUE]: 3 }
    });
    expect(SyncCollectionResponseSchema.parse('futureSyncResult')).toBe(UNKNOWN_ENUM_VALUE);

    // Search test response degrades unknown searchMode and score type
    expect(
      SearchDatasetTestResponseSchema.parse({
        list: [
          {
            id: objectId,
            datasetId: objectId,
            collectionId: objectId,
            q: 'hello',
            updateTime: now,
            sourceName: 'doc',
            chunkIndex: 0,
            indexStatus: 'futureChunkStatus',
            score: [{ type: 'futureScoreType', value: 0.9, index: 0 }]
          }
        ],
        duration: '0.1s',
        limit: 1000,
        searchMode: 'futureSearchMode',
        usingReRank: false,
        similarity: 0.5
      })
    ).toMatchObject({
      searchMode: UNKNOWN_ENUM_VALUE,
      list: [
        {
          indexStatus: UNKNOWN_ENUM_VALUE,
          score: [{ type: UNKNOWN_ENUM_VALUE, value: 0.9, index: 0 }]
        }
      ]
    });

    // Tag defaults nullish to string and degrades unknown non-nullish to unknown
    expect(DatasetTagSchema.parse({ _id: objectId, tag: 't1' }).tagType).toBe(
      DatasetCollectionTagTypeEnum.string
    );
    expect(DatasetTagSchema.parse({ _id: objectId, tag: 't1', tagType: null }).tagType).toBe(
      DatasetCollectionTagTypeEnum.string
    );
    expect(
      DatasetTagSchema.parse({ _id: objectId, tag: 't1', tagType: 'futureTagType' }).tagType
    ).toBe(UNKNOWN_ENUM_VALUE);

    // APIFileItem splits strict write from fallback read
    const baseApiFile = {
      id: 'f1',
      rawId: 'f1',
      name: 'Node',
      type: 'futureNodeType',
      createTime: now,
      updateTime: now
    };
    expect(APIFileItemSchema.safeParse(baseApiFile).success).toBe(false);
    expect(APIFileItemReadSchema.parse(baseApiFile).type).toBe(UNKNOWN_ENUM_VALUE);
    expect(APIFileItemReadSchema.safeParse({ ...baseApiFile, type: '' }).success).toBe(false);

    const optionalTimeNode = { id: 'f2', rawId: 'f2', name: 'Node', type: 'file' as const };
    for (const timeFields of [
      { createTime: 'created' },
      { updateTime: 'v2' },
      { updateTime: 'v2', createTime: 1735689600 }
    ]) {
      const node = { ...optionalTimeNode, ...timeFields };
      expect(GetApiDatasetFileListResponseSchema.parse([node])[0]).toMatchObject(node);
      expect(GetApiDatasetCatalogResponseSchema.parse([node])[0]).toMatchObject(node);
      const imported = CreateApiCollectionV2BodySchema.parse({
        datasetId: objectId,
        apiFiles: [node]
      });
      expect(imported.apiFiles?.[0]).toMatchObject(node);
    }
    for (const invalidTime of [{}, true]) {
      for (const key of ['updateTime', 'createTime'] as const) {
        const node = { ...optionalTimeNode, [key]: invalidTime };
        expect(APIFileItemSchema.safeParse(node).success).toBe(false);
        expect(APIFileItemReadSchema.safeParse(node).success).toBe(false);
        expect(GetApiDatasetFileListResponseSchema.safeParse([node]).success).toBe(false);
        expect(GetApiDatasetCatalogResponseSchema.safeParse([node]).success).toBe(false);
        expect(
          CreateApiCollectionV2BodySchema.safeParse({ datasetId: objectId, apiFiles: [node] })
            .success
        ).toBe(false);
      }
    }

    // Data index splits strict write from fallback read; DataItem preserves undefined vs unknown
    expect(
      DatasetDataIndexItemSchema.safeParse({
        type: 'futureIndexType',
        dataId: 'd1',
        text: 'abc'
      }).success
    ).toBe(false);
    expect(
      DatasetDataIndexItemSchema.parse({
        dataId: 'd1',
        text: 'abc'
      }).type
    ).toBe(DatasetDataIndexTypeEnum.custom);
    expect(
      UpdateDatasetDataPropsSchema.safeParse({
        dataId: objectId,
        q: 'hi',
        indexes: [{ type: 'futureIndexType', text: 'abc' }]
      }).success
    ).toBe(false);
    expect(
      CreateDatasetDataPropsSchema.safeParse({
        teamId: objectId,
        tmbId: objectId,
        datasetId: objectId,
        collectionId: objectId,
        q: 'hi',
        indexes: [{ type: 'futureIndexType', text: 'abc' }]
      }).success
    ).toBe(false);
    // All 4 real HTTP write body schemas reject unknown index types while defaulting omitted type to custom
    expect(
      CreateDatasetDataIndexBodySchema.safeParse({
        dataId: objectId,
        type: 'futureIndex',
        text: 'abc'
      }).success
    ).toBe(false);
    expect(
      CreateDatasetDataIndexBodySchema.parse({
        dataId: objectId,
        text: 'abc'
      }).type
    ).toBe(DatasetDataIndexTypeEnum.custom);
    expect(
      UpdateDatasetDataIndexBodySchema.safeParse({
        dataId: objectId,
        indexDataId: 'v1',
        type: 'futureIndex',
        text: 'abc'
      }).success
    ).toBe(false);
    expect(
      UpdateDatasetDataIndexBodySchema.parse({
        dataId: objectId,
        indexDataId: 'v1',
        text: 'abc'
      }).type
    ).toBe(DatasetDataIndexTypeEnum.custom);
    expect(
      InsertDataBodySchema.safeParse({
        collectionId: objectId,
        q: 'hi',
        indexes: [{ type: 'futureIndex', text: 'abc' }]
      }).success
    ).toBe(false);
    expect(
      InsertDataBodySchema.parse({
        collectionId: objectId,
        q: 'hi',
        indexes: [{ text: 'abc' }]
      }).indexes?.[0]?.type
    ).toBe(DatasetDataIndexTypeEnum.custom);
    expect(
      PushDataBodySchema.safeParse({
        collectionId: objectId,
        data: [{ q: 'hi', indexes: [{ type: 'futureIndex', text: 'abc' }] }]
      }).success
    ).toBe(false);
    expect(
      PushDataBodySchema.parse({
        collectionId: objectId,
        data: [{ q: 'hi', indexes: [{ text: 'abc' }] }]
      }).data[0]?.indexes?.[0]?.type
    ).toBe(DatasetDataIndexTypeEnum.custom);

    // Detail/read index contract defaults only nullish to custom and degrades explicit unknown to unknown
    expect(
      DatasetDataIndexItemReadSchema.parse({
        dataId: 'd1',
        text: 'legacy'
      }).type
    ).toBe(DatasetDataIndexTypeEnum.custom);
    expect(
      DatasetDataIndexItemReadSchema.parse({
        type: null,
        dataId: 'd1',
        text: 'legacy-null'
      }).type
    ).toBe(DatasetDataIndexTypeEnum.custom);
    expect(
      DatasetDataIndexItemReadSchema.parse({
        type: 'futureIndexType',
        dataId: 'd1',
        text: 'abc'
      }).type
    ).toBe(UNKNOWN_ENUM_VALUE);

    const parsedDataItem = DatasetDataItemSchema.parse({
      id: objectId,
      teamId: objectId,
      datasetId: objectId,
      collectionId: objectId,
      q: 'hi',
      updateTime: now,
      sourceName: 'src',
      chunkIndex: 0,
      indexes: [
        { dataId: 'v1', type: 'futureIndex', text: 'future' },
        { dataId: 'v2', text: 'legacy' }
      ],
      indexStatus: 'futureStatus',
      isOwner: true
    });
    expect(parsedDataItem.indexes.map((item) => item.type)).toEqual([
      UNKNOWN_ENUM_VALUE,
      DatasetDataIndexTypeEnum.custom
    ]);
    expect(parsedDataItem.indexStatus).toBe(UNKNOWN_ENUM_VALUE);

    // Data list & training error response schemas degrade unknown statuses/modes/collection types
    expect(
      GetDatasetDataListResponseSchema.parse({
        total: 2,
        list: [
          {
            _id: objectId,
            datasetId: objectId,
            collectionId: objectId,
            createTime: now,
            indexStatus: 'futureStatus'
          },
          {
            _id: objectId,
            datasetId: objectId,
            collectionId: objectId,
            createTime: now
          }
        ]
      }).list.map((item) => item.indexStatus)
    ).toEqual([UNKNOWN_ENUM_VALUE, undefined]);

    expect(
      GetTrainingDataDetailResponseSchema.parse({
        _id: objectId,
        datasetId: objectId,
        collectionId: objectId,
        mode: 'future_mode'
      })?.mode
    ).toBe(UNKNOWN_ENUM_VALUE);

    const parsedTrainingError = GetTrainingErrorResponseSchema.parse({
      total: 1,
      list: [
        {
          _id: objectId,
          teamId: objectId,
          tmbId: objectId,
          datasetId: objectId,
          collectionId: objectId,
          expireAt: now,
          lockTime: now,
          mode: 'future_mode',
          q: 'q',
          a: 'a',
          chunkIndex: 0,
          weight: 0,
          indexes: [{ type: 'futureIndex', text: 'idx' }],
          retryCount: 0
        }
      ]
    });
    expect(parsedTrainingError.list[0]?.mode).toBe(UNKNOWN_ENUM_VALUE);
    expect(parsedTrainingError.list[0]?.indexes[0]?.type).toBe(UNKNOWN_ENUM_VALUE);

    const parsedDatasetTrainingError = GetDatasetTrainingErrorResponseSchema.parse({
      total: 1,
      list: [
        {
          collection: {
            _id: objectId,
            collectionId: objectId,
            name: 'Future Col',
            type: 'futureColType'
          },
          items: [
            {
              _id: objectId,
              teamId: objectId,
              tmbId: objectId,
              datasetId: objectId,
              collectionId: objectId,
              expireAt: now,
              lockTime: now,
              mode: 'future_mode',
              q: 'q',
              a: 'a',
              chunkIndex: 0,
              weight: 0,
              indexes: [],
              retryCount: 0
            }
          ],
          errorCount: 1,
          hasMoreItems: false
        }
      ]
    });
    expect(parsedDatasetTrainingError.list[0]?.collection.type).toBe(UNKNOWN_ENUM_VALUE);
    expect(parsedDatasetTrainingError.list[0]?.items[0]?.mode).toBe(UNKNOWN_ENUM_VALUE);
  });
});
