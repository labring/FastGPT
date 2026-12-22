import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbRecordCorruptedError, DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { DEFAULT_MONGO_INSERT_CHUNK_SIZE } from '@fastgpt/dal/db/mongo/query';
import { ChatSubagentItemRepoToken } from '@fastgpt/dal/db/repos/chatSubagentItem/repo';
import {
  ChatSubagentRunReadSchema,
  CreateChatSubagentRunWriteSchema,
  type CreateChatSubagentRunWrite
} from '@fastgpt/dal/db/repos/chatSubagentItem/repo.type';
import {
  ChatSubagentItemCollectionName,
  chatSubagentItemMongoCollection
} from '../../../../db/repos/chatSubagentItem/mongo/schema';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertPhase1APureOceanBaseFailClosed,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMongoTestHarness,
  runPhase1AHybridVerification,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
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

describe('ChatSubagentItemRepository Phase 1A topology & index guards', () => {
  it('fails closed in pure OceanBase mode and routes to mongo in hybrid mode', async () => {
    const scope = makeScope();
    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () => injectRepo(ChatSubagentItemRepoToken).findRunsBySubSession(scope),
        () => injectRepo(ChatSubagentItemRepoToken).insertRun({ run: makeRun(scope) })
      ]
    });

    await runPhase1AHybridVerification({
      collections: [chatSubagentItemMongoCollection],
      verify: async ({ foreignOceanBaseSession }) => {
        const repo = injectRepo(ChatSubagentItemRepoToken);
        await runInTransaction(
          async (tx) => {
            expect(tx.dialect).toBe('mongo');
            await repo.insertRun({ run: makeRun(scope), tx });
          },
          { repos: [ChatSubagentItemRepoToken] }
        );
        expect(await repo.findRunsBySubSession(scope)).toHaveLength(1);

        // 即使参数无效也必须先触发异方言会话校验而非早退返回空。
        await expect(
          repo.findRunsBySubSession({ ...scope, subSessionId: 'bad', tx: foreignOceanBaseSession })
        ).rejects.toThrow();
        await expect(
          repo.deleteBySource({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: 'bad',
            chatIds: [],
            tx: foreignOceanBaseSession
          })
        ).rejects.toThrow();
      }
    });
  });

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
  const backends = createContractBackends({ mongoCollections: [chatSubagentItemMongoCollection] });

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

        const nullOptionalRuns = await repo.findRunsBySubSession({ ...scope, runSeq: 3 });
        expect(nullOptionalRuns).toHaveLength(1);
        expect(nullOptionalRuns[0]?.parentRunSeq).toBeUndefined();
        expect(nullOptionalRuns[0]?.status).toBeUndefined();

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

        const bulkTotal = DEFAULT_MONGO_INSERT_CHUNK_SIZE + 1;
        const bulkChatIds = Array.from({ length: bulkTotal }, (_, idx) => `bulk-${idx}`);
        for (let i = 0; i < bulkChatIds.length; i += 50) {
          await Promise.all(
            bulkChatIds.slice(i, i + 50).map((chatId) =>
              repo.insertRun({
                run: makeRun({ ...scope, subSessionId: createEntityId(), rootChatId: chatId })
              })
            )
          );
        }
        expect(await repo.deleteBySource({ ...src, chatIds: bulkChatIds })).toBe(bulkTotal);
        expect(
          await runInTransaction((tx) => repo.deleteBySource({ ...src, tx }), {
            repos: [ChatSubagentItemRepoToken]
          })
        ).toBe(1);
        expect(await repo.findRunsBySubSession(otherScope)).toHaveLength(1);
      });
    });
  }
});
