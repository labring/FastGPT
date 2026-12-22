import { beforeEach, describe, expect, it, vi } from 'vitest';
import z, { ZodError } from 'zod';
import { ChatItemResponseRepoToken } from '@fastgpt/dal/db/repos/chatItemResponse/repo';
import type { ChatItemResponseRepository } from '@fastgpt/dal/db/repos/chatItemResponse/repo.type';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { getHistoryPreview } from '@fastgpt/global/core/chat/utils';
import { ChatRoleEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  ChatHistoryItemResSchema,
  type ChatHistoryItemResType
} from '@fastgpt/global/core/chat/type';
import { DatasetSearchModeEnum } from '@fastgpt/global/core/dataset/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import {
  WorkflowNodeResponseWriter,
  composeNodeResponseDetail,
  getChatItemResponseData,
  getChatItemResponseRows
} from '@fastgpt/service/core/chat/nodeResponseStorage';
import { RuntimeSecretRegistry } from '@fastgpt/service/core/workflow/dispatch/context/logSanitizer';
import { createWorkflowEntryNodeResponseSink } from '@fastgpt/service/core/workflow/dispatch/context/nodeResponse';
import {
  createTestWorkflowFileContext,
  runWithTestWorkflowContext
} from '@fastgpt/service/test/core/workflow/dispatch/context/fixtures';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import {
  clearChatItemResponseCollection,
  findChatItemResponseDocs,
  insertChatItemResponseDocs
} from '@test/utils/chatItemResponseFixture';

const chatItemResponseRepoOverrides = vi.hoisted((): Partial<ChatItemResponseRepository> => ({}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'ChatItemResponseRepository',
    overrides: chatItemResponseRepoOverrides
  });
});

const base = {
  teamId: '654a4107c32f3bf5f998452f',
  sourceType: ChatSourceTypeEnum.app,
  sourceId: '67e0d5535c02d1d5cdede71f',
  chatId: 'chat-enum-boundary',
  chatItemDataId: 'ai-enum-boundary'
};

const dbBase = {
  teamId: base.teamId,
  sourceType: base.sourceType,
  appId: base.sourceId,
  chatId: base.chatId,
  chatItemDataId: base.chatItemDataId
};

const makeResponse = (
  overrides: Partial<ChatHistoryItemResType> & Pick<ChatHistoryItemResType, 'id'>
): ChatHistoryItemResType => ({
  nodeId: overrides.id,
  moduleName: overrides.id,
  moduleType: FlowNodeTypeEnum.agent,
  ...overrides
});

