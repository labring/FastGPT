import { beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatItemResponseRepoToken } from '@fastgpt/dal/db/repos/chatItemResponse/repo';
import { ChatSubagentItemRepoToken } from '@fastgpt/dal/db/repos/chatSubagentItem/repo';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { buildChatResponseOffloadKey } from '@fastgpt/service/common/s3/sources/chatResponseOffload';
import {
  deleteChatBatchBySource,
  deleteChatResourcesBySource,
  softDeleteChatItems
} from '@fastgpt/service/core/chat/delete';
import { pushChatLog } from '@fastgpt/service/core/chat/pushChatLog';
import { serviceEnv } from '@fastgpt/service/env';
import { insertChatDoc } from '@test/utils/chatFixture';

const m = vi.hoisted(() => ({
  mocked: true,
  delKeys: vi.fn(),
  delPrefix: vi.fn(),
  injectRepo: vi.fn(),
  runInTransaction: vi.fn(),
  axiosPost: vi.fn()
}));

vi.mock('@fastgpt/service/common/s3/sources/chat', () => ({
  getS3ChatSource: () => ({
    scheduleChatFilesDeletionByPrefixes: vi.fn(),
    scheduleChatFilesDeletionByPrefix: vi.fn()
  })
}));
vi.mock('@fastgpt/service/common/s3/sources/toolOutputSpill', () => ({
  getS3ToolOutputSpillSource: () => ({
    listDeletionKeysForChats: vi.fn().mockResolvedValue({ keys: [] }),
    scheduleDeletionByKeys: vi.fn(),
    scheduleDeletionByPrefix: vi.fn()
  })
}));
vi.mock('@fastgpt/service/common/s3/sources/chatResponseOffload', async (o) => {
  const actual = await o<typeof import('@fastgpt/service/common/s3/sources/chatResponseOffload')>();
  return {
    ...actual,
    getS3ChatResponseOffloadSource: () =>
      m.mocked
        ? { scheduleDeletionByKeys: m.delKeys, scheduleDeletionByPrefix: m.delPrefix }
        : actual.getS3ChatResponseOffloadSource()
  };
});
vi.mock('@fastgpt/dal/db/container', async (o) => {
  const actual = await o<typeof import('@fastgpt/dal/db/container')>();
  return {
    ...actual,
    injectRepo: (...args: Parameters<typeof actual.injectRepo>) =>
      m.mocked ? m.injectRepo(...args) : actual.injectRepo(...args)
  };
});
vi.mock('@fastgpt/dal/db/transaction', async (o) => {
  const actual = await o<typeof import('@fastgpt/dal/db/transaction')>();
  return {
    ...actual,
    resolveTransactionDialect: (...args: Parameters<typeof actual.resolveTransactionDialect>) =>
      m.mocked ? 'mongo' : actual.resolveTransactionDialect(...args),
    runInTransaction: (...args: Parameters<typeof actual.runInTransaction>) =>
      m.mocked ? m.runInTransaction(...args) : actual.runInTransaction(...args)
  };
});
vi.mock('@fastgpt/service/common/api/axios', () => ({ axiosWithoutSSRF: { post: m.axiosPost } }));
vi.mock('@fastgpt/service/core/workflow/checkpoint/service', () => ({
  chatCheckpointService: {
    deleteByChat: vi.fn().mockResolvedValue(0),
    deleteByChats: vi.fn().mockResolvedValue(0),
    deleteBySource: vi.fn().mockResolvedValue(0)
  }
}));

