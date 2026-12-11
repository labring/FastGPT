import { describe, expect, it } from 'vitest';
import {
  GetRecordsV2BodyRawSchema,
  GetRecordsV2ResponseSchema,
  GetResDataResponseSchema
} from '@fastgpt/global/openapi/core/chat/record/api';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { SearchScoreTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { NodeOutputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { ChatFileTypeEnum, ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import { createSchema, createDocument } from 'zod-openapi';
import Ajv2020 from 'ajv/dist/2020';
import { openApiDocumentOptions } from '@fastgpt/global/openapi/generation';

const itemId = '68ad85a7463006c963799a05';

describe('chat record pagination contracts', () => {
  it('normalizes historical null file keys while preserving the complete records page', () => {
    const files = [1, 2].map((index) => ({
      file: {
        type: ChatFileTypeEnum.image,
        name: `image${index}.png`,
        url: `https://example.com/image${index}.png`,
        key: null
      }
    }));
    const human = {
      dataId: 'round',
      obj: ChatRoleEnum.Human,
      value: [{ text: { content: 'question' } }, ...files]
    };
    const ai = {
      dataId: 'round',
      obj: ChatRoleEnum.AI,
      value: [{ text: { content: 'answer' } }]
    };
    const page = {
      list: [ai, ai, human, ai, human],
      total: 5,
      hasMorePrev: true,
      hasMoreNext: false,
      prevCursor: 'round',
      nextCursor: null
    };

    const response = GetRecordsV2ResponseSchema.parse(page);
    const normalizedHuman = {
      ...human,
      value: [human.value[0], ...files.map(({ file }) => ({ file: { ...file, key: undefined } }))]
    };
    expect(response).toEqual({ ...page, list: [ai, ai, normalizedHuman, ai, normalizedHuman] });
    expect(files[0].file.key).toBeNull();

    // 输出文档也必须接受实际序列化后的完整分页，不能只校验独立附件字段。
    const { schema, components } = createSchema(GetRecordsV2ResponseSchema, {
      io: 'output',
      opts: openApiDocumentOptions
    });
    const validate = new Ajv2020({ strict: false, validateFormats: false }).compile({
      ...schema,
      components
    });
    expect(validate(JSON.parse(JSON.stringify(response)))).toBe(true);
    expect(validate(page)).toBe(false);
  });

  it('accepts one of three anchors or the latest page, rejects conflicting anchors and caller-supplied roles', () => {
    const body = { appId: itemId, chatId: 'chat' };
    const keys = ['prevId', 'nextId', 'initialId'];
    expect(GetRecordsV2BodyRawSchema.safeParse(body).success).toBe(true);
    for (const key of keys) {
      expect(GetRecordsV2BodyRawSchema.parse({ ...body, [key]: 'round' })).toMatchObject({
        [key]: 'round'
      });
      expect(
        GetRecordsV2BodyRawSchema.safeParse({ ...body, [key]: 'round', role: ChatRoleEnum.AI })
          .success
      ).toBe(false);
      for (const other of keys.filter((value) => value !== key)) {
        expect(
          GetRecordsV2BodyRawSchema.safeParse({ ...body, [key]: 'round', [other]: 'round' }).success
        ).toBe(false);
      }
    }
  });

  it('preserves message metadata when validating responses', () => {
    const time = new Date('2026-11-13T00:00:00Z');
    const response = GetRecordsV2ResponseSchema.parse({
      list: [
        {
          _id: itemId,
          obj: ChatRoleEnum.Human,
          id: 'round',
          dataId: 'round',
          value: [{ text: { content: 'Hi' } }],
          time,
          hideInUI: false,
          customDisplayMetadata: 'preserved'
        }
      ],
      total: 2,
      hasMorePrev: false,
      hasMoreNext: true,
      prevCursor: null,
      nextCursor: 'round'
    });
    expect(response.list[0]).toMatchObject({
      _id: itemId,
      time,
      customDisplayMetadata: 'preserved',
      hideInUI: false
    });
    expect(response.prevCursor).toBeNull();
    expect(response.nextCursor).toBe('round');
  });

  it.each([ChatRoleEnum.Human, ChatRoleEnum.System, ChatRoleEnum.AI])(
    'preserves metadata and response tags for the %s role while coercing time',
    (obj) => {
      const record = {
        dataId: 'round',
        obj,
        value: [{ text: { content: 'message' } }],
        time: '2026-11-13T00:00:00Z',
        useAgentSandbox: true,
        customDisplayMetadata: { label: 'preserved' }
      };
      const response = GetRecordsV2ResponseSchema.parse({
        list: [record],
        total: 1,
        hasMorePrev: false,
        hasMoreNext: false,
        prevCursor: null,
        nextCursor: null
      });

      expect(response.list).toEqual([{ ...record, time: new Date(record.time) }]);
    }
  );

  it('preserves flat ClientInteractiveCard fields and strips internal runtime fields in persisted records', () => {
    const interactive = {
      type: 'userSelect' as const,
      interruptId: 'int-1',
      status: 'pending' as const,
      params: { description: '', userSelectOptions: [{ key: 'continue', value: 'Continue' }] }
    };
    const list = [
      { dataId: 'human', obj: ChatRoleEnum.Human, value: [{ text: { content: 'Hi' } }] },
      {
        dataId: 'ai',
        obj: ChatRoleEnum.AI,
        value: [
          {
            interactive: {
              ...interactive,
              parentToolCallId: 'parent-tool-1',
              entryNodeIds: ['select'],
              memoryEdges: [],
              nodeOutputs: [{ nodeId: 'chat', key: NodeOutputKeyEnum.answerText, value: 'secret' }]
            }
          }
        ]
      }
    ];

    const response = GetRecordsV2ResponseSchema.parse({
      list,
      total: 2,
      hasMorePrev: false,
      hasMoreNext: false,
      prevCursor: null,
      nextCursor: null
    });

    expect(response.list).toEqual([
      { dataId: 'human', obj: ChatRoleEnum.Human, value: [{ text: { content: 'Hi' } }] },
      { dataId: 'ai', obj: ChatRoleEnum.AI, value: [{ interactive }] }
    ]);
  });

  it.each([undefined, null, 42, ''])(
    'rejects invalid interactive interruptId: %j',
    (interruptId) => {
      const result = GetRecordsV2ResponseSchema.safeParse({
        list: [
          {
            dataId: 'ai',
            obj: ChatRoleEnum.AI,
            value: [
              {
                interactive: {
                  type: 'userSelect',
                  interruptId,
                  status: 'pending',
                  params: { description: '', userSelectOptions: [] }
                }
              }
            ]
          }
        ],
        total: 1,
        hasMorePrev: false,
        hasMoreNext: false,
        prevCursor: null,
        nextCursor: null
      });

      expect(result.success).toBe(false);
    }
  );

  it('documents mutually exclusive pagination modes in OpenAPI', () => {
    const document = createDocument(
      {
        openapi: '3.1.0',
        info: { title: 'chat records', version: '1' },
        paths: {
          '/records': {
            post: {
              requestBody: {
                content: { 'application/json': { schema: GetRecordsV2BodyRawSchema } }
              },
              responses: { '200': { description: 'ok' } }
            }
          }
        }
      },
      openApiDocumentOptions
    );
    const body = document.paths!['/records']!.post!.requestBody!;
    if ('$ref' in body) throw new Error('Expected inline request body');
    const validate = new Ajv2020({ strict: false, validateFormats: false }).compile({
      ...body.content['application/json'].schema,
      components: document.components
    });
    const target = { appId: itemId, chatId: 'chat' };
    expect(validate(target)).toBe(true);
    expect(validate({ ...target, role: ChatRoleEnum.AI })).toBe(false);
    for (const key of ['prevId', 'nextId', 'initialId']) {
      expect(validate({ ...target, [key]: 'round' })).toBe(true);
      for (const other of ['prevId', 'nextId', 'initialId'].filter((value) => value !== key)) {
        expect(validate({ ...target, [key]: 'round', [other]: 'round' })).toBe(false);
      }
    }
  });

  it('requires dataId, accepts records without the deprecated alias and documents its deprecation', () => {
    const record = { dataId: 'round', obj: ChatRoleEnum.Human, value: [] };
    const page = {
      list: [record],
      total: 1,
      hasMorePrev: false,
      hasMoreNext: false,
      prevCursor: null,
      nextCursor: null
    };
    expect(GetRecordsV2ResponseSchema.parse(page).list).toEqual([record]);
    expect(
      GetRecordsV2ResponseSchema.parse({ ...page, list: [{ ...record, id: 'round' }] }).list[0]
    ).toMatchObject({ id: 'round', dataId: 'round' });
    expect(
      GetRecordsV2ResponseSchema.safeParse({ ...page, list: [{ obj: record.obj, value: [] }] })
        .success
    ).toBe(false);
    expect(
      GetRecordsV2ResponseSchema.safeParse({
        ...page,
        nextCursor: { dataId: 'round', role: 'assistant' }
      }).success
    ).toBe(false);
    const { schema } = createSchema(GetRecordsV2ResponseSchema, {
      io: 'output',
      opts: openApiDocumentOptions
    });
    expect(schema).toMatchObject({
      properties: {
        list: {
          items: {
            anyOf: expect.arrayContaining([
              expect.objectContaining({
                required: expect.arrayContaining(['dataId']),
                properties: expect.objectContaining({
                  id: expect.objectContaining({ deprecated: true })
                })
              })
            ])
          }
        }
      }
    });
  });

  it('preserves legacy numeric quote scores and full-quote content in totalQuoteList and getResData', () => {
    const legacyFullWithUpdateTime = {
      id: itemId,
      q: '历史问题',
      a: '历史回答',
      datasetId: '68ad85a7463006c963799a06',
      collectionId: '68ad85a7463006c963799a07',
      updateTime: '2025-01-01T00:00:00.000Z',
      sourceId: 'src-legacy-full',
      sourceName: 'legacy-full.md',
      chunkIndex: 1,
      score: 0.75
    };
    const legacyFullWithoutUpdateTime = {
      id: '68ad85a7463006c963799a08',
      q: '无更新时间历史问题',
      datasetId: '68ad85a7463006c963799a06',
      collectionId: '68ad85a7463006c963799a07',
      sourceName: 'legacy-no-time.md',
      chunkIndex: 2,
      score: 0.68
    };
    const legacyBriefQuote = {
      id: '68ad85a7463006c963799a09',
      datasetId: '68ad85a7463006c963799a06',
      collectionId: '68ad85a7463006c963799a07',
      sourceId: 'src-1',
      sourceName: 'legacy.md',
      chunkIndex: 0,
      score: 0.9
    };
    const modernFullQuote = {
      id: '68ad85a7463006c963799a0a',
      q: '现代问题',
      datasetId: '68ad85a7463006c963799a06',
      collectionId: '68ad85a7463006c963799a07',
      updateTime: '2026-01-01T00:00:00.000Z',
      sourceName: 'modern.md',
      chunkIndex: 3,
      score: [{ type: SearchScoreTypeEnum.embedding, value: 0.92, index: 0 }]
    };

    const response = GetRecordsV2ResponseSchema.parse({
      list: [
        {
          dataId: 'ai-legacy-quote',
          obj: ChatRoleEnum.AI,
          value: [{ text: { content: 'answer' } }],
          totalQuoteList: [
            legacyFullWithUpdateTime,
            legacyFullWithoutUpdateTime,
            legacyBriefQuote,
            modernFullQuote
          ]
        }
      ],
      total: 1,
      hasMorePrev: false,
      hasMoreNext: false,
      prevCursor: null,
      nextCursor: null
    });

    const parsedQuotes = response.list[0].totalQuoteList ?? [];
    expect(parsedQuotes).toHaveLength(4);
    expect(parsedQuotes[0]).toMatchObject({ q: '历史问题', a: '历史回答', score: 0.75 });
    expect(parsedQuotes[1]).toMatchObject({ q: '无更新时间历史问题', score: 0.68 });
    expect(parsedQuotes[2].score).toBe(0.9);
    expect(parsedQuotes[3]).toMatchObject({
      q: '现代问题',
      score: [{ type: SearchScoreTypeEnum.embedding, value: 0.92, index: 0 }]
    });

    const detail = GetResDataResponseSchema.parse([
      {
        id: 'node-1',
        nodeId: 'node-1',
        moduleType: FlowNodeTypeEnum.datasetSearchNode,
        moduleName: '知识库检索',
        quoteList: [legacyFullWithoutUpdateTime, legacyBriefQuote],
        retrievalResults: [legacyFullWithUpdateTime, modernFullQuote]
      }
    ]);
    expect(detail[0].quoteList?.[0]).toMatchObject({ q: '无更新时间历史问题', score: 0.68 });
    expect(detail[0].quoteList?.[1].score).toBe(0.9);
    expect(detail[0].retrievalResults?.[0]).toMatchObject({ q: '历史问题', score: 0.75 });
  });

  it('normalizes persisted null feedbacks and keyless legacy attachments without url to undefined', () => {
    const response = GetRecordsV2ResponseSchema.parse({
      list: [
        {
          dataId: 'human-keyless',
          obj: ChatRoleEnum.Human,
          value: [
            {
              file: {
                type: 'future_attachment',
                name: 'legacy.bin'
              }
            },
            {
              file: {
                type: ChatFileTypeEnum.document,
                name: 'null-url.pdf',
                url: null
              }
            }
          ]
        },
        {
          dataId: 'ai-null-feedback',
          obj: ChatRoleEnum.AI,
          value: [{ text: { content: 'done' } }],
          userGoodFeedback: null,
          userBadFeedback: null
        }
      ],
      total: 2,
      hasMorePrev: false,
      hasMoreNext: false,
      prevCursor: null,
      nextCursor: null
    });

    const [human, ai] = response.list;
    expect(human?.obj === ChatRoleEnum.Human ? human.value : []).toEqual([
      { file: { type: ChatFileTypeEnum.unknown, name: 'legacy.bin', key: undefined, url: '' } },
      { file: { type: ChatFileTypeEnum.document, name: 'null-url.pdf', key: undefined, url: '' } }
    ]);
    expect(ai?.obj === ChatRoleEnum.AI ? ai.userGoodFeedback : 'unexpected').toBeUndefined();
    expect(ai?.obj === ChatRoleEnum.AI ? ai.userBadFeedback : 'unexpected').toBeUndefined();

    const { schema, components } = createSchema(GetRecordsV2ResponseSchema, {
      io: 'output',
      opts: openApiDocumentOptions
    });
    const validate = new Ajv2020({ strict: false, validateFormats: false }).compile({
      ...schema,
      components
    });
    expect(validate(JSON.parse(JSON.stringify(response)))).toBe(true);
  });
});
