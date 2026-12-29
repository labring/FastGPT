import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { DEFAULT_MONGO_INSERT_CHUNK_SIZE } from '@fastgpt/dal/db/mongo/query';
import { ChatSubagentItemRepoToken } from '@fastgpt/dal/db/repos/chatSubagentItem/repo';
import {
  CHAT_SUBAGENT_ITEM_OCEANBASE_DDL,
  ChatSubagentItemTableName,
  type ChatSubagentItemDatabase
} from '../../../../db/repos/chatSubagentItem/oceanbase/table';
import {
  ChatSubagentRunReadSchema,
  CreateChatSubagentRunWriteSchema,
  type CreateChatSubagentRunWrite
} from '@fastgpt/dal/db/repos/chatSubagentItem/repo.type';
import {
  ChatSubagentItemCollectionName,
  chatSubagentItemMongoCollection,
  type ChatSubagentItemMongoDoc
} from '../../../../db/repos/chatSubagentItem/mongo/schema';
import { sqlOceanBaseJson } from '@fastgpt/dal/db/oceanbase/base';
import { getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  captureAndExplainMongoQuery,
  createContractBackends,
  createMongoTestHarness,
  createOceanBaseExplainCapture,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { sql } from 'kysely';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ChatFileTypeEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';

const makeScope = (overrides: Partial<CreateChatSubagentRunWrite> = {}) => ({
  teamId: createEntityId(),
  subSessionId: createEntityId(),
  targetAppId: createEntityId(),
  rootSourceType: ChatSourceTypeEnum.app,
  rootSourceId: createEntityId(),
  rootChatId: 'chat-main',
  ...overrides
});

const stepWithUndefinedFields: CreateChatSubagentRunWrite['steps'][number] = {
  text: { content: 'done' },
  displayOnly: undefined,
  hideInUI: undefined,
  modelResponseId: undefined,
  tools: [
    {
      id: 'call_1',
      toolName: 'search',
      toolAvatar: '',
      params: '{}',
      response: 'ok',
      functionName: 'search',
      subAgentRef: undefined,
      hideInUI: undefined,
      content: undefined
    }
  ]
};

const makeRun = (
  overrides: Partial<CreateChatSubagentRunWrite> = {}
): CreateChatSubagentRunWrite => ({
  ...makeScope(),
  rootChatItemDataId: 'round-1',
  runSeq: 1,
  status: 'completed',
  input: [{ text: { content: 'Analyze logs' } }],
  steps: [{ text: { content: 'Found 2 errors' } }],
  ...overrides
});

describe('ChatSubagentItemRepository Mongo index & ignoreUndefined guards', () => {
  it('uses both fg_ indexes without COLLSCAN/SORT and strips undefined keys via ignoreUndefined', async () => {
    const harness = await createMongoTestHarness({
      collections: [chatSubagentItemMongoCollection]
    });
    try {
      const repo = injectRepo(ChatSubagentItemRepoToken);
      const scope = makeScope({ rootChatId: 'explain-chat' });
      const src = { sourceType: scope.rootSourceType, sourceId: scope.rootSourceId };

      await repo.insertRun({
        run: makeRun({ ...scope, runSeq: 1, steps: [stepWithUndefinedFields] })
      });
      await repo.insertRun({
        run: makeRun({ ...scope, rootChatItemDataId: 'round-2', runSeq: 2 })
      });

      const model = harness.getModel(chatSubagentItemMongoCollection);
      const rawStep = (
        (await model.collection.findOne({ runSeq: 1 }))?.steps as Array<Record<string, unknown>>
      )?.[0];
      expect(rawStep).not.toHaveProperty('displayOnly');
      expect(rawStep).not.toHaveProperty('hideInUI');
      expect((rawStep?.tools as Array<Record<string, unknown>>)?.[0]).not.toHaveProperty(
        'subAgentRef'
      );
      expect(
        ChatSubagentRunReadSchema.parse({
          ...makeRun({ ...scope, runSeq: 1 }),
          _id: scope.teamId,
          rootSourceType: 'future_source'
        }).rootSourceType
      ).toBe('unknown');
      const { status: _status, ...legacyRun } = makeRun({ ...scope, runSeq: 1 });
      const legacyDoc = { _id: scope.teamId, ...legacyRun };
      const parsedLegacy = ChatSubagentRunReadSchema.parse(legacyDoc);
      expect([parsedLegacy.status, parsedLegacy.createdAt]).toEqual([undefined, undefined]);
      const parsedExplicitNulls = ChatSubagentRunReadSchema.parse({
        ...legacyDoc,
        parentRunSeq: null,
        status: null
      });
      expect([parsedExplicitNulls.parentRunSeq, parsedExplicitNulls.status]).toEqual([
        undefined,
        undefined
      ]);
      expect(
        ChatSubagentRunReadSchema.parse({ ...legacyDoc, status: 'future_status' }).status
      ).toBe('unknown');
      for (const badParentRunSeq of [0, -1, 1.5, 'bad']) {
        expect(
          ChatSubagentRunReadSchema.safeParse({ ...legacyDoc, parentRunSeq: badParentRunSeq })
            .success
        ).toBe(false);
      }
      expect(
        CreateChatSubagentRunWriteSchema.safeParse({
          ...makeRun({ ...scope, runSeq: 1 }),
          rootSourceType: 'future_source'
        }).success
      ).toBe(false);
      expect(
        CreateChatSubagentRunWriteSchema.safeParse({
          ...makeRun({ ...scope, runSeq: 1 }),
          status: 'future_status'
        }).success
      ).toBe(false);
      expect(
        CreateChatSubagentRunWriteSchema.safeParse({
          ...makeRun({ ...scope, runSeq: 1 }),
          parentRunSeq: null
        }).success
      ).toBe(false);
      expect(
        CreateChatSubagentRunWriteSchema.safeParse({
          ...makeRun({ ...scope, runSeq: 1 }),
          status: null
        }).success
      ).toBe(false);
      expect(CreateChatSubagentRunWriteSchema.safeParse(legacyDoc).success).toBe(false);

      const expectIndexed = async (
        method: 'find' | 'findOne' | 'updateMany' | 'deleteMany',
        indexName: string,
        run: () => Promise<unknown>
      ) => {
        const { explain } = await captureAndExplainMongoQuery({ model, method, run });
        expect(explain).toMatchObject({ hasCollscan: false, hasSort: false });
        expect(explain.usesIndex(indexName)).toBe(true);
      };

      await expectIndexed('find', 'fg_sub_item_session_run', () =>
        repo.findRunsBySubSession(scope)
      );
      await expectIndexed('findOne', 'fg_sub_item_session_run', () =>
        repo.findRunsBySubSession({ ...scope, runSeq: 1 })
      );
      await expectIndexed('updateMany', 'fg_sub_item_root_chat', () =>
        repo.rebindChatId({ ...src, oldChatId: 'explain-chat', newChatId: 'explain-chat-2' })
      );
      await expectIndexed('deleteMany', 'fg_sub_item_root_chat', () =>
        repo.deleteBySource({ ...src, chatIds: ['explain-chat-2'] })
      );
    } finally {
      await harness.close();
    }
  });

  it('enforces strict multimodal step validation on write while downgrading unknown persisted enums on read', () => {
    const scope = makeScope();
    const baseTool = {
      id: 'call_1',
      toolName: 'vision',
      toolAvatar: '',
      params: '{}',
      response: 'ok',
      functionName: 'vision'
    };

    const validSteps: CreateChatSubagentRunWrite['steps'] = [
      {
        inputContext: {
          content: [{ type: 'input_audio', input_audio: { data: 'YQ==', format: 'mp3' } }]
        },
        tools: [
          {
            ...baseTool,
            content: [
              {
                type: 'image_url',
                image_url: { url: 'https://example.com/tool.png', detail: 'high' }
              }
            ]
          }
        ],
        tool: {
          ...baseTool,
          content: [
            {
              type: 'image_url',
              image_url: { url: 'https://example.com/legacy.png', detail: 'high' }
            }
          ]
        },
        toolResponses: [
          {
            id: 'call_1',
            response: 'ok',
            content: [
              {
                type: 'image_url',
                image_url: { url: 'https://example.com/resp.png', detail: 'high' }
              }
            ]
          }
        ],
        contextCheckpointTail: [
          {
            role: 'user',
            content: [
              {
                type: 'image_url',
                image_url: { url: 'https://example.com/tail.png', detail: 'high' }
              },
              {
                type: 'file_url',
                url: 'https://example.com/doc.pdf',
                fileType: ChatFileTypeEnum.document
              }
            ]
          }
        ]
      }
    ];
    const validRun = makeRun({ ...scope, steps: validSteps });
    expect(CreateChatSubagentRunWriteSchema.parse(validRun).steps).toEqual(validSteps);
    expect(ChatSubagentRunReadSchema.parse({ _id: scope.teamId, ...validRun }).steps).toEqual(
      validSteps
    );

    const invalidCases = [
      {
        name: 'inputContext input_audio.format="flac"',
        steps: [
          {
            inputContext: {
              content: [{ type: 'input_audio', input_audio: { data: 'YQ==', format: 'flac' } }]
            }
          }
        ],
        expectedReadSteps: [
          {
            inputContext: {
              content: [{ type: 'input_audio', input_audio: { data: 'YQ==', format: undefined } }]
            }
          }
        ]
      },
      {
        name: 'tools image detail="ultra"',
        steps: [
          {
            tools: [
              {
                ...baseTool,
                content: [
                  {
                    type: 'image_url',
                    image_url: { url: 'https://example.com/tool.png', detail: 'ultra' }
                  }
                ]
              }
            ]
          }
        ],
        expectedReadSteps: [
          {
            tools: [
              {
                ...baseTool,
                content: [
                  {
                    type: 'image_url',
                    image_url: { url: 'https://example.com/tool.png', detail: undefined }
                  }
                ]
              }
            ]
          }
        ]
      },
      {
        name: 'deprecated tool image detail="ultra"',
        steps: [
          {
            tool: {
              ...baseTool,
              content: [
                {
                  type: 'image_url',
                  image_url: { url: 'https://example.com/legacy.png', detail: 'ultra' }
                }
              ]
            }
          }
        ],
        expectedReadSteps: [
          {
            tool: {
              ...baseTool,
              content: [
                {
                  type: 'image_url',
                  image_url: { url: 'https://example.com/legacy.png', detail: undefined }
                }
              ]
            }
          }
        ]
      },
      {
        name: 'toolResponses image detail="ultra"',
        steps: [
          {
            toolResponses: [
              {
                id: 'call_1',
                response: 'ok',
                content: [
                  {
                    type: 'image_url',
                    image_url: { url: 'https://example.com/resp.png', detail: 'ultra' }
                  }
                ]
              }
            ]
          }
        ],
        expectedReadSteps: [
          {
            toolResponses: [
              {
                id: 'call_1',
                response: 'ok',
                content: [
                  {
                    type: 'image_url',
                    image_url: { url: 'https://example.com/resp.png', detail: undefined }
                  }
                ]
              }
            ]
          }
        ]
      },
      {
        name: 'contextCheckpointTail fileType="future"',
        steps: [
          {
            contextCheckpointTail: [
              {
                role: 'user',
                content: [
                  {
                    type: 'file_url',
                    url: 'https://example.com/f',
                    fileType: 'future'
                  }
                ]
              }
            ]
          }
        ],
        expectedReadSteps: [
          {
            contextCheckpointTail: [
              {
                role: 'user',
                content: [
                  {
                    type: 'file_url',
                    url: 'https://example.com/f',
                    fileType: undefined
                  }
                ]
              }
            ]
          }
        ]
      }
    ];

    for (const { steps, expectedReadSteps } of invalidCases) {
      const payload = { ...makeRun(scope), steps };
      expect(CreateChatSubagentRunWriteSchema.safeParse(payload).success).toBe(false);
      expect(ChatSubagentRunReadSchema.parse({ _id: scope.teamId, ...payload }).steps).toEqual(
        expectedReadSteps
      );
    }
  });
});

describe('ChatSubagentItemRepository contract', () => {
  const backends = createContractBackends({
    mongoCollections: [chatSubagentItemMongoCollection],
    oceanBaseTables: [ChatSubagentItemTableName],
    oceanBaseDdls: [CHAT_SUBAGENT_ITEM_OCEANBASE_DDL]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(ChatSubagentItemRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      });
      beforeEach(async () => {
        await ctx.clearAll();
      });
      afterAll(async () => {
        await backend.teardown();
      });

      it('rejects foreign-dialect transactions even on early-return inputs', async () => {
        const foreignDialect = backend.dialect === 'oceanbase' ? 'mongo' : 'oceanbase';
        const foreignManaged = createManagedDbSession({
          dialect: foreignDialect,
          datasource: 'main',
          nativeTx: {}
        });
        const scope = makeScope();
        try {
          await expect(
            repo.findRunsBySubSession({
              ...scope,
              subSessionId: 'bad',
              tx: foreignManaged.session
            })
          ).rejects.toThrow(DbConfigurationError);
          await expect(
            repo.deleteBySource({
              sourceType: ChatSourceTypeEnum.app,
              sourceId: 'bad',
              chatIds: [],
              tx: foreignManaged.session
            })
          ).rejects.toThrow(DbConfigurationError);
        } finally {
          await foreignManaged.dispose('aborted');
        }
      });

      it('enforces unique (subSessionId, runSeq), undefined round-trip, sorting, and IDOR isolation', async () => {
        const scope = makeScope();
        const explicitCreatedAt = new Date('2026-01-02T03:04:05.000Z');
        await repo.insertRun({
          run: makeRun({
            ...scope,
            rootChatItemDataId: 'd2',
            runSeq: 2,
            parentRunSeq: 1,
            status: 'stopped',
            createdAt: explicitCreatedAt
          })
        });
        await repo.insertRun({
          run: makeRun({
            ...scope,
            rootChatItemDataId: 'd1',
            runSeq: 1,
            status: 'completed',
            steps: [stepWithUndefinedFields]
          })
        });
        await expect(
          repo.insertRun({ run: makeRun({ ...scope, rootChatItemDataId: 'd1', runSeq: 1 }) })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);

        const runs = await repo.findRunsBySubSession(scope);
        expect(runs.map((r) => [r.runSeq, r.rootChatItemDataId, r.status, r.parentRunSeq])).toEqual(
          [
            [1, 'd1', 'completed', undefined],
            [2, 'd2', 'stopped', 1]
          ]
        );
        expect(runs[0]?.createdAt).toBeInstanceOf(Date);
        expect(runs[1]?.createdAt).toEqual(explicitCreatedAt);
        expect(
          (await repo.findRunsBySubSession({ ...scope, runSeq: 1 }))[0]?.steps[0]?.text?.content
        ).toBe('done');
        expect(await repo.findRunsBySubSession({ ...scope, runSeq: 0 })).toEqual([]);
        expect(await repo.findRunsBySubSession({ ...scope, teamId: createEntityId() })).toEqual([]);
        expect(await repo.findRunsBySubSession({ ...scope, rootChatId: 'other-chat' })).toEqual([]);
        expect(
          await repo.findRunsBySubSession({ ...scope, rootSourceId: createEntityId() })
        ).toEqual([]);

        // WriteSchema caps at 1024 chars (4096B UTF-8 max); physical MEDIUMTEXT also accepts legacy > 4096B rows without ER_DATA_TOO_LONG.
        const maxWriteDataId = '😀'.repeat(1024);
        expect(Buffer.byteLength(maxWriteDataId, 'utf8')).toBe(4096);
        await repo.insertRun({
          run: makeRun({
            ...scope,
            rootChatItemDataId: maxWriteDataId,
            runSeq: 3,
            status: 'completed',
            createdAt: explicitCreatedAt
          })
        });
        const [maxWriteRun] = await repo.findRunsBySubSession({ ...scope, runSeq: 3 });
        expect(maxWriteRun?.rootChatItemDataId).toBe(maxWriteDataId);

        const over4kDataId = `${'中'.repeat(1600)}\\tail `;
        expect(Buffer.byteLength(over4kDataId, 'utf8')).toBeGreaterThan(4096);
        if (backend.dialect === 'mongo') {
          await ctx.insertRawRow({
            table: ChatSubagentItemCollectionName,
            row: {
              _id: new Types.ObjectId(),
              teamId: new Types.ObjectId(scope.teamId),
              subSessionId: new Types.ObjectId(scope.subSessionId),
              targetAppId: new Types.ObjectId(scope.targetAppId),
              rootSourceType: scope.rootSourceType,
              rootSourceId: new Types.ObjectId(scope.rootSourceId),
              rootChatId: scope.rootChatId,
              rootChatItemDataId: over4kDataId,
              runSeq: 4,
              status: 'completed',
              createdAt: explicitCreatedAt,
              input: [],
              steps: []
            }
          });
        } else {
          await ctx.insertRawRow({
            table: ChatSubagentItemTableName,
            row: {
              _id: createEntityId(),
              team_id: scope.teamId,
              sub_session_id: scope.subSessionId,
              target_app_id: scope.targetAppId,
              root_source_type: scope.rootSourceType,
              root_source_id: scope.rootSourceId,
              root_chat_id: scope.rootChatId,
              root_chat_item_data_id: over4kDataId,
              run_seq: 4,
              status: 'completed',
              created_at: explicitCreatedAt,
              input: '[]',
              steps: '[]'
            }
          });
        }
        const [over4kRun] = await repo.findRunsBySubSession({ ...scope, runSeq: 4 });
        expect(over4kRun?.rootChatItemDataId).toBe(over4kDataId);
      });

      it('rolls back transactions and handles corrupted docs (fail-fast single, warn-and-skip list)', async () => {
        const scope = makeScope();
        await expect(
          runInTransaction(
            async (tx) => {
              await repo.insertRun({ run: makeRun({ ...scope, runSeq: 1 }), tx });
              throw new Error('force rollback');
            },
            { repos: [ChatSubagentItemRepoToken] }
          )
        ).rejects.toThrow('force rollback');
        expect(await repo.findRunsBySubSession(scope)).toEqual([]);

        await repo.insertRun({ run: makeRun({ ...scope, runSeq: 1 }) });
        if (backend.dialect === 'mongo') {
          await ctx.insertRawRow({
            table: ChatSubagentItemCollectionName,
            row: {
              _id: new Types.ObjectId(),
              teamId: new Types.ObjectId(scope.teamId),
              subSessionId: new Types.ObjectId(scope.subSessionId),
              targetAppId: new Types.ObjectId(scope.targetAppId),
              rootSourceType: scope.rootSourceType,
              rootSourceId: new Types.ObjectId(scope.rootSourceId),
              rootChatId: scope.rootChatId,
              rootChatItemDataId: 'null-optional-fields-round',
              runSeq: 3,
              parentRunSeq: null,
              status: null,
              input: [],
              steps: []
            }
          });
          await ctx.insertRawRow({
            table: ChatSubagentItemCollectionName,
            row: {
              _id: new Types.ObjectId(),
              teamId: new Types.ObjectId(scope.teamId),
              subSessionId: new Types.ObjectId(scope.subSessionId),
              targetAppId: new Types.ObjectId(scope.targetAppId),
              rootSourceType: scope.rootSourceType,
              rootSourceId: new Types.ObjectId(scope.rootSourceId),
              rootChatId: scope.rootChatId,
              rootChatItemDataId: 'bad-round',
              runSeq: 2,
              input: [],
              steps: 'corrupted-not-an-array'
            }
          });
          await ctx.insertRawRow({
            table: ChatSubagentItemCollectionName,
            row: {
              _id: new Types.ObjectId(),
              teamId: new Types.ObjectId(scope.teamId),
              subSessionId: new Types.ObjectId(scope.subSessionId),
              targetAppId: new Types.ObjectId(scope.targetAppId),
              rootSourceType: scope.rootSourceType,
              rootSourceId: new Types.ObjectId(scope.rootSourceId),
              rootChatId: scope.rootChatId,
              rootChatItemDataId: 'bad-parent-run-seq',
              runSeq: 4,
              parentRunSeq: 0,
              status: 'completed',
              input: [],
              steps: []
            }
          });
        } else {
          const obBase = {
            team_id: scope.teamId,
            sub_session_id: scope.subSessionId,
            target_app_id: scope.targetAppId,
            root_source_type: scope.rootSourceType,
            root_source_id: scope.rootSourceId,
            root_chat_id: scope.rootChatId,
            input: '[]'
          };
          await ctx.insertRawRow({
            table: ChatSubagentItemTableName,
            row: {
              ...obBase,
              _id: createEntityId(),
              root_chat_item_data_id: 'null-optional-fields-round',
              run_seq: 3,
              parent_run_seq: null,
              status: null,
              created_at: null,
              steps: '[]'
            }
          });
          await ctx.insertRawRow({
            table: ChatSubagentItemTableName,
            row: {
              ...obBase,
              _id: createEntityId(),
              root_chat_item_data_id: 'bad-round',
              run_seq: 2,
              steps: JSON.stringify('corrupted-not-an-array')
            }
          });
          await ctx.insertRawRow({
            table: ChatSubagentItemTableName,
            row: {
              ...obBase,
              _id: createEntityId(),
              root_chat_item_data_id: 'bad-parent-run-seq',
              run_seq: 4,
              parent_run_seq: 0,
              status: 'completed',
              steps: '[]'
            }
          });
        }

        const nullOptionalRuns = await repo.findRunsBySubSession({ ...scope, runSeq: 3 });
        expect(nullOptionalRuns).toHaveLength(1);
        expect(Object.hasOwn(nullOptionalRuns[0]!, 'parentRunSeq')).toBe(false);
        expect(Object.hasOwn(nullOptionalRuns[0]!, 'status')).toBe(false);
        expect(Object.hasOwn(nullOptionalRuns[0]!, 'createdAt')).toBe(false);

        const runOne = await repo.findRunsBySubSession({ ...scope, runSeq: 1 });
        expect(runOne).toHaveLength(1);
        expect(Object.hasOwn(runOne[0]!, 'parentRunSeq')).toBe(false);
        expect(runOne[0]?.status).toBe('completed');
        expect(runOne[0]?.createdAt).toBeInstanceOf(Date);

        await expect(repo.findRunsBySubSession({ ...scope, runSeq: 2 })).rejects.toBeInstanceOf(
          DbRecordCorruptedError
        );
        await expect(repo.findRunsBySubSession({ ...scope, runSeq: 4 })).rejects.toBeInstanceOf(
          DbRecordCorruptedError
        );
        expect((await repo.findRunsBySubSession(scope)).map((r) => r.runSeq)).toEqual([1, 3]);
      });

      it('rebinds chatId and deletes by source (empty no-op, chunked chatIds, full source)', async () => {
        const scope = makeScope({ rootChatId: 'old-chat' });
        const otherScope = makeScope({ rootChatId: 'keep-chat' });
        const src = { sourceType: scope.rootSourceType, sourceId: scope.rootSourceId };
        await repo.insertRun({ run: makeRun(scope) });
        await repo.insertRun({ run: makeRun(otherScope) });

        expect(
          await repo.rebindChatId({ ...src, oldChatId: 'old-chat', newChatId: 'old-chat' })
        ).toBe(0);
        expect(
          await repo.rebindChatId({ ...src, oldChatId: 'old-chat', newChatId: 'new-chat' })
        ).toBe(1);
        expect(await repo.findRunsBySubSession({ ...scope, rootChatId: 'new-chat' })).toHaveLength(
          1
        );

        expect(await repo.deleteBySource({ ...src, chatIds: [] })).toBe(0);

        const toObRow = (run: CreateChatSubagentRunWrite) => ({
          _id: createEntityId(),
          team_id: run.teamId,
          sub_session_id: run.subSessionId,
          target_app_id: run.targetAppId,
          root_source_type: run.rootSourceType,
          root_source_id: run.rootSourceId,
          root_chat_id: Buffer.from(run.rootChatId, 'utf8'),
          root_chat_item_data_id: run.rootChatItemDataId,
          run_seq: run.runSeq,
          parent_run_seq: run.parentRunSeq ?? null,
          status: run.status,
          created_at: run.createdAt ?? new Date(),
          input: sqlOceanBaseJson(run.input),
          steps: sqlOceanBaseJson(run.steps)
        });

        const bulkTotal = DEFAULT_MONGO_INSERT_CHUNK_SIZE + 1;
        const bulkChatIds = Array.from({ length: bulkTotal }, (_, idx) => `bulk-${idx}`);
        if (backend.dialect === 'oceanbase') {
          const obDb = getDbRuntime().getOceanBaseExecutorResolver()({
            datasource: 'main',
            useReadReplica: false
          }) as import('kysely').Kysely<ChatSubagentItemDatabase>;
          const bulkRows = bulkChatIds.map((chatId) =>
            toObRow(makeRun({ ...scope, subSessionId: createEntityId(), rootChatId: chatId }))
          );
          for (let i = 0; i < bulkRows.length; i += 100) {
            await obDb
              .insertInto(ChatSubagentItemTableName)
              .values(bulkRows.slice(i, i + 100))
              .execute();
          }
        } else {
          for (let i = 0; i < bulkChatIds.length; i += 50) {
            await Promise.all(
              bulkChatIds.slice(i, i + 50).map((chatId) =>
                repo.insertRun({
                  run: makeRun({ ...scope, subSessionId: createEntityId(), rootChatId: chatId })
                })
              )
            );
          }
        }
        expect(await repo.deleteBySource({ ...src, chatIds: bulkChatIds })).toBe(bulkTotal);
        expect(
          await runInTransaction((tx) => repo.deleteBySource({ ...src, tx }), {
            repos: [ChatSubagentItemRepoToken]
          })
        ).toBe(1);
        expect(await repo.findRunsBySubSession(otherScope)).toHaveLength(1);

        if (backend.dialect === 'oceanbase') {
          const obDb = getDbRuntime().getOceanBaseExecutorResolver()({
            datasource: 'main',
            useReadReplica: false
          }) as import('kysely').Kysely<ChatSubagentItemDatabase>;
          // Case A1: write JSON + backslash + trailing space under NO_BACKSLASH_ESCAPES, read back across modes.
          const strictScope = makeScope({ rootChatId: 'sub\\id_%_! ' });
          const strictDataId = 'sub\\data_%_! ';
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
              await repo.insertRun({
                run: makeRun({
                  ...strictScope,
                  rootChatItemDataId: strictDataId,
                  input: [{ text: { content: 'a\\"b\\c' } }],
                  steps: [{ text: { content: 'x\\"y\\z' } }]
                }),
                tx: managed.session
              });
            } finally {
              await managed.dispose('committed');
              await sql`SET SESSION sql_mode = ${origMode}`.execute(conn);
            }
          });
          const strictRuns = await repo.findRunsBySubSession(strictScope);
          expect(strictRuns).toHaveLength(1);
          expect(Buffer.from(strictRuns[0]!.rootChatId, 'utf8')).toEqual(
            Buffer.from(strictScope.rootChatId, 'utf8')
          );
          expect(strictRuns[0]!.rootChatItemDataId).toBe(strictDataId);
          expect(strictRuns[0]!.input).toEqual([{ text: { content: 'a\\"b\\c' } }]);
          expect(strictRuns[0]!.steps).toEqual([{ text: { content: 'x\\"y\\z' } }]);
          expect(
            await repo.findRunsBySubSession({
              ...strictScope,
              rootChatId: strictScope.rootChatId.trimEnd()
            })
          ).toEqual([]);

          const explainScope = makeScope({ rootChatId: 'explain-ob' });
          const noiseRows = Array.from({ length: 80 }, (_, i) =>
            toObRow(
              makeRun({
                teamId: createEntityId(),
                subSessionId: createEntityId(),
                rootSourceId: createEntityId(),
                rootChatId: `noise-${i}`,
                runSeq: 1
              })
            )
          );
          await obDb.insertInto(ChatSubagentItemTableName).values(noiseRows).execute();
          await repo.insertRun({ run: makeRun({ ...explainScope, runSeq: 1 }) });
          await sql`ANALYZE TABLE chat_subagent_items`.execute(obDb);

          const capture = createOceanBaseExplainCapture({
            executor: obDb,
            repoToken: ChatSubagentItemRepoToken
          });
          const captured = await capture.captureNonTx(async () => {
            expect(await repo.findRunsBySubSession(explainScope)).toHaveLength(1);
            expect(await repo.findRunsBySubSession({ ...explainScope, runSeq: 1 })).toHaveLength(1);
            expect(
              await repo.rebindChatId({
                sourceType: explainScope.rootSourceType,
                sourceId: explainScope.rootSourceId,
                oldChatId: 'explain-ob',
                newChatId: 'explain-ob-2'
              })
            ).toBe(1);
            expect(
              await repo.deleteBySource({
                sourceType: explainScope.rootSourceType,
                sourceId: explainScope.rootSourceId,
                chatIds: ['explain-ob-2']
              })
            ).toBe(1);
          });
          const delScope = makeScope({ rootChatId: 'paged-del-scope' });
          await repo.insertRun({ run: makeRun({ ...delScope, runSeq: 1 }) });
          const delCaptured = await capture.captureNonTx(async () => {
            expect(
              await repo.deleteBySource({
                sourceType: delScope.rootSourceType,
                sourceId: delScope.rootSourceId,
                chatIds: ['paged-del-scope'],
                limit: 10
              })
            ).toBe(1);
          });
          const deleteStmt = delCaptured.find((p) => /^\s*delete\b/i.test(p.sql));
          expect(deleteStmt?.sql).toMatch(/root_chat_id/i);
          expect(deleteStmt?.parameters).toEqual(
            expect.arrayContaining([Buffer.from('paged-del-scope', 'utf8')])
          );
          const plans = await capture.explainQueries([...captured, ...delCaptured]);
          expect(plans.length).toBeGreaterThanOrEqual(6);
          for (const { sql: qSql, plan } of plans) {
            expect(plan, qSql).not.toMatch(/TABLE FULL SCAN/i);
            expect(plan, qSql).toMatch(
              /fg_sub_item_session_run|fg_sub_item_root_chat|PRIMARY|range_key\(\[chat_subagent_items\._id\]\)/i
            );
          }
        }
      });

      if (backend.dialect === 'mongo') {
        it('supports pre-assigned _id/offloadKey, beforeRunSeq index scan, and active-tx deleteBySourceWithOffloadKeys', async () => {
          expect(repo.deleteBySourceWithOffloadKeys).toEqual(expect.any(Function));
          const scope = makeScope();
          const otherSourceId = createEntityId();
          const otherSubSessionId = createEntityId();
          const keepSubSessionId = createEntityId();
          const row1Id = createEntityId();
          const row2Id = createEntityId();
          const key1 = `chat-response-offload/app/${scope.rootSourceId}/subagent/${row1Id}.json.gz`;
          const key2 = `chat-response-offload/app/${scope.rootSourceId}/subagent/${row2Id}.json.gz`;
          const kC501 = `chat-response-offload/app/${scope.rootSourceId}/subagent/c501.json.gz`;
          const kKeep = `chat-response-offload/app/${scope.rootSourceId}/subagent/keep.json.gz`;
          const kOther = `chat-response-offload/app/${otherSourceId}/subagent/other.json.gz`;

          // Pre-commit >limit target rows (4) + interference row (other sourceId) BEFORE tx so EXPLAIN sees real docs
          const insertCommitted = (
            o: Partial<typeof scope> & { _id?: string; runSeq: number; offloadKey: string }
          ) =>
            repo.insertRun({
              run: makeRun({ ...scope, input: [], steps: [], ...o })
            });
          await insertCommitted({ _id: row1Id, runSeq: 1, offloadKey: key1 });
          await insertCommitted({ _id: row2Id, runSeq: 2, offloadKey: key2 });
          await insertCommitted({
            subSessionId: createEntityId(),
            rootChatId: 'chat-chunk-501',
            runSeq: 1,
            offloadKey: kC501
          });
          await insertCommitted({
            subSessionId: keepSubSessionId,
            rootChatId: 'chat-keep',
            runSeq: 1,
            offloadKey: kKeep
          });
          await insertCommitted({
            subSessionId: otherSubSessionId,
            rootSourceId: otherSourceId,
            runSeq: 1,
            offloadKey: kOther
          });

          const model = getDbRuntime('mongo').bindMongoModel<
            ChatSubagentItemMongoDoc,
            import('mongoose').Model<ChatSubagentItemMongoDoc>
          >(chatSubagentItemMongoCollection);
          const { explain: beforeExplain } = await captureAndExplainMongoQuery({
            model,
            method: 'find',
            run: async () => {
              const prior = await repo.findRunsBySubSession({ ...scope, beforeRunSeq: 2 });
              expect(prior).toHaveLength(1);
              expect(prior[0]?._id).toBe(row1Id);
              expect(prior[0]?.offloadKey).toBe(key1);
            }
          });
          expect(beforeExplain.hasCollscan).toBe(false);
          expect(beforeExplain.usesIndex('fg_sub_item_session_run')).toBe(true);
          expect(await repo.findRunsBySubSession({ ...scope, beforeRunSeq: 1 })).toEqual([]);

          // Real-Mongo dirty offloadKey shapes: null/undefined omit, blank/non-string preserve sentinel for 503, Write rejects whitespace, delete omits blank keys
          const dirtySub = createEntityId();
          const dirtyDoc = {
            teamId: new Types.ObjectId(scope.teamId),
            subSessionId: new Types.ObjectId(dirtySub),
            targetAppId: new Types.ObjectId(scope.rootSourceId),
            rootSourceType: scope.rootSourceType,
            rootSourceId: new Types.ObjectId(scope.rootSourceId),
            rootChatId: 'chat-dirty',
            rootChatItemDataId: 'ai-dirty',
            status: 'completed',
            input: [],
            steps: []
          };
          await model.collection.insertMany(
            [undefined, null, '', '   ', 123].map((v, i) => ({
              _id: new Types.ObjectId(),
              ...dirtyDoc,
              runSeq: i + 1,
              ...(v !== undefined ? { offloadKey: v } : {})
            }))
          );
          const dirtyRuns = await repo.findRunsBySubSession({
            ...scope,
            rootChatId: 'chat-dirty',
            subSessionId: dirtySub
          });
          expect([
            dirtyRuns.length,
            dirtyRuns.slice(0, 2).every((r) => !('offloadKey' in r)),
            dirtyRuns.slice(2).map((r) => r.offloadKey),
            CreateChatSubagentRunWriteSchema.safeParse({
              ...scope,
              targetAppId: scope.rootSourceId,
              rootChatItemDataId: 'ai-ws',
              runSeq: 1,
              status: 'completed',
              input: [],
              steps: [],
              offloadKey: '   '
            }).success
          ]).toEqual([5, true, ['', '   ', ''], false]);

          // Fail-closed guards: non-active tx & foreign tx rejected BEFORE invalid sourceId/limit/empty chatIds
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
              { sourceId: scope.rootSourceId, limit: 10 },
              { sourceId: 'not-an-object-id', limit: 10 },
              { sourceId: scope.rootSourceId, limit: 0 },
              { sourceId: scope.rootSourceId, chatIds: [] as string[], limit: 10 }
            ]) {
              await expect(
                repo.deleteBySourceWithOffloadKeys!({
                  sourceType: scope.rootSourceType,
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
                  sourceType: scope.rootSourceType,
                  sourceId: p.sourceId ?? scope.rootSourceId,
                  limit: p.limit ?? 10,
                  ...(p.chatIds ? { chatIds: p.chatIds } : {}),
                  tx
                });
              await expect(del({ limit: 2001 })).rejects.toThrow(RangeError);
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
                scope.rootChatId,
                ...Array.from({ length: 499 }, (_, i) => `chat-pad-${i}`),
                'chat-chunk-501'
              ];
              const { projection, explain: p1Explain } = await captureAndExplainMongoQuery({
                model,
                method: 'find',
                run: async () => {
                  const p1 = await repo.deleteBySourceWithOffloadKeys!({
                    sourceType: scope.rootSourceType,
                    sourceId: scope.rootSourceId,
                    chatIds: target501,
                    limit: 2,
                    tx
                  });
                  expect(p1.deletedCount).toBe(2);
                  expect(p1.keys.sort()).toEqual([key1, key2].sort());
                }
              });
              expect(projection).toEqual({ _id: 1, offloadKey: 1 });
              expect(p1Explain.hasCollscan).toBe(false);
              expect(p1Explain.hasSort).toBe(false);
              expect(p1Explain.usesIndex('fg_sub_item_root_chat')).toBe(true);
              expect(p1Explain.explain.executionStats.totalDocsExamined).toBeLessThanOrEqual(2);
              expect(p1Explain.explain.executionStats.totalKeysExamined).toBeLessThanOrEqual(2);

              const p2 = await repo.deleteBySourceWithOffloadKeys!({
                sourceType: scope.rootSourceType,
                sourceId: scope.rootSourceId,
                chatIds: target501,
                limit: 2,
                tx
              });
              expect(p2).toEqual({ deletedCount: 1, keys: [kC501] });
              expect(
                await repo.findRunsBySubSession({
                  ...scope,
                  rootChatId: 'chat-keep',
                  subSessionId: keepSubSessionId,
                  tx
                })
              ).toHaveLength(1);

              // Whole-source paged delete (chatIds: undefined) with EXPLAIN + key recovery; otherSourceId untouched
              const { explain: wholeExplain } = await captureAndExplainMongoQuery({
                model,
                method: 'find',
                run: async () => {
                  const whole = await repo.deleteBySourceWithOffloadKeys!({
                    sourceType: scope.rootSourceType,
                    sourceId: scope.rootSourceId,
                    limit: 2,
                    tx
                  });
                  expect(whole).toEqual({ deletedCount: 1, keys: [kKeep] });
                }
              });
              expect(wholeExplain.hasCollscan).toBe(false);
              expect(wholeExplain.hasSort).toBe(false);
              expect(wholeExplain.usesIndex('fg_sub_item_root_chat')).toBe(true);
              expect(wholeExplain.explain.executionStats.totalDocsExamined).toBeLessThanOrEqual(2);
              expect(wholeExplain.explain.executionStats.totalKeysExamined).toBeLessThanOrEqual(2);
              expect(
                await repo.findRunsBySubSession({
                  ...scope,
                  rootSourceId: otherSourceId,
                  subSessionId: otherSubSessionId,
                  tx
                })
              ).toHaveLength(1);
            },
            { repos: [ChatSubagentItemRepoToken] }
          );
        });
      }

      if (backend.dialect === 'oceanbase') {
        it('uses fg_sub_item_root_chat without sort or full scan on interleaved whole-source paged deletes', async () => {
          const obDb = getDbRuntime().getOceanBaseExecutorResolver()({
            datasource: 'main',
            useReadReplica: false
          }) as import('kysely').Kysely<ChatSubagentItemDatabase>;
          const targetTeamId = createEntityId();
          const targetAppId = createEntityId();
          const targetSourceId = createEntityId();
          const sameTenantOtherSourceId = createEntityId();
          const otherTeamId = createEntityId();
          const otherTeamSourceId = createEntityId();
          const now = new Date('2026-12-01T00:00:00.000Z');

          const makeRow = (
            teamId: string,
            rootSourceId: string,
            rootChatId: string,
            idx: number
          ) => ({
            _id: createEntityId(),
            team_id: teamId,
            sub_session_id: createEntityId(),
            target_app_id: targetAppId,
            root_source_type: ChatSourceTypeEnum.app,
            root_source_id: rootSourceId,
            root_chat_id: Buffer.from(rootChatId, 'utf8'),
            root_chat_item_data_id: `data-${idx}`,
            run_seq: 1,
            parent_run_seq: null,
            status: 'completed',
            created_at: now,
            input: sqlOceanBaseJson([]),
            steps: sqlOceanBaseJson([])
          });

          const rows: Array<ReturnType<typeof makeRow>> = [];
          const totalTarget = 4001;
          const totalSameTenantOther = 600;
          const totalOtherTenant = 4005;
          for (let i = 0; i < Math.max(totalTarget, totalOtherTenant); i++) {
            if (i < totalTarget) {
              rows.push(makeRow(targetTeamId, targetSourceId, `ws-target-${i % 13}`, i));
            }
            if (i < totalSameTenantOther) {
              rows.push(makeRow(targetTeamId, sameTenantOtherSourceId, `ws-other-src-${i % 7}`, i));
            }
            if (i < totalOtherTenant) {
              rows.push(makeRow(otherTeamId, otherTeamSourceId, `ws-other-tenant-${i % 11}`, i));
            }
          }
          for (let i = 0; i < rows.length; i += 400) {
            await obDb
              .insertInto(ChatSubagentItemTableName)
              .values(rows.slice(i, i + 400))
              .execute();
          }
          await sql`ANALYZE TABLE chat_subagent_items`.execute(obDb);

          const capture = createOceanBaseExplainCapture({
            executor: obDb,
            repoToken: ChatSubagentItemRepoToken
          });
          const page1 = await capture.captureNonTx(async () => {
            expect(
              await repo.deleteBySource({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: targetSourceId,
                limit: 2000
              })
            ).toBe(2000);
          });
          const page2 = await capture.captureNonTx(async () => {
            expect(
              await repo.deleteBySource({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: targetSourceId,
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
            expect(plan, qSql).toMatch(/fg_sub_item_root_chat/i);
            expect(plan, qSql).not.toMatch(/TOP-N SORT|\bSORT\b/i);
          }

          const countBySource = async (sourceId: string) => {
            const res = await obDb
              .selectFrom(ChatSubagentItemTableName)
              .select((eb) => eb.fn.countAll<string>().as('cnt'))
              .where('root_source_id', '=', sourceId)
              .executeTakeFirstOrThrow();
            return Number(res.cnt);
          };
          expect(await countBySource(targetSourceId)).toBe(1);
          expect(await countBySource(sameTenantOtherSourceId)).toBe(totalSameTenantOther);
          expect(await countBySource(otherTeamSourceId)).toBe(totalOtherTenant);

          // Single & multi chatIds deleteBySource EXPLAIN must not regress.
          const chatIdSourceId = createEntityId();
          await obDb
            .insertInto(ChatSubagentItemTableName)
            .values([
              makeRow(targetTeamId, chatIdSourceId, 'cid-1', 1),
              makeRow(targetTeamId, chatIdSourceId, 'cid-2', 2),
              makeRow(targetTeamId, chatIdSourceId, 'cid-3', 3)
            ])
            .execute();
          const cidCaptured = await capture.captureNonTx(async () => {
            expect(
              await repo.deleteBySource({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: chatIdSourceId,
                chatIds: ['cid-1'],
                limit: 10
              })
            ).toBe(1);
            expect(
              await repo.deleteBySource({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: chatIdSourceId,
                chatIds: ['cid-2', 'cid-3'],
                limit: 10
              })
            ).toBe(2);
          });
          const cidPlans = await capture.explainQueries(cidCaptured);
          expect(cidPlans.length).toBeGreaterThanOrEqual(4);
          for (const { sql: qSql, plan } of cidPlans) {
            expect(plan, qSql).not.toMatch(/TABLE FULL SCAN/i);
            expect(plan, qSql).toMatch(/fg_sub_item_root_chat|PRIMARY|range_key/i);
          }
        }, 120_000);
      }
    });
  }
});