describe('chat offload delete cascade & pushChatLog', () => {
  const sourceType = ChatSourceTypeEnum.app;
  const sourceId = createEntityId();
  const teamId = createEntityId();
  const scope = { sourceType, sourceId };

  beforeEach(() => {
    vi.clearAllMocks();
    m.mocked = true;
    m.runInTransaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({ dialect: 'mongo', datasource: 'main', afterCommit: vi.fn() })
    );
  });

  it('links hard/source delete via capability detection, preserves soft-delete S3, and reads durationSeconds in pushChatLog', async () => {
    const k1 = buildChatResponseOffloadKey({
      ...scope,
      kind: 'response',
      rowId: 'r1',
      slot: 'httpResult'
    });
    const k2 = buildChatResponseOffloadKey({
      ...scope,
      kind: 'subagent',
      rowId: 's1',
      slot: 'payload'
    });
    const listByChatItemDataIds = vi.fn();
    const repos: Record<string, Record<string, unknown>> = {
      ChatRepository: {
        listAccessRecordsBySource: vi.fn().mockResolvedValue([{ chatId: 'c1', tmbId: teamId }]),
        deleteBySource: vi.fn().mockResolvedValue(1),
        findLogPushBySourceChatId: vi
          .fn()
          .mockResolvedValue({ title: 'T', tmbId: 'u1', source: 'online' })
      },
      ChatItemResponseRepository: {
        deleteBySourceWithOffloadKeys: vi
          .fn()
          .mockResolvedValue({ deletedCount: 1, offloadKeys: [k1] }),
        deleteBySource: vi.fn().mockResolvedValue(0),
        listByChatItemDataIds
      },
      ChatSubagentItemRepository: {
        deleteBySourceWithOffloadKeys: vi
          .fn()
          .mockResolvedValue({ deletedCount: 1, offloadKeys: [k2] }),
        deleteBySource: vi.fn().mockResolvedValue(0)
      },
      ChatItemRepository: {
        deleteBySource: vi.fn().mockResolvedValue(0),
        softDeleteByDataIds: vi.fn().mockResolvedValue(1),
        findLatestActiveInteractiveTail: vi.fn().mockResolvedValue(null),
        findLogPushItemById: vi
          .fn()
          .mockResolvedValueOnce({ _id: 'h1', obj: 'Human', value: [{ text: { content: 'hi' } }] })
          .mockResolvedValueOnce({
            _id: 'a1',
            obj: 'AI',
            dataId: 'a1',
            value: [{ text: { content: 'ok' } }],
            durationSeconds: 2.5,
            time: new Date('2026-12-01T00:00:00Z')
          })
      }
    };
    m.injectRepo.mockImplementation((token: { name: string }) => repos[token.name] ?? {});

    await softDeleteChatItems({ ...scope, chatId: 'c1', contentIds: ['d1'] });
    expect(m.delKeys).not.toHaveBeenCalled();

    await deleteChatResourcesBySource({ ...scope, chatIds: ['c1'] });
    expect(m.delKeys).toHaveBeenCalledWith({ keys: [k1], tx: expect.anything() });
    expect(m.delKeys).toHaveBeenCalledWith({ keys: [k2], tx: expect.anything() });

    await deleteChatResourcesBySource(scope);
    expect(m.delPrefix).toHaveBeenCalledWith({ ...scope, tx: expect.anything() });

    // Runtime fallback for OceanBase repos without deleteBySourceWithOffloadKeys
    repos.ChatItemResponseRepository = { deleteBySource: vi.fn().mockResolvedValue(1) };
    repos.ChatSubagentItemRepository = { deleteBySource: vi.fn().mockResolvedValue(0) };
    m.delKeys.mockClear();
    await deleteChatResourcesBySource({ ...scope, chatIds: ['c1'] });
    expect(m.delKeys).not.toHaveBeenCalled();

    vi.useFakeTimers();
    const orig = { interval: serviceEnv.CHAT_LOG_INTERVAL, url: serviceEnv.CHAT_LOG_URL };
    Object.assign(serviceEnv, { CHAT_LOG_INTERVAL: 10, CHAT_LOG_URL: 'http://log.local' });
    try {
      pushChatLog({ chatId: 'c1', chatItemIdHuman: 'h1', chatItemIdAi: 'a1', appId: sourceId });
      await vi.advanceTimersByTimeAsync(20);
      expect(listByChatItemDataIds).not.toHaveBeenCalled();
      expect(m.axiosPost).toHaveBeenCalledWith(
        'http://log.local/api/chat/push',
        expect.objectContaining({ responseTime: 2500 })
      );
    } finally {
      Object.assign(serviceEnv, { CHAT_LOG_INTERVAL: orig.interval, CHAT_LOG_URL: orig.url });
      vi.useRealTimers();
    }
  });

  it('reclaims offloadKeys into 0s s3_ttls via real injectRepo() Proxy on deleteChatBatchBySource', async () => {
    m.mocked = false;
    const realSourceId = createEntityId();
    const realTeamId = createEntityId();
    const realTmbId = createEntityId();
    const realChatId = `proxy-del-${createEntityId()}`;
    const subSessionId = createEntityId();
    const respKey = buildChatResponseOffloadKey({
      sourceType,
      sourceId: realSourceId,
      kind: 'response',
      rowId: createEntityId(),
      slot: 'httpResult'
    });
    const subKey = buildChatResponseOffloadKey({
      sourceType,
      sourceId: realSourceId,
      kind: 'subagent',
      rowId: createEntityId(),
      slot: 'payload'
    });

    await insertChatDoc({
      sourceType,
      appId: realSourceId,
      teamId: realTeamId,
      tmbId: realTmbId,
      chatId: realChatId
    });
    const respRepo = injectRepo(ChatItemResponseRepoToken);
    const subRepo = injectRepo(ChatSubagentItemRepoToken);
    await respRepo.createMany({
      items: [
        {
          teamId: realTeamId,
          sourceType,
          sourceId: realSourceId,
          chatId: realChatId,
          chatItemDataId: 'ai-proxy-1',
          data: {
            id: 'node-1',
            nodeId: 'node-1',
            moduleName: 'HTTP',
            moduleType: FlowNodeTypeEnum.httpRequest468
          },
          offloadKeys: [respKey]
        }
      ]
    });
    await subRepo.insertRun({
      run: {
        teamId: realTeamId,
        subSessionId,
        targetAppId: realSourceId,
        rootSourceType: sourceType,
        rootSourceId: realSourceId,
        rootChatId: realChatId,
        rootChatItemDataId: 'ai-proxy-1',
        runSeq: 1,
        status: 'completed',
        input: [],
        steps: [],
        offloadKey: subKey
      }
    });

    const beforeDeleteMs = Date.now();
    await deleteChatBatchBySource({
      sourceType,
      sourceId: realSourceId,
      chats: [{ chatId: realChatId }]
    });

    expect(
      await respRepo.listByChatItemDataIds({
        sourceType,
        sourceId: realSourceId,
        chatId: realChatId,
        chatItemDataIds: ['ai-proxy-1']
      })
    ).toHaveLength(0);
    expect(
      await subRepo.findRunsBySubSession({
        teamId: realTeamId,
        rootSourceType: sourceType,
        rootSourceId: realSourceId,
        rootChatId: realChatId,
        subSessionId
      })
    ).toHaveLength(0);

    const expired = await injectRepo(S3TtlRepoToken).findExpired({
      before: new Date(Date.now() + 60_000),
      limit: 500
    });
    const scheduledKeys = expired.items
      .filter((doc) => doc.expiredTime.getTime() <= beforeDeleteMs + 10_000)
      .flatMap((doc) => doc.keys ?? (doc.minioKey ? [doc.minioKey] : []));
    expect(scheduledKeys).toEqual(expect.arrayContaining([respKey, subKey]));
  });
});
