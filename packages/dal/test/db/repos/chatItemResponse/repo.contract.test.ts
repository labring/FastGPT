import { mongo, Mongoose, Schema, Types, type PipelineStage } from 'mongoose';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { ChatRoleEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  DatasetCollectionTypeEnum,
  DatasetSearchModeEnum
} from '@fastgpt/global/core/dataset/constants';
import {
  buildMediaQuoteMap,
  resolveMediaCitationGroups
} from '@fastgpt/global/core/dataset/mediaCitation';
import type { SearchDataResponseQuoteListItemType } from '@fastgpt/global/core/dataset/type';
import { parseDatasetDataMediaMeta } from '@fastgpt/global/core/dataset/utils';
import {
  ChatHistoryItemResSchema,
  type ChatHistoryItemResType
} from '@fastgpt/global/core/chat/type';
import { childrenResponseFields } from '@fastgpt/global/core/chat/utils/mergeNode';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import { sql } from 'kysely';
import {
  DbConfigurationError,
  DbUniqueConflictError,
  isDbDocumentTooLargeError
} from '@fastgpt/dal/db/errors';
import { sqlOceanBaseJson } from '@fastgpt/dal/db/oceanbase/base';
import { inspectMongoIndexes, syncMongoCollectionIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { closeDbRuntime, DbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  createOceanBaseExplainCapture,
  inspectMongoExplainResult,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { coreMongoCollections } from '@fastgpt/dal/db/repos/registry';
import { ChatItemResponseRepoToken } from '@fastgpt/dal/db/repos/chatItemResponse/repo';
import { OceanBaseChatItemResponseRepository } from '../../../../db/repos/chatItemResponse/oceanbase/repo';
import {
  CHAT_ITEM_RESPONSE_OCEANBASE_DDL,
  ChatItemResponseTableName,
  type ChatItemResponseDatabase
} from '../../../../db/repos/chatItemResponse/oceanbase/table';
import {
  CHAT_ITEM_RESPONSE_WRITE_CHUNK_SIZE,
  ChatItemResponseItemReadSchema,
  ChatItemResponsePreviewItemReadSchema,
  ChatItemResponseReadSchema,
  CreateChatItemResponseWriteSchema,
  type ChatItemResponsePreviewItemDTO,
  type CreateChatItemResponseWriteInput
} from '@fastgpt/dal/db/repos/chatItemResponse/repo.type';
import {
  ChatItemResponseCollectionName,
  chatItemResponseMongoCollection,
  type ChatItemResponseMongoDoc
} from '../../../../db/repos/chatItemResponse/mongo/schema';

const makeNodeResponse = (
  overrides: Partial<CreateChatItemResponseWriteInput['data']> & Pick<ChatHistoryItemResType, 'id'>
): CreateChatItemResponseWriteInput['data'] => ({
  nodeId: overrides.id,
  moduleName: overrides.id,
  moduleType: FlowNodeTypeEnum.chatNode,
  ...overrides
});

const buildLegacyChatItemResponseSchema = () =>
  new Schema({
    teamId: { type: Schema.Types.ObjectId, ref: 'teams', required: true },
    sourceType: {
      type: String,
      enum: Object.values(ChatSourceTypeEnum),
      required: true
    },
    appId: { type: Schema.Types.ObjectId, required: true },
    chatId: { type: String, require: true },
    chatItemDataId: { type: String, require: true },
    data: { type: Object, default: {} },
    time: { type: Date, default: () => new Date() }
  });

describe('ChatItemResponseRepository Phase 1A purity, schema & OceanBase guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('normalizes JSON-string and decoded-array driver shapes in preview and quoteAuth projections without coercing string IDs', async () => {
    const rowId = createEntityId();
    const nonArrayRowId = createEntityId();
    const collectionId = createEntityId();
    const childCollectionId = createEntityId();
    const sourceId = createEntityId();
    const quoteList = [
      {
        id: '123',
        collectionId,
        datasetId: createEntityId(),
        sourceId: 'src-1',
        sourceName: 'doc.md',
        chunkIndex: 0,
        score: [{ type: DatasetSearchModeEnum.embedding, value: 0.9, index: 0 }]
      }
    ];
    const authQuoteList = [{ id: '123', collectionId }];
    const nestedChildren = [
      {
        id: '456',
        parentId: '123',
        moduleType: FlowNodeTypeEnum.datasetSearchNode,
        quoteList: [{ id: '789', collectionId: childCollectionId }],
        childrenResponses: [
          {
            id: '999',
            parentId: '456',
            moduleType: FlowNodeTypeEnum.chatNode,
            quoteList: [{ id: '1001', collectionId: childCollectionId }]
          }
        ]
      }
    ];

    const buildRepoForShape = (asJsonString: boolean, mode: 'preview' | 'quoteAuth') => {
      const encode = (value: unknown) => (asJsonString ? JSON.stringify(value) : value);
      const { db } = createMockOceanBaseKysely(() => {
        if (mode === 'preview') {
          return {
            rows: [
              {
                _id: rowId,
                chat_item_data_id: 'ai-1',
                data_type: 'OBJECT',
                data_id: '123',
                data_parent_id: '456',
                data_module_type: FlowNodeTypeEnum.chatNode,
                data_module_name: '{"k":1}',
                data_quote_list: encode(
                  quoteList.map((proj, idx) => ({ ord: idx + 1, proj })).reverse()
                ),
                data_tool_id: 'true',
                data_tool_res_present: 0,
                data_tool_res: null,
                data_error_text: null,
                data_error_captured: null,
                data_is_tool_call: null
              },
              {
                _id: nonArrayRowId,
                chat_item_data_id: 'ai-1',
                data_type: 'OBJECT',
                data_id: '124',
                data_parent_id: null,
                data_module_type: FlowNodeTypeEnum.chatNode,
                data_module_name: 'plain',
                data_quote_list: asJsonString ? '{}' : {},
                data_tool_id: null,
                data_tool_res_present: 0,
                data_tool_res: null,
                data_error_text: null,
                data_error_captured: null,
                data_is_tool_call: null
              }
            ]
          };
        }
        const childColumns = Object.fromEntries(
          childrenResponseFields.map((field) => [
            `data_${field}`,
            encode(nestedChildren.map((child) => ({ ...child, id: `${field}-${child.id}` })))
          ])
        );
        return {
          rows: [
            {
              _id: rowId,
              chat_item_data_id: 'ai-1',
              data_type: 'OBJECT',
              data_id: '123',
              data_parent_id: '456',
              data_module_type: FlowNodeTypeEnum.chatNode,
              data_quote_list: encode(
                authQuoteList.map((proj, idx) => ({ ord: idx + 1, proj })).reverse()
              ),
              ...childColumns
            },
            {
              _id: nonArrayRowId,
              chat_item_data_id: 'ai-1',
              data_type: Buffer.from('OBJECT', 'utf8'),
              data_id: '124',
              data_parent_id: null,
              data_module_type: FlowNodeTypeEnum.chatNode,
              data_quote_list: asJsonString ? '{}' : {},
              ...Object.fromEntries(
                childrenResponseFields.map((field) => [`data_${field}`, asJsonString ? '123' : 123])
              )
            }
          ]
        };
      });
      const runtime = new DbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/mock',
        oceanBaseExecutorResolver: () => db
      });
      return new OceanBaseChatItemResponseRepository(runtime);
    };

    const baseQuery = {
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId: 'dual-shape-chat',
      chatItemDataIds: ['ai-1']
    };
    const previewDecoded = await buildRepoForShape(false, 'preview').listByChatItemDataIds({
      ...baseQuery,
      mode: 'preview'
    });
    const previewString = await buildRepoForShape(true, 'preview').listByChatItemDataIds({
      ...baseQuery,
      mode: 'preview'
    });
    expect(previewString).toEqual(previewDecoded);
    expect(previewDecoded[0]?.data?.id).toBe('123');
    expect(previewDecoded[0]?.data?.parentId).toBe('456');
    expect(previewDecoded[0]?.data?.moduleName).toBe('{"k":1}');
    expect(previewDecoded[0]?.data?.toolId).toBe('true');
    expect(previewDecoded[0]?.data?.quoteList).toEqual(quoteList);
    expect(previewDecoded[1]?.data).not.toHaveProperty('quoteList');

    const quoteAuthDecoded = await buildRepoForShape(false, 'quoteAuth').listByChatItemDataIds({
      ...baseQuery,
      mode: 'quoteAuth'
    });
    const quoteAuthString = await buildRepoForShape(true, 'quoteAuth').listByChatItemDataIds({
      ...baseQuery,
      mode: 'quoteAuth'
    });
    expect(quoteAuthString).toEqual(quoteAuthDecoded);
    expect(quoteAuthDecoded[0]?.data?.id).toBe('123');
    expect(quoteAuthDecoded[0]?.data?.parentId).toBe('456');
    expect(quoteAuthDecoded[0]?.data?.quoteList).toEqual(authQuoteList);
    for (const field of childrenResponseFields) {
      expect(quoteAuthDecoded[0]?.data?.[field]).toEqual(
        nestedChildren.map((child) => ({ ...child, id: `${field}-${child.id}` }))
      );
      expect(quoteAuthDecoded[1]?.data).not.toHaveProperty(field);
    }
    expect(quoteAuthDecoded[1]?.data).not.toHaveProperty('quoteList');

    // Non-OBJECT Buffer data_type (e.g. ARRAY / STRING) returns base row without data.
    const { db: nonObjDb } = createMockOceanBaseKysely(() => ({
      rows: [
        {
          _id: rowId,
          chat_item_data_id: 'ai-1',
          data_type: Buffer.from('ARRAY', 'utf8')
        }
      ]
    }));
    const nonObjRuntime = new DbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/mock',
      oceanBaseExecutorResolver: () => nonObjDb
    });
    const nonObjRepo = new OceanBaseChatItemResponseRepository(nonObjRuntime);
    for (const mode of ['preview', 'quoteAuth'] as const) {
      const res = await nonObjRepo.listByChatItemDataIds({ ...baseQuery, mode });
      expect(res).toEqual([{ _id: rowId, chatItemDataId: 'ai-1' }]);
    }
  });

  it('preserves frozen collection name, main datasource, required sourceType without default, and exact 3 legacy indexes', () => {
    expect(ChatItemResponseCollectionName).toBe('chat_item_responses');
    expect(chatItemResponseMongoCollection.datasource).toBe('main');
    expect(chatItemResponseMongoCollection.schema.get('versionKey')).toBe(false);

    const sourceTypePath = chatItemResponseMongoCollection.schema.path('sourceType');
    expect(sourceTypePath?.options.required).toBe(true);
    expect(sourceTypePath?.options.default).toBeUndefined();

    expect(
      chatItemResponseMongoCollection.indexes.map(({ key, options }) => ({
        key,
        name: options?.name,
        unique: options?.unique,
        expireAfterSeconds: options?.expireAfterSeconds
      }))
    ).toEqual([
      {
        key: { appId: 1, chatId: 1, chatItemDataId: 1, _id: 1 },
        name: undefined,
        unique: undefined,
        expireAfterSeconds: undefined
      },
      {
        key: { sourceType: 1, appId: 1, chatId: 1, chatItemDataId: 1, _id: 1 },
        name: undefined,
        unique: undefined,
        expireAfterSeconds: undefined
      },
      {
        key: { teamId: 1, time: -1 },
        name: undefined,
        unique: undefined,
        expireAfterSeconds: undefined
      }
    ]);
  });

  it('normalizes legacy nullish sourceType/data/time and preserves preview & legacy extra data fields in ReadSchemas', () => {
    const id = createEntityId();
    const teamId = createEntityId();
    const sourceId = createEntityId();
    const time = new Date('2026-11-01T10:00:00.000Z');

    const legacyMissingSourceRow = ChatItemResponseReadSchema.parse({
      _id: new Types.ObjectId(id),
      teamId: new Types.ObjectId(teamId),
      sourceType: null,
      sourceId: new Types.ObjectId(sourceId),
      chatId: 'chat-legacy',
      chatItemDataId: 'ai-1',
      data: {
        id: 'node-1',
        moduleName: 'Legacy Node',
        moduleType: FlowNodeTypeEnum.chatNode,
        childTotalPoints: 3.5,
        customExtraField: 'preserved'
      },
      time
    });
    expect(legacyMissingSourceRow).toEqual({
      _id: id,
      teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId: 'chat-legacy',
      chatItemDataId: 'ai-1',
      data: {
        id: 'node-1',
        moduleName: 'Legacy Node',
        moduleType: FlowNodeTypeEnum.chatNode,
        childTotalPoints: 3.5,
        customExtraField: 'preserved'
      },
      time
    });

    const nullDataAndTimeRow = ChatItemResponseReadSchema.parse({
      _id: id,
      teamId,
      sourceId,
      chatId: 'chat-null',
      chatItemDataId: 'ai-2',
      data: null,
      time: null
    });
    expect(nullDataAndTimeRow).toEqual({
      _id: id,
      teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId: 'chat-null',
      chatItemDataId: 'ai-2'
    });
    expect(nullDataAndTimeRow).not.toHaveProperty('data');
    expect(nullDataAndTimeRow).not.toHaveProperty('time');

    // 预览投影不包含 nodeId，窄读契约按预览投影收敛形状、剥离未投影大字段，并保留历史数值 score 与隔离无关脏字段。
    const previewRow = ChatItemResponsePreviewItemReadSchema.parse({
      _id: new Types.ObjectId(id),
      chatItemDataId: 'ai-preview',
      data: {
        id: 'preview-1',
        nodeId: 'unprojected-node-id',
        moduleName: 'Dataset',
        moduleType: FlowNodeTypeEnum.datasetSearchNode,
        historyPreview: [{ obj: 'Human', value: 'stripped-in-preview' }],
        quoteList: [
          {
            id: 'q-legacy',
            datasetId: 'ds-1',
            collectionId: 'col-1',
            sourceId: 'src-1',
            sourceName: 'legacy.md',
            chunkIndex: 0,
            score: 0.9,
            q: 'heavy-question-stripped-in-preview'
          }
        ],
        errorText: 'boom'
      },
      time: 'corrupted-string-ignored-by-narrow-projection'
    });
    expect(previewRow).toEqual({
      _id: id,
      chatItemDataId: 'ai-preview',
      data: {
        id: 'preview-1',
        moduleName: 'Dataset',
        moduleType: FlowNodeTypeEnum.datasetSearchNode,
        quoteList: [
          {
            id: 'q-legacy',
            datasetId: 'ds-1',
            collectionId: 'col-1',
            sourceId: 'src-1',
            sourceName: 'legacy.md',
            chunkIndex: 0,
            score: 0.9
          }
        ],
        errorText: 'boom'
      }
    });
    expect(previewRow.data).not.toHaveProperty('nodeId');
    expect(previewRow.data).not.toHaveProperty('historyPreview');
    expect(previewRow.data?.quoteList?.[0]).not.toHaveProperty('q');

    // 历史空对象与脏 moduleType / childrenResponses: null 读出不误伤整行，单字段降级后不留显式 undefined 自有键（防合并覆盖前序真实字段）。
    const legacyCorruptChildRow = ChatItemResponseItemReadSchema.parse({
      _id: new Types.ObjectId(id),
      chatItemDataId: 'ai-legacy-corrupt',
      data: {
        id: 'legacy-null-children',
        moduleType: 'removedLegacyNodeType',
        nodeId: null,
        childrenResponses: null,
        quoteList: [
          {
            id: 'q-legacy-full',
            datasetId: 'ds-1',
            collectionId: 'col-1',
            sourceId: 'src-1',
            sourceName: 'legacy.md',
            chunkIndex: 0,
            score: 0.9
          }
        ],
        customExtra: 'keep'
      }
    });
    expect(legacyCorruptChildRow.data?.id).toBe('legacy-null-children');
    expect(legacyCorruptChildRow.data?.moduleType).toBeUndefined();
    expect(legacyCorruptChildRow.data?.childrenResponses).toBeUndefined();
    expect(Object.hasOwn(legacyCorruptChildRow.data!, 'moduleType')).toBe(false);
    expect(Object.hasOwn(legacyCorruptChildRow.data!, 'nodeId')).toBe(false);
    expect(Object.hasOwn(legacyCorruptChildRow.data!, 'childrenResponses')).toBe(false);
    expect(legacyCorruptChildRow.data?.quoteList?.[0].score).toBe(0.9);
    expect(legacyCorruptChildRow.data?.customExtra).toBe('keep');

    const legacyEmptyDataRow = ChatItemResponseItemReadSchema.parse({
      _id: new Types.ObjectId(id),
      chatItemDataId: 'ai-legacy-empty',
      data: {}
    });
    expect(legacyEmptyDataRow.data).toEqual({});

    // 读取边界校验参与合并的压缩统计、累计数值、追踪 ID 与嵌套子节点数组：合法字段保留、空缓存字段去键、局部坏值降级过滤而不拖垮整行。
    const mergeFieldsValidRow = ChatItemResponseItemReadSchema.parse({
      _id: new Types.ObjectId(id),
      chatItemDataId: 'ai-merge-valid',
      data: {
        id: 'node-merge-1',
        tokens: 18,
        inputTokens: 10,
        outputTokens: 8,
        llmRequestIds: ['req-1', 42, null, 'req-2'],
        compressTextAgent: {
          inputTokens: 4,
          outputTokens: 2,
          cacheReadTokens: null,
          cacheCreationTokens: 1,
          totalPoints: 0.15
        },
        childrenResponses: [
          {
            id: 'child-valid',
            runningTime: 0.4,
            compressTextAgent: {
              inputTokens: 'bad',
              outputTokens: 1,
              totalPoints: 0.05
            }
          },
          null,
          'corrupted-child',
          123
        ]
      }
    });
    expect(mergeFieldsValidRow.data).toEqual({
      id: 'node-merge-1',
      tokens: 18,
      inputTokens: 10,
      outputTokens: 8,
      llmRequestIds: ['req-1', 'req-2'],
      compressTextAgent: {
        inputTokens: 4,
        outputTokens: 2,
        cacheCreationTokens: 1,
        totalPoints: 0.15
      },
      childrenResponses: [
        {
          id: 'child-valid',
          runningTime: 0.4
        }
      ]
    });
    expect(Object.hasOwn(mergeFieldsValidRow.data!.compressTextAgent!, 'cacheReadTokens')).toBe(
      false
    );
    expect(
      Object.hasOwn(mergeFieldsValidRow.data!.childrenResponses![0], 'compressTextAgent')
    ).toBe(false);

    const mergeFieldsCorruptRow = ChatItemResponseItemReadSchema.parse({
      _id: new Types.ObjectId(id),
      chatItemDataId: 'ai-merge-corrupt',
      data: {
        id: 'node-merge-corrupt',
        tokens: 'bad-number',
        childTotalPoints: 'bad-points',
        llmRequestIds: 'not-an-array',
        compressTextAgent: {
          inputTokens: 'bad-token',
          outputTokens: 2,
          totalPoints: 0.1
        }
      }
    });
    expect(mergeFieldsCorruptRow.data).toEqual({ id: 'node-merge-corrupt' });
    expect(Object.hasOwn(mergeFieldsCorruptRow.data!, 'tokens')).toBe(false);
    expect(Object.hasOwn(mergeFieldsCorruptRow.data!, 'childTotalPoints')).toBe(false);
    expect(Object.hasOwn(mergeFieldsCorruptRow.data!, 'llmRequestIds')).toBe(false);
    expect(Object.hasOwn(mergeFieldsCorruptRow.data!, 'compressTextAgent')).toBe(false);

    // PersistedDateSchema 严格拒绝字符串时间；data 拒绝数组/Date/RegExp/原始值。
    expect(() =>
      ChatItemResponseReadSchema.parse({
        _id: id,
        teamId,
        sourceId,
        chatId: 'chat-bad-time',
        chatItemDataId: 'ai-3',
        time: '2026-11-01T10:00:00.000Z'
      })
    ).toThrow();
    for (const invalidData of [['not-a-plain-object'], new Date(), /abc/, 'plain-string', 42]) {
      expect(() =>
        ChatItemResponseItemReadSchema.parse({
          _id: id,
          chatItemDataId: 'ai-4',
          data: invalidData
        })
      ).toThrow();
    }

    // 写入契约严格校验必填节点响应字段（id 非空、nodeId、moduleType、moduleName），同时保留扩展字段。
    const validWrite = CreateChatItemResponseWriteSchema.parse({
      teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId: 'chat-write',
      chatItemDataId: 'ai-write',
      data: {
        id: 'resp-write-1',
        nodeId: 'node-write-1',
        moduleType: FlowNodeTypeEnum.parallelRun,
        moduleName: 'Parallel',
        childrenResponses: undefined,
        customExtraField: 'kept'
      }
    });
    expect(validWrite.data).toMatchObject({
      id: 'resp-write-1',
      nodeId: 'node-write-1',
      moduleType: FlowNodeTypeEnum.parallelRun,
      moduleName: 'Parallel',
      customExtraField: 'kept'
    });

    const invalidWritePayloads: unknown[] = [
      {},
      { nodeId: 'n1', moduleType: FlowNodeTypeEnum.chatNode, moduleName: 'Chat' },
      { id: '', nodeId: 'n1', moduleType: FlowNodeTypeEnum.chatNode, moduleName: 'Chat' },
      { id: 'r1', moduleType: FlowNodeTypeEnum.chatNode, moduleName: 'Chat' },
      { id: 'r1', nodeId: 'n1', moduleType: 'invalidNodeType', moduleName: 'Chat' },
      { id: 'r1', nodeId: 'n1', moduleType: FlowNodeTypeEnum.chatNode },
      ['not-an-object'],
      new Date()
    ];
    for (const badWriteData of invalidWritePayloads) {
      expect(
        CreateChatItemResponseWriteSchema.safeParse({
          teamId,
          sourceType: ChatSourceTypeEnum.app,
          sourceId,
          chatId: 'chat-write',
          chatItemDataId: 'ai-write',
          data: badWriteData
        }).success
      ).toBe(false);
    }

    // 同输入读宽写严对照：历史未知枚举（moduleType / agentPlanStatus / searchMode / historyPreview[].obj）读侧降级、写侧严格拒绝。
    const sameInputUnknownEnums = {
      id: 'resp-enum-boundary',
      nodeId: 'node-enum-boundary',
      moduleType: FlowNodeTypeEnum.datasetSearchNode,
      moduleName: 'Dataset Search',
      agentPlanStatus: 'future_plan_status',
      searchMode: 'futureSearchMode',
      historyPreview: [
        { obj: ChatRoleEnum.Human, value: 'question' },
        { obj: 'Tool', value: 'tool output' },
        { obj: '', value: 'empty-role-dropped' },
        'corrupt-entry'
      ]
    };

    const readNormalized = ChatItemResponseItemReadSchema.parse({
      _id: new Types.ObjectId(id),
      chatItemDataId: 'ai-enum-boundary',
      data: sameInputUnknownEnums
    });
    expect(readNormalized.data).toMatchObject({
      id: 'resp-enum-boundary',
      moduleType: FlowNodeTypeEnum.datasetSearchNode,
      searchMode: UNKNOWN_ENUM_VALUE,
      historyPreview: [
        { obj: ChatRoleEnum.Human, value: 'question' },
        { obj: UNKNOWN_ENUM_VALUE, value: 'tool output' }
      ]
    });
    expect(Object.hasOwn(readNormalized.data!, 'agentPlanStatus')).toBe(false);

    // 显式 null 的可选枚举在 DAL 读出口省略，避免后续增量合并覆盖前序真实字段。
    const readNullEnums = ChatItemResponseItemReadSchema.parse({
      _id: new Types.ObjectId(id),
      chatItemDataId: 'ai-null-enums',
      data: {
        id: 'resp-null-enums',
        agentPlanStatus: null,
        searchMode: null,
        historyPreview: null
      }
    });
    expect(readNullEnums.data).toEqual({ id: 'resp-null-enums' });

    const strictEnumWriteRejects: Array<{
      data: Record<string, unknown>;
      path: (string | number)[];
    }> = [
      {
        data: {
          ...sameInputUnknownEnums,
          agentPlanStatus: 'future_plan_status',
          searchMode: DatasetSearchModeEnum.embedding,
          historyPreview: [{ obj: ChatRoleEnum.Human, value: 'q' }]
        },
        path: ['data', 'agentPlanStatus']
      },
      {
        data: {
          ...sameInputUnknownEnums,
          agentPlanStatus: 'set_plan',
          searchMode: 'futureSearchMode',
          historyPreview: [{ obj: ChatRoleEnum.Human, value: 'q' }]
        },
        path: ['data', 'searchMode']
      },
      {
        data: {
          ...sameInputUnknownEnums,
          agentPlanStatus: 'set_plan',
          searchMode: UNKNOWN_ENUM_VALUE,
          historyPreview: [{ obj: ChatRoleEnum.Human, value: 'q' }]
        },
        path: ['data', 'searchMode']
      },
      {
        data: {
          ...sameInputUnknownEnums,
          agentPlanStatus: 'set_plan',
          searchMode: DatasetSearchModeEnum.embedding,
          historyPreview: [{ obj: 'Tool', value: 'tool output' }]
        },
        path: ['data', 'historyPreview', 0, 'obj']
      },
      {
        data: {
          ...sameInputUnknownEnums,
          agentPlanStatus: 'set_plan',
          searchMode: DatasetSearchModeEnum.embedding,
          historyPreview: [{ obj: UNKNOWN_ENUM_VALUE, value: 'tool output' }]
        },
        path: ['data', 'historyPreview', 0, 'obj']
      },
      {
        data: {
          ...makeNodeResponse({ id: 'parent-nested-search' }),
          childrenResponses: [
            {
              ...makeNodeResponse({ id: 'child-bad-search' }),
              searchMode: UNKNOWN_ENUM_VALUE
            }
          ]
        },
        path: ['data', 'childrenResponses', 0, 'searchMode']
      },
      {
        data: {
          ...makeNodeResponse({ id: 'parent-nested-plan' }),
          childrenResponses: [
            {
              ...makeNodeResponse({ id: 'child-bad-plan' }),
              agentPlanStatus: 'future_plan_status'
            }
          ]
        },
        path: ['data', 'childrenResponses', 0, 'agentPlanStatus']
      },
      {
        data: {
          ...makeNodeResponse({ id: 'parent-nested-preview' }),
          childrenResponses: [
            {
              ...makeNodeResponse({ id: 'child-bad-preview' }),
              historyPreview: [{ obj: 'Tool', value: 'tool output' }]
            }
          ]
        },
        path: ['data', 'childrenResponses', 0, 'historyPreview', 0, 'obj']
      },
      {
        data: {
          ...makeNodeResponse({ id: 'parent-nested-module' }),
          childrenResponses: [
            {
              ...makeNodeResponse({ id: 'child-bad-module' }),
              moduleType: 'removedLegacyNodeType'
            }
          ]
        },
        path: ['data', 'childrenResponses', 0, 'moduleType']
      },
      {
        data: {
          ...makeNodeResponse({ id: 'parent-nested-legacy-field' }),
          toolDetail: [
            {
              ...makeNodeResponse({ id: 'tool-child' }),
              childrenResponses: [
                {
                  ...makeNodeResponse({ id: 'grandchild-bad-search' }),
                  searchMode: 'futureSearchMode'
                }
              ]
            }
          ]
        },
        path: ['data', 'toolDetail', 0, 'childrenResponses', 0, 'searchMode']
      }
    ];
    for (const { data, path } of strictEnumWriteRejects) {
      const parsed = CreateChatItemResponseWriteSchema.safeParse({
        teamId,
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        chatId: 'chat-write',
        chatItemDataId: 'ai-write',
        data
      });
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues[0]?.path).toEqual(path);
      }
    }

    // 合法嵌套子响应在通过递归写校验的同时，保留顶层与子节点的无关扩展字段（.loose()）。
    const validNestedWrite = CreateChatItemResponseWriteSchema.parse({
      teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId: 'chat-write',
      chatItemDataId: 'ai-write',
      data: {
        ...makeNodeResponse({ id: 'parent-valid' }),
        customOutputs: { keepRoot: true },
        childrenResponses: [
          {
            ...makeNodeResponse({
              id: 'child-valid',
              moduleType: FlowNodeTypeEnum.datasetSearchNode,
              searchMode: DatasetSearchModeEnum.embedding
            }),
            customOutputs: { keepChild: true }
          }
        ]
      }
    });
    expect(validNestedWrite.data.customOutputs).toEqual({ keepRoot: true });
    expect(validNestedWrite.data.childrenResponses?.[0]?.customOutputs).toEqual({
      keepChild: true
    });
  });
});

