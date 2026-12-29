import { describe, expect, it, beforeEach, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import type { ChatRepository } from '@fastgpt/dal/db/repos/chat/repo.type';
import { ChatItemResponseRepoToken } from '@fastgpt/dal/db/repos/chatItemResponse/repo';
import {
  CHAT_ITEM_RESPONSE_WRITE_CHUNK_SIZE,
  type ChatItemResponseRepository
} from '@fastgpt/dal/db/repos/chatItemResponse/repo.type';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  DatasetCollectionTypeEnum,
  SearchScoreTypeEnum
} from '@fastgpt/global/core/dataset/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { filterPublicNodeResponseData } from '@fastgpt/global/core/chat/utils';
import {
  ChatHistoryItemResSchema,
  type ChatHistoryItemResType
} from '@fastgpt/global/core/chat/type';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { ChatResponseStorageUnavailableError } from '@fastgpt/service/common/http/apiError';
import {
  buildChatResponseOffloadKey,
  getS3ChatResponseOffloadSource
} from '@fastgpt/service/common/s3/sources/chatResponseOffload';
import {
  clearChatItemResponseCollection,
  findChatItemResponseDocs,
  insertChatItemResponseDocs
} from '@test/utils/chatItemResponseFixture';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { hydrateNodeResponseRows } from '@fastgpt/service/core/chat/offload';
import {
  WorkflowNodeResponseWriter,
  WorkflowPersistenceFatalError,
  composeChatItemResponseData,
  composeNodeResponseDetail,
  createChatItemResponseRows,
  createWorkflowNodeResponseWriter,
  getChatItemResponseData,
  getChatItemResponseRows,
  getNodeResponseChildResponseCount
} from '@fastgpt/service/core/chat/nodeResponseStorage';
import { createAgentNodeResponseCollector } from '@fastgpt/service/core/workflow/dispatch/ai/agent/nodeResponseCollector';
import { createWorkflowEntryNodeResponseSink } from '@fastgpt/service/core/workflow/dispatch/context/nodeResponse';

const chatItemResponseRepoOverrides = vi.hoisted((): Partial<ChatItemResponseRepository> => ({}));
const chatRepoOverrides = vi.hoisted((): Partial<ChatRepository> => ({}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual: createDalRepoContainerMock({
      actual,
      tokenName: 'ChatItemResponseRepository',
      overrides: chatItemResponseRepoOverrides
    }),
    tokenName: 'ChatRepository',
    overrides: chatRepoOverrides
  });
});

const base = {
  teamId: '654a4107c32f3bf5f998452f',
  sourceType: ChatSourceTypeEnum.app,
  sourceId: '67e0d5535c02d1d5cdede71f',
  chatId: 'chat-id',
  chatItemDataId: 'ai-data-id'
};

const dbBase = {
  teamId: base.teamId,
  sourceType: base.sourceType,
  appId: base.sourceId,
  chatId: base.chatId,
  chatItemDataId: base.chatItemDataId
};

const makeResponse = (
  overrides: Partial<ChatHistoryItemResType> &
    Pick<ChatHistoryItemResType, 'id'> & { childTotalPoints?: number }
): ChatHistoryItemResType => ({
  nodeId: overrides.id,
  moduleName: overrides.id,
  moduleType: FlowNodeTypeEnum.agent,
  ...overrides
});

describe('createChatItemResponseRows', () => {
  it('strips synonymMappings alongside q/a in slim quotes and retrieval candidates', async () => {
    const quote = {
      id: 'quote',
      datasetId: 'dataset',
      collectionId: 'collection',
      sourceName: 'source',
      chunkIndex: 0,
      score: [],
      q: 'body',
      synonymMappings: { alias: 'standard' }
    };
    const createMany = vi.fn().mockResolvedValue(1);
    const writer = new WorkflowNodeResponseWriter({
      ...base,
      batchSize: 1,
      repo: { createMany }
    });
    await writer.record([
      makeResponse({
        id: 'search',
        moduleType: FlowNodeTypeEnum.datasetSearchNode,
        quoteList: [quote],
        retrievalResults: [quote]
      })
    ]);
    const response = createMany.mock.calls[0][0].items[0].data;
    expect(response.quoteList?.[0]).not.toHaveProperty('synonymMappings');
    expect(response.retrievalResults?.[0]).not.toHaveProperty('synonymMappings');
    expect(response.quoteList?.[0]).not.toHaveProperty('q');
  });

  it('persists only external locator/capability metadata and fingerprint on quoteList without storing q or arbitrary metadata', async () => {
    const externalQuote = {
      id: 'ext-chunk-1',
      datasetId: 'ext-dataset-id',
      collectionId: 'external:ext-dataset-id:Handbook',
      sourceName: 'Handbook',
      sourceUrl: 'https://docs.example.com/handbook',
      chunkIndex: 0,
      score: [],
      q: 'External readonly quote content',
      isExternalDataset: true,
      remoteDocumentId: 'doc-ext-1',
      canReadExternalSource: true,
      canReadExternalChunk: true,
      canDownloadExternalSource: true,
      externalTargetFingerprint: 'v1:0123456789abcdef0123456789abcdef',
      metadata: { author: 'ops', remoteChunkId: 'seg-1' }
    };
    const createMany = vi.fn().mockResolvedValue(1);
    const writer = new WorkflowNodeResponseWriter({
      ...base,
      batchSize: 1,
      repo: { createMany }
    });
    await writer.record([
      makeResponse({
        id: 'ext-search',
        moduleType: FlowNodeTypeEnum.datasetSearchNode,
        quoteList: [externalQuote],
        retrievalResults: [externalQuote]
      })
    ]);
    const savedQuote = createMany.mock.calls[0][0].items[0].data.quoteList?.[0];
    expect(savedQuote).toMatchObject({
      id: 'ext-chunk-1',
      isExternalDataset: true,
      remoteDocumentId: 'doc-ext-1',
      canReadExternalSource: true,
      canReadExternalChunk: true,
      canDownloadExternalSource: true,
      externalTargetFingerprint: 'v1:0123456789abcdef0123456789abcdef',
      sourceUrl: 'https://docs.example.com/handbook',
      metadata: { remoteChunkId: 'seg-1' }
    });
    expect(savedQuote).not.toHaveProperty('q');
    expect(savedQuote?.metadata).not.toHaveProperty('author');

    const savedCandidate = createMany.mock.calls[0][0].items[0].data.retrievalResults?.[0];
    expect(savedCandidate).toMatchObject({
      id: 'ext-chunk-1',
      isExternalDataset: true,
      sourceName: 'Handbook'
    });
    expect(savedCandidate).not.toHaveProperty('q');
    expect(savedCandidate).not.toHaveProperty('metadata');
    expect(savedCandidate).not.toHaveProperty('sourceUrl');
    expect(savedCandidate).not.toHaveProperty('remoteDocumentId');
    expect(savedCandidate).not.toHaveProperty('canReadExternalSource');
    expect(savedCandidate).not.toHaveProperty('canReadExternalChunk');
    expect(savedCandidate).not.toHaveProperty('canDownloadExternalSource');
    expect(savedCandidate).not.toHaveProperty('externalTargetFingerprint');
  });

  it('preserves collectionType and valid media metadata in slim quotes while dropping q/a and redundant time strings', async () => {
    const mediaQuote = {
      id: 'media-quote',
      datasetId: 'dataset',
      collectionId: 'collection',
      collectionType: DatasetCollectionTypeEnum.video,
      sourceName: 'demo.mp4',
      chunkIndex: 1,
      score: [],
      q: '转写正文',
      a: '',
      metadata: {
        startSeconds: 135,
        endSeconds: 340,
        startTime: '02:15',
        endTime: '05:40',
        title: '章节标题',
        extraUnused: 'should-drop'
      }
    };
    const createMany = vi.fn().mockResolvedValue(1);
    const writer = new WorkflowNodeResponseWriter({
      ...base,
      batchSize: 1,
      repo: { createMany }
    });
    await writer.record([
      makeResponse({
        id: 'search-media',
        moduleType: FlowNodeTypeEnum.datasetSearchNode,
        quoteList: [mediaQuote]
      })
    ]);
    const savedQuote = createMany.mock.calls[0][0].items[0].data.quoteList?.[0];
    expect(savedQuote).not.toHaveProperty('q');
    expect(savedQuote).toMatchObject({
      id: 'media-quote',
      collectionType: DatasetCollectionTypeEnum.video,
      metadata: {
        startSeconds: 135,
        endSeconds: 340,
        title: '章节标题'
      }
    });
    expect(savedQuote.metadata).not.toHaveProperty('startTime');
    expect(savedQuote.metadata).not.toHaveProperty('endTime');
    expect(savedQuote.metadata).not.toHaveProperty('extraUnused');
  });

  it('creates one row per input response and keeps childrenResponses inline', () => {
    const rows = createChatItemResponseRows({
      ...base,
      nodeResponses: [
        makeResponse({
          id: 'root',
          totalPoints: 10,
          toolDetail: [
            makeResponse({
              id: 'tool-child',
              moduleType: FlowNodeTypeEnum.tool,
              totalPoints: 2
            })
          ],
          childrenResponses: [
            makeResponse({
              id: 'child',
              moduleType: FlowNodeTypeEnum.datasetSearchNode,
              totalPoints: 3,
              quoteList: [
                {
                  id: 'quote-1',
                  q: 'question',
                  a: 'answer',
                  datasetId: 'dataset-1',
                  collectionId: 'collection-1',
                  sourceId: 'source-1',
                  sourceName: 'source',
                  chunkIndex: 0,
                  score: []
                }
              ],
              childrenResponses: [
                makeResponse({
                  id: 'grandchild',
                  moduleType: FlowNodeTypeEnum.chatNode,
                  totalPoints: 1
                })
              ]
            })
          ]
        })
      ]
    });

    expect(rows.map((row) => row.data.id)).toEqual(['root']);
    expect(rows.map((row) => row.data.parentId)).toEqual([undefined]);
    expect(rows[0]).toMatchObject({
      ...dbBase,
      data: {
        id: 'root',
        nodeId: 'root',
        moduleType: FlowNodeTypeEnum.agent,
        childResponseCount: 3
      }
    });
    expect(rows[0].data.childResponseCount).toBe(3);
    expect(rows[0].data.childrenResponses?.map((item) => item.id)).toEqual(['child']);
    expect(rows[0].data.toolDetail?.map((item) => item.id)).toEqual(['tool-child']);
    expect(rows[0].data.childrenResponses?.[0].quoteList?.[0]).toMatchObject({
      id: 'quote-1',
      q: 'question',
      a: 'answer'
    });
  });

  it('does not persist childTotalPoints on parent or nested response rows', () => {
    const rows = createChatItemResponseRows({
      ...base,
      nodeResponses: [
        makeResponse({
          id: 'loop',
          moduleType: FlowNodeTypeEnum.loopRun,
          totalPoints: 1,
          childTotalPoints: 2,
          childrenResponses: [
            makeResponse({ id: 'loop-child', totalPoints: 2, childTotalPoints: 3 })
          ]
        }),
        makeResponse({
          id: 'batch',
          moduleType: FlowNodeTypeEnum.parallelRun,
          totalPoints: 3,
          childTotalPoints: 4,
          childrenResponses: [makeResponse({ id: 'batch-child', totalPoints: 4 })]
        })
      ]
    });

    expect(Reflect.get(rows[0].data, 'childTotalPoints')).toBeUndefined();
    expect(
      Reflect.get(rows[0].data.childrenResponses?.[0] ?? {}, 'childTotalPoints')
    ).toBeUndefined();
    expect(rows[0].data.childResponseCount).toBe(1);
    expect(Reflect.get(rows[1].data, 'childTotalPoints')).toBeUndefined();
    expect(rows[1].data.childResponseCount).toBe(1);
  });

  it('generates ids for invalid input without response id', () => {
    const rows = createChatItemResponseRows({
      ...base,
      nodeResponses: [
        {
          nodeId: 'legacy-node',
          moduleName: 'Legacy Node',
          moduleType: FlowNodeTypeEnum.chatNode
        } as ChatHistoryItemResType
      ]
    });

    expect(rows).toHaveLength(1);
    expect(rows[0].data.id).toBeTruthy();
    expect(rows[0].data.nodeId).toBe('legacy-node');
  });

  it('keeps root dataset quote list complete when creating rows', () => {
    const legacyQuoteWithIndexes = {
      id: 'quote-1',
      q: 'full question should not be stored',
      a: 'full answer should not be stored',
      indexes: [{ type: 'qa', dataId: 'data-1', text: 'full question should not be stored' }],
      datasetId: 'dataset-1',
      collectionId: 'collection-1',
      sourceId: 'source-1',
      sourceName: 'source',
      chunkIndex: 0,
      score: []
    };
    const rows = createChatItemResponseRows({
      ...base,
      nodeResponses: [
        makeResponse({
          id: 'dataset-root',
          moduleType: FlowNodeTypeEnum.datasetSearchNode,
          quoteList: [legacyQuoteWithIndexes]
        })
      ]
    });

    expect(rows[0].data.quoteList?.[0]).toMatchObject({
      id: 'quote-1',
      q: 'full question should not be stored',
      a: 'full answer should not be stored',
      indexes: [{ type: 'qa', dataId: 'data-1', text: 'full question should not be stored' }]
    });
  });
});

