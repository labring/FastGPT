import { beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo, resolveRepoInstance } from '@fastgpt/dal/db/container';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import { ChatItemResponseRepoToken } from '@fastgpt/dal/db/repos/chatItemResponse/repo';
import { ChatSubagentItemRepoToken } from '@fastgpt/dal/db/repos/chatSubagentItem/repo';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { ChatGenerationLeaseCache } from '@fastgpt/dal/redis/lease/chat/chatGenerationLease';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import {
  buildChatResponseOffloadKey,
  getS3ChatResponseOffloadSource
} from '@fastgpt/service/common/s3/sources/chatResponseOffload';
import {
  deleteChatBatchBySource,
  deleteChatResourcesBySource,
  recoverChatCleanups,
  softDeleteChatItems
} from '@fastgpt/service/core/chat/delete';
import {
  createWorkflowNodeResponseWriter,
  WorkflowNodeResponseWriter
} from '@fastgpt/service/core/chat/nodeResponseStorage';
import { createWorkflowEntryNodeResponseSink } from '@fastgpt/service/core/workflow/dispatch/context/nodeResponse';
import { dispatchSubAgentTool as dispatchSubAgentToolRaw } from '@fastgpt/service/core/workflow/dispatch/ai/agent/sub/app';
import { summarizeRuntimeNodeResponses } from '@fastgpt/service/core/workflow/dispatch/utils/summary';
import { WorkflowStepMemoContext } from '@fastgpt/service/core/workflow/memo/context';
import { createTestWorkflowDispatch } from '@fastgpt/service/test/core/workflow/dispatch/context/fixtures';
import { countChatDocs, insertChatDoc, updateOneChatDoc } from '@test/utils/chatFixture';

const dispatchSubAgentTool = createTestWorkflowDispatch(dispatchSubAgentToolRaw);
const m = vi.hoisted(() => ({ strip: false, sp: vi.fn(), ld: vi.fn(), ex: vi.fn(), f: vi.fn() }));
vi.mock('@fastgpt/service/common/s3/sources/chat', async (o) => ({
  ...(await o<Record<string, unknown>>()),
  getS3ChatSource: () => ({
    scheduleChatFilesDeletionByPrefixes: m.f,
    scheduleChatFilesDeletionByPrefix: m.f
  })
}));
vi.mock('@fastgpt/service/common/s3/sources/toolOutputSpill', () => ({
  getS3ToolOutputSpillSource: () => ({
    listDeletionKeysForChats: m.sp,
    scheduleDeletionByKeys: m.f,
    scheduleDeletionByPrefix: m.f
  })
}));
vi.mock('@fastgpt/service/core/workflow/resource/service', async (o) => ({
  ...(await o<Record<string, unknown>>()),
  loadChildWorkflowWithResource: (...a: unknown[]) => m.ld(...a)
}));
vi.mock('@fastgpt/service/core/workflow/dispatch/child/runApp', async (o) => ({
  ...(await o<Record<string, unknown>>()),
  executeChildWorkflow: (...a: unknown[]) => m.ex(...a)
}));
vi.mock('@fastgpt/dal/db/container', async (o) => {
  const actual = await o<typeof import('@fastgpt/dal/db/container')>();
  const targets = new Set(['ChatItemResponseRepository', 'ChatSubagentItemRepository']);
  return {
    ...actual,
    injectRepo: (...a: Parameters<typeof actual.injectRepo>) => {
      const r = actual.injectRepo(...a);
      return m.strip &&
        targets.has(a[0].name) &&
        'deleteBySource' in r &&
        typeof r.deleteBySource === 'function'
        ? { deleteBySource: r.deleteBySource.bind(r) }
        : r;
    }
  };
});