describe('ChatItemResponseRepository legacy upgrade, physical BSON & index explain parity', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('upgrades a legacy MongoDB chat_item_responses collection in place with zero drift and verifies bidirectional BSON compatibility', async () => {
    const harness = await createMongoTestHarness({ collections: [] });
    try {
      const legacyProbe = new Mongoose();
      const legacyModel = legacyProbe.model(
        ChatItemResponseCollectionName,
        buildLegacyChatItemResponseSchema()
      );
      expect(legacyModel.collection.name).toBe(ChatItemResponseCollectionName);

      const { report: syncReport, liveIndexes } = await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: chatItemResponseMongoCollection,
        legacyIndexes: [
          { key: { appId: 1, chatId: 1, chatItemDataId: 1, _id: 1 } },
          { key: { sourceType: 1, appId: 1, chatId: 1, chatItemDataId: 1, _id: 1 } },
          { key: { teamId: 1, time: -1 } }
        ]
      });
      expect(syncReport.created).toEqual([]);
      expect(liveIndexes.map((idx) => idx.name).sort()).toEqual([
        '_id_',
        'appId_1_chatId_1_chatItemDataId_1__id_1',
        'sourceType_1_appId_1_chatId_1_chatItemDataId_1__id_1',
        'teamId_1_time_-1'
      ]);

      const fullSyncReport = await syncMongoCollectionIndexes({
        client: harness.client,
        collections: coreMongoCollections
      });
      const inspectReport = await inspectMongoIndexes({
        client: harness.client,
        collections: coreMongoCollections
      });
      expect(
        fullSyncReport.errors.filter((entry) => entry.collection === ChatItemResponseCollectionName)
      ).toEqual([]);
      expect(
        fullSyncReport.created.filter(
          (entry) => entry.collection === ChatItemResponseCollectionName
        )
      ).toEqual([]);
      expect(
        inspectReport.missingIndexes.filter(
          (entry) => entry.collection === ChatItemResponseCollectionName
        )
      ).toEqual([]);
      expect(
        inspectReport.optionMismatches.filter(
          (entry) => entry.collection === ChatItemResponseCollectionName
        )
      ).toEqual([]);

      // 旧写新读：历史文档缺少 sourceType 或显式 sourceType: null
      const teamId = createEntityId();
      const appId = createEntityId();
      await harness.insertRawRow({
        collection: ChatItemResponseCollectionName,
        doc: {
          teamId: new Types.ObjectId(teamId),
          appId: new Types.ObjectId(appId),
          chatId: 'legacy-chat',
          chatItemDataId: 'ai-legacy',
          data: {
            id: 'legacy-node-1',
            nodeId: 'legacy-node-1',
            moduleName: 'Legacy',
            moduleType: FlowNodeTypeEnum.chatNode,
            totalPoints: 2.5
          },
          time: new Date()
        }
      });
      await harness.insertRawRow({
        collection: ChatItemResponseCollectionName,
        doc: {
          teamId: new Types.ObjectId(teamId),
          sourceType: null,
          appId: new Types.ObjectId(appId),
          chatId: 'legacy-chat',
          chatItemDataId: 'ai-legacy',
          data: {
            id: 'legacy-node-2',
            nodeId: 'legacy-node-2',
            moduleName: 'Legacy Null Source',
            moduleType: FlowNodeTypeEnum.chatNode,
            totalPoints: 1.5
          },
          time: new Date()
        }
      });

      const repo = injectRepo(ChatItemResponseRepoToken);
      const readRows = await repo.listByChatItemDataIds({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId: 'legacy-chat',
        chatItemDataIds: ['ai-legacy']
      });
      expect(readRows.map((row) => row.data?.id)).toEqual(['legacy-node-1']);

      const pointsMap = await repo.sumPointsByChatIds({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatIds: ['legacy-chat']
      });
      expect(pointsMap.get('legacy-chat')).toBe(2.5);
      expect(
        await repo.rebindChatId({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          oldChatId: 'legacy-chat',
          newChatId: 'rebound-chat'
        })
      ).toBe(1);
      expect(
        await repo.deleteBySource({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatIds: ['legacy-chat', 'rebound-chat']
        })
      ).toBe(1);

      // 新写旧读：校验物理 BSON 字段与类型完全零漂移（无多余顶层派生列）
      const newRowId = createEntityId();
      const writtenTime = new Date('2026-12-01T00:00:00.000Z');
      await repo.createMany({
        items: [
          {
            _id: newRowId,
            teamId,
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'new-chat',
            chatItemDataId: 'ai-new',
            data: makeNodeResponse({ id: 'new-node-1', totalPoints: 7 }),
            time: writtenTime
          }
        ]
      });

      const rawDoc = await harness.client.connection
        .db!.collection(ChatItemResponseCollectionName)
        .findOne({ _id: new Types.ObjectId(newRowId) });
      expect(rawDoc).not.toBeNull();
      expect(Object.keys(rawDoc!).sort()).toEqual([
        '_id',
        'appId',
        'chatId',
        'chatItemDataId',
        'data',
        'sourceType',
        'teamId',
        'time'
      ]);
      expect(rawDoc!._id).toBeInstanceOf(Types.ObjectId);
      expect(rawDoc!.teamId).toBeInstanceOf(Types.ObjectId);
      expect(rawDoc!.appId).toBeInstanceOf(Types.ObjectId);
      expect(rawDoc!.time).toBeInstanceOf(Date);
      expect(rawDoc!.sourceType).toBe(ChatSourceTypeEnum.app);
      expect(rawDoc!.data).toMatchObject({ id: 'new-node-1', totalPoints: 7 });
    } finally {
      await harness.close();
    }
  });

  it('uses frozen composite indexes with zero COLLSCAN and zero in-memory SORT across read, delete, and points aggregation plans', async () => {
    const harness = await createMongoTestHarness({
      collections: [chatItemResponseMongoCollection]
    });
    try {
      const repo = injectRepo(ChatItemResponseRepoToken);
      const model = harness.getModel<ChatItemResponseMongoDoc>(chatItemResponseMongoCollection);
      const teamId = createEntityId();
      const appId = createEntityId();
      const skillId = createEntityId();

      await repo.createMany({
        items: [
          {
            teamId,
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'c1',
            chatItemDataId: 'd1',
            data: makeNodeResponse({ id: 'n1', totalPoints: 3 })
          },
          {
            teamId,
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'c1',
            chatItemDataId: 'd2',
            data: makeNodeResponse({ id: 'n2', totalPoints: 5 })
          },
          {
            teamId,
            sourceType: ChatSourceTypeEnum.skillEdit,
            sourceId: skillId,
            chatId: 's1',
            chatItemDataId: 'sd1',
            data: makeNodeResponse({ id: 'sn1', totalPoints: 2 })
          }
        ]
      });

      // 1. 单 chatItemDataId（app 来源）命中 appId_1_chatId_1_chatItemDataId_1__id_1 且无 SORT
      const appSingleRead = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repo.listByChatItemDataIds({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'c1',
            chatItemDataIds: ['d1']
          })
      });
      expect(appSingleRead.explain.hasCollscan).toBe(false);
      expect(appSingleRead.explain.hasSort).toBe(false);
      expect(appSingleRead.explain.usesIndex('appId_1_chatId_1_chatItemDataId_1__id_1')).toBe(true);

      // 2. 单 chatItemDataId（skillEdit 来源）命中 sourceType_1_appId_1_chatId_1_chatItemDataId_1__id_1 且无 SORT
      const skillSingleRead = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repo.listByChatItemDataIds({
            sourceType: ChatSourceTypeEnum.skillEdit,
            sourceId: skillId,
            chatId: 's1',
            chatItemDataIds: ['sd1']
          })
      });
      expect(skillSingleRead.explain.hasCollscan).toBe(false);
      expect(skillSingleRead.explain.hasSort).toBe(false);
      expect(
        skillSingleRead.explain.usesIndex('sourceType_1_appId_1_chatId_1_chatItemDataId_1__id_1')
      ).toBe(true);

      // 3. 多 chatItemDataIds 预览读取（由应用侧按 _id 稳定排序）无 COLLSCAN 且无 Mongo 内存 SORT
      const appMultiRead = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repo.listByChatItemDataIds({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'c1',
            chatItemDataIds: ['d1', 'd2'],
            mode: 'preview'
          })
      });
      expect(appMultiRead.explain.hasCollscan).toBe(false);
      expect(appMultiRead.explain.hasSort).toBe(false);
      expect(
        appMultiRead.explain.usesIndex('appId_1_chatId_1_chatItemDataId_1__id_1') ||
          appMultiRead.explain.usesIndex('sourceType_1_appId_1_chatId_1_chatItemDataId_1__id_1')
      ).toBe(true);

      // 4. 聚合 sumPointsByChatIds：捕获生产实际提交的 pipeline 并直接执行 explain，避免手写副本漂移
      let capturedPipeline: PipelineStage[] | undefined;
      const originalAggregate = model.aggregate.bind(model);
      const aggregateSpy = vi.spyOn(model, 'aggregate').mockImplementation(((
        pipeline?: PipelineStage[],
        options?: unknown
      ) => {
        if (capturedPipeline === undefined && Array.isArray(pipeline)) {
          capturedPipeline = pipeline;
        }
        return (
          originalAggregate as (
            p?: PipelineStage[],
            o?: unknown
          ) => ReturnType<typeof model.aggregate>
        )(pipeline, options);
      }) as typeof model.aggregate);
      try {
        const pointsMap = await repo.sumPointsByChatIds({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatIds: ['c1', 'c2']
        });
        expect(pointsMap.get('c1')).toBe(8);
      } finally {
        aggregateSpy.mockRestore();
      }
      expect(capturedPipeline).toBeDefined();
      const aggExplain = inspectMongoExplainResult(
        await model.aggregate(capturedPipeline!).explain('executionStats')
      );
      expect(aggExplain.hasCollscan).toBe(false);
      expect(aggExplain.usesIndex('appId_1_chatId_1_chatItemDataId_1__id_1')).toBe(true);

      // 5. deleteBySource（带 chatIds）命中复合索引且无 COLLSCAN
      const deleteExplain = await captureAndExplainMongoQuery({
        model,
        method: 'deleteMany',
        run: () =>
          repo.deleteBySource({
            sourceType: ChatSourceTypeEnum.skillEdit,
            sourceId: skillId,
            chatIds: ['s1']
          })
      });
      expect(deleteExplain.explain.hasCollscan).toBe(false);
      expect(
        deleteExplain.explain.usesIndex('sourceType_1_appId_1_chatId_1_chatItemDataId_1__id_1')
      ).toBe(true);
    } finally {
      await harness.close();
    }
  });

  it('omits undefined optional fields in BSON across normal, replay, and transactional writes', async () => {
    const harness = await createMongoTestHarness({
      collections: [chatItemResponseMongoCollection]
    });
    try {
      const repo = injectRepo(ChatItemResponseRepoToken);
      const teamId = createEntityId();
      const appId = createEntityId();
      const normalId = createEntityId();
      const replayId = createEntityId();
      const txId = createEntityId();

      // 1. 普通有序写（ignoreDuplicateIds: false）
      await repo.createMany({
        items: [
          {
            _id: normalId,
            teamId,
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'undef-chat',
            chatItemDataId: 'ai-undef',
            data: makeNodeResponse({
              id: 'parallel-root',
              moduleType: FlowNodeTypeEnum.parallelRun,
              childrenResponses: undefined,
              customOutputs: { kept: 'ok', dropped: undefined, explicitNull: null }
            })
          }
        ]
      });

      // 2. 重放无序写（ignoreDuplicateIds: true）：跳过已落库 normalId，新写 replayId
      const replayInserted = await repo.createMany({
        items: [
          {
            _id: normalId,
            teamId,
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'undef-chat',
            chatItemDataId: 'ai-undef',
            data: makeNodeResponse({
              id: 'parallel-root',
              moduleType: FlowNodeTypeEnum.parallelRun,
              childrenResponses: undefined
            })
          },
          {
            _id: replayId,
            teamId,
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'undef-chat',
            chatItemDataId: 'ai-undef',
            data: makeNodeResponse({
              id: 'parallel-root',
              moduleType: FlowNodeTypeEnum.parallelRun,
              childrenResponses: undefined
            })
          }
        ],
        ignoreDuplicateIds: true
      });
      expect(replayInserted).toBe(1);

      // 3. 活跃事务内写入
      await runInTransaction(
        async (tx) => {
          await repo.createMany({
            items: [
              {
                _id: txId,
                teamId,
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatId: 'undef-chat',
                chatItemDataId: 'ai-undef',
                data: makeNodeResponse({
                  id: 'parallel-tx',
                  moduleType: FlowNodeTypeEnum.parallelRun,
                  childrenResponses: undefined
                })
              }
            ],
            tx
          });
        },
        { repos: [ChatItemResponseRepoToken] }
      );

      const rawCollection = harness.client.connection.db!.collection(
        ChatItemResponseCollectionName
      );
      for (const rowId of [normalId, replayId, txId]) {
        const rawDoc = await rawCollection.findOne({ _id: new Types.ObjectId(rowId) });
        expect(rawDoc).not.toBeNull();
        expect(rawDoc!.data).not.toHaveProperty('childrenResponses');
      }
      const normalRaw = await rawCollection.findOne({ _id: new Types.ObjectId(normalId) });
      expect(normalRaw!.data.customOutputs).toEqual({ kept: 'ok', explicitNull: null });
      expect(normalRaw!.data.customOutputs).not.toHaveProperty('dropped');

      const readRows = await repo.listByChatItemDataIds({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId: 'undef-chat',
        chatItemDataIds: ['ai-undef'],
        mode: 'full'
      });
      expect(readRows).toHaveLength(3);
      for (const row of readRows) {
        expect(row.data).not.toHaveProperty('childrenResponses');
        expect(ChatHistoryItemResSchema.safeParse(row.data).success).toBe(true);
      }
    } finally {
      await harness.close();
    }
  });

  it('maps non-PK unique index conflicts to DbUniqueConflictError in both normal and replay modes while propagating mixed bulk errors', async () => {
    const harness = await createMongoTestHarness({
      collections: [chatItemResponseMongoCollection]
    });
    try {
      const repo = injectRepo(ChatItemResponseRepoToken);
      const model = harness.getModel<ChatItemResponseMongoDoc>(chatItemResponseMongoCollection);
      const db = harness.client.connection.db!;
      const teamId = createEntityId();
      const appId = createEntityId();
      const firstId = createEntityId();

      // 在隔离库创建非主键唯一索引，验证普通写与重放写对非 _id 唯一冲突均返回 DbUniqueConflictError。
      await model.collection.createIndex(
        { chatId: 1, chatItemDataId: 1, 'data.id': 1 },
        { unique: true, name: 'test_non_pk_unique' }
      );

      await repo.createMany({
        items: [
          {
            _id: firstId,
            teamId,
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'unique-chat',
            chatItemDataId: 'ai-1',
            data: makeNodeResponse({ id: 'unique-node' })
          }
        ]
      });

      // 1. 普通写命中非主键唯一索引 -> DbUniqueConflictError
      const normalErr = await repo
        .createMany({
          items: [
            {
              _id: createEntityId(),
              teamId,
              sourceType: ChatSourceTypeEnum.app,
              sourceId: appId,
              chatId: 'unique-chat',
              chatItemDataId: 'ai-1',
              data: makeNodeResponse({ id: 'unique-node' })
            }
          ]
        })
        .catch((error: unknown) => error);
      expect(normalErr).toBeInstanceOf(DbUniqueConflictError);
      expect((normalErr as DbUniqueConflictError).table).toBe(ChatItemResponseCollectionName);
      expect((normalErr as DbUniqueConflictError).cause).toBeDefined();

      // 2. 重放模式命中纯非主键唯一索引 -> DbUniqueConflictError（保留原始 MongoBulkWriteError cause）
      const replayNonPkErr = await repo
        .createMany({
          items: [
            {
              _id: createEntityId(),
              teamId,
              sourceType: ChatSourceTypeEnum.app,
              sourceId: appId,
              chatId: 'unique-chat',
              chatItemDataId: 'ai-1',
              data: makeNodeResponse({ id: 'unique-node' })
            }
          ],
          ignoreDuplicateIds: true
        })
        .catch((error: unknown) => error);
      expect(replayNonPkErr).toBeInstanceOf(DbUniqueConflictError);
      expect((replayNonPkErr as DbUniqueConflictError).table).toBe(ChatItemResponseCollectionName);
      expect((replayNonPkErr as DbUniqueConflictError).cause).toBeInstanceOf(Error);

      // 3. 重放模式同批混入 _id 冲突 + 非主键唯一索引冲突 -> 绝不吞错，映射为 DbUniqueConflictError
      const replayMixedUniqueErr = await repo
        .createMany({
          items: [
            {
              _id: firstId,
              teamId,
              sourceType: ChatSourceTypeEnum.app,
              sourceId: appId,
              chatId: 'unique-chat',
              chatItemDataId: 'ai-1',
              data: makeNodeResponse({ id: 'unique-node' })
            },
            {
              _id: createEntityId(),
              teamId,
              sourceType: ChatSourceTypeEnum.app,
              sourceId: appId,
              chatId: 'unique-chat',
              chatItemDataId: 'ai-1',
              data: makeNodeResponse({ id: 'unique-node' })
            }
          ],
          ignoreDuplicateIds: true
        })
        .catch((error: unknown) => error);
      expect(replayMixedUniqueErr).toBeInstanceOf(DbUniqueConflictError);

      // 4. 重放模式真实混合错误（同批含 _id 11000 + 集合 $jsonSchema 校验错误 121）-> 保留原始混合错误上抛
      await db.command({
        collMod: ChatItemResponseCollectionName,
        validator: {
          $jsonSchema: {
            bsonType: 'object',
            required: ['chatId'],
            properties: {
              chatId: { bsonType: 'string', maxLength: 20 }
            }
          }
        },
        validationLevel: 'strict',
        validationAction: 'error'
      });

      const mixedBulkErr = await repo
        .createMany({
          items: [
            {
              _id: firstId,
              teamId,
              sourceType: ChatSourceTypeEnum.app,
              sourceId: appId,
              chatId: 'unique-chat',
              chatItemDataId: 'ai-1',
              data: makeNodeResponse({ id: 'unique-node' })
            },
            {
              _id: createEntityId(),
              teamId,
              sourceType: ChatSourceTypeEnum.app,
              sourceId: appId,
              chatId: 'chat-id-exceeding-twenty-characters-for-validator',
              chatItemDataId: 'ai-2',
              data: makeNodeResponse({ id: 'invalid-schema-node' })
            }
          ],
          ignoreDuplicateIds: true
        })
        .catch((error: unknown) => error);
      expect(mixedBulkErr).toBeInstanceOf(Error);
      expect(mixedBulkErr).not.toBeInstanceOf(DbUniqueConflictError);
      expect(
        typeof mixedBulkErr === 'object' &&
          mixedBulkErr !== null &&
          'writeErrors' in mixedBulkErr &&
          Array.isArray(mixedBulkErr.writeErrors)
          ? mixedBulkErr.writeErrors
              .map((entry: unknown) =>
                typeof entry === 'object' && entry !== null && 'code' in entry ? entry.code : null
              )
              .sort((a, b) => Number(a) - Number(b))
          : []
      ).toEqual([121, 11000]);
    } finally {
      await harness.close();
    }
  });

  it('deletes selected chats or the full source, forwarding the session and skipping empty chatIds', async () => {
    const harness = await createMongoTestHarness({
      collections: [chatItemResponseMongoCollection]
    });
    try {
      const repo = injectRepo(ChatItemResponseRepoToken);
      const model = harness.getModel<ChatItemResponseMongoDoc>(chatItemResponseMongoCollection);
      const teamId = createEntityId();
      const appId = createEntityId();

      await repo.createMany({
        items: [
          {
            teamId,
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'del-c1',
            chatItemDataId: 'ai-1',
            data: makeNodeResponse({ id: 'd1' })
          },
          {
            teamId,
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'del-c2',
            chatItemDataId: 'ai-2',
            data: makeNodeResponse({ id: 'd2' })
          },
          {
            teamId,
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'del-c3',
            chatItemDataId: 'ai-3',
            data: makeNodeResponse({ id: 'd3' })
          }
        ]
      });

      const deleteManySpy = vi.spyOn(model, 'deleteMany');
      const getDeleteCallOptions = (callIndex: number): unknown =>
        (deleteManySpy.mock.calls[callIndex] as unknown[] | undefined)?.[1];
      try {
        // 1. chatIds 为空数组时严格 no-op，不发起底层删除
        expect(
          await repo.deleteBySource({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatIds: []
          })
        ).toBe(0);
        expect(deleteManySpy).not.toHaveBeenCalled();

        // 2. 非事务指定 chatIds（单元素退化等值）
        const deletedOne = await repo.deleteBySource({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatIds: ['del-c1']
        });
        expect(deletedOne).toBe(1);
        expect(deleteManySpy).toHaveBeenCalledTimes(1);
        expect(deleteManySpy.mock.calls[0][0]).toMatchObject({ chatId: 'del-c1' });

        // 3. 活跃事务内删除透传 session
        await runInTransaction(
          async (tx) => {
            const deletedTx = await repo.deleteBySource({
              sourceType: ChatSourceTypeEnum.app,
              sourceId: appId,
              chatIds: ['del-c2'],
              tx
            });
            expect(deletedTx).toBe(1);
          },
          { repos: [ChatItemResponseRepoToken] }
        );
        expect(deleteManySpy).toHaveBeenCalledTimes(2);
        expect(getDeleteCallOptions(1)).toHaveProperty('session');

        // 4. 非事务整源删除复用 deleteManyCount
        const deletedSource = await repo.deleteBySource({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId
        });
        expect(deletedSource).toBe(1);
        expect(deleteManySpy).toHaveBeenCalledTimes(3);
      } finally {
        deleteManySpy.mockRestore();
      }
    } finally {
      await harness.close();
    }
  });
});