describe('getNodeResponseChildResponseCount', () => {
  it('keeps legacy child responses without id in child response count', () => {
    const count = getNodeResponseChildResponseCount([
      {
        nodeId: 'legacy-child-a',
        moduleName: 'legacy-child-a',
        moduleType: FlowNodeTypeEnum.chatNode,
        totalPoints: 1
      },
      {
        nodeId: 'legacy-child-b',
        moduleName: 'legacy-child-b',
        moduleType: FlowNodeTypeEnum.chatNode,
        totalPoints: 2,
        childTotalPoints: 3,
        childResponseCount: 1
      }
    ] as ChatHistoryItemResType[]);

    expect(count).toBe(3);
  });

  it('normalizes flat parentId children before counting to avoid double counting descendants', () => {
    const count = getNodeResponseChildResponseCount([
      makeResponse({
        id: 'task-wrapper',
        totalPoints: 3,
        childTotalPoints: 4,
        childResponseCount: 2
      }),
      makeResponse({
        id: 'task-child-a',
        parentId: 'task-wrapper',
        totalPoints: 1
      }),
      makeResponse({
        id: 'task-child-b',
        parentId: 'task-wrapper',
        totalPoints: 3
      })
    ]);

    expect(count).toBe(3);
  });
});

describe('composeNodeResponseDetail', () => {
  it('composes rows into childrenResponses using insertion order', () => {
    const rows = createChatItemResponseRows({
      ...base,
      nodeResponses: [
        makeResponse({
          id: 'root',
          childrenResponses: [
            makeResponse({ id: 'child-1', totalPoints: 1 }),
            makeResponse({ id: 'child-2', totalPoints: 2 })
          ]
        })
      ]
    });

    const result = composeNodeResponseDetail(rows);

    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('root');
    expect(result[0].childrenResponses?.map((item) => item.id)).toEqual(['child-1', 'child-2']);
  });

  it('attaches child rows when they are written before the parent row', () => {
    const childRows = createChatItemResponseRows({
      ...base,
      nodeResponses: [
        makeResponse({
          id: 'child',
          parentId: 'root'
        })
      ]
    });
    const parentRows = createChatItemResponseRows({
      ...base,
      nodeResponses: [makeResponse({ id: 'root' })]
    });

    const result = composeNodeResponseDetail([...childRows, ...parentRows]);

    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('root');
    expect(result[0].childrenResponses?.map((item) => item.id)).toEqual(['child']);
  });

  it('folds append rows by id and parentId after rebuilding childrenResponses', () => {
    const rows = createChatItemResponseRows({
      ...base,
      nodeResponses: [
        makeResponse({
          id: 'interactive-response',
          runningTime: 1,
          childrenResponses: [makeResponse({ id: 'append-child-1' })]
        }),
        makeResponse({
          id: 'interactive-response',
          runningTime: 2,
          childrenResponses: [makeResponse({ id: 'append-child-2' })]
        })
      ]
    });

    const result = composeNodeResponseDetail(rows);

    expect(result).toHaveLength(1);
    expect(result[0].runningTime).toBe(3);
    expect(result[0].childrenResponses?.map((item) => item.id)).toEqual([
      'append-child-1',
      'append-child-2'
    ]);
  });

  it('does not fold rows with the same id under different parentId', () => {
    const rows = createChatItemResponseRows({
      ...base,
      nodeResponses: [
        makeResponse({ id: 'parent-1' }),
        makeResponse({ id: 'parent-2' }),
        makeResponse({
          id: 'shared-child',
          parentId: 'parent-1',
          moduleName: 'Child under parent 1',
          totalPoints: 1
        }),
        makeResponse({
          id: 'shared-child',
          parentId: 'parent-2',
          moduleName: 'Child under parent 2',
          totalPoints: 2
        })
      ]
    });

    const result = composeNodeResponseDetail(rows);

    expect(result).toHaveLength(2);
    expect(result[0].childrenResponses).toEqual([
      expect.objectContaining({
        id: 'shared-child',
        parentId: 'parent-1',
        totalPoints: 1
      })
    ]);
    expect(result[1].childrenResponses).toEqual([
      expect.objectContaining({
        id: 'shared-child',
        parentId: 'parent-2',
        totalPoints: 2
      })
    ]);
  });

  it('skips rows without data or data id', () => {
    expect(
      composeChatItemResponseData({
        rows: [
          {},
          {
            data: {
              nodeId: 'missing-id',
              moduleName: 'Missing Id',
              moduleType: FlowNodeTypeEnum.chatNode
            }
          },
          {
            data: makeResponse({
              id: 'root'
            })
          }
        ]
      })
    ).toEqual([
      expect.objectContaining({
        id: 'root'
      })
    ]);
  });
});

