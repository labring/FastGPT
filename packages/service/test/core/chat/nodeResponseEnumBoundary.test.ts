import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatItemResponseRepoToken } from '@fastgpt/dal/db/repos/chatItemResponse/repo';
import type { ChatItemResponseRepository } from '@fastgpt/dal/db/repos/chatItemResponse/repo.type';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { ChatRoleEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  ChatHistoryItemResSchema,
  type ChatHistoryItemResType
} from '@fastgpt/global/core/chat/type';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import {
  WorkflowNodeResponseWriter,
  composeNodeResponseDetail,
  getChatItemResponseData,
  getChatItemResponseRows
} from '@fastgpt/service/core/chat/nodeResponseStorage';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import {
  clearChatItemResponseCollection,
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

  it('rejects unknown write enums fail-closed inside a transaction before reaching repo.createMany', async () => {
    const createMany = vi.fn().mockResolvedValue(1);
    await expect(
      runInTransaction(
        async (tx) => {
          const writer = new WorkflowNodeResponseWriter({
            ...base,
            batchSize: 1,
            tx,
            repo: { createMany }
          });
          await writer.record([
            makeResponse({
              id: 'bad-search-mode',
              searchMode: UNKNOWN_ENUM_VALUE
            })
          ]);
        },
        { repos: [ChatItemResponseRepoToken] }
      )
    ).rejects.toThrow();
    expect(createMany).not.toHaveBeenCalled();
  });
});