describe('ChatItemResponseRepository contract suite', () => {
  const contractBackends = createContractBackends({
    mongoCollections: [chatItemResponseMongoCollection],
    oceanBaseTables: [ChatItemResponseTableName],
    oceanBaseDdls: [CHAT_ITEM_RESPONSE_OCEANBASE_DDL]
  });

  for (const backend of contractBackends) {
    describe(`${backend.name} backend`, () => {
      let ctx!: ContractBackendContext;

      beforeAll(async () => {
        ctx = await backend.setup();
      });

      afterEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      it('rejects foreign-dialect transactions even on early-return inputs', async () => {
        const repo = injectRepo(ChatItemResponseRepoToken);
        const foreignDialect = backend.dialect === 'oceanbase' ? 'mongo' : 'oceanbase';
        const foreignManaged = createManagedDbSession({
          dialect: foreignDialect,
          datasource: 'main',
          nativeTx: {}
        });
        try {
          await expect(repo.createMany({ items: [], tx: foreignManaged.session })).rejects.toThrow(
            DbConfigurationError
          );
          await expect(
            repo.listByChatItemDataIds({
              sourceType: ChatSourceTypeEnum.app,
              sourceId: 'invalid-id',
              chatId: '',
              chatItemDataIds: [],
              tx: foreignManaged.session
            })
          ).rejects.toThrow(DbConfigurationError);
          await expect(
            repo.sumPointsByChatIds({
              sourceType: ChatSourceTypeEnum.app,
              sourceId: 'invalid-id',
              chatIds: [],
              tx: foreignManaged.session
            })
          ).rejects.toThrow(DbConfigurationError);
          await expect(
            repo.deleteBySource({
              sourceType: ChatSourceTypeEnum.app,
              sourceId: 'invalid-id',
              chatIds: [],
              tx: foreignManaged.session
            })
          ).rejects.toThrow(DbConfigurationError);
          await expect(
            repo.rebindChatId({
              sourceType: ChatSourceTypeEnum.app,
              sourceId: 'invalid-id',
              oldChatId: '',
              newChatId: '',
              tx: foreignManaged.session
            })
          ).rejects.toThrow(DbConfigurationError);
        } finally {
          await foreignManaged.dispose('aborted');
        }
      });

      it('isolates sources (legacy app matches missing but not null sourceType), preserves _id order, and projects preview vs full cleanly', async () => {
        const repo = injectRepo(ChatItemResponseRepoToken);
        const teamId = createEntityId();
        const sharedSourceId = createEntityId();
        const id1 = createEntityId();
        const id2 = createEntityId();
        const id3 = createEntityId();

        await repo.createMany({
          items: [
            {
              _id: id1,
              teamId,
              sourceType: ChatSourceTypeEnum.app,
              sourceId: sharedSourceId,
              chatId: 'chat-1',
              chatItemDataId: 'ai-1',
              data: makeNodeResponse({
                id: 'resp-1',
                moduleType: FlowNodeTypeEnum.datasetSearchNode,
                quoteList: [
                  {
                    id: 'q1',
                    datasetId: 'ds-1',
                    collectionId: 'col-1',
                    sourceId: 'src-1',
                    sourceName: 'doc.md',
                    chunkIndex: 0,
                    score: [],
                    q: 'heavy question text'
                  }
                ],
                historyPreview: [{ obj: 'Human' as any, value: 'heavy history preview' }],
                error: { stack: 'heavy stack' },
                errorText: 'short error',
                errorCaptured: true,
                isToolCall: false,
                toolRes: {
                  citeLinks: [{ name: 'Ref', url: 'https://example.com' }],
                  result: 'heavy tool output'
                },
                retrievalResults: [
                  {
                    id: 'ret-1',
                    datasetId: 'ds-1',
                    collectionId: 'col-1',
                    sourceName: 'secret.md',
                    chunkIndex: 1,
                    score: [],
                    q: 'heavy unretrieved text'
                  }
                ],
                childrenResponses: [
                  makeNodeResponse({
                    id: 'nested-search',
                    moduleType: FlowNodeTypeEnum.datasetSearchNode,
                    quoteList: [
                      {
                        id: 'nested-quote-1',
                        datasetId: 'ds-1',
                        collectionId: 'col-1',
                        sourceName: 'nested.md',
                        chunkIndex: 2,
                        score: []
                      }
                    ],
                    historyPreview: [{ obj: ChatRoleEnum.Human, value: 'nested heavy history' }]
                  })
                ]
              })
            },
            {
              _id: id2,
              teamId,
              sourceType: ChatSourceTypeEnum.skillEdit,
              sourceId: sharedSourceId,
              chatId: 'chat-1',
              chatItemDataId: 'ai-1',
              data: makeNodeResponse({ id: 'skill-resp' })
            },
            {
              _id: id3,
              teamId,
              sourceType: ChatSourceTypeEnum.app,
              sourceId: sharedSourceId,
              chatId: 'chat-1',
              chatItemDataId: 'ai-2',
              data: makeNodeResponse({ id: 'resp-2' })
            }
          ]
        });

        // 历史缺失 sourceType 归属 app，显式 null 不属于任何来源（Mongo BSON 兼容验证）。
        if (backend.dialect === 'mongo') {
          await ctx.insertRawRow({
            table: ChatItemResponseCollectionName,
            row: {
              _id: new Types.ObjectId(createEntityId()),
              teamId: new Types.ObjectId(teamId),
              appId: new Types.ObjectId(sharedSourceId),
              chatId: 'chat-1',
              chatItemDataId: 'ai-1',
              data: { id: 'legacy-missing-source', moduleName: 'Legacy', moduleType: 'chatNode' },
              time: new Date()
            }
          });
          await ctx.insertRawRow({
            table: ChatItemResponseCollectionName,
            row: {
              _id: new Types.ObjectId(createEntityId()),
              teamId: new Types.ObjectId(teamId),
              sourceType: null,
              appId: new Types.ObjectId(sharedSourceId),
              chatId: 'chat-1',
              chatItemDataId: 'ai-1',
              data: { id: 'legacy-null-source', moduleName: 'LegacyNull', moduleType: 'chatNode' },
              time: new Date()
            }
          });
        }

        const fullAppRows = await repo.listByChatItemDataIds({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: sharedSourceId,
          chatId: 'chat-1',
          chatItemDataIds: ['ai-1', 'ai-2'],
          mode: 'full'
        });
        expect(fullAppRows.map((row) => row.data?.id)).toEqual(
          backend.dialect === 'mongo'
            ? ['resp-1', 'resp-2', 'legacy-missing-source']
            : ['resp-1', 'resp-2']
        );
        expect(fullAppRows[0].data?.historyPreview).toBeDefined();
        expect(fullAppRows[0].data?.toolRes?.result).toBe('heavy tool output');

        const previewAppRows = await repo.listByChatItemDataIds({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: sharedSourceId,
          chatId: 'chat-1',
          chatItemDataIds: ['ai-1'],
          mode: 'preview'
        });
        expect(previewAppRows.map((row) => row.data?.id)).toEqual(
          backend.dialect === 'mongo' ? ['resp-1', 'legacy-missing-source'] : ['resp-1']
        );
        expect(previewAppRows[0].data).not.toHaveProperty('nodeId');
        expect(previewAppRows[0].data).not.toHaveProperty('historyPreview');
        expect(previewAppRows[0].data).not.toHaveProperty('error');
        expect(previewAppRows[0].data?.errorText).toBe('short error');
        expect(previewAppRows[0].data?.errorCaptured).toBe(true);
        expect(previewAppRows[0].data?.isToolCall).toBe(false);
        expect(previewAppRows[0].data?.toolRes).toEqual({
          citeLinks: [{ name: 'Ref', url: 'https://example.com' }]
        });
        expect(previewAppRows[0].data?.quoteList?.[0]).not.toHaveProperty('q');

        const quoteAuthAppRows = await repo.listByChatItemDataIds({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: sharedSourceId,
          chatId: 'chat-1',
          chatItemDataIds: ['ai-1'],
          mode: 'quoteAuth'
        });
        expect(quoteAuthAppRows.map((row) => row.data?.id)).toEqual(
          backend.dialect === 'mongo' ? ['resp-1', 'legacy-missing-source'] : ['resp-1']
        );
        expect(quoteAuthAppRows[0].data).not.toHaveProperty('historyPreview');
        expect(quoteAuthAppRows[0].data).not.toHaveProperty('toolRes');
        expect(quoteAuthAppRows[0].data).not.toHaveProperty('retrievalResults');
        expect(quoteAuthAppRows[0].data).not.toHaveProperty('error');
        expect(quoteAuthAppRows[0].data?.quoteList).toEqual([{ id: 'q1', collectionId: 'col-1' }]);
        expect(quoteAuthAppRows[0].data?.childrenResponses?.[0]).toEqual({
          id: 'nested-search',
          moduleType: FlowNodeTypeEnum.datasetSearchNode,
          quoteList: [{ id: 'nested-quote-1', collectionId: 'col-1' }]
        });

        // Mongo preview 必须保留音视频引用的 collectionType 与 metadata（含引号/反斜杠标题）、保留顺序与历史缺省省略，
        // 同步裁剪 q/a，且 quoteAuth 保持仅投影 id/collectionId 最小字段集。
        if (backend.dialect === 'mongo') {
          const mediaChatItemDataId = 'ai-media-preview';
          const legacyQuoteId = createEntityId();
          const videoQuoteId = createEntityId();
          const audioQuoteId = createEntityId();
          const videoColId = createEntityId();
          const audioColId = createEntityId();
          await repo.createMany({
            items: [
              {
                _id: createEntityId(),
                teamId,
                sourceType: ChatSourceTypeEnum.app,
                sourceId: sharedSourceId,
                chatId: 'chat-1',
                chatItemDataId: mediaChatItemDataId,
                data: makeNodeResponse({
                  id: 'resp-media-preview',
                  moduleType: FlowNodeTypeEnum.datasetSearchNode,
                  quoteList: [
                    {
                      id: legacyQuoteId,
                      datasetId: 'ds-media',
                      collectionId: 'col-legacy',
                      sourceId: 'src-legacy',
                      sourceName: 'legacy.md',
                      chunkIndex: 0,
                      score: [],
                      q: 'legacy heavy q',
                      a: 'legacy heavy a'
                    },
                    {
                      id: videoQuoteId,
                      datasetId: 'ds-media',
                      collectionId: videoColId,
                      collectionType: DatasetCollectionTypeEnum.video,
                      sourceId: 'dataset/ds-media/demo.mp4',
                      sourceName: 'demo.mp4',
                      chunkIndex: 1,
                      score: [],
                      q: 'video heavy q',
                      a: 'video heavy a',
                      metadata: {
                        startSeconds: 10,
                        endSeconds: 40,
                        title: '章节 "A" \\ 介绍'
                      }
                    },
                    {
                      id: audioQuoteId,
                      datasetId: 'ds-media',
                      collectionId: audioColId,
                      collectionType: DatasetCollectionTypeEnum.audio,
                      sourceId: 'dataset/ds-media/voice.mp3',
                      sourceName: 'voice.mp3',
                      chunkIndex: 2,
                      score: [],
                      q: 'audio heavy q',
                      a: 'audio heavy a',
                      metadata: {
                        startSeconds: 45,
                        endSeconds: 90,
                        title: '语音片段'
                      }
                    }
                  ]
                })
              }
            ]
          });

          const mediaPreviewRows = await repo.listByChatItemDataIds({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: sharedSourceId,
            chatId: 'chat-1',
            chatItemDataIds: [mediaChatItemDataId],
            mode: 'preview'
          });
          expect(mediaPreviewRows).toHaveLength(1);
          const mediaPreviewQuotes = mediaPreviewRows[0].data?.quoteList ?? [];
          expect(mediaPreviewQuotes.map((item) => item.id)).toEqual([
            legacyQuoteId,
            videoQuoteId,
            audioQuoteId
          ]);
          expect(mediaPreviewQuotes[0]).not.toHaveProperty('collectionType');
          expect(mediaPreviewQuotes[0]).not.toHaveProperty('metadata');
          expect(mediaPreviewQuotes[0]).not.toHaveProperty('q');
          expect(mediaPreviewQuotes[0]).not.toHaveProperty('a');
          expect(mediaPreviewQuotes[1]).toMatchObject({
            id: videoQuoteId,
            collectionId: videoColId,
            collectionType: DatasetCollectionTypeEnum.video,
            metadata: {
              startSeconds: 10,
              endSeconds: 40,
              title: '章节 "A" \\ 介绍'
            }
          });
          expect(mediaPreviewQuotes[1]).not.toHaveProperty('q');
          expect(mediaPreviewQuotes[1]).not.toHaveProperty('a');
          expect(mediaPreviewQuotes[2]).toMatchObject({
            id: audioQuoteId,
            collectionId: audioColId,
            collectionType: DatasetCollectionTypeEnum.audio,
            metadata: {
              startSeconds: 45,
              endSeconds: 90,
              title: '语音片段'
            }
          });
          const rebuiltGroups = resolveMediaCitationGroups(
            [videoQuoteId, audioQuoteId],
            buildMediaQuoteMap(
              mediaPreviewQuotes.map((item) => ({
                id: item.id ?? '',
                datasetId: item.datasetId ?? '',
                collectionId: item.collectionId ?? '',
                collectionType: item.collectionType,
                sourceId: item.sourceId,
                sourceName: item.sourceName ?? '',
                chunkIndex: item.chunkIndex ?? 0,
                score: item.score ?? [],
                metadata: parseDatasetDataMediaMeta(item.metadata)
              })) satisfies SearchDataResponseQuoteListItemType[]
            )
          );
          expect(rebuiltGroups).toHaveLength(2);
          expect(rebuiltGroups[0]).toMatchObject({
            collectionId: videoColId,
            mediaType: 'video',
            segments: [
              { id: videoQuoteId, startSeconds: 10, endSeconds: 40, title: '章节 "A" \\ 介绍' }
            ]
          });
          expect(rebuiltGroups[1]).toMatchObject({
            collectionId: audioColId,
            mediaType: 'audio',
            segments: [{ id: audioQuoteId, startSeconds: 45, endSeconds: 90, title: '语音片段' }]
          });

          const mediaQuoteAuthRows = await repo.listByChatItemDataIds({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: sharedSourceId,
            chatId: 'chat-1',
            chatItemDataIds: [mediaChatItemDataId],
            mode: 'quoteAuth'
          });
          expect(mediaQuoteAuthRows[0].data?.quoteList).toEqual([
            { id: legacyQuoteId, collectionId: 'col-legacy' },
            { id: videoQuoteId, collectionId: videoColId },
            { id: audioQuoteId, collectionId: audioColId }
          ]);
        }

        // 历史 BSON ObjectId 引用在 full / preview / quoteAuth 三种读模式下必须保持一致归一化输出（Mongo）。
        if (backend.dialect === 'mongo') {
          const bsonQuoteId = createEntityId();
          const bsonColId = createEntityId();
          await ctx.insertRawRow({
            table: ChatItemResponseCollectionName,
            row: {
              _id: new Types.ObjectId(createEntityId()),
              teamId: new Types.ObjectId(teamId),
              sourceType: ChatSourceTypeEnum.app,
              appId: new Types.ObjectId(sharedSourceId),
              chatId: 'chat-1',
              chatItemDataId: 'ai-bson',
              data: {
                id: 'bson-search',
                nodeId: 'node-bson',
                moduleName: 'BsonSearch',
                moduleType: FlowNodeTypeEnum.datasetSearchNode,
                quoteList: [
                  {
                    id: new Types.ObjectId(bsonQuoteId),
                    collectionId: new Types.ObjectId(bsonColId),
                    datasetId: 'ds-1',
                    sourceName: 'bson.md',
                    chunkIndex: 0,
                    score: []
                  }
                ]
              },
              time: new Date()
            }
          });
          const [bsonFull, bsonPreview, bsonQuoteAuth] = await Promise.all([
            repo.listByChatItemDataIds({
              sourceType: ChatSourceTypeEnum.app,
              sourceId: sharedSourceId,
              chatId: 'chat-1',
              chatItemDataIds: ['ai-bson'],
              mode: 'full'
            }),
            repo.listByChatItemDataIds({
              sourceType: ChatSourceTypeEnum.app,
              sourceId: sharedSourceId,
              chatId: 'chat-1',
              chatItemDataIds: ['ai-bson'],
              mode: 'preview'
            }),
            repo.listByChatItemDataIds({
              sourceType: ChatSourceTypeEnum.app,
              sourceId: sharedSourceId,
              chatId: 'chat-1',
              chatItemDataIds: ['ai-bson'],
              mode: 'quoteAuth'
            })
          ]);
          for (const rows of [bsonFull, bsonPreview, bsonQuoteAuth]) {
            expect(rows).toHaveLength(1);
            expect(rows[0].data?.quoteList?.[0]).toMatchObject({
              id: bsonQuoteId,
              collectionId: bsonColId
            });
          }
        }

        const skillRows = await repo.listByChatItemDataIds({
          sourceType: ChatSourceTypeEnum.skillEdit,
          sourceId: sharedSourceId,
          chatId: 'chat-1',
          chatItemDataIds: ['ai-1']
        });
        expect(skillRows.map((row) => row.data?.id)).toEqual(['skill-resp']);

        const builderRows = await repo.listByChatItemDataIds({
          sourceType: ChatSourceTypeEnum.workflowBuilder,
          sourceId: sharedSourceId,
          chatId: 'chat-1',
          chatItemDataIds: ['ai-1']
        });
        expect(builderRows).toEqual([]);

        // 外部知识库引用在 full / preview / quoteAuth 三种投影下保持字段隔离（Mongo 验证；OceanBase 独立 PR 适配）：
        // - full 保留完整字段（含 externalTargetFingerprint）
        // - preview 剥离 externalTargetFingerprint 及任意 metadata
        // - quoteAuth 仅返回外部引用鉴权所需最小字段（含 externalTargetFingerprint 与 externalSource.chunkId）
        if (backend.dialect === 'mongo') {
          await repo.createMany({
            items: [
              {
                teamId,
                sourceType: ChatSourceTypeEnum.app,
                sourceId: sharedSourceId,
                chatId: 'chat-1',
                chatItemDataId: 'ai-external',
                data: makeNodeResponse({
                  id: 'ext-search',
                  moduleType: FlowNodeTypeEnum.datasetSearchNode,
                  quoteList: [
                    {
                      id: 'ext-q1',
                      datasetId: 'ds-ext-1',
                      collectionId: 'external:ds-ext-1:doc-1',
                      sourceName: 'Remote Doc.md',
                      q: 'External snippet body',
                      a: '',
                      chunkIndex: 2,
                      score: [],
                      externalTargetFingerprint: 'v1:0123456789abcdef',
                      metadata: { internalTenantSecret: 'must-not-appear-in-preview-or-quoteAuth' },
                      externalSource: {
                        pluginName: 'Dify',
                        documentId: 'doc-1',
                        sourceUrl: 'https://kb.example.com/doc-1',
                        chunkId: 'rc-1',
                        capabilities: { getDocument: true, getChunks: true }
                      }
                    }
                  ]
                })
              }
            ]
          });

          const [extFull, extPreview, extQuoteAuth] = await Promise.all([
            repo.listByChatItemDataIds({
              sourceType: ChatSourceTypeEnum.app,
              sourceId: sharedSourceId,
              chatId: 'chat-1',
              chatItemDataIds: ['ai-external'],
              mode: 'full'
            }),
            repo.listByChatItemDataIds({
              sourceType: ChatSourceTypeEnum.app,
              sourceId: sharedSourceId,
              chatId: 'chat-1',
              chatItemDataIds: ['ai-external'],
              mode: 'preview'
            }),
            repo.listByChatItemDataIds({
              sourceType: ChatSourceTypeEnum.app,
              sourceId: sharedSourceId,
              chatId: 'chat-1',
              chatItemDataIds: ['ai-external'],
              mode: 'quoteAuth'
            })
          ]);

          expect(extFull[0]?.data?.quoteList?.[0]).toMatchObject({
            id: 'ext-q1',
            externalTargetFingerprint: 'v1:0123456789abcdef',
            externalSource: { documentId: 'doc-1' }
          });

          expect(extPreview[0]?.data?.quoteList?.[0]).toMatchObject({
            id: 'ext-q1',
            externalSource: {
              chunkId: 'rc-1',
              capabilities: { getDocument: true, getChunks: true }
            }
          });
          expect(extPreview[0]?.data?.quoteList?.[0]).not.toHaveProperty('q');
          expect(extPreview[0]?.data?.quoteList?.[0]).not.toHaveProperty(
            'externalTargetFingerprint'
          );
          expect(extPreview[0]?.data?.quoteList?.[0]).not.toHaveProperty('metadata');

          expect(extQuoteAuth[0]?.data?.quoteList?.[0]).toEqual({
            id: 'ext-q1',
            datasetId: 'ds-ext-1',
            collectionId: 'external:ds-ext-1:doc-1',
            sourceName: 'Remote Doc.md',
            chunkIndex: 2,
            externalTargetFingerprint: 'v1:0123456789abcdef',
            externalSource: {
              documentId: 'doc-1',
              chunkId: 'rc-1',
              capabilities: { getDocument: true, getChunks: true }
            }
          });
        }
      });

      it('aggregates Signal 4 points across valid, legacy, BSON numeric, missing, null, string, NaN, and Infinity rows', async () => {
        const repo = injectRepo(ChatItemResponseRepoToken);
        const teamId = createEntityId();
        const appId = createEntityId();

        await repo.createMany({
          items: [
            {
              teamId,
              sourceType: ChatSourceTypeEnum.app,
              sourceId: appId,
              chatId: 'chat-points',
              chatItemDataId: 'ai-1',
              data: makeNodeResponse({ id: 'p1', totalPoints: 1.5 })
            },
            {
              teamId,
              sourceType: ChatSourceTypeEnum.app,
              sourceId: appId,
              chatId: 'chat-points',
              chatItemDataId: 'ai-1',
              data: makeNodeResponse({ id: 'p2', totalPoints: 2.25 })
            },
            {
              teamId,
              sourceType: ChatSourceTypeEnum.app,
              sourceId: appId,
              chatId: 'chat-zero',
              chatItemDataId: 'ai-2',
              data: makeNodeResponse({ id: 'p-none' })
            },
            {
              teamId,
              sourceType: ChatSourceTypeEnum.skillEdit,
              sourceId: appId,
              chatId: 'chat-points',
              chatItemDataId: 'ai-skill',
              data: makeNodeResponse({ id: 'p-skill', totalPoints: 999 })
            }
          ]
        });

        // 历史缺 sourceType、BSON Decimal128/Long/Int32 及异常值（Mongo BSON vs OceanBase SQL）
        if (backend.dialect === 'mongo') {
          await ctx.insertRawRow({
            table: ChatItemResponseCollectionName,
            row: {
              _id: new Types.ObjectId(createEntityId()),
              teamId: new Types.ObjectId(teamId),
              appId: new Types.ObjectId(appId),
              chatId: 'chat-points',
              chatItemDataId: 'ai-legacy',
              data: { id: 'p-decimal', totalPoints: mongo.BSON.Decimal128.fromString('0.25') },
              time: new Date()
            }
          });
          await ctx.insertRawRow({
            table: ChatItemResponseCollectionName,
            row: {
              _id: new Types.ObjectId(createEntityId()),
              teamId: new Types.ObjectId(teamId),
              sourceType: ChatSourceTypeEnum.app,
              appId: new Types.ObjectId(appId),
              chatId: 'chat-points',
              chatItemDataId: 'ai-legacy',
              data: { id: 'p-long', totalPoints: mongo.BSON.Long.fromNumber(6) },
              time: new Date()
            }
          });
          for (const badData of [
            { id: 'bad-null', totalPoints: null },
            { id: 'bad-str', totalPoints: '100' },
            { id: 'bad-nan', totalPoints: Number.NaN },
            { id: 'bad-inf', totalPoints: Number.POSITIVE_INFINITY },
            { id: 'bad-ninf', totalPoints: Number.NEGATIVE_INFINITY },
            null
          ]) {
            await ctx.insertRawRow({
              table: ChatItemResponseCollectionName,
              row: {
                _id: new Types.ObjectId(createEntityId()),
                teamId: new Types.ObjectId(teamId),
                sourceType: ChatSourceTypeEnum.app,
                appId: new Types.ObjectId(appId),
                chatId: 'chat-points',
                chatItemDataId: 'ai-dirty',
                data: badData,
                time: new Date()
              }
            });
          }
        } else {
          await repo.createMany({
            items: [
              {
                teamId,
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatId: 'chat-points',
                chatItemDataId: 'ai-legacy',
                data: makeNodeResponse({ id: 'p-decimal', totalPoints: 0.25 })
              },
              {
                teamId,
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatId: 'chat-points',
                chatItemDataId: 'ai-legacy',
                data: makeNodeResponse({ id: 'p-long', totalPoints: 6 })
              }
            ]
          });
        }

        const pointsMap = await repo.sumPointsByChatIds({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatIds: ['chat-points', 'chat-zero', 'chat-missing', 'chat-points'],
          useReadReplica: true
        });
        expect(pointsMap.get('chat-points')).toBeCloseTo(10, 6);
        expect(pointsMap.get('chat-zero')).toBe(0);
        expect(pointsMap.has('chat-missing')).toBe(false);
      });

      it('handles >CHUNK_SIZE (501) chunked create, read, points aggregation, and deletion plus strict empty-chatIds no-op', async () => {
        const repo = injectRepo(ChatItemResponseRepoToken);
        const teamId = createEntityId();
        const appId = createEntityId();
        const totalItems = CHAT_ITEM_RESPONSE_WRITE_CHUNK_SIZE + 1;
        const ids = Array.from({ length: totalItems }, () => createEntityId());
        const chatIds = Array.from({ length: totalItems }, (_, i) => `chunk-chat-${i}`);
        const dataIds = Array.from({ length: totalItems }, (_, i) => `chunk-data-${i}`);

        const inserted = await repo.createMany({
          items: ids.map((_id, index) => ({
            _id,
            teamId,
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'chunk-shared-chat',
            chatItemDataId: dataIds[index],
            data: makeNodeResponse({ id: `node-${index}`, totalPoints: 1 })
          }))
        });
        expect(inserted).toBe(totalItems);

        // 跨分片读取 501 个 chatItemDataIds 并保持严格 _id 升序
        const listed = await repo.listByChatItemDataIds({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatId: 'chunk-shared-chat',
          chatItemDataIds: [...dataIds].reverse()
        });
        expect(listed).toHaveLength(totalItems);
        expect(listed.map((row) => row._id)).toEqual(ids);

        // 写入 501 个独立 chatId 测试跨分片汇总与删除
        await repo.createMany({
          items: chatIds.map((chatId, index) => ({
            teamId,
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId,
            chatItemDataId: 'ai-1',
            data: makeNodeResponse({ id: `c-${index}`, totalPoints: 2 })
          }))
        });

        const chunkPoints = await repo.sumPointsByChatIds({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatIds
        });
        expect(chunkPoints.size).toBe(totalItems);
        expect(chunkPoints.get(chatIds[0])).toBe(2);
        expect(chunkPoints.get(chatIds[totalItems - 1])).toBe(2);

        // chatIds: [] 必须严格 no-op，绝不退化为整源删除
        expect(
          await repo.deleteBySource({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatIds: []
          })
        ).toBe(0);

        // 跨分片删除 501 个 chatIds
        const deletedChunk = await repo.deleteBySource({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatIds
        });
        expect(deletedChunk).toBe(totalItems);

        // chunk-shared-chat 仍完好，随后整源清理（省略 chatIds）删清剩余 501 条
        const remaining = await repo.listByChatItemDataIds({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatId: 'chunk-shared-chat',
          chatItemDataIds: [dataIds[0]]
        });
        expect(remaining).toHaveLength(1);

        const deletedSource = await repo.deleteBySource({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId
        });
        expect(deletedSource).toBe(totalItems);
      });

      it('maps duplicate _id to DbUniqueConflictError by default, supports idempotent ignoreDuplicateIds replay, and rejects ignoreDuplicateIds inside tx', async () => {
        const repo = injectRepo(ChatItemResponseRepoToken);
        const teamId = createEntityId();
        const appId = createEntityId();
        const id1 = createEntityId();
        const id2 = createEntityId();
        const id3 = createEntityId();

        await repo.createMany({
          items: [
            {
              _id: id1,
              teamId,
              sourceType: ChatSourceTypeEnum.app,
              sourceId: appId,
              chatId: 'dup-chat',
              chatItemDataId: 'ai-1',
              data: makeNodeResponse({ id: 'n1', totalPoints: 3 })
            }
          ]
        });

        // 默认模式主键冲突映射到 DbUniqueConflictError
        await expect(
          repo.createMany({
            items: [
              {
                _id: id1,
                teamId,
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatId: 'dup-chat',
                chatItemDataId: 'ai-1',
                data: makeNodeResponse({ id: 'n1', totalPoints: 3 })
              }
            ]
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);

        // ignoreDuplicateIds=true 跳过已落库 id1 并写入 id2、id3，避免重复行与积分翻倍
        const replayInserted = await repo.createMany({
          items: [
            {
              _id: id1,
              teamId,
              sourceType: ChatSourceTypeEnum.app,
              sourceId: appId,
              chatId: 'dup-chat',
              chatItemDataId: 'ai-1',
              data: makeNodeResponse({ id: 'n1-slim', totalPoints: 3 })
            },
            {
              _id: id2,
              teamId,
              sourceType: ChatSourceTypeEnum.app,
              sourceId: appId,
              chatId: 'dup-chat',
              chatItemDataId: 'ai-1',
              data: makeNodeResponse({ id: 'n2', totalPoints: 4 })
            },
            {
              _id: id3,
              teamId,
              sourceType: ChatSourceTypeEnum.app,
              sourceId: appId,
              chatId: 'dup-chat',
              chatItemDataId: 'ai-1',
              data: makeNodeResponse({ id: 'n3', totalPoints: 5 })
            }
          ],
          ignoreDuplicateIds: true
        });
        expect(replayInserted).toBe(2);

        const rows = await repo.listByChatItemDataIds({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatId: 'dup-chat',
          chatItemDataIds: ['ai-1']
        });
        expect(rows.map((row) => ({ _id: row._id, id: row.data?.id }))).toEqual([
          { _id: id1, id: 'n1' },
          { _id: id2, id: 'n2' },
          { _id: id3, id: 'n3' }
        ]);
        const points = await repo.sumPointsByChatIds({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatIds: ['dup-chat']
        });
        expect(points.get('dup-chat')).toBe(12);

        // 事务内严禁使用 ignoreDuplicateIds
        await expect(
          runInTransaction(
            (tx) =>
              repo.createMany({
                items: [],
                ignoreDuplicateIds: true,
                tx
              }),
            { repos: [ChatItemResponseRepoToken] }
          )
        ).rejects.toThrow(RangeError);
      });

      it('supports active transaction commit/rollback and ordinary non-tx ClientSession passthrough', async () => {
        const repo = injectRepo(ChatItemResponseRepoToken);
        const teamId = createEntityId();
        const appId = createEntityId();

        // 1. 活跃事务回滚不落库
        await expect(
          runInTransaction(
            async (tx) => {
              await repo.createMany({
                items: [
                  {
                    teamId,
                    sourceType: ChatSourceTypeEnum.app,
                    sourceId: appId,
                    chatId: 'tx-rollback',
                    chatItemDataId: 'ai-1',
                    data: makeNodeResponse({ id: 'rolled-back', totalPoints: 9 })
                  }
                ],
                tx
              });
              throw new Error('force rollback');
            },
            { repos: [ChatItemResponseRepoToken] }
          )
        ).rejects.toThrow('force rollback');

        expect(
          await repo.listByChatItemDataIds({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'tx-rollback',
            chatItemDataIds: ['ai-1']
          })
        ).toEqual([]);

        // 2. 活跃事务提交与事务内删除回滚
        await runInTransaction(
          async (tx) => {
            await repo.createMany({
              items: [
                {
                  teamId,
                  sourceType: ChatSourceTypeEnum.app,
                  sourceId: appId,
                  chatId: 'tx-commit',
                  chatItemDataId: 'ai-1',
                  data: makeNodeResponse({ id: 'committed', totalPoints: 8 })
                }
              ],
              tx
            });
          },
          { repos: [ChatItemResponseRepoToken] }
        );

        await expect(
          runInTransaction(
            async (tx) => {
              const deleted = await repo.deleteBySource({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatIds: ['tx-commit'],
                tx
              });
              expect(deleted).toBe(1);
              throw new Error('rollback delete');
            },
            { repos: [ChatItemResponseRepoToken] }
          )
        ).rejects.toThrow('rollback delete');

        expect(
          await repo.listByChatItemDataIds({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'tx-commit',
            chatItemDataIds: ['ai-1']
          })
        ).toHaveLength(1);

        // 3. 普通非事务 ClientSession（inTransaction() === false）透传不误判为活跃事务
        if (ctx.dialect === 'mongo') {
          const boundModel = getDbRuntime('mongo').bindMongoModel<ChatItemResponseMongoDoc, any>(
            chatItemResponseMongoCollection
          );
          const ordinarySession = await boundModel.db.startSession();
          const managed = createManagedDbSession({
            dialect: 'mongo',
            datasource: 'main',
            nativeTx: ordinarySession
          });
          try {
            expect(ordinarySession.inTransaction()).toBe(false);
            const ordinaryRowId = createEntityId();
            const inserted = await repo.createMany({
              items: [
                {
                  _id: ordinaryRowId,
                  teamId,
                  sourceType: ChatSourceTypeEnum.app,
                  sourceId: appId,
                  chatId: 'ordinary-session',
                  chatItemDataId: 'ai-1',
                  data: makeNodeResponse({ id: 'ordinary', totalPoints: 3 })
                }
              ],
              tx: managed.session
            });
            expect(inserted).toBe(1);
            // 普通非事务会话允许 ignoreDuplicateIds 幂等重放，不误判为活跃事务。
            const replayInserted = await repo.createMany({
              items: [
                {
                  _id: ordinaryRowId,
                  teamId,
                  sourceType: ChatSourceTypeEnum.app,
                  sourceId: appId,
                  chatId: 'ordinary-session',
                  chatItemDataId: 'ai-1',
                  data: makeNodeResponse({ id: 'ordinary', totalPoints: 3 })
                }
              ],
              ignoreDuplicateIds: true,
              tx: managed.session
            });
            expect(replayInserted).toBe(0);
            const deleted = await repo.deleteBySource({
              sourceType: ChatSourceTypeEnum.app,
              sourceId: appId,
              chatIds: ['ordinary-session'],
              tx: managed.session
            });
            expect(deleted).toBe(1);
          } finally {
            managed.dispose('committed');
            await ordinarySession.endSession();
          }
        }
      });

      it('rebinds chatId atomically inside and outside transactions', async () => {
        const repo = injectRepo(ChatItemResponseRepoToken);
        const [teamId, appId] = [createEntityId(), createEntityId()];
        const base = { sourceType: ChatSourceTypeEnum.app, sourceId: appId };

        await repo.createMany({
          items: [
            {
              ...base,
              teamId,
              chatId: 'rebind-old',
              chatItemDataId: 'ai-1',
              data: makeNodeResponse({ id: 'n1', totalPoints: 2 })
            },
            {
              ...base,
              teamId,
              chatId: 'rebind-other',
              chatItemDataId: 'ai-1',
              data: makeNodeResponse({ id: 'n2', totalPoints: 4 })
            }
          ]
        });

        expect(
          await runInTransaction(
            (tx) =>
              repo.rebindChatId({ ...base, oldChatId: 'rebind-old', newChatId: 'rebind-new', tx }),
            { repos: [ChatItemResponseRepoToken] }
          )
        ).toBe(1);

        const list = (chatId: string) =>
          repo.listByChatItemDataIds({ ...base, chatId, chatItemDataIds: ['ai-1'] });
        expect(await list('rebind-old')).toEqual([]);
        expect(await list('rebind-new')).toHaveLength(1);
        expect(await list('rebind-other')).toHaveLength(1);

        if (backend.dialect === 'oceanbase') {
          const obDb = getDbRuntime().getOceanBaseExecutorResolver()({
            datasource: 'main',
            useReadReplica: false
          }) as import('kysely').Kysely<ChatItemResponseDatabase>;
          // Case C4: replay path must strictly reject oversized rows (1406) rather than silently truncating via INSERT IGNORE.
          const realParse = CreateChatItemResponseWriteSchema.parse.bind(
            CreateChatItemResponseWriteSchema
          );
          const parseSpy = vi
            .spyOn(CreateChatItemResponseWriteSchema, 'parse')
            .mockImplementationOnce((input) => ({
              ...realParse(input),
              chatId: 'x'.repeat(4097)
            }));
          try {
            await expect(
              repo.createMany({
                ignoreDuplicateIds: true,
                items: [
                  {
                    ...base,
                    teamId,
                    chatId: 'replay-oversize',
                    chatItemDataId: 'oversize-chat-id-check',
                    data: makeNodeResponse({ id: 'oversize-1', totalPoints: 1 })
                  }
                ]
              })
            ).rejects.toThrow(/Data too long|1406/i);
          } finally {
            parseSpy.mockRestore();
          }

          // Must-Fix 4: >1024 chars chatItemDataId round-trips without 1406 truncation.
          const longChatItemDataId = `__cancelled_${'d'.repeat(1024)}_abcd1234`;
          await repo.createMany({
            items: [
              {
                ...base,
                teamId,
                chatId: 'long-data-id-chat',
                chatItemDataId: longChatItemDataId,
                data: makeNodeResponse({ id: 'long-d-1', totalPoints: 2 })
              }
            ]
          });
          const longRows = await repo.listByChatItemDataIds({
            ...base,
            chatId: 'long-data-id-chat',
            chatItemDataIds: [longChatItemDataId]
          });
          expect(longRows.map((row) => row.chatItemDataId)).toEqual([longChatItemDataId]);
          expect(await repo.deleteBySource({ ...base, chatIds: ['long-data-id-chat'] })).toBe(1);

          // PAD SPACE: sumPointsByChatIds must keep 'pad-chat' and 'pad-chat ' distinct under GROUP BY.
          await repo.createMany({
            items: [
              {
                ...base,
                teamId,
                chatId: 'pad-chat',
                chatItemDataId: 'ai-pad-1',
                data: makeNodeResponse({ id: 'pad-r1', totalPoints: 3 })
              },
              {
                ...base,
                teamId,
                chatId: 'pad-chat ',
                chatItemDataId: 'ai-pad-2',
                data: makeNodeResponse({ id: 'pad-r2', totalPoints: 7 })
              }
            ]
          });
          const padPoints = await repo.sumPointsByChatIds({
            ...base,
            chatIds: ['pad-chat', 'pad-chat ']
          });
          expect(padPoints.get('pad-chat')).toBe(3);
          expect(padPoints.get('pad-chat ')).toBe(7);

          // Case A1: write JSON + backslash + trailing space under NO_BACKSLASH_ESCAPES, read back across modes.
          const strictChatId = 'cir\\id_%_! ';
          const strictDataId = 'cir\\data_%_! ';
          await obDb.connection().execute(async (conn) => {
            const origRow = await sql<{ mode: string }>`SELECT @@SESSION.sql_mode AS mode`.execute(
              conn
            );
            const origMode = String(origRow.rows[0]?.mode ?? '');
            const managed = createManagedDbSession({
              dialect: 'oceanbase',
              datasource: 'main',
              nativeTx: conn
            });
            try {
              await sql`SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',NO_BACKSLASH_ESCAPES')`.execute(
                conn
              );
              await repo.createMany({
                items: [
                  {
                    ...base,
                    teamId,
                    chatId: strictChatId,
                    chatItemDataId: strictDataId,
                    data: makeNodeResponse({
                      id: 'strict-r1',
                      moduleName: 'a\\"b\\c',
                      totalPoints: 2
                    })
                  }
                ],
                tx: managed.session
              });
            } finally {
              await managed.dispose('committed');
              await sql`SET SESSION sql_mode = ${origMode}`.execute(conn);
            }
          });
          const strictRead = await repo.listByChatItemDataIds({
            ...base,
            chatId: strictChatId,
            chatItemDataIds: [strictDataId]
          });
          expect(strictRead).toHaveLength(1);
          expect(strictRead[0]?.chatItemDataId).toBe(strictDataId);
          expect(strictRead[0]?.data?.moduleName).toBe('a\\"b\\c');
          expect(
            await repo.listByChatItemDataIds({
              ...base,
              chatId: strictChatId.trimEnd(),
              chatItemDataIds: [strictDataId]
            })
          ).toEqual([]);

          const noiseRows = Array.from({ length: 80 }, (_, i) => ({
            teamId: createEntityId(),
            sourceType: ChatSourceTypeEnum.app,
            sourceId: createEntityId(),
            chatId: `noise-${i}`,
            chatItemDataId: `d-${i}`,
            data: makeNodeResponse({ id: `n-${i}`, totalPoints: 1 })
          }));
          await repo.createMany({ items: noiseRows });
          const existingReplayId = createEntityId();
          await repo.createMany({
            items: [
              {
                _id: existingReplayId,
                ...base,
                teamId,
                chatId: 'explain-cir',
                chatItemDataId: 'ai-e1',
                data: makeNodeResponse({ id: 'e-1', totalPoints: 4 })
              },
              {
                ...base,
                teamId,
                chatId: 'explain-cir-paged',
                chatItemDataId: 'ai-e2',
                data: makeNodeResponse({ id: 'e-2', totalPoints: 5 })
              },
              {
                ...base,
                teamId,
                chatId: 'explain-cir-del',
                chatItemDataId: 'ai-e3',
                data: makeNodeResponse({ id: 'e-3', totalPoints: 6 })
              }
            ]
          });
          await sql`ANALYZE TABLE chat_item_responses`.execute(obDb);
          const capture = createOceanBaseExplainCapture({
            executor: obDb,
            repoToken: ChatItemResponseRepoToken
          });
          const captured = await capture.captureNonTx(async () => {
            expect(
              await repo.listByChatItemDataIds({
                ...base,
                chatId: 'explain-cir',
                chatItemDataIds: ['ai-e1']
              })
            ).toHaveLength(1);
            expect(
              await repo.listByChatItemDataIds({
                ...base,
                chatId: 'explain-cir',
                chatItemDataIds: ['ai-e1', 'ai-e2'],
                mode: 'preview'
              })
            ).toHaveLength(1);
            expect(
              await repo.listByChatItemDataIds({
                ...base,
                chatId: 'explain-cir',
                chatItemDataIds: ['ai-e1'],
                mode: 'quoteAuth'
              })
            ).toHaveLength(1);
            const pts = await repo.sumPointsByChatIds({
              ...base,
              chatIds: ['explain-cir']
            });
            expect(pts.get('explain-cir')).toBe(4);
            expect(
              await repo.rebindChatId({
                ...base,
                oldChatId: 'explain-cir',
                newChatId: 'explain-cir-new'
              })
            ).toBe(1);
            expect(
              await repo.deleteBySource({
                ...base,
                chatIds: ['explain-cir-del']
              })
            ).toBe(1);
            expect(
              await repo.deleteBySource({
                ...base,
                chatIds: ['explain-cir-paged'],
                limit: 1
              })
            ).toBe(1);
            const existingReplayInserted = await repo.createMany({
              ignoreDuplicateIds: true,
              items: [
                {
                  _id: existingReplayId,
                  ...base,
                  teamId,
                  chatId: 'replay-existing-c4',
                  chatItemDataId: 'ai-existing',
                  data: makeNodeResponse({ id: 'r-existing', totalPoints: 1 })
                },
                {
                  _id: createEntityId(),
                  ...base,
                  teamId,
                  chatId: 'replay-existing-c4',
                  chatItemDataId: 'ai-existing',
                  data: makeNodeResponse({ id: 'r-new', totalPoints: 2 })
                }
              ]
            });
            expect(existingReplayInserted).toBe(1);
          });
          const plans = await capture.explainQueries(captured);
          expect(plans.length).toBeGreaterThanOrEqual(9);
          for (const { sql: qSql, plan } of plans) {
            expect(plan, qSql).not.toMatch(/TABLE FULL SCAN/i);
            expect(plan, qSql).toMatch(
              /fg_cir_src_chat_data_id|PRIMARY|range_key\(\[chat_item_responses\._id\]\)/i
            );
          }
          const idLookupPlans = plans.filter(({ sql: qSql }) =>
            /^\s*select\s+`_id`\s+from\s+`chat_item_responses`\s+where\s+`_id`\s+(?:in|=)/i.test(
              qSql
            )
          );
          expect(idLookupPlans.length).toBeGreaterThanOrEqual(1);
          for (const { sql: qSql, plan } of idLookupPlans) {
            expect(plan, qSql).toMatch(/PRIMARY|range_key\(\[chat_item_responses\._id\]\)/i);
          }
          // Duplicate _id replay inside single batch returns exact inserted count.
          const dupId = createEntityId();
          const newId = createEntityId();
          const replayInserted = await repo.createMany({
            ignoreDuplicateIds: true,
            items: [
              {
                _id: dupId,
                ...base,
                teamId,
                chatId: 'replay-c4',
                chatItemDataId: 'ai-1',
                data: makeNodeResponse({ id: 'r1', totalPoints: 1 })
              },
              {
                _id: dupId,
                ...base,
                teamId,
                chatId: 'replay-c4',
                chatItemDataId: 'ai-1',
                data: makeNodeResponse({ id: 'r1-dup', totalPoints: 9 })
              },
              {
                _id: newId,
                ...base,
                teamId,
                chatId: 'replay-c4',
                chatItemDataId: 'ai-1',
                data: makeNodeResponse({ id: 'r2', totalPoints: 2 })
              }
            ]
          });
          expect(replayInserted).toBe(2);
        }
      });

      it('aligns preview toolRes three-state projection and avoids full data SQL select on OceanBase', async () => {
        const repo = injectRepo(ChatItemResponseRepoToken);
        const teamId = createEntityId();
        const sourceId = createEntityId();
        const base = {
          sourceType: ChatSourceTypeEnum.app,
          sourceId,
          chatId: 'preview-toolres-chat'
        };
        const cite = [{ name: 'Ref', url: 'https://example.com' }];
        const idStr = createEntityId();
        const idEmptyObj = createEntityId();
        const idNullLinks = createEntityId();
        const idArr = createEntityId();
        const idNonObjData = createEntityId();
        const idNumStr = createEntityId();

        await repo.createMany({
          items: [
            {
              _id: idStr,
              ...base,
              teamId,
              chatItemDataId: 'ai-tr',
              data: makeNodeResponse({
                id: 'tr-str',
                moduleName: 'str-node',
                toolRes: 'secret-full-text' as any,
                historyPreview: [{ obj: 'Human' as any, value: 'heavy' }]
              })
            },
            {
              _id: idEmptyObj,
              ...base,
              teamId,
              chatItemDataId: 'ai-tr',
              data: makeNodeResponse({
                id: 'tr-obj',
                moduleName: 'obj-node',
                toolRes: { result: 'secret-obj-output' } as any
              })
            },
            {
              _id: idNullLinks,
              ...base,
              teamId,
              chatItemDataId: 'ai-tr',
              data: makeNodeResponse({
                id: 'tr-null-links',
                toolRes: { result: 'secret', citeLinks: null } as any
              })
            },
            {
              _id: idArr,
              ...base,
              teamId,
              chatItemDataId: 'ai-tr',
              data: makeNodeResponse({
                id: 'tr-arr',
                toolRes: [
                  { result: 'secret-1', citeLinks: cite },
                  { result: 'secret-2' },
                  'scalar-dropped',
                  null,
                  [{ result: 'secret-nested', citeLinks: cite }]
                ] as any
              })
            },
            {
              _id: idNumStr,
              ...base,
              teamId,
              chatItemDataId: 'ai-tr',
              data: makeNodeResponse({
                id: '123',
                moduleName: '{"k":1}',
                toolId: 'true',
                quoteList: [{ id: 'q-1', collectionId: 'col-1', q: 'heavy-q', score: 0.5 } as any]
              })
            }
          ]
        });
        if (backend.dialect === 'mongo') {
          await ctx.insertRawRow({
            table: ChatItemResponseCollectionName,
            row: {
              _id: new Types.ObjectId(idNonObjData),
              teamId: new Types.ObjectId(teamId),
              sourceType: ChatSourceTypeEnum.app,
              appId: new Types.ObjectId(sourceId),
              chatId: base.chatId,
              chatItemDataId: 'ai-tr',
              data: 'not-an-object',
              time: new Date()
            }
          });
        } else {
          await ctx.insertRawRow({
            table: ChatItemResponseTableName,
            row: {
              _id: idNonObjData,
              team_id: teamId,
              source_type: ChatSourceTypeEnum.app,
              app_id: sourceId,
              chat_id: base.chatId,
              chat_item_data_id: 'ai-tr',
              total_points: 0,
              data: JSON.stringify('not-an-object'),
              time: new Date()
            }
          });
        }

        const capturedSqls: string[] = [];
        let previewRows: ChatItemResponsePreviewItemDTO[] = [];
        if (backend.dialect === 'oceanbase') {
          const obDb = getDbRuntime().getOceanBaseExecutorResolver()({
            datasource: 'main',
            useReadReplica: false
          }) as import('kysely').Kysely<ChatItemResponseDatabase>;
          const capture = createOceanBaseExplainCapture({
            executor: obDb,
            repoToken: ChatItemResponseRepoToken
          });
          const captured = await capture.captureNonTx(async () => {
            previewRows = await repo.listByChatItemDataIds({
              ...base,
              chatItemDataIds: ['ai-tr'],
              mode: 'preview'
            });
            await repo.listByChatItemDataIds({
              ...base,
              chatItemDataIds: ['ai-tr'],
              mode: 'quoteAuth'
            });
          });
          capturedSqls.push(...captured.map((p) => p.sql));
          expect(capturedSqls.length).toBeGreaterThanOrEqual(2);
          for (const stmt of capturedSqls) {
            expect(stmt).not.toMatch(
              /select\s+`?_id`?,\s*`?chat_item_data_id`?,\s*`?data`?\s+from/i
            );
          }
        } else {
          previewRows = await repo.listByChatItemDataIds({
            ...base,
            chatItemDataIds: ['ai-tr'],
            mode: 'preview'
          });
        }

        const byId = new Map(previewRows.map((row) => [row._id, row]));
        // String toolRes -> omitted
        expect(byId.get(idStr)?.data).not.toHaveProperty('toolRes');
        expect(byId.get(idStr)?.data).not.toHaveProperty('historyPreview');
        // Object toolRes without citeLinks -> preserved as {}
        expect(byId.get(idEmptyObj)?.data).toHaveProperty('toolRes', {});
        // Object toolRes with citeLinks: null -> preserved
        expect(byId.get(idNullLinks)?.data?.toolRes).toEqual({ citeLinks: null });
        // Array toolRes -> only citeLinks / {} / nested arrays, scalars dropped, result stripped
        expect(byId.get(idArr)?.data?.toolRes).toEqual([
          { citeLinks: cite },
          {},
          [{ citeLinks: cite }]
        ]);
        // Non-object data -> omitted
        expect(byId.get(idNonObjData)).toBeDefined();
        expect(byId.get(idNonObjData)).not.toHaveProperty('data');
        // Scalar JSON strings not double-parsed
        expect(byId.get(idNumStr)?.data?.id).toBe('123');
        expect(byId.get(idNumStr)?.data?.moduleName).toBe('{"k":1}');
        expect(byId.get(idNumStr)?.data?.toolId).toBe('true');
        expect(byId.get(idNumStr)?.data?.quoteList?.[0]).not.toHaveProperty('q');
      });

      it('preserves multi-element quoteList and toolRes order on both engines without derived-table ORDER BY', async () => {
        const repo = injectRepo(ChatItemResponseRepoToken);
        const teamId = createEntityId();
        const sourceId = createEntityId();
        const chatId = 'ordered-json-arrayagg-chat';
        const dataId = 'ai-ordered-1';
        const orderedQuotes = Array.from({ length: 8 }, (_, idx) => ({
          id: `q-${idx}`,
          collectionId: `col-${idx}`,
          sourceName: `doc-${idx}.md`,
          chunkIndex: idx,
          score: [] as Array<{ type: string; value: number; index: number }>,
          q: `heavy-${idx}`
        }));
        const orderedToolRes = Array.from({ length: 8 }, (_, idx) => ({
          citeLinks: [{ name: `L${idx}`, url: `https://example.com/${idx}` }],
          result: `secret-${idx}`
        }));

        await repo.createMany({
          items: [
            {
              teamId,
              sourceType: ChatSourceTypeEnum.app,
              sourceId,
              chatId,
              chatItemDataId: dataId,
              data: makeNodeResponse({
                id: 'resp-ordered',
                quoteList: orderedQuotes,
                toolRes: orderedToolRes
              })
            }
          ]
        });

        const [preview] = await repo.listByChatItemDataIds({
          sourceType: ChatSourceTypeEnum.app,
          sourceId,
          chatId,
          chatItemDataIds: [dataId],
          mode: 'preview'
        });
        expect(preview?.data?.quoteList?.map((item) => item.id)).toEqual(
          orderedQuotes.map((item) => item.id)
        );
        expect(preview?.data?.toolRes).toEqual(
          orderedToolRes.map((item) => ({ citeLinks: item.citeLinks }))
        );

        const [quoteAuth] = await repo.listByChatItemDataIds({
          sourceType: ChatSourceTypeEnum.app,
          sourceId,
          chatId,
          chatItemDataIds: [dataId],
          mode: 'quoteAuth'
        });
        expect(quoteAuth?.data?.quoteList?.map((item) => item.id)).toEqual(
          orderedQuotes.map((item) => item.id)
        );
      });

      (backend.dialect === 'mongo' ? it : it.skip)(
        'supports targeted _id reads with tenant isolation, tx rollback, 501-row chunking & fail-closed guards',
        async () => {
          const repo = injectRepo(ChatItemResponseRepoToken);
          expect(repo.listTargetedByChatItemDataId).toBeDefined();
          const listTargeted = repo.listTargetedByChatItemDataId!.bind(repo);
          const [teamId, otherTeamId, appId, skillId] = Array.from({ length: 4 }, createEntityId);
          const key = { chatId: 'chat-tgt-1', chatItemDataId: 'ai-tgt-1' };
          const h = (s: string) => `6770a000${s}`;
          const [r1, r2] = [h('1000000001000001'), h('1000000001000002')];
          const [rO, rS] = [h('1000000001000009'), h('2000000001000001')];
          const Src = ChatSourceTypeEnum;
          const appS = { teamId, sourceType: Src.app, sourceId: appId, ...key };
          const skS = { teamId, sourceType: Src.skillEdit, sourceId: skillId, ...key };
          const nd = (id: string) => makeNodeResponse({ id });
          const row = (_id: string, id: string) => ({ _id, ...appS, data: nd(id) });
          type Args = Parameters<typeof listTargeted>[0];
          const tq = (r: string, c: number) => ({
            rowIds: [r],
            expectedLatestRowId: r,
            expectedRowCount: c
          });
          const baseQ = { ...appS, ...tq(r2, 2) };
          const q = (ov?: Partial<Args>) => listTargeted({ ...baseQ, ...ov });
          const stale = async (ov?: Partial<Args>) =>
            expect(await q(ov)).toEqual({ status: 'stale' });
          const ids = (res: Awaited<ReturnType<typeof q>>) =>
            res.status === 'ok' ? res.rows.map((r) => r._id) : [];
          const otherRow = { _id: rO, ...appS, teamId: otherTeamId, data: nd('other') };
          const skRow = { _id: rS, ...skS, data: nd('skill-1') };
          await repo.createMany({ items: [row(r1, 'n1'), row(r2, 'n2'), otherRow, skRow] });
          // Tenant isolation (M-DAL-TEAM): same source/chat/item under otherTeamId is invisible.
          const up = { teamId: teamId.toUpperCase(), rowIds: [r2, r1] };
          expect(ids(await q({ ...up, expectedLatestRowId: r2.toUpperCase() }))).toEqual([r1, r2]);
          await stale({ teamId: otherTeamId });
          await stale({ rowIds: [rO] });
          await stale(tq(rO, 3));
          const oRes = await q({ teamId: otherTeamId, ...tq(rO, 1) });
          const sRes = await q({ ...skS, ...tq(rS, 1) });
          expect([ids(oRes), ids(sRes)]).toEqual([[rO], [rS]]);
          // Fail-closed (M-DAL-1): bad tx MUST throw BEFORE invalid-input early returns.
          const mk = (dialect: 'mongo' | 'oceanbase', datasource: 'main' | 'log') =>
            createManagedDbSession({ dialect, datasource, nativeTx: {} });
          const badSess = [mk('mongo', 'main'), mk('oceanbase', 'main'), mk('mongo', 'log')];
          badSess[0].dispose();
          const b1: Array<Partial<Args>> = [{ teamId: 'bad' }, { sourceId: 'bad' }, { chatId: '' }];
          const b2: Array<Partial<Args>> = [
            { rowIds: [] },
            { expectedLatestRowId: 'bad' },
            { rowIds: [r1, r2], expectedRowCount: 1 }
          ];
          const badIn = [...b1, ...b2];
          try {
            for (const m of badSess)
              for (const x of [{}, ...badIn])
                await expect(q({ ...x, tx: m.session })).rejects.toThrow(DbConfigurationError);
          } finally {
            badSess.slice(1).forEach((m) => m.dispose());
          }
          for (const input of badIn) await stale(input);
          // Active tx isolation & rollback without error swallowing (M-DAL-TX).
          const [txR, rollbackError] = [h('ff00000001000009'), new Error('intentional rollback')];
          const txQ = tq(txR, 3);
          await expect(
            runInTransaction(async (tx) => {
              await repo.createMany({ items: [row(txR, 'tx-node')], tx });
              expect(ids(await q({ ...txQ, tx }))).toEqual([txR]);
              throw rollbackError;
            })
          ).rejects.toBe(rollbackError);
          await stale(txQ);
          // 501-row reverse-order chunking contract (500 + 1 chunks, M-DAL-CHUNK).
          const pad = (i: number) => h(`5010000000${String(i + 1).padStart(6, '0')}`);
          const ids501 = Array.from({ length: 501 }, (_, i) => pad(i));
          const s501 = { ...appS, chatItemDataId: 'ai-tgt-501' };
          const items501 = ids501.map((_id, i) => ({ _id, ...s501, data: nd(`c-${i}`) }));
          await repo.createMany({ items: items501 });
          const q501 = { ...s501, rowIds: [...ids501].reverse(), expectedRowCount: 501 };
          expect(ids(await listTargeted({ ...q501, expectedLatestRowId: ids501[500] }))).toEqual(
            ids501
          );
          // M-VER-1: missing rowId or appended row returns stale.
          await stale({ rowIds: [createEntityId()] });
          await repo.createMany({ items: [row(h('0100000001000004'), 'n4')] });
          await stale();
        }
      );

      if (backend.dialect === 'mongo') {
        it('persists offloadKey and enforces active-tx lightweight deleteBySourceWithOffloadKeys', async () => {
          const repo = injectRepo(ChatItemResponseRepoToken);
          expect(repo.deleteBySourceWithOffloadKeys).toEqual(expect.any(Function));
          expect(repo.exceedsWriteRowSizeLimit).toEqual(expect.any(Function));
          const teamId = createEntityId();
          const sourceId = createEntityId();
          const otherSourceId = createEntityId();
          const row1Id = createEntityId();
          const row2Id = createEntityId();
          const keyA = `chat-response-offload/app/${sourceId}/response/${row1Id}.json.gz`;
          const keyB = `chat-response-offload/app/${sourceId}/response/${row2Id}.json.gz`;
          const kOther = `chat-response-offload/app/${otherSourceId}/response/other.json.gz`;
          const kKeep = `chat-response-offload/app/${sourceId}/response/keep.json.gz`;
          const kC1 = `chat-response-offload/app/${sourceId}/response/chunk1.json.gz`;
          const kC2 = `chat-response-offload/app/${sourceId}/response/chunk2.json.gz`;
          const mkItem = (p: {
            _id?: string;
            sid?: string;
            cid: string;
            did: string;
            key: string;
            data?: ReturnType<typeof makeNodeResponse>;
          }) => ({
            ...(p._id ? { _id: p._id } : {}),
            teamId,
            sourceType: ChatSourceTypeEnum.app,
            sourceId: p.sid ?? sourceId,
            chatId: p.cid,
            chatItemDataId: p.did,
            data: p.data ?? makeNodeResponse({ id: p.did }),
            offloadKey: p.key
          });

          // Pre-commit >limit target rows (5) + interference row (other sourceId) BEFORE tx so EXPLAIN sees real docs
          await repo.createMany({
            items: [
              mkItem({ _id: row1Id, cid: 'chat-offload-1', did: 'ai-1', key: keyA }),
              mkItem({ _id: row2Id, cid: 'chat-offload-2', did: 'ai-2', key: keyB }),
              mkItem({ sid: otherSourceId, cid: 'chat-offload-1', did: 'ai-o', key: kOther }),
              mkItem({ cid: 'chat-keep', did: 'ai-keep', key: kKeep }),
              mkItem({ cid: 'chat-page-a', did: 'ai-pa', key: kC1 }),
              mkItem({ cid: 'chat-chunk-501', did: 'ai-c501', key: kC2 })
            ]
          });

          const [fullRow] = await repo.listByChatItemDataIds({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: 'chat-offload-1',
            chatItemDataIds: ['ai-1'],
            mode: 'full'
          });
          expect(fullRow?.offloadKey).toBe(keyA);
          const model = getDbRuntime('mongo').bindMongoModel<
            ChatItemResponseMongoDoc,
            import('mongoose').Model<ChatItemResponseMongoDoc>
          >(chatItemResponseMongoCollection);
          const dirtyBase = {
            teamId: new Types.ObjectId(teamId),
            sourceType: ChatSourceTypeEnum.app,
            appId: new Types.ObjectId(sourceId),
            chatId: 'chat-dirty',
            chatItemDataId: 'ai-dirty'
          };
          await model.collection.insertMany(
            [undefined, null, '', '   ', 123].map((v, i) => ({
              _id: new Types.ObjectId(),
              ...dirtyBase,
              data: makeNodeResponse({ id: `d-${i}` }),
              ...(v !== undefined ? { offloadKey: v } : {})
            }))
          );
          const dirtyRows = await repo.listByChatItemDataIds({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: 'chat-dirty',
            chatItemDataIds: ['ai-dirty'],
            mode: 'full'
          });
          expect([
            dirtyRows.length,
            dirtyRows.slice(0, 2).every((r) => !('offloadKey' in r)),
            dirtyRows.slice(2).map((r) => r.offloadKey),
            CreateChatItemResponseWriteSchema.safeParse(
              mkItem({ cid: 'c-ws', did: 'd-ws', key: '   ' })
            ).success
          ]).toEqual([5, true, ['', '   ', ''], false]);

          // Fail-closed: rejects non-active tx & foreign dialect tx BEFORE invalid sourceId/limit/empty chatIds
          const inactiveTx = createManagedDbSession({
            dialect: 'mongo',
            datasource: 'main',
            nativeTx: { inTransaction: () => false }
          }).session;
          const foreignTx = createManagedDbSession({
            dialect: 'oceanbase',
            datasource: 'main',
            nativeTx: {}
          }).session;
          for (const badTx of [inactiveTx, foreignTx]) {
            for (const extra of [
              { sourceId, limit: 10 },
              { sourceId: 'not-an-object-id', limit: 10 },
              { sourceId, limit: 0 },
              { sourceId, chatIds: [] as string[], limit: 10 }
            ]) {
              await expect(
                repo.deleteBySourceWithOffloadKeys!({
                  sourceType: ChatSourceTypeEnum.app,
                  ...extra,
                  tx: badTx
                })
              ).rejects.toThrow(DbConfigurationError);
            }
          }

          await runInTransaction(
            async (tx) => {
              const del = (p: { sourceId?: string; chatIds?: string[]; limit?: number }) =>
                repo.deleteBySourceWithOffloadKeys!({
                  sourceType: ChatSourceTypeEnum.app,
                  sourceId: p.sourceId ?? sourceId,
                  limit: p.limit ?? 10,
                  ...(p.chatIds ? { chatIds: p.chatIds } : {}),
                  tx
                });
              for (const badLimit of [0, 2001]) {
                await expect(del({ limit: badLimit })).rejects.toThrow(RangeError);
              }
              expect([
                await del({ sourceId: 'not-an-object-id' }),
                await del({ chatIds: [] }),
                await del({ chatIds: ['chat-dirty'] })
              ]).toEqual([
                { deletedCount: 0, keys: [] },
                { deletedCount: 0, keys: [] },
                { deletedCount: 5, keys: [] }
              ]);

              const target501 = [
                'chat-offload-1',
                ...Array.from({ length: 499 }, (_, i) => `chat-pad-${i}`),
                'chat-chunk-501'
              ];
              const chunkQ = await captureAndExplainMongoQuery({
                model,
                method: 'find',
                run: async () => {
                  const chunkDel = await del({ chatIds: target501 });
                  expect(chunkDel.deletedCount).toBe(2);
                  expect(chunkDel.keys.sort()).toEqual([keyA, kC2].sort());
                }
              });
              const assertPlan = (q: typeof chunkQ, maxKeys = 2) => {
                expect([q.projection, q.explain.hasCollscan, q.explain.hasSort]).toEqual([
                  { _id: 1, offloadKey: 1 },
                  false,
                  false
                ]);
                expect(
                  q.explain.usesIndex('appId_1_chatId_1_chatItemDataId_1__id_1') ||
                    q.explain.usesIndex('sourceType_1_appId_1_chatId_1_chatItemDataId_1__id_1')
                ).toBe(true);
                const st = q.explain.explain.executionStats;
                expect(st.totalDocsExamined).toBeLessThanOrEqual(2);
                expect(st.totalKeysExamined).toBeLessThanOrEqual(maxKeys);
              };
              assertPlan(chunkQ, 4);

              let p1Keys: string[] = [];
              const p1Q = await captureAndExplainMongoQuery({
                model,
                method: 'find',
                run: async () => {
                  const p1 = await del({ limit: 2 });
                  expect(p1.deletedCount).toBe(2);
                  p1Keys = p1.keys;
                }
              });
              assertPlan(p1Q);

              const p2 = await repo.deleteBySourceWithOffloadKeys!({
                sourceType: ChatSourceTypeEnum.app,
                sourceId,
                limit: 2,
                tx
              });
              expect(p2.deletedCount).toBe(1);
              expect([...new Set([...p1Keys, ...p2.keys])].sort()).toEqual(
                [keyB, kC1, kKeep].sort()
              );
              expect(
                await repo.listByChatItemDataIds({
                  sourceType: ChatSourceTypeEnum.app,
                  sourceId: otherSourceId,
                  chatId: 'chat-offload-1',
                  chatItemDataIds: ['ai-o'],
                  tx
                })
              ).toHaveLength(1);
            },
            { repos: [ChatItemResponseRepoToken] }
          );

          const baseRow = {
            teamId,
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: 'size-check',
            chatItemDataId: 'ai-size',
            data: { id: 'n1', nodeId: 'n1', moduleName: 'M', moduleType: FlowNodeTypeEnum.chatNode }
          };
          const payload1575MiB = 'p'.repeat(16_515_072);
          const row1575MiB = {
            ...baseRow,
            data: {
              ...baseRow.data,
              moduleType: FlowNodeTypeEnum.pluginOutput,
              pluginOutput: { val: payload1575MiB }
            }
          };
          expect(repo.exceedsWriteRowSizeLimit?.(baseRow)).toBe(false);
          expect(repo.exceedsWriteRowSizeLimit?.(row1575MiB)).toBe(false);
          await repo.createMany({ items: [row1575MiB] });
          const read1575 = await repo.listByChatItemDataIds({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: 'size-check',
            chatItemDataIds: ['ai-size']
          });
          expect(read1575).toHaveLength(1);
          expect(read1575[0].data).toMatchObject({ pluginOutput: { val: payload1575MiB } });
          const boundaryRow = {
            _id: createEntityId(),
            teamId,
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: 'size-boundary',
            chatItemDataId: 'ai-boundary',
            time: new Date('2026-12-01T00:00:00.000Z'),
            data: {
              id: 'n-b',
              nodeId: 'n-b',
              moduleName: 'M',
              moduleType: FlowNodeTypeEnum.chatNode,
              textOutput: ''
            }
          };
          const baseBoundaryBytes = mongo.BSON.calculateObjectSize(
            {
              _id: new Types.ObjectId(boundaryRow._id),
              teamId: new Types.ObjectId(boundaryRow.teamId),
              sourceType: boundaryRow.sourceType,
              appId: new Types.ObjectId(boundaryRow.sourceId),
              chatId: boundaryRow.chatId,
              chatItemDataId: boundaryRow.chatItemDataId,
              data: boundaryRow.data,
              time: boundaryRow.time
            },
            { ignoreUndefined: false }
          );
          const maxMinus1Len = 16 * 1024 * 1024 - 1 - baseBoundaryBytes;
          const rowExactMinus1 = {
            ...boundaryRow,
            data: { ...boundaryRow.data, textOutput: 'a'.repeat(maxMinus1Len) }
          };
          expect(repo.exceedsWriteRowSizeLimit?.(rowExactMinus1)).toBe(false);
          expect(await repo.createMany({ items: [rowExactMinus1] })).toBe(1);
          expect(
            repo.exceedsWriteRowSizeLimit?.({
              ...boundaryRow,
              _id: createEntityId(),
              data: { ...boundaryRow.data, textOutput: 'a'.repeat(maxMinus1Len + 1) }
            })
          ).toBe(true);
          expect(
            repo.exceedsWriteRowSizeLimit?.({
              ...boundaryRow,
              _id: createEntityId(),
              data: {
                ...boundaryRow.data,
                textOutput: 'a'.repeat(maxMinus1Len - 4),
                parentId: undefined,
                model: undefined
              }
            })
          ).toBe(true);
          expect(
            repo.exceedsWriteRowSizeLimit?.({
              ...baseRow,
              data: { ...baseRow.data, textOutput: 'x'.repeat(17 * 1024 * 1024) }
            })
          ).toBe(true);
          expect(isDbDocumentTooLargeError({ code: 10334 })).toBe(true);
          expect(isDbDocumentTooLargeError(new Error('BSONObjectTooLarge'))).toBe(true);
          expect(isDbDocumentTooLargeError(new Error('connection reset'))).toBe(false);
        });

        it('verifies Mongo index-filtered version guard, legacy sourceType compat & targeted _id EXPLAIN', async () => {
          const repo = injectRepo(ChatItemResponseRepoToken);
          const listTargeted = repo.listTargetedByChatItemDataId!.bind(repo);
          const [teamId, appId, skillId] = Array.from({ length: 3 }, createEntityId);
          const key = { chatId: 'chat-exp-1', chatItemDataId: 'ai-exp-1' };
          type Doc = ChatItemResponseMongoDoc;
          const model = getDbRuntime('mongo').bindMongoModel<Doc, import('mongoose').Model<Doc>>(
            chatItemResponseMongoCollection
          );
          const [oid, h] = [(id: string) => new Types.ObjectId(id), (s: string) => `6770b000${s}`];
          const [r1, r2] = [h('1000000001000001'), h('1000000001000002')];
          const [r3, rS] = [h('ff00000001000003'), h('2000000001000001')];
          const Src = ChatSourceTypeEnum;
          const appS = { teamId, sourceType: Src.app, sourceId: appId, ...key };
          const skS = { teamId, sourceType: Src.skillEdit, sourceId: skillId, ...key };
          const nd = (id: string) => makeNodeResponse({ id });
          const seed = [
            { _id: r1, ...appS, data: nd('n1') },
            { _id: r2, ...appS, data: nd('n2') },
            { _id: rS, ...skS, data: nd('skill-1') }
          ];
          await repo.createMany({ items: seed });
          const legData = makeNodeResponse({ id: 'n3', textOutput: 'legacy-no-sourceType' });
          const legMeta = { _id: oid(r3), teamId: oid(teamId), appId: oid(appId), ...key };
          await model.collection.insertOne({ ...legMeta, data: legData });
          const appQ = { ...appS, rowIds: [r3, r2], expectedLatestRowId: r3, expectedRowCount: 3 };
          const skQ = { ...skS, rowIds: [rS], expectedLatestRowId: rS, expectedRowCount: 1 };
          type M = 'findOne' | 'countDocuments' | 'find';
          const exp = (method: M, run: () => Promise<unknown>) =>
            captureAndExplainMongoQuery({ model, method, run });
          const check = (res: Awaited<ReturnType<typeof exp>>, allowed: string[]) => {
            expect(res.filter.teamId).toEqual(oid(teamId));
            expect([res.explain.hasCollscan, res.explain.hasSort]).toEqual([false, false]);
            expect(allowed.some((name) => res.explain.usesIndex(name))).toBe(true);
          };
          const [runApp, runSk] = [() => listTargeted(appQ), () => listTargeted(skQ)];
          const appLat = await exp('findOne', async () => {
            const res = await runApp();
            expect(res.status === 'ok' ? res.rows.map((r) => r._id) : []).toEqual([r2, r3]);
          });
          const appCnt = await exp('countDocuments', runApp);
          const appGet = await exp('find', () => listTargeted({ ...appQ, rowIds: [r2] }));
          const [skLat, skCnt] = [await exp('findOne', runSk), await exp('countDocuments', runSk)];
          const appIdx = 'appId_1_chatId_1_chatItemDataId_1__id_1';
          const skIdx = 'sourceType_1_appId_1_chatId_1_chatItemDataId_1__id_1';
          for (const r of [appLat, appCnt]) check(r, [appIdx]);
          for (const r of [skLat, skCnt]) check(r, [skIdx]);
          expect(Array.isArray(appCnt.filter.$or)).toBe(true);
          check(appGet, ['_id_', appIdx]);
          expect(appGet.explain.explain.executionStats?.totalDocsExamined).toBe(1);
          // Delete + append preserves count but changes latestRowId -> stale (M-VER-1).
          await model.collection.deleteOne({ _id: oid(r3) });
          const app5 = { _id: h('ff00000002000005'), ...appS, data: nd('n5') };
          await repo.createMany({ items: [app5] });
          expect(await runApp()).toEqual({ status: 'stale' });
        });
      }

      if (backend.dialect === 'oceanbase') {
        it('uses fg_cir_src_chat_data_id without sort or full scan on interleaved whole-source paged deletes', async () => {
          const repo = injectRepo(ChatItemResponseRepoToken);
          const obDb = getDbRuntime().getOceanBaseExecutorResolver()({
            datasource: 'main',
            useReadReplica: false
          }) as import('kysely').Kysely<ChatItemResponseDatabase>;
          const targetTeamId = createEntityId();
          const targetAppId = createEntityId();
          const sameTenantOtherAppId = createEntityId();
          const otherTeamId = createEntityId();
          const otherTeamAppId = createEntityId();
          const now = new Date('2026-12-01T00:00:00.000Z');

          const makeRow = (teamId: string, appId: string, chatId: string, idx: number) => ({
            _id: createEntityId(),
            team_id: teamId,
            source_type: ChatSourceTypeEnum.app,
            app_id: appId,
            chat_id: Buffer.from(chatId, 'utf8'),
            chat_item_data_id: `cir-d-${idx}`,
            total_points: 1,
            data: sqlOceanBaseJson({ id: `n-${idx}`, totalPoints: 1 }),
            time: now
          });

          const rows: Array<ReturnType<typeof makeRow>> = [];
          const totalTarget = 4001;
          const totalSameTenantOther = 600;
          const totalOtherTenant = 4005;
          for (let i = 0; i < Math.max(totalTarget, totalOtherTenant); i++) {
            if (i < totalTarget) {
              rows.push(makeRow(targetTeamId, targetAppId, `ws-target-${i % 13}`, i));
            }
            if (i < totalSameTenantOther) {
              rows.push(makeRow(targetTeamId, sameTenantOtherAppId, `ws-other-src-${i % 7}`, i));
            }
            if (i < totalOtherTenant) {
              rows.push(makeRow(otherTeamId, otherTeamAppId, `ws-other-tenant-${i % 11}`, i));
            }
          }
          for (let i = 0; i < rows.length; i += 400) {
            await obDb
              .insertInto(ChatItemResponseTableName)
              .values(rows.slice(i, i + 400))
              .execute();
          }
          await sql`ANALYZE TABLE chat_item_responses`.execute(obDb);

          const capture = createOceanBaseExplainCapture({
            executor: obDb,
            repoToken: ChatItemResponseRepoToken
          });
          const page1 = await capture.captureNonTx(async () => {
            expect(
              await repo.deleteBySource({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: targetAppId,
                limit: 2000
              })
            ).toBe(2000);
          });
          const page2 = await capture.captureNonTx(async () => {
            expect(
              await repo.deleteBySource({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: targetAppId,
                limit: 2000
              })
            ).toBe(2000);
          });
          const selectPlans = await capture.explainQueries(
            [...page1, ...page2].filter((q) => /^\s*select\b/i.test(q.sql))
          );
          expect(selectPlans).toHaveLength(2);
          for (const { sql: qSql, plan } of selectPlans) {
            expect(plan, qSql).not.toMatch(/TABLE FULL SCAN/i);
            expect(plan, qSql).toMatch(/fg_cir_src_chat_data_id/i);
            expect(plan, qSql).not.toMatch(/TOP-N SORT|\bSORT\b/i);
          }

          const countByApp = async (appId: string) => {
            const res = await obDb
              .selectFrom(ChatItemResponseTableName)
              .select((eb) => eb.fn.countAll<string>().as('cnt'))
              .where('app_id', '=', appId)
              .executeTakeFirstOrThrow();
            return Number(res.cnt);
          };
          expect(await countByApp(targetAppId)).toBe(1);
          expect(await countByApp(sameTenantOtherAppId)).toBe(totalSameTenantOther);
          expect(await countByApp(otherTeamAppId)).toBe(totalOtherTenant);

          // Single & multi chatIds deleteBySource EXPLAIN must not regress.
          const chatIdAppId = createEntityId();
          await obDb
            .insertInto(ChatItemResponseTableName)
            .values([
              makeRow(targetTeamId, chatIdAppId, 'cid-1', 1),
              makeRow(targetTeamId, chatIdAppId, 'cid-2', 2),
              makeRow(targetTeamId, chatIdAppId, 'cid-3', 3)
            ])
            .execute();
          const cidCaptured = await capture.captureNonTx(async () => {
            expect(
              await repo.deleteBySource({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: chatIdAppId,
                chatIds: ['cid-1'],
                limit: 10
              })
            ).toBe(1);
            expect(
              await repo.deleteBySource({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: chatIdAppId,
                chatIds: ['cid-2', 'cid-3'],
                limit: 10
              })
            ).toBe(2);
          });
          const cidPlans = await capture.explainQueries(cidCaptured);
          expect(cidPlans.length).toBeGreaterThanOrEqual(4);
          for (const { sql: qSql, plan } of cidPlans) {
            expect(plan, qSql).not.toMatch(/TABLE FULL SCAN/i);
            expect(plan, qSql).toMatch(/fg_cir_src_chat_data_id|PRIMARY|range_key/i);
          }
        }, 120_000);
      }
    });
  }
});