describe('getChatItemResponseData', () => {
  beforeEach(async () => {
    resetDalRepoOverrides(chatItemResponseRepoOverrides);
    await clearChatItemResponseCollection(dbBase);
  });

  it('reads persisted rows before fallback responseData', async () => {
    await insertChatItemResponseDocs([
      {
        ...dbBase,
        data: makeResponse({
          id: 'child',
          parentId: 'root',
          moduleName: 'Child'
        })
      },
      {
        ...dbBase,
        data: makeResponse({
          id: 'root',
          moduleName: 'Root'
        })
      }
    ]);

    const rows = await getChatItemResponseRows(base);
    expect(rows.map((row) => row.data?.id)).toEqual(['child', 'root']);

    await expect(
      getChatItemResponseData({
        ...base,
        fallbackResponseData: [makeResponse({ id: 'fallback' })]
      })
    ).resolves.toEqual([
      expect.objectContaining({
        id: 'root',
        childrenResponses: [
          expect.objectContaining({
            id: 'child',
            parentId: 'root'
          })
        ]
      })
    ]);
  });

  it('uses fallback responseData as-is when there are no rows', async () => {
    const result = await getChatItemResponseData({
      ...base,
      fallbackResponseData: [
        makeResponse({
          id: 'fallback-root',
          childTotalPoints: 10,
          childrenResponses: [
            makeResponse({
              id: 'fallback-child',
              childTotalPoints: 3
            })
          ]
        })
      ]
    });

    expect(result).toEqual([
      expect.objectContaining({
        id: 'fallback-root',
        childTotalPoints: 10,
        childrenResponses: [
          expect.objectContaining({
            id: 'fallback-child',
            childTotalPoints: 3
          })
        ]
      })
    ]);
  });

  it('omits undefined optional fields on Mongo bulk writes so two parallel increments compose cleanly into a valid detail tree', async () => {
    const writer = new WorkflowNodeResponseWriter({
      ...base,
      batchSize: 1
    });

    // 并行节点常显式发布 childrenResponses: undefined；写入必须省略该字段而非落库 BSON null，
    // 否则单条读回违反 ChatHistoryItemResSchema，两条同 id/parentId 增量拼树时 mergeChildResponseList 会抛 current is not iterable。
    await writer.record([
      makeResponse({
        id: 'parallel-1',
        nodeId: 'parallel-node',
        moduleName: 'Parallel Run',
        moduleType: FlowNodeTypeEnum.parallelRun,
        runningTime: 1.2,
        totalPoints: 2,
        childrenResponses: undefined
      }),
      makeResponse({
        id: 'parallel-child-1',
        parentId: 'parallel-1',
        nodeId: 'child-node-1',
        moduleName: 'Child 1',
        moduleType: FlowNodeTypeEnum.chatNode,
        totalPoints: 1
      }),
      makeResponse({
        id: 'parallel-1',
        nodeId: 'parallel-node',
        moduleName: 'Parallel Run',
        moduleType: FlowNodeTypeEnum.parallelRun,
        runningTime: 0.8,
        totalPoints: 3,
        childrenResponses: undefined
      })
    ]);
    await writer.close();

    const rawDocs = await findChatItemResponseDocs(dbBase, { sort: { _id: 1 } });
    expect(rawDocs).toHaveLength(3);
    expect(rawDocs[0].data).not.toHaveProperty('childrenResponses');
    expect(rawDocs[2].data).not.toHaveProperty('childrenResponses');

    const rows = await getChatItemResponseRows(base);
    expect(rows).toHaveLength(3);
    expect(rows[0].data).not.toHaveProperty('childrenResponses');
    expect(ChatHistoryItemResSchema.safeParse(rows[0].data).success).toBe(true);

    const detail = await getChatItemResponseData(base);
    expect(detail).toHaveLength(1);
    expect(ChatHistoryItemResSchema.safeParse(detail[0]).success).toBe(true);
    expect(detail[0]).toMatchObject({
      id: 'parallel-1',
      nodeId: 'parallel-node',
      moduleType: FlowNodeTypeEnum.parallelRun,
      runningTime: 2,
      totalPoints: 5,
      childrenResponses: [
        expect.objectContaining({
          id: 'parallel-child-1',
          parentId: 'parallel-1',
          totalPoints: 1
        })
      ]
    });
  });

  it('merges sparse historical increments from Mongo DAL before applying display defaults, preserving public detail filtering and legacy scalar score', async () => {
    const legacyQuoteId = '68ad85a7463006c963799a01';
    const modernQuoteId = '68ad85a7463006c963799a02';
    const nestedQuoteId = '68ad85a7463006c963799a03';
    const datasetId = '68ad85a7463006c963799a10';
    const collectionId = '68ad85a7463006c963799a20';

    await insertChatItemResponseDocs([
      {
        ...dbBase,
        data: {
          id: 'dataset-search-1',
          nodeId: 'node-dataset-1',
          moduleName: '知识库检索',
          moduleType: FlowNodeTypeEnum.datasetSearchNode,
          runningTime: 1.2,
          totalPoints: 0.5,
          quoteList: [
            {
              id: legacyQuoteId,
              datasetId,
              collectionId,
              sourceId: 'src-1',
              sourceName: 'legacy.md',
              chunkIndex: 0,
              score: 0.9
            },
            {
              id: modernQuoteId,
              datasetId,
              collectionId,
              sourceId: 'src-2',
              sourceName: 'modern.md',
              chunkIndex: 1,
              score: [{ type: SearchScoreTypeEnum.embedding, value: 0.85, index: 0 }]
            }
          ],
          childrenResponses: [
            {
              id: 'nested-dataset-1',
              nodeId: 'nested-node-1',
              moduleName: '嵌套检索',
              moduleType: FlowNodeTypeEnum.datasetSearchNode,
              runningTime: 0.3,
              quoteList: [
                {
                  id: nestedQuoteId,
                  datasetId,
                  collectionId,
                  sourceId: 'src-3',
                  sourceName: 'nested.md',
                  chunkIndex: 2,
                  score: 0.75
                }
              ]
            }
          ]
        }
      },
      {
        ...dbBase,
        data: {
          id: 'dataset-search-1',
          runningTime: 0.5,
          childrenResponses: [
            {
              id: 'nested-dataset-1',
              runningTime: 0.4
            }
          ]
        }
      },
      {
        ...dbBase,
        data: {
          id: 'dataset-search-1',
          moduleType: 'removedLegacyNodeType',
          nodeId: null,
          runningTime: 0.1
        }
      }
    ]);

    // 1. DAL 原始读回保留稀疏持久化形状与历史数值评分，绝不提前填充展示默认值。
    const rows = await getChatItemResponseRows(base);
    expect(rows).toHaveLength(3);
    expect(Reflect.get(rows[0].data?.quoteList?.[0] ?? {}, 'score')).toBe(0.9);
    expect(rows[1].data).toEqual({
      id: 'dataset-search-1',
      runningTime: 0.5,
      childrenResponses: [{ id: 'nested-dataset-1', runningTime: 0.4 }]
    });
    expect(Object.hasOwn(rows[2].data!, 'moduleType')).toBe(false);
    expect(Object.hasOwn(rows[2].data!, 'nodeId')).toBe(false);

    // 2. 完整详情先以稀疏形状合并增量再补展示默认值，真实类型/名称/nodeId/累计耗时与历史 score 全部保留。
    const detail = await getChatItemResponseData(base);
    expect(detail).toHaveLength(1);
    expect(ChatHistoryItemResSchema.safeParse(detail[0]).success).toBe(true);
    expect(detail[0]).toMatchObject({
      id: 'dataset-search-1',
      nodeId: 'node-dataset-1',
      moduleName: '知识库检索',
      moduleType: FlowNodeTypeEnum.datasetSearchNode,
      runningTime: 1.8,
      totalPoints: 0.5,
      quoteList: [
        expect.objectContaining({ id: legacyQuoteId, score: 0.9 }),
        expect.objectContaining({
          id: modernQuoteId,
          score: [{ type: SearchScoreTypeEnum.embedding, value: 0.85, index: 0 }]
        })
      ],
      childrenResponses: [
        expect.objectContaining({
          id: 'nested-dataset-1',
          nodeId: 'nested-node-1',
          moduleName: '嵌套检索',
          moduleType: FlowNodeTypeEnum.datasetSearchNode,
          runningTime: 0.7,
          quoteList: [expect.objectContaining({ id: nestedQuoteId, score: 0.75 })]
        })
      ]
    });

    // 3. 公开分享详情过滤保留该知识库检索节点（不会因提前被 emptyNode 覆盖而从 1 个节点退化为 0 个）。
    const publicDetail = filterPublicNodeResponseData({
      nodeRespones: detail,
      responseDetail: true
    });
    expect(publicDetail).toHaveLength(1);
    expect(publicDetail[0]).toMatchObject({
      moduleType: FlowNodeTypeEnum.datasetSearchNode,
      runningTime: 1.8,
      quoteList: [
        expect.objectContaining({ id: legacyQuoteId, score: 0.9 }),
        expect.objectContaining({
          id: modernQuoteId,
          score: [{ type: SearchScoreTypeEnum.embedding, value: 0.85, index: 0 }]
        })
      ],
      childrenResponses: [
        expect.objectContaining({
          moduleType: FlowNodeTypeEnum.datasetSearchNode,
          runningTime: 0.7,
          quoteList: [expect.objectContaining({ id: nestedQuoteId, score: 0.75 })]
        })
      ]
    });
  });

  it('validates compressTextAgent, increment metrics, and child lists at the read boundary before sparse merging in real MongoDB', async () => {
    await insertChatItemResponseDocs([
      {
        ...dbBase,
        data: {
          id: 'compress-agent-1',
          nodeId: 'node-compress-1',
          moduleName: 'Agent 压缩',
          moduleType: FlowNodeTypeEnum.agent,
          runningTime: 1,
          tokens: 12,
          childTotalPoints: 5,
          llmRequestIds: ['req-1'],
          compressTextAgent: {
            inputTokens: 4,
            outputTokens: 2,
            cacheReadTokens: 1,
            totalPoints: 0.1
          },
          childrenResponses: [
            {
              id: 'child-1',
              nodeId: 'child-node-1',
              moduleName: '子工具',
              moduleType: FlowNodeTypeEnum.tool,
              runningTime: 0.3,
              childTotalPoints: 2
            }
          ]
        }
      },
      {
        ...dbBase,
        data: {
          id: 'compress-agent-1',
          runningTime: 1,
          tokens: 8,
          llmRequestIds: ['req-1', 999, 'req-2'],
          compressTextAgent: {
            inputTokens: 6,
            outputTokens: 3,
            cacheReadTokens: null,
            cacheCreationTokens: 2,
            totalPoints: 0.2
          },
          childrenResponses: [
            {
              id: 'child-1',
              runningTime: 0.2
            },
            null,
            'corrupted-child-entry'
          ]
        }
      },
      {
        ...dbBase,
        data: {
          id: 'compress-agent-1',
          tokens: 'corrupted-tokens',
          compressTextAgent: {
            inputTokens: 'corrupted-string',
            outputTokens: 99,
            totalPoints: 99
          },
          childTotalPoints: 88
        }
      }
    ]);

    const rows = await getChatItemResponseRows(base);
    expect(rows).toHaveLength(3);
    expect(Object.hasOwn(rows[2].data!, 'tokens')).toBe(false);
    expect(Object.hasOwn(rows[2].data!, 'compressTextAgent')).toBe(false);
    expect(rows[1].data?.childrenResponses).toEqual([{ id: 'child-1', runningTime: 0.2 }]);

    const detail = await getChatItemResponseData(base);
    expect(detail).toHaveLength(1);
    expect(ChatHistoryItemResSchema.safeParse(detail[0]).success).toBe(true);
    expect(detail[0]).toMatchObject({
      id: 'compress-agent-1',
      nodeId: 'node-compress-1',
      moduleName: 'Agent 压缩',
      moduleType: FlowNodeTypeEnum.agent,
      runningTime: 2,
      tokens: 20,
      llmRequestIds: ['req-1', 'req-2'],
      compressTextAgent: {
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 1,
        cacheCreationTokens: 2,
        totalPoints: expect.closeTo(0.3)
      },
      childrenResponses: [
        expect.objectContaining({
          id: 'child-1',
          nodeId: 'child-node-1',
          moduleName: '子工具',
          moduleType: FlowNodeTypeEnum.tool,
          runningTime: 0.5
        })
      ]
    });
    expect(Object.hasOwn(detail[0], 'childTotalPoints')).toBe(false);
    expect(Object.hasOwn(detail[0].childrenResponses![0], 'childTotalPoints')).toBe(false);
  });
});

