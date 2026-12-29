import { describe, expect, it, vi } from 'vitest';
import * as dbContainer from '@fastgpt/dal/db/container';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { ChatItemResponseRepoToken } from '@fastgpt/dal/db/repos/chatItemResponse/repo';
import { ChatStepMemoRepoToken } from '@fastgpt/dal/db/repos/chatStepMemo/repo';
import {
  CHAT_STEP_MEMO_TTL_SECONDS,
  type ChatStepMemoDomainDTO,
  type ChatStepMemoRepository
} from '@fastgpt/dal/db/repos/chatStepMemo/repo.type';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ChatSourceEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import {
  buildChatResponseOffloadKey,
  getS3ChatResponseOffloadSource
} from '@fastgpt/service/common/s3/sources/chatResponseOffload';
import { deleteChatResourcesBySource } from '@fastgpt/service/core/chat/delete';
import {
  MAX_CHAT_STEP_MEMO_BYTES,
  WorkflowStepMemoContext
} from '@fastgpt/service/core/workflow/memo/context';
import { insertChatDoc } from '@test/utils/chatFixture';

describe('WorkflowStepMemoContext pure-DB persistence, oversized skip without truncation, and chat/app cascade delete', () => {
  it('stores small and >64KB payloads in DB with 7-day TTL, skips oversized/BSON/invalid/expired entries cleanly, dedupes toolResponseRef, and rethrows DAL I3 unknown-outcome errors', async () => {
    const teamId = createEntityId();
    const sourceId = createEntityId();
    const chatId = `chat-memo-${Date.now()}`;
    const runId = `run-pure-db-${createEntityId()}`;
    const repo = injectRepo(ChatStepMemoRepoToken);

    expect(MAX_CHAT_STEP_MEMO_BYTES).toBe(15 * 1024 * 1024);
    expect(CHAT_STEP_MEMO_TTL_SECONDS).toBe(7 * 24 * 60 * 60);

    const ctxE1 = new WorkflowStepMemoContext({
      runId,
      epoch: 1,
      teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId
    });

    // 1. 小载荷直接落 DB，且默认 7 天过期
    const beforeSave = Date.now();
    const smallPayload = {
      data: { answer: 'compact output', score: 0.98 },
      answerText: 'compact output'
    };
    expect(
      await ctxE1.saveMemo({
        memoKey: 'root::node-small::0',
        payload: smallPayload,
        nodeResponseId: 'nr_small'
      })
    ).toBe(true);

    // 2. >64KB 大载荷同样纯 DB 持久化（零 S3 溢出）
    const largeText = 'Z'.repeat(128 * 1024);
    const largePayload = { data: { chunks: [largeText], count: 1 } };
    expect(
      await ctxE1.saveMemo({
        memoKey: 'root::node-large::0',
        payload: largePayload,
        nodeResponseId: 'nr_large'
      })
    ).toBe(true);

    // 3. 超过安全上限时直接跳过持久化返回 false（绝不截断落库）
    const tightCtx = new WorkflowStepMemoContext({
      runId,
      epoch: 1,
      teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId,
      maxMemoBytes: 256
    });
    expect(
      await tightCtx.saveMemo({
        memoKey: 'root::node-oversized::0',
        payload: { data: { big: 'A'.repeat(1024) } }
      })
    ).toBe(false);

    const allMemos = await repo.findByRunId({ runId });
    expect(allMemos.map((m) => m.memoKey).sort()).toEqual([
      'root::node-large::0',
      'root::node-small::0'
    ]);
    const storedSmall = allMemos.find((m) => m.memoKey === 'root::node-small::0')!;
    expect(storedSmall.outputPayload).toEqual(smallPayload);
    expect(storedSmall.expiresAt.getTime() - beforeSave).toBeGreaterThanOrEqual(
      (CHAT_STEP_MEMO_TTL_SECONDS - 5) * 1000
    );

    const ctxE2 = new WorkflowStepMemoContext({
      runId,
      epoch: 2,
      teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId
    });
    await ctxE2.preload();
    const smallHit = ctxE2.lookupMemo({ memoKey: 'root::node-small::0' });
    expect(smallHit.status === 'hit' ? smallHit.payload : null).toEqual(smallPayload);
    const largeHit = ctxE2.lookupMemo({ memoKey: 'root::node-large::0' });
    expect(largeHit.status === 'hit' ? largeHit.payload : null).toEqual(largePayload);

    // 4. 预加载到已过期记录或 schema 非法载荷时安全 miss
    const expiredMemo: ChatStepMemoDomainDTO = {
      ...storedSmall,
      memoKey: 'root::expired::0',
      expiresAt: new Date(Date.now() - 1000)
    };
    const invalidPayloadMemo: ChatStepMemoDomainDTO = {
      ...storedSmall,
      memoKey: 'root::invalid-payload::0',
      outputPayload: { skipHandleId: 'not-an-array' }
    };
    const filterRepo: ChatStepMemoRepository = {
      findByRunId: vi.fn().mockResolvedValue([expiredMemo, invalidPayloadMemo]),
      upsertByRunAndKey: vi.fn(),
      deleteBySource: vi.fn().mockResolvedValue(0)
    };
    const filterCtx = new WorkflowStepMemoContext({
      runId,
      epoch: 2,
      teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId,
      repo: filterRepo
    });
    await filterCtx.preload();
    expect(filterCtx.lookupMemo({ memoKey: 'root::expired::0' })).toEqual({ status: 'miss' });
    expect(filterCtx.lookupMemo({ memoKey: 'root::invalid-payload::0' })).toEqual({
      status: 'miss'
    });
    // 不可 JSON 序列化载荷（如循环引用）跳过写库并返回 false
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(
      await filterCtx.saveMemo({
        memoKey: 'root::non-serializable::0',
        payload: { data: circular }
      })
    ).toBe(false);
    expect(filterRepo.upsertByRunAndKey).not.toHaveBeenCalled();

    // 5. Mongo BSONObjectTooLarge (10334) / BSONSerializeError / 普通瞬时错误均降级跳过返回 false；
    //    DAL I3 事务提交结果未知（DbTransactionOutcomeUnknownError）严禁被吞成 false，必须原样保留 cause 上抛
    const obUnknownCause = Object.assign(new Error('Transaction result is unknown'), {
      errno: 6225
    });
    const unknownOutcomeErr = new DbTransactionOutcomeUnknownError(obUnknownCause);
    const errRepo: ChatStepMemoRepository = {
      upsertByRunAndKey: vi
        .fn()
        .mockRejectedValueOnce(Object.assign(new Error('BSONObjectTooLarge'), { code: 10334 }))
        .mockRejectedValueOnce(
          Object.assign(new Error('BSON serialize failed'), { name: 'BSONSerializeError' })
        )
        .mockRejectedValueOnce(new Error('network reset'))
        .mockRejectedValueOnce(unknownOutcomeErr),
      findByRunId: vi.fn().mockResolvedValue([]),
      deleteBySource: vi.fn().mockResolvedValue(0)
    };
    const errCtx = new WorkflowStepMemoContext({
      runId,
      epoch: 1,
      teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId,
      repo: errRepo
    });
    expect(
      await errCtx.saveMemo({ memoKey: 'root::bson-10334::0', payload: { data: { ok: 1 } } })
    ).toBe(false);
    expect(
      await errCtx.saveMemo({ memoKey: 'root::bson-ser::0', payload: { data: { ok: 1 } } })
    ).toBe(false);
    expect(
      await errCtx.saveMemo({ memoKey: 'root::net-err::0', payload: { data: { ok: 1 } } })
    ).toBe(false);
    const caught = await errCtx
      .saveMemo({ memoKey: 'root::ob-6225::0', payload: { data: { ok: 1 } } })
      .catch((e: unknown) => e);
    expect(caught).toBe(unknownOutcomeErr);
    expect(caught instanceof DbTransactionOutcomeUnknownError).toBe(true);
    if (caught instanceof DbTransactionOutcomeUnknownError) {
      expect(caught.cause).toBe(obUnknownCause);
    }
    expect(errRepo.upsertByRunAndKey).toHaveBeenCalledTimes(4);

    // 6. data 与 toolResponse 同值按键引用去重（8 MiB HTTP 原响应只存一份不触 15 MiB 上限），假值与异值保原义
    const dedupeRunId = `run-dedupe-${createEntityId()}`;
    const dedupeCtxE1 = new WorkflowStepMemoContext({
      runId: dedupeRunId,
      epoch: 1,
      teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId
    });
    const big8MiB = 'H'.repeat(8 * 1024 * 1024);
    expect(
      await dedupeCtxE1.saveMemo({
        memoKey: 'root::http-8mb::0',
        payload: {
          data: { httpRawResponse: big8MiB },
          toolResponse: big8MiB
        }
      })
    ).toBe(true);
    expect(
      await dedupeCtxE1.saveMemo({
        memoKey: 'root::http-subset::0',
        payload: {
          data: { httpRawResponse: 'raw', out: 'extracted', flag: false },
          toolResponse: { out: 'extracted', flag: false }
        }
      })
    ).toBe(true);
    for (const [idx, falsyVal] of [false, 0, '', null].entries()) {
      expect(
        await dedupeCtxE1.saveMemo({
          memoKey: `root::falsy-${idx}::0`,
          payload: {
            data: { httpRawResponse: falsyVal },
            toolResponse: falsyVal
          }
        })
      ).toBe(true);
    }
    expect(
      await dedupeCtxE1.saveMemo({
        memoKey: 'root::distinct::0',
        payload: {
          data: { httpRawResponse: false },
          toolResponse: 0
        }
      })
    ).toBe(true);
    // 单份即超 15 MiB 时去重后仍拒绝截断、直接跳过
    const over15MiB = 'X'.repeat(16 * 1024 * 1024);
    expect(
      await dedupeCtxE1.saveMemo({
        memoKey: 'root::true-overlimit::0',
        payload: {
          data: { httpRawResponse: over15MiB },
          toolResponse: over15MiB
        }
      })
    ).toBe(false);

    const rawStored = await repo.findByRunId({ runId: dedupeRunId });
    const raw8mb = rawStored.find((m) => m.memoKey === 'root::http-8mb::0');
    expect(raw8mb?.outputPayload.toolResponse).toBeUndefined();
    expect(raw8mb?.outputPayload.toolResponseRef).toBe('httpRawResponse');
    const rawSubset = rawStored.find((m) => m.memoKey === 'root::http-subset::0');
    expect(rawSubset?.outputPayload.toolResponse).toBeUndefined();
    expect(rawSubset?.outputPayload.toolResponseRef).toEqual(['out', 'flag']);
    expect(rawStored.find((m) => m.memoKey === 'root::true-overlimit::0')).toBeUndefined();

    // 续跑代次（epoch=2）从 DB 预加载后精确还原 toolResponse，异值与假值均不丢原义
    const dedupeCtxE2 = new WorkflowStepMemoContext({
      runId: dedupeRunId,
      epoch: 2,
      teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId
    });
    await dedupeCtxE2.preload();
    const hit8mb = dedupeCtxE2.lookupMemo({ memoKey: 'root::http-8mb::0' });
    expect(hit8mb.status === 'hit' && hit8mb.payload.toolResponse === big8MiB).toBe(true);
    const hitSubset = dedupeCtxE2.lookupMemo({ memoKey: 'root::http-subset::0' });
    expect(hitSubset.status === 'hit' ? hitSubset.payload.toolResponse : null).toEqual({
      out: 'extracted',
      flag: false
    });
    for (const [idx, falsyVal] of [false, 0, '', null].entries()) {
      const hitFalsy = dedupeCtxE2.lookupMemo({ memoKey: `root::falsy-${idx}::0` });
      expect(hitFalsy.status === 'hit' && Object.is(hitFalsy.payload.toolResponse, falsyVal)).toBe(
        true
      );
    }
    const hitDistinct = dedupeCtxE2.lookupMemo({ memoKey: 'root::distinct::0' });
    expect(
      hitDistinct.status === 'hit'
        ? { data: hitDistinct.payload.data, toolResponse: hitDistinct.payload.toolResponse }
        : null
    ).toEqual({ data: { httpRawResponse: false }, toolResponse: 0 });
  });

  it('cascades chat_step_memos deletion on single chat delete and whole-app delete', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const appA = createEntityId();
    const appB = createEntityId();

    await insertChatDoc({
      teamId,
      tmbId,
      appId: appA,
      chatId: 'chat-del-1',
      sourceType: ChatSourceTypeEnum.app,
      source: ChatSourceEnum.online
    });
    await insertChatDoc({
      teamId,
      tmbId,
      appId: appA,
      chatId: 'chat-del-2',
      sourceType: ChatSourceTypeEnum.app,
      source: ChatSourceEnum.online
    });
    await insertChatDoc({
      teamId,
      tmbId,
      appId: appB,
      chatId: 'chat-keep-b',
      sourceType: ChatSourceTypeEnum.app,
      source: ChatSourceEnum.online
    });

    for (const { sourceId, chatId, runId, ok } of [
      { sourceId: appA, chatId: 'chat-del-1', runId: 'run-del-1', ok: 1 },
      { sourceId: appA, chatId: 'chat-del-2', runId: 'run-del-2', ok: 2 },
      { sourceId: appB, chatId: 'chat-keep-b', runId: 'run-keep-b', ok: 3 }
    ]) {
      const ctx = new WorkflowStepMemoContext({
        runId,
        epoch: 1,
        teamId,
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        chatId
      });
      expect(await ctx.saveMemo({ memoKey: 'root::n1::0', payload: { data: { ok } } })).toBe(true);
    }

    const repo = injectRepo(ChatStepMemoRepoToken);

    // 1. 删除单个会话 chat-del-1：仅清 chat-del-1，保留 chat-del-2 与 appB
    await deleteChatResourcesBySource({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appA,
      chatIds: ['chat-del-1']
    });
    expect(await repo.findByRunId({ runId: 'run-del-1' })).toEqual([]);
    expect(await repo.findByRunId({ runId: 'run-del-2' })).toHaveLength(1);
    expect(await repo.findByRunId({ runId: 'run-keep-b' })).toHaveLength(1);

    // 2. 删除整个应用 appA：清空 appA 剩余备忘，保留 appB
    await deleteChatResourcesBySource({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appA
    });
    expect(await repo.findByRunId({ runId: 'run-del-2' })).toEqual([]);
    expect(await repo.findByRunId({ runId: 'run-keep-b' })).toHaveLength(1);
  });

  it('resolves ChatStepMemoRepoToken lazily, skips DB write when verifyEpochActive is false, and returns false without mutating cache on stale upsert', async () => {
    const baseOpts = {
      runId: `run-guard-${createEntityId()}`,
      epoch: 1,
      teamId: createEntityId(),
      sourceType: ChatSourceTypeEnum.app,
      sourceId: createEntityId(),
      chatId: `chat-guard-${Date.now()}`
    };
    const makeCtx = (
      overrides: Partial<
        Extract<ConstructorParameters<typeof WorkflowStepMemoContext>[0], { runId: string }>
      > = {}
    ) => new WorkflowStepMemoContext({ ...baseOpts, ...overrides });

    // 1. 惰性 DI：canPersistMemos === false 时构造/preload/saveMemo 全程不解析 ChatStepMemoRepoToken
    const injectRepoSpy = vi.spyOn(dbContainer, 'injectRepo');
    try {
      const nonPersistCtx = makeCtx({ epoch: 2, canPersistMemos: false });
      await nonPersistCtx.preload();
      expect(
        await nonPersistCtx.saveMemo({ memoKey: 'root::disabled::0', payload: { data: { ok: 1 } } })
      ).toBe(false);
      // 即使 canPersistMemos === true，构造函数本身也不应提前触发 injectRepo
      expect(makeCtx({ canPersistMemos: true }).canPersistMemos).toBe(true);
      expect(
        injectRepoSpy.mock.calls.filter(([token]) => token === ChatStepMemoRepoToken)
      ).toHaveLength(0);
    } finally {
      injectRepoSpy.mockRestore();
    }

    // 2. verifyEpochActive === false 跳过写库、不污染 preloadedMemos；3. 仓储返回 stale 同样返回 false 且不触发清位
    const upsertSpy = vi.fn().mockResolvedValue({ status: 'stale' as const });
    const mockRepo: ChatStepMemoRepository = {
      findByRunId: vi.fn().mockResolvedValue([]),
      upsertByRunAndKey: upsertSpy,
      deleteBySource: vi.fn().mockResolvedValue(0)
    };
    for (const [memoKey, active, expectedCalls] of [
      ['root::inactive::0', false, 0],
      ['root::stale-node::0', true, 1]
    ] as const) {
      const transitions: boolean[] = [];
      const ctx = makeCtx({
        repo: mockRepo,
        verifyEpochActive: vi.fn().mockResolvedValue(active),
        onVisibleStreamStateChange: (inFlight) => {
          transitions.push(inFlight);
        }
      });
      await ctx.beginInFlightVisibleStream();
      expect(await ctx.saveMemo({ memoKey, payload: { data: { answer: memoKey } } })).toBe(false);
      expect(upsertSpy).toHaveBeenCalledTimes(expectedCalls);
      expect(ctx.lookupMemo({ memoKey })).toEqual({ status: 'miss' });
      expect(transitions).toEqual([true]);
    }
  });

  it('hydrates referenced offloaded rows in preload(), skips unreferenced rows, and throws 503 on S3 failure', async () => {
    const [teamId, sourceId, rowId, skipRowId] = [0, 1, 2, 3].map(createEntityId);
    const scope = { teamId, sourceType: ChatSourceTypeEnum.app, sourceId, chatId: `c-${teamId}` };
    const [respId, runId] = [`r-${teamId}`, `run-${teamId}`];
    const k = (id: string) =>
      buildChatResponseOffloadKey({ ...scope, kind: 'response', rowId: id });
    const [liveKey, skipKey] = [k(rowId), k(skipRowId)];
    const skeleton = {
      id: 'nr-1',
      nodeId: 'n1',
      moduleName: 'P',
      moduleType: FlowNodeTypeEnum.pluginModule
    };
    const skipSkeleton = { ...skeleton, id: 'nr-skip' };
    await injectRepo(ChatItemResponseRepoToken).createMany({
      items: [
        { _id: rowId, ...scope, chatItemDataId: respId, offloadKey: liveKey, data: skeleton },
        {
          _id: skipRowId,
          ...scope,
          chatItemDataId: respId,
          offloadKey: skipKey,
          data: skipSkeleton
        }
      ]
    });
    await new WorkflowStepMemoContext({ runId, ...scope, epoch: 1 }).saveMemo({
      memoKey: 'root::n1::0',
      payload: { data: {} },
      nodeResponseId: 'nr-1'
    });
    const preloadE2 = async () => {
      const opts = { ...scope, runId, epoch: 2, responseChatItemId: respId };
      const ctx = new WorkflowStepMemoContext({ ...opts, replayVisibleOutputOnMemoHit: true });
      await ctx.preload();
      const hit = ctx.lookupMemo({ memoKey: 'root::n1::0' });
      return hit.status === 'hit' ? hit.nodeResponse : undefined;
    };
    const readSpy = vi.spyOn(getS3ChatResponseOffloadSource(), 'readPayload');
    try {
      readSpy.mockImplementation(async ({ key }) =>
        key === skipKey
          ? Promise.reject(new Error('skip dead'))
          : { ...skeleton, httpResult: { b: 1 }, pluginOutput: { a: 42 } }
      );
      const ok = await preloadE2();
      expect(ok).toMatchObject({ httpResult: { b: 1 }, pluginOutput: { a: 42 } });
      expect(readSpy.mock.calls.map(([p]) => p.key)).toEqual([liveKey]);

      readSpy.mockRejectedValue(new Error('s3 down'));
      const err = await preloadE2().catch((e: unknown) => e);
      expect(err instanceof ApiHttpError && err.statusCode).toBe(503);
    } finally {
      readSpy.mockRestore();
    }
  });
});