describe('chat offload delete cascade & concurrency invariants', () => {
  const sourceType = ChatSourceTypeEnum.app;
  const httpType = FlowNodeTypeEnum.httpRequest468;
  const nd = { id: 'n1', nodeId: 'n1', moduleName: 'H', moduleType: httpType };
  const inline5 = Array.from({ length: 5 }, (_, i) => ({ ...nd, id: `in-${i}` }));
  let s = { sid: '', tid: '', tmbId: '', subSid: '' };
  const rs = () => ({ sourceType, sourceId: s.sid });
  const respRepo = () => injectRepo(ChatItemResponseRepoToken);
  const wScope = (c: string) => ({ ...rs(), teamId: s.tid, chatId: c, chatItemDataId: `ai-${c}` });
  const seedChat = async (chatId: string, gen?: string | Record<string, unknown>) => {
    await insertChatDoc({ sourceType, appId: s.sid, teamId: s.tid, tmbId: s.tmbId, chatId });
    const p = typeof gen === 'string' ? { genRunId: gen, genEpoch: 1, genFinalized: false } : gen;
    if (p) await updateOneChatDoc({ appId: s.sid, chatId }, { $set: p });
  };
  const countRes = async (chatId: string, id = `ai-${chatId}`) =>
    (await respRepo().listByChatItemDataIds({ ...rs(), chatId, chatItemDataIds: [id] })).length;
  const delChat = (chatId: string) => deleteChatBatchBySource({ ...rs(), chats: [{ chatId }] });

  beforeEach(() => {
    vi.clearAllMocks();
    m.strip = false;
    m.sp.mockResolvedValue({ keys: [] });
    const [sid, tid, tmbId, subSid] = [0, 1, 2, 3].map(createEntityId);
    s = { sid, tid, tmbId, subSid };
  });

  type TxArg = { id: string; rows: typeof inline5; tx?: DbSession; fail?: boolean };
  it.each([
    ['active', 'ra', 5, 1],
    ['deleted', 'ra', 0, 0],
    ['mismatch', 'rb', 0, 0]
  ] as const)(
    'aligns self-tx and external-tx default guard (%s)',
    async (state, runId, exp5, exp1) => {
      const touchSpy = vi.spyOn(resolveRepoInstance(ChatRepoToken), 'touchActiveRoundForPersist');
      const repos = [ChatRepoToken, ChatItemResponseRepoToken];
      const runCase = async ({ id, rows, tx, fail }: TxArg) => {
        const w = createWorkflowNodeResponseWriter({ ...wScope(id), runId, runEpoch: 1, tx });
        const beforeCalls = touchSpy.mock.calls.length;
        await w.record([...rows]);
        if (rows.length === 5 && state !== 'active') await w.record([{ ...nd, id: 'after-stop' }]);
        await w.close();
        if (fail) throw new Error('outer rollback');
        return [w.isFullyFlushed, touchSpy.mock.calls.length - beforeCalls] as const;
      };
      try {
        for (const ext of [false, true])
          for (const rows of [inline5, [nd]]) {
            const id = `tx-${state}-${ext}-${rows.length}-${createEntityId()}`;
            await seedChat(id, 'ra');
            if (state === 'deleted') await delChat(id);
            const fn = (tx: DbSession) => runCase({ id, rows, tx });
            const res = await (ext ? runInTransaction(fn, { repos }) : runCase({ id, rows }));
            expect(await countRes(id)).toBe(rows.length === 5 ? exp5 : exp1);
            expect(res).toEqual([true, 1]);
          }
        if (state === 'active') {
          const id = `tx-rb-${createEntityId()}`;
          await seedChat(id, 'ra');
          const rb = (tx: DbSession) => runCase({ id, rows: inline5, tx, fail: true });
          await expect(runInTransaction(rb, { repos })).rejects.toThrow('outer rollback');
          expect(await countRes(id)).toBe(0);
        }
      } finally {
        touchSpy.mockRestore();
      }
    }
  );

  it('reclaims offloadKey, handles soft/source/OB delete, and enforces parent-lock races', async () => {
    const { sid, tid, tmbId, subSid } = s;
    const src = rs();
    const [chat0, chatOb] = [`proxy-del-${createEntityId()}`, `ob-del-${createEntityId()}`];
    const mkKey = (kind: 'response' | 'subagent') =>
      buildChatResponseOffloadKey({ ...src, kind, rowId: createEntityId() });
    const [respKey, subKey, obKey] = [mkKey('response'), mkKey('subagent'), mkKey('response')];
    const subRepo = injectRepo(ChatSubagentItemRepoToken);
    const seedResp = (chatId: string, offloadKey: string) =>
      respRepo().createMany({ items: [{ ...wScope(chatId), offloadKey, data: nd }] });
    const subBase = { teamId: tid, rootSourceType: sourceType, rootSourceId: sid };
    const pfx = `chat-response-offload/${sourceType}/${sid}/`;
    const isSoon = (t: number) => t <= Date.now() + 10_000;
    const isTemp = (t: number) => t > Date.now() + 3_600_000;
    const getTtls = async () => {
      const before = new Date(Date.now() + 10_800_000);
      const { items } = await injectRepo(S3TtlRepoToken).findExpired({ before, limit: 500 });
      return items.flatMap((d) =>
        (d.keys ?? [d.minioKey, d.prefixKey].filter((k): k is string => Boolean(k)))
          .filter((k) => k.startsWith(pfx))
          .map((key) => ({ key, exp: d.expiredTime.getTime() }))
      );
    };
    const soonKeys = async () => (await getTtls()).filter((r) => isSoon(r.exp)).map((r) => r.key);
    const countSub = async (rootChatId: string, subSessionId = subSid) =>
      (await subRepo.findRunsBySubSession({ ...subBase, rootChatId, subSessionId })).length;
    const counts = async (c: string, subId?: string) => [
      await countChatDocs({ appId: sid, chatId: c }),
      await countRes(c),
      ...(subId ? [await countSub(c, subId)] : [])
    ];
    const mockSubOut = (content: string) =>
      m.ex.mockResolvedValue({
        assistantResponses: [{ text: { content } }],
        flowUsages: [],
        system_memories: {},
        runtimeSummary: summarizeRuntimeNodeResponses(undefined, []),
        isSuspended: false,
        isStopping: false
      });
    await Promise.all([seedChat(chat0), seedChat(chatOb), seedResp(chat0, respKey)]);
    await seedResp(chatOb, obKey);
    await subRepo.insertRun({
      run: {
        ...subBase,
        rootChatId: chat0,
        subSessionId: subSid,
        targetAppId: sid,
        rootChatItemDataId: `ai-${chat0}`,
        runSeq: 1,
        status: 'completed',
        input: [],
        steps: [],
        offloadKey: subKey
      }
    });

    await softDeleteChatItems({ ...src, chatId: chat0, contentIds: [`ai-${chat0}`] });
    expect(await getTtls()).toEqual([]);
    await delChat(chat0);
    m.strip = true;
    await deleteChatResourcesBySource({ ...src, chatIds: [chatOb] });
    m.strip = false;
    const ttls0 = await getTtls();
    expect([await counts(chat0, subSid), await countRes(chatOb)]).toEqual([[0, 0, 0], 0]);
    expect(await soonKeys()).toEqual(expect.arrayContaining([respKey, subKey]));
    expect(ttls0.map((r) => r.key)).not.toContain(obKey);

    const uploadSpy = vi.spyOn(getS3ChatResponseOffloadSource().client, 'uploadObject');
    uploadSpy.mockImplementation(async ({ key }) => ({ bucket: 'private', key }));
    const bigNode = { ...nd, httpResult: { big: 'z'.repeat(70_000) } };
    const mkW = (c: string, g?: { runId?: string; runEpoch?: number }) =>
      new WorkflowNodeResponseWriter({ ...wScope(c), ...g });
    try {
      // Scenario A: 11-min leaseless recoverChatCleanups vs late Writer & sub/app offload persistence
      const [chatA, childId] = [`rec-11m-${createEntityId()}`, createEntityId()];
      const scopeA = { appId: sid, chatId: chatA };
      const ids = { teamId: tid, tmbId };
      await seedChat(chatA, 'ra');
      const writerA = mkW(chatA, { runId: 'ra', runEpoch: 1 });
      await writerA.record([bigNode]);
      m.ld.mockResolvedValue({
        appData: { _id: childId, type: AppTypeEnum.chatAgent, ...ids, name: 'Sub' },
        childVersion: { chatConfig: {} },
        resourceContext: {}
      });
      mockSubOut('s'.repeat(70_000));
      const mkSub = (p: { chatId: string; runId: string; guardParentChat?: boolean }) =>
        dispatchSubAgentTool({
          callId: 'c-sub',
          stream: false,
          app: { id: childId, name: 'Sub', avatar: '' },
          userChatInput: 'go',
          customAppVariables: {},
          runningAppInfo: { ...src, ...ids, name: 'P' },
          runningUserInfo: { ...ids, username: 'u', teamName: 't', memberName: 'm', contact: '' },
          timezone: 'Asia/Shanghai',
          externalProvider: {},
          uid: tmbId,
          chatId: p.chatId,
          responseChatItemId: `ai-${p.chatId}`,
          query: [],
          runtimeControl: { persistSubagent: true, guardParentChat: Boolean(p.guardParentChat) },
          stepMemoContext: new WorkflowStepMemoContext({
            runId: p.runId,
            epoch: 1,
            teamId: tid,
            ...src,
            chatId: p.chatId,
            responseChatItemId: `ai-${p.chatId}`,
            canPersistMemos: false
          })
        });
      const subRes = await mkSub({ chatId: chatA, runId: 'ra' });
      m.sp.mockResolvedValueOnce({ keys: [], nextAfterKey: 'p1' });
      const lf = vi.spyOn(ChatGenerationLeaseCache.prototype, 'getTokens');
      lf.mockRejectedValueOnce(new Error('ld'));
      const scope = { teamId: tid };
      const delA = deleteChatResourcesBySource({ ...src, chatIds: [chatA], scope });
      await expect(delA).rejects.toThrow('ld');
      lf.mockRestore();
      expect(await countChatDocs({ ...scopeA, cleanupId: { $exists: true } })).toBe(1);
      await updateOneChatDoc(scopeA, { $set: { deleteTime: new Date(Date.now() - 660_000) } });
      await recoverChatCleanups(vi.fn());
      await Promise.all([writerA.close(), subRes.settleAfterModeration?.(true)]);
      await recoverChatCleanups(vi.fn());
      const kindsA = (await getTtls()).filter((r) => isTemp(r.exp)).map((r) => r.key.split('/')[3]);
      expect(await counts(chatA, subRes.subAgentRef!.subSessionId)).toEqual([0, 0, 0]);
      expect(kindsA).toEqual(expect.arrayContaining(['response', 'subagent']));
      // Scenario B: overlap WriteConflict retry, both serial commit orders, & Promise.all race
      for (const mode of ['overlap', 'writerFirst', 'cleanupFirst', 'concurrent'] as const) {
        const chatB = `race-${mode}-${createEntityId()}`;
        await seedChat(chatB);
        const wB = mkW(chatB);
        await wB.record([bigNode]);
        const before = new Set((await getTtls()).map((r) => r.key));
        if (mode === 'overlap')
          m.sp.mockImplementationOnce(async () => (await wB.close(), { keys: [] }));
        await (mode === 'writerFirst'
          ? wB.close().then(() => delChat(chatB))
          : mode === 'cleanupFirst'
            ? delChat(chatB).then(() => wB.close())
            : mode === 'concurrent'
              ? Promise.all([wB.close(), delChat(chatB)])
              : delChat(chatB));
        const added = (await getTtls()).filter((r) => !before.has(r.key));
        expect([...(await counts(chatB)), added.length]).toEqual([0, 0, 1]);
        const chk = mode === 'cleanupFirst' ? isTemp : isSoon;
        if (mode !== 'concurrent') expect(chk(added[0].exp)).toBe(true);
      }
      // Scenario C: superseded epoch rejects stale offload; crashed cleanup finishes
      const [chatC, crashKey] = [`stale-crash-${createEntityId()}`, mkKey('response')];
      const scopeC = { appId: sid, chatId: chatC };
      await seedChat(chatC, { genRunId: 'rc', genEpoch: 2, genFinalized: false });
      const wStale = mkW(chatC, { runId: 'rc', runEpoch: 1 });
      await wStale.record([bigNode]);
      const beforeC = new Set((await getTtls()).map((r) => r.key));
      await wStale.close();
      const staleExp = (await getTtls()).filter((r) => !beforeC.has(r.key))[0]?.exp ?? 0;
      expect([await countRes(chatC), isTemp(staleExp)]).toEqual([0, true]);
      await seedResp(chatC, crashKey);
      await updateOneChatDoc(scopeC, { $set: { cleanupId: tid, deleteTime: new Date(0) } });
      await recoverChatCleanups(vi.fn());
      expect([await countChatDocs(scopeC), await countRes(chatC)]).toEqual([0, 0]);
      expect(await soonKeys()).toEqual(expect.arrayContaining([crashKey]));
      // Scenario D: entry sink default & subagent guard block late inline orphans; whole-source prefix deletes all
      const [chatLive, chatIn] = ['live', 'del'].map((k) => `inline-${k}-${createEntityId()}`);
      const toIn = (rows: typeof inline5) => rows.map((response) => ({ response }));
      mockSubOut('small-inline');
      await Promise.all([seedChat(chatLive, 'rl'), seedChat(chatIn, 'rd')]);
      const [subLive, subIn] = await Promise.all([
        mkSub({ chatId: chatLive, runId: 'rl', guardParentChat: true }),
        mkSub({ chatId: chatIn, runId: 'rd', guardParentChat: true })
      ]);
      const cfg = { persistToDb: true, retainInMemory: false };
      const sinkIn = createWorkflowEntryNodeResponseSink({
        ...wScope(chatIn),
        nodeResponseWriteConfig: cfg,
        runId: 'rd',
        runEpoch: 1
      });
      await sinkIn.publish(toIn(inline5.slice(0, 4)));
      await delChat(chatIn);
      await sinkIn.publish(toIn([inline5[4], { ...nd, id: 'in-after-stop' }]));
      await sinkIn.close();
      await subLive.settleAfterModeration?.(true);
      await subIn.settleAfterModeration?.(true);
      expect(await counts(chatLive, subLive.subAgentRef!.subSessionId)).toEqual([1, 0, 1]);
      expect(await counts(chatIn, subIn.subAgentRef!.subSessionId)).toEqual([0, 0, 0]);
      await deleteChatResourcesBySource(src);
      expect(await soonKeys()).toContain(pfx);
    } finally {
      uploadSpy.mockRestore();
    }
  });
});