describe('WorkflowNodeResponseWriter', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    resetDalRepoOverrides(chatItemResponseRepoOverrides);
    await clearChatItemResponseCollection(dbBase);
  });

  it('flushes rows in batches and releases pending rows after success', async () => {
    const createMany = vi.fn().mockResolvedValue(3);
    const writer = new WorkflowNodeResponseWriter({
      ...base,
      batchSize: 3,
      repo: {
        createMany
      }
    });

    const streamedRoot = await writer.record([
      makeResponse({
        id: 'root',
        childrenResponses: [makeResponse({ id: 'child', totalPoints: 1 })]
      })
    ]);
    expect(createMany).not.toHaveBeenCalled();
    expect(streamedRoot).toHaveLength(1);
    expect(streamedRoot[0]).toMatchObject({
      id: 'root',
      childResponseCount: 1,
      childrenResponses: [expect.objectContaining({ id: 'child' })]
    });
    expect(Reflect.get(streamedRoot[0], 'childTotalPoints')).toBeUndefined();

    await writer.record([makeResponse({ id: 'second' })]);
    expect(createMany).not.toHaveBeenCalled();
    await writer.record([makeResponse({ id: 'third' })]);
    expect(createMany).toHaveBeenCalledTimes(1);
    expect(createMany.mock.calls[0][0].items.map((doc: any) => doc.data.id)).toEqual([
      'root',
      'second',
      'third'
    ]);
    expect(createMany.mock.calls[0][0].tx).toBeUndefined();
    expect(createMany.mock.calls[0][0].ignoreDuplicateIds).toBeUndefined();
    expect(writer.isFullyFlushed).toBe(true);
  });

  it('forwards explicit DbSession tx and commits or rolls back atomically without swallowing tx errors', async () => {
    await runInTransaction(
      async (tx) => {
        const writer = new WorkflowNodeResponseWriter({
          ...base,
          batchSize: 1,
          tx
        });
        await writer.record([makeResponse({ id: 'tx-root', totalPoints: 3 })]);
        await writer.close();
      },
      { repos: [ChatItemResponseRepoToken] }
    );

    const committedRows = await getChatItemResponseRows(base);
    expect(committedRows.map((row) => row.data?.id)).toEqual(['tx-root']);

    const failingRepo = {
      createMany: vi.fn().mockRejectedValue(new Error('tx write failed'))
    };
    await expect(
      runInTransaction(
        async (tx) => {
          const writer = new WorkflowNodeResponseWriter({
            ...base,
            batchSize: 1,
            tx,
            repo: failingRepo
          });
          await writer.record([makeResponse({ id: 'tx-fail' })]);
        },
        { repos: [ChatItemResponseRepoToken] }
      )
    ).rejects.toThrow('tx write failed');
    // 事务内严禁重试或静默退化，失败后立即上抛。
    expect(failingRepo.createMany).toHaveBeenCalledTimes(1);
    expect(failingRepo.createMany.mock.calls[0][0].ignoreDuplicateIds).toBeUndefined();
  });

  it('writes append-only rows without tx when no transaction is provided', async () => {
    const createMany = vi.fn().mockResolvedValue(1);
    const writer = new WorkflowNodeResponseWriter({
      ...base,
      batchSize: 1,
      repo: {
        createMany
      }
    });

    await writer.record([makeResponse({ id: 'root' })]);

    expect(createMany.mock.calls[0][0].tx).toBeUndefined();
    expect(createMany.mock.calls[0][0].items).toHaveLength(1);
  });

  it('writes one buffered batch and lets repository validate payload size', async () => {
    const createMany = vi.fn().mockResolvedValue(3);
    await runInTransaction(
      async (tx) => {
        const writer = new WorkflowNodeResponseWriter({
          ...base,
          batchSize: 10,
          tx,
          repo: {
            createMany
          }
        });

        await writer.record([
          makeResponse({ id: 'first', customOutputs: { text: 'a'.repeat(700) } }),
          makeResponse({ id: 'second', customOutputs: { text: 'b'.repeat(700) } }),
          makeResponse({ id: 'third', customOutputs: { text: 'c'.repeat(700) } })
        ]);
        await writer.close();

        expect(createMany).toHaveBeenCalledTimes(1);
        expect(createMany.mock.calls[0][0].items.map((doc: any) => doc.data.id)).toEqual([
          'first',
          'second',
          'third'
        ]);
        expect(createMany.mock.calls[0][0].tx).toBe(tx);
      },
      { repos: [ChatItemResponseRepoToken] }
    );
  });

  it('serializes shared writer records from parent and child workflows in call order', async () => {
    const createMany = vi.fn().mockResolvedValue(2);
    const writer = new WorkflowNodeResponseWriter({
      ...base,
      batchSize: 2,
      repo: {
        createMany
      }
    });

    await writer.record([makeResponse({ id: 'parent' })]);
    await writer.recordWithParent([makeResponse({ id: 'child' })], 'parent');

    expect(createMany).toHaveBeenCalledTimes(1);
    expect(
      createMany.mock.calls[0][0].items.map((doc: any) => ({
        id: doc.data.id,
        parentId: doc.data.parentId
      }))
    ).toEqual([
      { id: 'parent', parentId: undefined },
      { id: 'child', parentId: 'parent' }
    ]);
  });

  it('retains flat nodeResponses in memory for business-layer composition', async () => {
    const writer = new WorkflowNodeResponseWriter({
      ...base,
      batchSize: 10,
      retainInMemory: true,
      repo: {
        createMany: vi.fn().mockResolvedValue(2)
      }
    });

    await writer.record([
      makeResponse({
        id: 'child',
        parentId: 'root',
        moduleName: 'Child'
      }),
      makeResponse({
        id: 'root',
        moduleName: 'Root',
        childResponseCount: 1
      })
    ]);

    expect(writer.getFlatNodeResponses()).toEqual([
      expect.objectContaining({
        id: 'child',
        parentId: 'root',
        moduleName: 'Child'
      }),
      expect.objectContaining({
        id: 'root',
        moduleName: 'Root'
      })
    ]);
    expect(
      composeNodeResponseDetail(
        writer.getFlatNodeResponses().map((response) => ({ data: response }))
      )
    ).toEqual([
      expect.objectContaining({
        id: 'root',
        childrenResponses: [expect.objectContaining({ id: 'child' })]
      })
    ]);
  });

  it('retains full dataset quoteList in memory while persisting slim rows', async () => {
    const createMany = vi.fn().mockResolvedValue(1);
    const writer = new WorkflowNodeResponseWriter({
      ...base,
      batchSize: 1,
      retainInMemory: true,
      repo: {
        createMany
      }
    });

    const [returnedResponse] = await writer.record([
      makeResponse({
        id: 'dataset-root',
        moduleType: FlowNodeTypeEnum.datasetSearchNode,
        quoteList: [
          {
            id: 'quote-1',
            q: 'full question',
            a: 'full answer',
            indexes: [{ type: 'qa', dataId: 'data-1', text: 'full question' }],
            datasetId: 'dataset-1',
            collectionId: 'collection-1',
            sourceId: 'source-1',
            sourceName: 'source',
            chunkIndex: 0,
            score: []
          } as any
        ]
      })
    ]);

    expect(returnedResponse.quoteList?.[0]).toMatchObject({
      id: 'quote-1',
      q: 'full question',
      a: 'full answer',
      indexes: [{ type: 'qa', dataId: 'data-1', text: 'full question' }]
    });
    expect(writer.getFlatNodeResponses()[0].quoteList?.[0]).toMatchObject({
      id: 'quote-1',
      q: 'full question',
      a: 'full answer',
      indexes: [{ type: 'qa', dataId: 'data-1', text: 'full question' }]
    });
    expect(createMany).toHaveBeenCalledTimes(1);
    expect(createMany.mock.calls[0][0].items[0].data.quoteList?.[0]).toEqual({
      id: 'quote-1',
      chunkIndex: 0,
      datasetId: 'dataset-1',
      collectionId: 'collection-1',
      sourceId: 'source-1',
      sourceName: 'source',
      score: []
    });
  });

  it('slims dataset retrievalResults alongside quoteList before persisting', async () => {
    const createMany = vi.fn().mockResolvedValue(1);
    const writer = new WorkflowNodeResponseWriter({
      ...base,
      batchSize: 1,
      retainInMemory: true,
      repo: { createMany }
    });

    const [returnedResponse] = await writer.record([
      makeResponse({
        id: 'dataset-root',
        moduleType: FlowNodeTypeEnum.datasetSearchNode,
        quoteList: [
          {
            id: 'quote-1',
            q: 'reranked question',
            a: 'reranked answer',
            datasetId: 'dataset-1',
            collectionId: 'collection-1',
            sourceId: 'source-1',
            sourceName: 'source',
            chunkIndex: 0,
            score: []
          } as any
        ],
        retrievalResults: [
          {
            id: 'recall-1',
            q: 'full question',
            a: 'full answer',
            indexes: [{ type: 'qa', dataId: 'data-1', text: 'full question' }],
            datasetId: 'dataset-1',
            collectionId: 'collection-1',
            sourceId: 'source-1',
            sourceName: 'source',
            chunkIndex: 1,
            retrievalRank: 3,
            score: []
          } as any
        ]
      })
    ]);

    // 内存中保留完整 q/a，供当前请求的日志详情使用
    expect(returnedResponse.retrievalResults?.[0]).toMatchObject({
      id: 'recall-1',
      q: 'full question',
      a: 'full answer',
      indexes: [{ type: 'qa', dataId: 'data-1', text: 'full question' }]
    });
    // 入库前瘦身，避免重排开启时单行体积翻倍
    const persisted = createMany.mock.calls[0][0].items[0].data.retrievalResults?.[0];
    expect(persisted).toEqual({
      id: 'recall-1',
      chunkIndex: 1,
      datasetId: 'dataset-1',
      collectionId: 'collection-1',
      sourceId: 'source-1',
      sourceName: 'source',
      score: [],
      retrievalRank: 3
    });
    // 召回排名是详情页对比召回/重排的必备字段，瘦身后必须保留
    expect(persisted).toHaveProperty('retrievalRank', 3);
    expect(persisted).not.toHaveProperty('q');
    expect(persisted).not.toHaveProperty('a');
    expect(persisted).not.toHaveProperty('indexes');
  });

  it('slims dataset retrievalResults even when quoteList is absent', async () => {
    const createMany = vi.fn().mockResolvedValue(1);
    const writer = new WorkflowNodeResponseWriter({
      ...base,
      batchSize: 1,
      retainInMemory: true,
      repo: { createMany }
    });

    await writer.record([
      makeResponse({
        id: 'dataset-root',
        moduleType: FlowNodeTypeEnum.datasetSearchNode,
        retrievalResults: [
          { id: 'recall-1', q: 'full question', a: 'full answer', chunkIndex: 0 } as any
        ]
      })
    ]);

    expect(createMany.mock.calls[0][0].items[0].data.retrievalResults?.[0]).not.toHaveProperty('q');
  });

  it('retains all flat nodeResponse increments and folds them for composition', async () => {
    const writer = new WorkflowNodeResponseWriter({
      ...base,
      batchSize: 10,
      retainInMemory: true,
      repo: {
        createMany: vi.fn().mockResolvedValue(2)
      }
    });

    await writer.record([makeResponse({ id: 'child', moduleName: 'Child' })]);
    await writer.record([makeResponse({ id: 'child', moduleName: 'Latest Child' })]);

    expect(writer.getFlatNodeResponses()).toEqual([
      expect.objectContaining({
        id: 'child',
        moduleName: 'Child'
      }),
      expect.objectContaining({
        id: 'child',
        moduleName: 'Latest Child'
      })
    ]);
    expect(
      composeNodeResponseDetail(
        writer.getFlatNodeResponses().map((response) => ({ data: response }))
      )
    ).toEqual([
      expect.objectContaining({
        id: 'child',
        moduleName: 'Latest Child'
      })
    ]);
  });

  it('supports a no-db writer without retaining buffered rows or touching the DAL repository', async () => {
    const createManySpy = vi.fn().mockResolvedValue(0);
    const deleteBySourceSpy = vi.fn().mockResolvedValue(0);
    chatItemResponseRepoOverrides.createMany = createManySpy;
    chatItemResponseRepoOverrides.deleteBySource = deleteBySourceSpy;

    const writer = new WorkflowNodeResponseWriter({
      ...base,
      persistToDb: false,
      retainInMemory: true
    });

    await writer.record([makeResponse({ id: 'debug-root' })]);

    expect(writer.getFlatNodeResponses()).toEqual([
      expect.objectContaining({
        id: 'debug-root'
      })
    ]);
    expect(writer.isFullyFlushed).toBe(true);
    expect(createManySpy).not.toHaveBeenCalled();
    expect(deleteBySourceSpy).not.toHaveBeenCalled();
  });

  it('keeps all buffered increments when id is recorded repeatedly before flush', async () => {
    const createMany = vi.fn().mockResolvedValue(2);
    const writer = new WorkflowNodeResponseWriter({
      ...base,
      batchSize: 10,
      repo: {
        createMany
      }
    });

    await writer.record([
      makeResponse({
        id: 'node',
        moduleName: 'First',
        totalPoints: 1
      })
    ]);
    await writer.record([
      makeResponse({
        id: 'node',
        moduleName: 'Latest',
        totalPoints: 3
      })
    ]);
    await writer.close();

    expect(createMany).toHaveBeenCalledTimes(1);
    expect(createMany.mock.calls[0][0].items).toHaveLength(2);
    expect(createMany.mock.calls[0][0].items[0]).toMatchObject({
      data: {
        id: 'node',
        moduleName: 'First',
        totalPoints: 1
      }
    });
    expect(createMany.mock.calls[0][0].items[1]).toMatchObject({
      data: {
        id: 'node',
        moduleName: 'Latest',
        totalPoints: 3
      }
    });
  });

  it('retries failed writes with same deterministic _id and ignoreDuplicateIds=true, releasing rows after success', async () => {
    const createMany = vi.fn().mockRejectedValueOnce(new Error('db down')).mockResolvedValue(1);
    const writer = new WorkflowNodeResponseWriter({
      ...base,
      batchSize: 1,
      repo: {
        createMany
      }
    });

    await writer.record([makeResponse({ id: 'root' })]);

    expect(createMany).toHaveBeenCalledTimes(2);
    expect(createMany.mock.calls[0][0].ignoreDuplicateIds).toBeUndefined();
    expect(createMany.mock.calls[1][0].ignoreDuplicateIds).toBe(true);
    expect(createMany.mock.calls[1][0].items[0]._id).toBe(createMany.mock.calls[0][0].items[0]._id);
    expect(createMany.mock.calls[1][0].items.map((doc: any) => doc.data.id)).toEqual(['root']);
    expect(writer.isFullyFlushed).toBe(true);
  });

  it('writes slim fallback rows after normal retries keep failing', async () => {
    const createMany = vi
      .fn()
      .mockRejectedValueOnce(new Error('invalid payload 1'))
      .mockRejectedValueOnce(new Error('invalid payload 2'))
      .mockRejectedValueOnce(new Error('invalid payload 3'))
      .mockResolvedValueOnce(1);
    const writer = new WorkflowNodeResponseWriter({
      ...base,
      batchSize: 1,
      repo: {
        createMany
      }
    });

    await writer.record([
      makeResponse({
        id: 'root',
        moduleLogo: 'avatar.svg',
        runningTime: 1.2,
        totalPoints: 6,
        inputTokens: 10,
        outputTokens: 20,
        cacheReadTokens: 30,
        cacheCreationTokens: 40,
        customOutputs: { huge: 'payload' },
        quoteList: [
          {
            id: 'quote',
            collectionId: 'collection',
            datasetId: 'dataset',
            sourceId: 'source',
            sourceName: 'source',
            chunkIndex: 0,
            score: []
          }
        ],
        childrenResponses: [
          makeResponse({
            id: 'child',
            totalPoints: 2,
            runningTime: 0.5,
            tokens: 11,
            customOutputs: { huge: 'child payload' }
          })
        ]
      })
    ]);

    expect(createMany).toHaveBeenCalledTimes(4);
    expect(createMany.mock.calls[3][0].ignoreDuplicateIds).toBe(true);
    expect(createMany.mock.calls[3][0].items[0]._id).toBe(createMany.mock.calls[0][0].items[0]._id);
    expect(createMany.mock.calls[3][0].items.map((doc: any) => doc.data.id)).toEqual(['root']);
    expect(createMany.mock.calls[3][0].items[0]).toMatchObject({
      data: {
        childResponseCount: 1
      }
    });
    expect(createMany.mock.calls[3][0].items[0].data).toEqual({
      nodeId: 'root',
      id: 'root',
      moduleType: FlowNodeTypeEnum.agent,
      moduleName: 'root',
      moduleLogo: 'avatar.svg',
      runningTime: 1.2,
      inputTokens: 10,
      outputTokens: 20,
      cacheReadTokens: 30,
      cacheCreationTokens: 40,
      totalPoints: 6,
      childResponseCount: 1
    });
    expect(writer.isFullyFlushed).toBe(true);
  });

  it('keeps slim fallback rows free of generated childTotalPoints', async () => {
    const createMany = vi
      .fn()
      .mockRejectedValueOnce(new Error('invalid payload 1'))
      .mockRejectedValueOnce(new Error('invalid payload 2'))
      .mockRejectedValueOnce(new Error('invalid payload 3'))
      .mockResolvedValueOnce(1);
    const writer = new WorkflowNodeResponseWriter({
      ...base,
      batchSize: 1,
      repo: {
        createMany
      }
    });

    await writer.record([
      makeResponse({
        id: 'loop',
        moduleType: FlowNodeTypeEnum.loopRun,
        totalPoints: 6,
        childResponseCount: 1,
        childrenResponses: [makeResponse({ id: 'child', totalPoints: 2 })]
      })
    ]);

    expect(createMany).toHaveBeenCalledTimes(4);
    expect(createMany.mock.calls[3][0].items[0].data).toEqual({
      nodeId: 'loop',
      id: 'loop',
      moduleType: FlowNodeTypeEnum.loopRun,
      moduleName: 'loop',
      totalPoints: 6,
      childResponseCount: 1
    });
    expect(writer.isFullyFlushed).toBe(true);
  });

  it('drops rows and continues when normal and slim fallback writes fail', async () => {
    const createMany = vi.fn().mockRejectedValue(new Error('db rejects every payload'));
    const writer = new WorkflowNodeResponseWriter({
      ...base,
      batchSize: 1,
      repo: {
        createMany
      }
    });

    await writer.record([makeResponse({ id: 'root' })]);

    expect(createMany).toHaveBeenCalledTimes(4);
    expect(writer.isFullyFlushed).toBe(true);
  });

  it('degrades and replays mid-chunk partial commits against real MongoDB without duplicating points or breaking order', async () => {
    const realRepo = injectRepo(ChatItemResponseRepoToken);
    let attempts = 0;

    // 模拟真实分片首行已落库但第二行携带不可持久化巨型/异常载荷导致整批报错，
    // 验证经过 3 次重试后进入瘦身 fallback 时：已落库首行被 id 幂等跳过，剩余行无损落盘且总积分不翻倍。
    const writer = new WorkflowNodeResponseWriter({
      ...base,
      batchSize: 3,
      repo: {
        createMany: async (params) => {
          attempts += 1;
          if (attempts === 1) {
            await realRepo.createMany({ items: [params.items[0]] });
            throw new Error('simulated mid-batch BSON failure on row 2');
          }
          if (attempts <= 3) {
            throw new Error(`simulated persistent failure attempt ${attempts}`);
          }
          return realRepo.createMany(params);
        }
      }
    });

    await writer.record([
      makeResponse({
        id: 'step-1',
        runningTime: 1,
        totalPoints: 2,
        customOutputs: { keep: 'full' }
      }),
      makeResponse({
        id: 'step-2',
        runningTime: 2,
        totalPoints: 5,
        customOutputs: { giant: 'dropped-in-slim' }
      }),
      makeResponse({ id: 'step-3', runningTime: 3, totalPoints: 8 })
    ]);
    await writer.close();

    expect(attempts).toBe(4);
    const persistedDocs = await findChatItemResponseDocs(dbBase, { sort: { _id: 1 } });
    expect(persistedDocs).toHaveLength(3);
    expect(persistedDocs.map((doc) => doc.data?.id)).toEqual(['step-1', 'step-2', 'step-3']);
    // step-1 保留首次已落库的完整数据（未覆写也未重复写入），step-2/step-3 由瘦身 fallback 落库。
    expect(persistedDocs[0].data?.customOutputs).toEqual({ keep: 'full' });
    expect(persistedDocs[1].data?.customOutputs).toBeUndefined();
    expect(persistedDocs[1].data?.totalPoints).toBe(5);

    const pointsMap = await realRepo.sumPointsByChatIds({
      sourceType: base.sourceType,
      sourceId: base.sourceId,
      chatIds: [base.chatId]
    });
    expect(pointsMap.get(base.chatId)).toBe(15);
  });

  it('isolates >500-row flushes per single write chunk so chunk 2 failure never replays committed chunk 1', async () => {
    const realRepo = injectRepo(ChatItemResponseRepoToken);
    const chunkSizes: number[] = [];
    let chunk2Failures = 0;

    const writer = new WorkflowNodeResponseWriter({
      ...base,
      batchSize: CHAT_ITEM_RESPONSE_WRITE_CHUNK_SIZE + 5,
      repo: {
        createMany: async (params) => {
          chunkSizes.push(params.items.length);
          if (params.items.length === 2 && chunk2Failures < 1) {
            chunk2Failures += 1;
            throw new Error('transient chunk 2 failure');
          }
          return realRepo.createMany(params);
        }
      }
    });

    const totalRows = CHAT_ITEM_RESPONSE_WRITE_CHUNK_SIZE + 2;
    await writer.record(
      Array.from({ length: totalRows }, (_, index) =>
        makeResponse({ id: `bulk-${index}`, totalPoints: 1 })
      )
    );
    await writer.close();

    // chunk 1 (500) 仅写 1 次，chunk 2 (2) 失败后仅重试 chunk 2，绝不重放 chunk 1。
    expect(chunkSizes).toEqual([CHAT_ITEM_RESPONSE_WRITE_CHUNK_SIZE, 2, 2]);
    const persisted = await findChatItemResponseDocs(dbBase, { sort: { _id: 1 } });
    expect(persisted).toHaveLength(totalRows);
    expect(persisted[0].data?.id).toBe('bulk-0');
    expect(persisted[totalRows - 1].data?.id).toBe(`bulk-${totalRows - 1}`);
  });

  it('propagates DbTransactionOutcomeUnknownError immediately without retrying or swallowing', async () => {
    const unknownOutcomeErr = new DbTransactionOutcomeUnknownError(new Error('commit ack timeout'));
    const createMany = vi.fn().mockRejectedValue(unknownOutcomeErr);
    const writer = new WorkflowNodeResponseWriter({
      ...base,
      batchSize: 1,
      repo: { createMany }
    });

    await expect(writer.record([makeResponse({ id: 'unknown-outcome' })])).rejects.toBe(
      unknownOutcomeErr
    );
    expect(createMany).toHaveBeenCalledTimes(1);
    expect(writer.isFullyFlushed).toBe(true);
  });

  it('creates a writer through factory and writes rows with default options', async () => {
    const createMany = vi.fn().mockResolvedValue(1);
    const writer = createWorkflowNodeResponseWriter({
      ...base,
      guardParentChat: false,
      repo: {
        createMany
      }
    });

    await writer.record([makeResponse({ id: 'factory-root' })]);
    await writer.close();

    expect(createMany).toHaveBeenCalledTimes(1);
    expect(createMany.mock.calls[0][0].items[0]).toMatchObject({
      teamId: base.teamId,
      sourceType: base.sourceType,
      sourceId: base.sourceId,
      chatId: base.chatId,
      chatItemDataId: base.chatItemDataId,
      data: expect.objectContaining({
        id: 'factory-root'
      })
    });
  });

  it('selects winning epoch rows before hydrating so dead E1 keys never 503 while live container memo children still 503', async () => {
    const [r1, r2, r3] = [0, 1, 2].map(createEntityId);
    const keyOf = (rowId: string) =>
      buildChatResponseOffloadKey({ ...base, kind: 'response', rowId });
    const [k1, k2, k3] = [r1, r2, r3].map(keyOf);
    const d = {
      id: 'n',
      nodeId: 'n',
      moduleName: 'm',
      moduleType: FlowNodeTypeEnum.pluginModule,
      runId: 'r'
    };
    const off = (p: { rowId: string; key: string; extra: Record<string, unknown> }) => ({
      _id: p.rowId,
      ...base,
      offloadKey: p.key,
      data: { ...d, runEpoch: 1, ...p.extra }
    });
    const e2 = (extra: Record<string, unknown>) => ({
      ...base,
      data: { ...d, runEpoch: 2, ...extra }
    });
    await injectRepo(ChatItemResponseRepoToken).createMany({
      items: [
        off({ rowId: r1, key: k1, extra: { id: 'n1' } }),
        e2({ id: 'n1', pluginOutput: { ok: 2 } }),
        e2({ id: 'ag1', moduleType: FlowNodeTypeEnum.agent }),
        off({ rowId: r2, key: k2, extra: { id: 'ag-c1', parentId: 'ag1' } }),
        e2({ id: 'lp1', moduleType: FlowNodeTypeEnum.loop }),
        off({ rowId: r3, key: k3, extra: { id: 'lp-c1', parentId: 'lp1' } })
      ]
    });
    const readSpy = vi.spyOn(getS3ChatResponseOffloadSource(), 'readPayload');
    try {
      readSpy.mockImplementation(async ({ key }) =>
        key === k3
          ? { ...d, id: 'lp-c1', parentId: 'lp1', runEpoch: 1, pluginOutput: { memo: true } }
          : Promise.reject(new Error('dead e1'))
      );
      const res = await getChatItemResponseData(base);
      expect([
        readSpy.mock.calls.map(([p]) => p.key),
        res.find((n) => n.id === 'n1')?.pluginOutput,
        res.find((n) => n.id === 'lp1')?.childrenResponses?.[0]?.pluginOutput
      ]).toEqual([[k3], { ok: 2 }, { memo: true }]);
      readSpy.mockRejectedValue(new Error('live child down'));
      await expect(getChatItemResponseData(base)).rejects.toBeInstanceOf(
        ChatResponseStorageUnavailableError
      );
      const rawBase = {
        teamId: new Types.ObjectId(base.teamId),
        sourceType: base.sourceType,
        appId: new Types.ObjectId(base.sourceId),
        chatItemDataId: 'd'
      };
      await connectionMongo.connection.db!.collection('chat_item_responses').insertMany([
        { _id: new Types.ObjectId(), ...rawBase, chatId: 'c-null-ok', data: null },
        {
          _id: new Types.ObjectId(),
          ...rawBase,
          chatId: 'c-null-blank',
          data: null,
          offloadKey: ''
        },
        {
          _id: new Types.ObjectId(),
          ...rawBase,
          chatId: 'c-undef-key',
          offloadKey: keyOf(createEntityId())
        }
      ]);
      const getD = (chatId: string) =>
        getChatItemResponseData({ ...base, chatId, chatItemDataId: 'd' });
      expect(await getD('c-null-ok')).toEqual([]);
      for (const cid of ['c-null-blank', 'c-undef-key'])
        await expect(getD(cid)).rejects.toBeInstanceOf(ChatResponseStorageUnavailableError);
    } finally {
      readSpy.mockRestore();
    }
  });

  it('gates writer offload, latches stop/OutcomeUnknown, preserves rollback fallback, and isolates 17MiB rows', async () => {
    const s3Src = getS3ChatResponseOffloadSource();
    const touchSpy = vi.fn().mockResolvedValue(true);
    chatRepoOverrides.touchActiveRoundForPersist = touchSpy;
    const upSpy = vi
      .spyOn(s3Src, 'uploadPayload')
      .mockResolvedValue({ key: 'k', rawBytes: 100, compressedBytes: 50 });
    const rdSpy = vi.spyOn(s3Src, 'readPayload');
    const cfSpy = vi.spyOn(s3Src, 'confirmPersisted').mockResolvedValue(1);
    const cm0 = vi.fn().mockResolvedValue(1);
    const bigNode = makeResponse({
      id: 'n1',
      moduleType: FlowNodeTypeEnum.httpRequest468,
      httpResult: { big: 'z'.repeat(70_000) }
    });
    const mkW = (p: { chatId: string; cm?: typeof cm0; batchSize?: number }) =>
      new WorkflowNodeResponseWriter({
        ...base,
        chatId: p.chatId,
        chatItemDataId: p.chatId,
        batchSize: p.batchSize ?? 5,
        repo: {
          createMany: p.cm ?? cm0,
          deleteBySourceWithOffloadKeys: vi.fn(),
          exceedsWriteRowSizeLimit: (it) => Buffer.byteLength(JSON.stringify(it)) > 16 * 1024 * 1024
        }
      });

    try {
      // 1. OceanBase capability gate, tx commit, & parent guard stop latch
      const flushBig = async (w: WorkflowNodeResponseWriter) => {
        await w.record([bigNode]);
        await w.flush();
      };
      await flushBig(
        new WorkflowNodeResponseWriter({
          ...base,
          chatId: 'c-ob',
          chatItemDataId: 'c-ob',
          repo: { createMany: cm0 }
        })
      );
      expect([upSpy.mock.calls.length, cfSpy.mock.calls.length]).toEqual([0, 0]);

      await flushBig(mkW({ chatId: 'c1' }));
      expect([touchSpy.mock.calls.length, cfSpy.mock.calls.length]).toEqual([1, 1]);

      touchSpy.mockResolvedValueOnce(false);
      const [stopCm, up0] = [vi.fn().mockResolvedValue(1), upSpy.mock.calls.length];
      const wStop = mkW({ chatId: 'c-stop', cm: stopCm });
      await flushBig(wStop);
      await wStop.record([bigNode]);
      await wStop.close();
      expect([
        stopCm.mock.calls.length,
        cfSpy.mock.calls.length,
        upSpy.mock.calls.length - up0
      ]).toEqual([0, 1, 1]);

      // 2. Confirmed rollback inline fallback (top-level & nested pluginOutput)
      const capInline = (dst: Array<{ data: Record<string, unknown>; offloadKey?: string }>) =>
        vi.fn(
          async (a: { items: typeof dst; tx?: unknown }) => (
            !a.tx && dst.push(...a.items),
            a.items.length
          )
        );
      const pOut = (id: string, val: string, extra?: Partial<ChatHistoryItemResType>) =>
        makeResponse({
          id,
          moduleType: FlowNodeTypeEnum.pluginOutput,
          pluginOutput: { val },
          ...extra
        });
      const pMod = (id: string, child: ChatHistoryItemResType) =>
        makeResponse({ id, moduleType: FlowNodeTypeEnum.pluginModule, childrenResponses: [child] });
      const inlineRows: Array<{ data: Record<string, unknown>; offloadKey?: string }> = [];
      cfSpy.mockRejectedValue(new Error('ttl down'));
      const [t74, n74] = ['t'.repeat(74_000), 'n'.repeat(74_000)];
      const wIn = mkW({ chatId: 'c-in', cm: capInline(inlineRows) });
      await wIn.record([
        pOut('p-top', t74, { textOutput: 'keep' }),
        pMod('p-par', pOut('p-ch', n74))
      ]);
      await wIn.close();
      expect([inlineRows.map((r) => r.offloadKey), inlineRows[0].data, inlineRows[1].data]).toEqual(
        [
          [undefined, undefined],
          expect.objectContaining({ textOutput: 'keep', pluginOutput: { val: t74 } }),
          expect.objectContaining({
            childrenResponses: [expect.objectContaining({ id: 'p-ch', pluginOutput: { val: n74 } })]
          })
        ]
      );
      cfSpy.mockResolvedValue(1);

      // 3. Mixed 17MiB batch & 17MiB authoritative upload failure sibling isolation
      const [huge17, mixedStore] = ['x'.repeat(17 * 1024 * 1024), new Map<string, unknown>()];
      upSpy.mockImplementation(async ({ key, payload }) => {
        if (typeof payload === 'object' && payload && 'id' in payload && payload.id === 'log-17m')
          throw new Error('s3 fail');
        mixedStore.set(key, payload);
        return { key, rawBytes: 1, compressedBytes: 1 };
      });
      rdSpy.mockImplementation(async ({ key }) => mixedStore.get(key));
      cfSpy.mockClear();
      const mixed: Array<{ _id: string; data: Record<string, unknown>; offloadKey?: string }> = [];
      const mixedCm = vi.fn(
        async (a: { items: typeof mixed }) => (mixed.push(...a.items), a.items.length)
      );
      const wMix = mkW({ chatId: 'c-mix', cm: mixedCm });
      await wMix.record([
        makeResponse({ id: 'log-17m', moduleType: FlowNodeTypeEnum.code, codeLog: huge17 }),
        pOut('plug-17m', huge17),
        makeResponse({ id: 'healthy', textOutput: 'hi' })
      ]);
      await wMix.flush();
      expect([mixedCm.mock.calls.length, mixed[0].data.codeLog, mixed[2].data.textOutput]).toEqual([
        1,
        undefined,
        'hi'
      ]);
      expect(cfSpy).toHaveBeenCalledWith(expect.objectContaining({ keys: [mixed[1].offloadKey] }));
      expect(
        (await hydrateNodeResponseRows({ ...base, rows: [mixed[1]], source: s3Src }))[0].data
      ).toMatchObject({ pluginOutput: { val: huge17 } });

      upSpy.mockRejectedValue(new Error('s3 down'));
      const savedIds: string[] = [];
      const wIso = mkW({
        chatId: 'c-iso',
        cm: vi.fn(
          async (a: { items: Array<{ data: Record<string, unknown> }> }) => (
            savedIds.push(...a.items.map((x) => String(x.data.id))),
            a.items.length
          )
        )
      });
      await wIso.record([
        pMod('huge-auth', pOut('hc', huge17)),
        makeResponse({ id: 'sib', textOutput: 'keep' })
      ]);
      await expect(wIso.flush()).rejects.toBeInstanceOf(WorkflowPersistenceFatalError);
      await expect(wIso.close()).rejects.toBeInstanceOf(WorkflowPersistenceFatalError);
      expect(savedIds).toEqual(['sib']);

      // 3b. Oversized (>16MiB) fixed skeleton preserves quoteAuth quotes & totalPoints in real Mongo (0 S3) + lossless full hydration; inlineRaw drops orphan key
      upSpy.mockImplementation(
        async ({ key, payload }) => (
          mixedStore.set(key, payload),
          { key, rawBytes: 1, compressedBytes: 1 }
        )
      );
      cfSpy.mockClear();
      const [qId, colId, dsId] = [0, 1, 2].map(createEntityId);
      const q = {
        id: qId,
        collectionId: colId,
        datasetId: dsId,
        sourceId: 's1',
        sourceName: 'd',
        chunkIndex: 0,
        score: []
      };
      const skelNode = makeResponse({
        id: 'skel-17m',
        errorText: huge17,
        textOutput: 'full-s3',
        totalPoints: 4.5,
        childrenResponses: [
          makeResponse({
            id: 'ds-child',
            moduleType: FlowNodeTypeEnum.datasetSearchNode,
            quoteList: [q]
          })
        ]
      });
      const skelScope = { ...base, chatId: 'c-skel', chatItemDataId: 'c-skel' };
      const wSkel = new WorkflowNodeResponseWriter(skelScope);
      await wSkel.record([skelNode]);
      await wSkel.flush();
      rdSpy.mockClear();
      const pickQ = (t: ChatHistoryItemResType[]) =>
        t
          .flatMap((n) => [n, ...(n.childrenResponses ?? [])])
          .flatMap((n) => n.quoteList ?? [])
          .map(({ id, collectionId }) => ({ id, collectionId }));
      const authRows = await getChatItemResponseRows({ ...skelScope, mode: 'quoteAuth' });
      const authReads = rdSpy.mock.calls.length;
      const [fullTree, pts] = await Promise.all([
        getChatItemResponseData(skelScope),
        injectRepo(ChatItemResponseRepoToken).sumPointsByChatIds({
          sourceType: base.sourceType,
          sourceId: base.sourceId,
          chatIds: ['c-skel']
        })
      ]);
      const qRef = [{ id: qId, collectionId: colId }];
      expect([
        authReads,
        pickQ(composeChatItemResponseData({ rows: authRows })),
        pickQ(fullTree),
        pts.get('c-skel')
      ]).toEqual([0, qRef, qRef, 4.5]);
      expect(fullTree[0]).toMatchObject({ errorText: huge17, textOutput: 'full-s3' });

      const skelInline: typeof inlineRows = [];
      cfSpy.mockRejectedValue(new Error('ttl down'));
      const wSkelFail = mkW({ chatId: 'c-skel-fail', cm: capInline(skelInline) });
      await wSkelFail.record([skelNode]);
      await wSkelFail.close();
      expect([skelInline.length, skelInline[0]?.offloadKey]).toEqual([1, undefined]);
      cfSpy.mockResolvedValue(1);
      upSpy.mockResolvedValue({ key: 'k', rawBytes: 1, compressedBytes: 1 });

      // 4. Outage cap <=4 & auto-flush OutcomeUnknown collector/writer latch
      const downCm = vi.fn().mockRejectedValue(new Error('down'));
      const wDown = mkW({ chatId: 'c-down', cm: downCm, batchSize: 500 });
      await wDown.record(
        Array.from({ length: 500 }, (_, i) => makeResponse({ id: `n-${i}`, textOutput: 's' }))
      );
      await wDown.close();
      expect(downCm.mock.calls.length).toBeLessThanOrEqual(4);

      const unk = new DbTransactionOutcomeUnknownError(new Error('ack-lost'));
      upSpy.mockClear();
      const autoCm = vi.fn().mockResolvedValue(5);
      touchSpy.mockRejectedValueOnce(unk);
      const sink = createWorkflowEntryNodeResponseSink({
        writer: mkW({ chatId: 'c-auto', cm: autoCm })
      });
      const col = createAgentNodeResponseCollector({ nodeResponseSink: sink });
      for (let i = 0; i < 5; i++)
        col.appendNodeResponse(
          makeResponse({ id: `o-${i}`, textOutput: i === 0 ? 'o'.repeat(70_000) : 's' })
        );
      await expect(col.flush()).rejects.toBe(unk);
      await expect(sink.close()).rejects.toBe(unk);
      expect([upSpy.mock.calls.length, autoCm.mock.calls.length]).toEqual([1, 0]);
    } finally {
      resetDalRepoOverrides(chatRepoOverrides);
      for (const s of [upSpy, rdSpy, cfSpy]) s.mockRestore();
    }
  });
});