describe('nodeResponseStorage enum boundaries', () => {
  beforeEach(async () => {
    resetDalRepoOverrides(chatItemResponseRepoOverrides);
    await clearChatItemResponseCollection(dbBase);
  });

  it.each([
    ['value', 'v***e'],
    ['Human', 'H***n']
  ])('密码与预览结构 %s 同名时，推流、写库和回看均保留问答详情', async (secret, masked) => {
    const secretRegistry = new RuntimeSecretRegistry();
    secretRegistry.register(secret);
    const sink = createWorkflowEntryNodeResponseSink({
      ...base,
      secretRegistry,
      apiVersion: 'v2',
      nodeResponseWriteConfig: { persistToDb: true, retainInMemory: false }
    });
    const send = vi.fn();
    const historyPreview = getHistoryPreview({
      completeMessages: [
        { obj: ChatRoleEnum.Human, value: [{ text: { content: 'hello' } }] },
        { obj: ChatRoleEnum.AI, value: [{ text: { content: `echo ${secret}` } }] }
      ]
    });
    const response = makeResponse({
      id: 'chat',
      query: 'hello',
      textOutput: 'ok',
      historyPreview,
      httpResult: { [secret]: secret }
    });
    await runWithTestWorkflowContext(
      {
        checkIsStopping: () => false,
        mcpClientMemory: {},
        fileContext: await createTestWorkflowFileContext(),
        workflowStreamResponse: send,
        nodeResponseSink: sink
      },
      () => sink.publish([{ response }])
    );
    await sink.close();

    const expected = {
      query: 'hello',
      textOutput: 'ok',
      httpResult: { [masked]: masked },
      historyPreview: [
        { obj: ChatRoleEnum.Human, value: 'hello' },
        { obj: ChatRoleEnum.AI, value: `echo ${masked}` }
      ]
    };
    const [stored] = await findChatItemResponseDocs(dbBase);
    expect.soft(stored.data).toMatchObject(expected);
    expect.soft(send.mock.calls[0][0].data).toMatchObject(expected);
    expect.soft((await getChatItemResponseData(base))[0]).toMatchObject(expected);
    expect(historyPreview[1].value).toBe(`echo ${secret}`);
  });

  it('normalizes legacy unknown runtime enums on composeNodeResponseDetail display exit', () => {
    const composed = composeNodeResponseDetail([
      {
        data: {
          id: 'legacy-enum-node',
          nodeId: 'node-legacy',
          moduleName: 'Legacy Node',
          moduleType: undefined,
          agentPlanStatus: undefined,
          searchMode: UNKNOWN_ENUM_VALUE,
          historyPreview: [
            { obj: ChatRoleEnum.Human, value: 'hi' },
            { obj: UNKNOWN_ENUM_VALUE, value: 'legacy tool output' }
          ]
        }
      }
    ]);

    expect(composed).toHaveLength(1);
    expect(composed[0]).toMatchObject({
      id: 'legacy-enum-node',
      moduleType: FlowNodeTypeEnum.emptyNode,
      searchMode: UNKNOWN_ENUM_VALUE,
      historyPreview: [
        { obj: ChatRoleEnum.Human, value: 'hi' },
        { obj: UNKNOWN_ENUM_VALUE, value: 'legacy tool output' }
      ]
    });
    expect(Object.hasOwn(composed[0], 'agentPlanStatus')).toBe(false);
    expect(ChatHistoryItemResSchema.safeParse(composed[0]).success).toBe(true);
  });

  it('normalizes legacy unknown runtime enums from real MongoDB without clobbering earlier increments', async () => {
    await insertChatItemResponseDocs([
      {
        ...dbBase,
        data: {
          id: 'enum-merge-1',
          nodeId: 'node-enum-1',
          moduleName: '知识库与计划',
          moduleType: FlowNodeTypeEnum.datasetSearchNode,
          agentPlanStatus: 'set_plan',
          searchMode: 'removedRecallMode',
          historyPreview: [
            { obj: ChatRoleEnum.Human, value: 'question' },
            { obj: 'Tool', value: 'tool output' },
            { obj: '', value: 'dropped-empty-role' }
          ]
        }
      },
      {
        ...dbBase,
        data: {
          id: 'enum-merge-1',
          moduleType: 'removedLegacyNodeType',
          agentPlanStatus: 'future_plan_status',
          searchMode: null,
          runningTime: 0.4
        }
      }
    ]);

    const rows = await getChatItemResponseRows(base);
    expect(rows).toHaveLength(2);
    expect(rows[0].data).toMatchObject({
      agentPlanStatus: 'set_plan',
      searchMode: UNKNOWN_ENUM_VALUE,
      historyPreview: [
        { obj: ChatRoleEnum.Human, value: 'question' },
        { obj: UNKNOWN_ENUM_VALUE, value: 'tool output' }
      ]
    });
    expect(Object.hasOwn(rows[1].data!, 'moduleType')).toBe(false);
    expect(Object.hasOwn(rows[1].data!, 'agentPlanStatus')).toBe(false);
    expect(Object.hasOwn(rows[1].data!, 'searchMode')).toBe(false);

    const detail = await getChatItemResponseData(base);
    expect(detail).toHaveLength(1);
    expect(ChatHistoryItemResSchema.safeParse(detail[0]).success).toBe(true);
    expect(detail[0]).toMatchObject({
      id: 'enum-merge-1',
      moduleType: FlowNodeTypeEnum.datasetSearchNode,
      agentPlanStatus: 'set_plan',
      searchMode: UNKNOWN_ENUM_VALUE,
      runningTime: 0.4,
      historyPreview: [
        { obj: ChatRoleEnum.Human, value: 'question' },
        { obj: UNKNOWN_ENUM_VALUE, value: 'tool output' }
      ]
    });
  });

  it('isolates invalid rows before storage retries so valid sibling rows keep quoteList and preview', async () => {
    const createMany = vi.fn().mockResolvedValue(2);
    const writer = new WorkflowNodeResponseWriter({
      ...base,
      batchSize: 2,
      repo: { createMany }
    });

    const quote = {
      id: '68ad85a7463006c963799a31',
      datasetId: '68ad85a7463006c963799a10',
      collectionId: '68ad85a7463006c963799a20',
      sourceId: 'source-1',
      sourceName: 'handbook.md',
      chunkIndex: 0,
      score: [],
      q: 'full question text',
      a: 'full answer text'
    };

    await writer.record([
      makeResponse({
        id: 'valid-dataset-search',
        moduleType: FlowNodeTypeEnum.datasetSearchNode,
        searchMode: DatasetSearchModeEnum.embedding,
        textOutput: 'valid search preview',
        totalPoints: 1,
        quoteList: [quote]
      }),
      makeResponse({
        id: 'invalid-dataset-search',
        moduleType: FlowNodeTypeEnum.datasetSearchNode,
        searchMode: UNKNOWN_ENUM_VALUE,
        textOutput: 'invalid search preview',
        totalPoints: 2,
        quoteList: [quote]
      })
    ]);

    // 确定性写校验在存储重试前隔离非法行，仅调用 1 次 createMany，绝不触发 3 次无意义重试或整批降级。
    expect(createMany).toHaveBeenCalledTimes(1);
    const writtenItems = createMany.mock.calls[0][0].items;
    expect(writtenItems).toHaveLength(2);
    expect(writtenItems[0].data).toMatchObject({
      id: 'valid-dataset-search',
      searchMode: DatasetSearchModeEnum.embedding,
      textOutput: 'valid search preview',
      quoteList: [
        expect.objectContaining({
          id: quote.id,
          collectionId: quote.collectionId,
          datasetId: quote.datasetId,
          sourceName: quote.sourceName
        })
      ]
    });
    expect(writtenItems[1].data).toEqual({
      nodeId: 'invalid-dataset-search',
      id: 'invalid-dataset-search',
      moduleType: FlowNodeTypeEnum.datasetSearchNode,
      moduleName: 'invalid-dataset-search',
      totalPoints: 2
    });
    expect(writtenItems[1].data).not.toHaveProperty('searchMode');
    expect(writtenItems[1].data).not.toHaveProperty('quoteList');

    // 当非法行连瘦身身份契约也无法满足（如非法 moduleType）时，仅丢弃该非法行，同批合法行仍原样落库。
    createMany.mockClear();
    const invalidModuleTypeResponse = z.custom<ChatHistoryItemResType>().parse({
      ...makeResponse({ id: 'invalid-module-type' }),
      moduleType: 'removedLegacyNodeType'
    });
    await writer.record([
      makeResponse({
        id: 'valid-sibling',
        moduleType: FlowNodeTypeEnum.datasetSearchNode,
        searchMode: DatasetSearchModeEnum.mixedRecall,
        quoteList: [quote]
      }),
      invalidModuleTypeResponse
    ]);
    expect(createMany).toHaveBeenCalledTimes(1);
    expect(createMany.mock.calls[0][0].items).toHaveLength(1);
    expect(createMany.mock.calls[0][0].items[0].data).toMatchObject({
      id: 'valid-sibling',
      searchMode: DatasetSearchModeEnum.mixedRecall,
      quoteList: [expect.objectContaining({ id: quote.id })]
    });
  });

  it('rejects unknown top-level and nested write enums fail-closed inside a transaction with exact field paths', async () => {
    const createMany = vi.fn().mockResolvedValue(1);

    const runInvalidTxWrite = async (response: ChatHistoryItemResType) => {
      try {
        await runInTransaction(
          async (tx) => {
            const writer = new WorkflowNodeResponseWriter({
              ...base,
              batchSize: 1,
              tx,
              repo: { createMany }
            });
            await writer.record([response]);
          },
          { repos: [ChatItemResponseRepoToken] }
        );
        return undefined;
      } catch (error) {
        return error;
      }
    };

    const topLevelError = await runInvalidTxWrite(
      makeResponse({
        id: 'bad-search-mode',
        searchMode: UNKNOWN_ENUM_VALUE
      })
    );
    expect(topLevelError).toBeInstanceOf(ZodError);
    if (topLevelError instanceof ZodError) {
      expect(topLevelError.issues[0]?.path).toEqual(['searchMode']);
    }

    const nestedError = await runInvalidTxWrite(
      makeResponse({
        id: 'parent-with-bad-child',
        childrenResponses: [
          makeResponse({
            id: 'child-bad-search-mode',
            moduleType: FlowNodeTypeEnum.datasetSearchNode,
            searchMode: UNKNOWN_ENUM_VALUE
          })
        ]
      })
    );
    expect(nestedError).toBeInstanceOf(ZodError);
    if (nestedError instanceof ZodError) {
      expect(nestedError.issues[0]?.path).toEqual(['childrenResponses', 0, 'searchMode']);
    }

    expect(createMany).not.toHaveBeenCalled();
  });
});
