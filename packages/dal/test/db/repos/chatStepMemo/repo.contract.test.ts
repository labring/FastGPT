import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Types, type Model } from 'mongoose';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbTransactionConflictError,
  isDbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { ChatStepMemoRepoToken } from '@fastgpt/dal/db/repos/chatStepMemo/repo';
import {
  CHAT_STEP_MEMO_TTL_SECONDS,
  ChatStepMemoCorruptedError,
  UpsertChatStepMemoWriteSchema,
  type UpsertChatStepMemoResult
} from '@fastgpt/dal/db/repos/chatStepMemo/repo.type';
import {
  ChatStepMemoCollectionName,
  chatStepMemoMongoCollection,
  type ChatStepMemoMongoDoc
} from '../../../../db/repos/chatStepMemo/mongo/schema';
import { getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  captureAndExplainMongoQuery,
  createContractBackends,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';

const T1 = new Date();
const T2 = new Date(T1.getTime() + 60 * 60 * 1000);

describe('ChatStepMemoRepository schema, index & write validation guards (MongoDB)', () => {
  it('declares 3 managed fg_ indexes (<= 23B) and enforces JSON-object outputPayload', () => {
    expect(ChatStepMemoCollectionName).toBe('chat_step_memos');
    expect(CHAT_STEP_MEMO_TTL_SECONDS).toBe(7 * 24 * 60 * 60);
    expect(chatStepMemoMongoCollection.datasource).toBe('main');
    expect(chatStepMemoMongoCollection.schema.get('minimize')).toBe(false);
    expect(chatStepMemoMongoCollection.schema.get('versionKey')).toBe(false);

    expect(
      chatStepMemoMongoCollection.indexes.map(({ key, options }) => ({
        key,
        name: options?.name,
        unique: options?.unique,
        expireAfterSeconds: options?.expireAfterSeconds
      }))
    ).toEqual([
      {
        key: { runId: 1, memoKey: 1 },
        name: 'fg_chat_memo_run_key_u',
        unique: true,
        expireAfterSeconds: undefined
      },
      {
        key: { expiresAt: 1 },
        name: 'fg_chat_memo_expire_ttl',
        unique: undefined,
        expireAfterSeconds: 0
      },
      {
        key: { sourceType: 1, sourceId: 1, chatId: 1 },
        name: 'fg_chat_memo_chat_idx',
        unique: undefined,
        expireAfterSeconds: undefined
      }
    ]);
    for (const idx of chatStepMemoMongoCollection.indexes) {
      expect(Buffer.byteLength(idx.options?.name ?? '', 'utf-8')).toBeLessThanOrEqual(23);
    }

    const base = {
      teamId: createEntityId(),
      sourceType: ChatSourceTypeEnum.app,
      sourceId: createEntityId(),
      chatId: 'chat-1',
      runId: 'run-1',
      epoch: 1,
      memoKey: 'root::node-1::0'
    };
    expect(UpsertChatStepMemoWriteSchema.safeParse(base).success).toBe(false);
    expect(
      UpsertChatStepMemoWriteSchema.safeParse({
        ...base,
        outputPayload: { answer: 'ok', nested: { count: 1 } }
      }).success
    ).toBe(true);
    expect(
      UpsertChatStepMemoWriteSchema.safeParse({
        ...base,
        outputPayload: { bad: BigInt(1) }
      }).success
    ).toBe(false);
  });
});

describe('ChatStepMemoRepository live contract (MongoDB)', () => {
  const backends = createContractBackends({
    mongoCollections: [chatStepMemoMongoCollection]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(ChatStepMemoRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      });

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      const getMongoModel = (): Model<ChatStepMemoMongoDoc> =>
        getDbRuntime('mongo').bindMongoModel<ChatStepMemoMongoDoc, Model<ChatStepMemoMongoDoc>>(
          chatStepMemoMongoCollection
        );
      const assertSaved = (res: UpsertChatStepMemoResult) => {
        expect(res.status).toBe('saved');
        if (res.status !== 'saved') throw new Error('expected saved');
        return res.memo;
      };

      it('upserts idempotently preserving _id/createdAt, normalizes JSON payload, and supports unsetting nodeResponseId', async () => {
        const teamId = createEntityId();
        const sourceId = createEntityId();
        const fixedId = createEntityId();
        const input = {
          _id: fixedId,
          teamId,
          sourceType: ChatSourceTypeEnum.app,
          sourceId,
          chatId: 'chat-upsert',
          runId: 'run-upsert',
          epoch: 1,
          memoKey: 'root::node-a::0',
          outputPayload: { text: 'v1', when: T1, omitted: undefined },
          nodeResponseId: 'resp-1'
        };

        const inserted = assertSaved(await repo.upsertByRunAndKey({ data: input, now: T1 }));
        expect(inserted._id).toBe(fixedId);
        expect(inserted.createdAt).toEqual(T1);
        expect(inserted.expiresAt).toEqual(
          new Date(T1.getTime() + CHAT_STEP_MEMO_TTL_SECONDS * 1000)
        );
        expect(inserted.outputPayload).toEqual({ text: 'v1', when: T1.toISOString() });
        expect(inserted.nodeResponseId).toBe('resp-1');

        const updatedRes = await repo.upsertByRunAndKey({
          data: {
            ...input,
            _id: createEntityId(),
            epoch: 2,
            outputPayload: { text: 'v2' },
            nodeResponseId: undefined
          },
          now: T2
        });
        const updated = assertSaved(updatedRes);
        expect(updated._id).toBe(fixedId);
        expect(updated.createdAt).toEqual(T1);
        expect(updated.epoch).toBe(2);
        expect(updated.outputPayload).toEqual({ text: 'v2' });
        expect(updated.nodeResponseId).toBeUndefined();

        const loaded = await repo.findByRunId({ runId: 'run-upsert' });
        expect(loaded).toEqual([updated]);
        expect(await repo.findByRunId({ runId: '' })).toEqual([]);
      });

      it('enforces monotonic epoch writes: late lower-epoch upsert returns stale without retries or mutating higher-epoch doc', async () => {
        const base = {
          teamId: createEntityId(),
          sourceType: ChatSourceTypeEnum.app,
          sourceId: createEntityId(),
          chatId: 'chat-mono',
          runId: 'run-mono',
          memoKey: 'root::node-mono::0'
        };
        const put = (epoch: number, version: string, nodeResponseId: string, now = T2) =>
          repo.upsertByRunAndKey({
            data: { ...base, epoch, outputPayload: { version }, nodeResponseId },
            now
          });

        // 1. E1 -> E2 单调升级覆盖成功，保留 _id 与 createdAt
        const e1 = assertSaved(await put(1, 'e1', 'nr_e1', T1));
        const e2 = assertSaved(await put(2, 'e2', 'nr_e2'));
        expect([e2._id, e2.createdAt, e2.epoch, e2.outputPayload, e2.nodeResponseId]).toEqual([
          e1._id,
          T1,
          2,
          { version: 'e2' },
          'nr_e2'
        ]);

        // 2. E2 已落盘后，迟到 E1 返回 { status: 'stale' }：零重试、不抛事务冲突、不改写 E2 文档
        const model = getMongoModel();
        const f1uSpy = vi.spyOn(model, 'findOneAndUpdate');
        const f1Spy = vi.spyOn(model, 'findOne');
        try {
          expect(await put(1, 'stale-e1', 'nr_stale')).toEqual({ status: 'stale' });
          expect([f1uSpy.mock.calls.length, f1Spy.mock.calls.length]).toEqual([1, 1]);
        } catch (err) {
          expect(err).not.toBeInstanceOf(DbTransactionConflictError);
          throw err;
        } finally {
          f1uSpy.mockRestore();
          f1Spy.mockRestore();
        }
        expect(await repo.findByRunId({ runId: 'run-mono' })).toEqual([e2]);

        // 3. 同代次（E2 -> E2）仍可幂等覆盖
        const same = assertSaved(await put(2, 'e2-updated', 'nr_e2_b'));
        expect([same._id, same.epoch, same.outputPayload, same.nodeResponseId]).toEqual([
          e1._id,
          2,
          { version: 'e2-updated' },
          'nr_e2_b'
        ]);

        // 4. 事务内迟到 E1 写入：预读直接返回 stale、不触发 11000 中止事务，同事务前后写入零重试一次提交
        let callbackCount = 0;
        const txStale = await runInTransaction(
          async (tx) => {
            callbackCount += 1;
            const putTx = (memoKey: string, outputPayload: Record<string, string>, id?: string) =>
              repo.upsertByRunAndKey({
                data: { ...base, ...(id ? { _id: id } : {}), memoKey, epoch: 1, outputPayload },
                now: T2,
                tx
              });
            await putTx('root::tx-before::0', { step: 'before' });
            const staleRes = await putTx(base.memoKey, { version: 'stale-e1' }, createEntityId());
            await putTx('root::tx-after::0', { step: 'after' });
            return staleRes;
          },
          { repos: [ChatStepMemoRepoToken] }
        );
        expect([txStale, callbackCount]).toEqual([{ status: 'stale' }, 1]);
        const afterTx = await repo.findByRunId({ runId: 'run-mono' });
        expect(afterTx.map((m) => m.memoKey).sort()).toEqual([
          'root::node-mono::0',
          'root::tx-after::0',
          'root::tx-before::0'
        ]);
        expect(afterTx.find((m) => m.memoKey === base.memoKey)).toEqual(same);
      });

      it('filters expired memos via $$NOW, revives same key on overwrite, rejects duplicate _id on distinct key, and fails closed on corrupted docs', async () => {
        const teamId = createEntityId();
        const sourceId = createEntityId();
        const past = new Date(Date.now() - 10_000);
        const future = new Date(Date.now() + 60_000);

        const expiredRes = await repo.upsertByRunAndKey({
          data: {
            teamId,
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: 'chat-ttl',
            runId: 'run-ttl',
            epoch: 1,
            memoKey: 'root::expired::0',
            outputPayload: { ok: false },
            expiresAt: past
          },
          now: T1
        });
        const expired = assertSaved(expiredRes);
        const liveRes = await repo.upsertByRunAndKey({
          data: {
            teamId,
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: 'chat-ttl',
            runId: 'run-ttl',
            epoch: 1,
            memoKey: 'root::live::0',
            outputPayload: { ok: true },
            expiresAt: future
          },
          now: T1
        });
        const live = assertSaved(liveRes);
        expect(await repo.findByRunId({ runId: 'run-ttl' })).toEqual([live]);

        // Duplicate _id across distinct (runId, memoKey) throws DbUniqueConflictError
        let dupErr: unknown;
        try {
          await repo.upsertByRunAndKey({
            data: {
              _id: live._id,
              teamId,
              sourceType: ChatSourceTypeEnum.app,
              sourceId,
              chatId: 'chat-ttl',
              runId: 'run-ttl',
              epoch: 1,
              memoKey: 'root::other::0',
              outputPayload: { ok: true },
              expiresAt: future
            },
            now: T1
          });
        } catch (err) {
          dupErr = err;
        }
        expect(isDbUniqueConflictError(dupErr)).toBe(true);

        // Revive expired key in place
        const revivedRes = await repo.upsertByRunAndKey({
          data: {
            teamId,
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: 'chat-ttl',
            runId: 'run-ttl',
            epoch: 2,
            memoKey: 'root::expired::0',
            outputPayload: { revived: true },
            expiresAt: future
          },
          now: T2
        });
        expect(assertSaved(revivedRes)._id).toBe(expired._id);
        expect((await repo.findByRunId({ runId: 'run-ttl' })).map((r) => r.memoKey).sort()).toEqual(
          ['root::expired::0', 'root::live::0']
        );

        // Corrupted persisted record fails closed with ChatStepMemoCorruptedError
        await ctx.insertRawRow({
          table: ChatStepMemoCollectionName,
          row: {
            _id: new Types.ObjectId(),
            teamId: new Types.ObjectId(teamId),
            sourceType: ChatSourceTypeEnum.app,
            sourceId: new Types.ObjectId(sourceId),
            chatId: 'chat-corrupt',
            runId: 'run-corrupt',
            epoch: 1,
            memoKey: 'root::bad::0',
            outputPayload: 'not-an-object',
            createdAt: T1,
            expiresAt: future
          }
        });
        await expect(repo.findByRunId({ runId: 'run-corrupt' })).rejects.toBeInstanceOf(
          ChatStepMemoCorruptedError
        );
      });

      it('deletes by source/chatIds with paged limit, honors transactions/foreign-session guard, and uses managed indexes', async () => {
        const teamId = createEntityId();
        const sourceId = createEntityId();
        const otherSourceId = createEntityId();

        for (let i = 0; i < 4; i++) {
          await repo.upsertByRunAndKey({
            data: {
              teamId,
              sourceType: ChatSourceTypeEnum.app,
              sourceId,
              chatId: i < 3 ? 'chat-a' : 'chat-b',
              runId: `run-${i}`,
              epoch: 1,
              memoKey: `root::n${i}::0`,
              outputPayload: { i }
            },
            now: T1
          });
        }
        await repo.upsertByRunAndKey({
          data: {
            teamId,
            sourceType: ChatSourceTypeEnum.app,
            sourceId: otherSourceId,
            chatId: 'chat-a',
            runId: 'run-sibling',
            epoch: 1,
            memoKey: 'root::s::0',
            outputPayload: { sibling: true }
          },
          now: T1
        });

        // Verify Mongo IXSCAN on fg_chat_memo_run_key_u and fg_chat_memo_chat_idx
        const findPlan = await captureAndExplainMongoQuery({
          model: getMongoModel(),
          method: 'find',
          run: () => repo.findByRunId({ runId: 'run-0' })
        });
        expect(findPlan.explain.hasCollscan).toBe(false);
        expect(findPlan.explain.usesIndex('fg_chat_memo_run_key_u')).toBe(true);

        const deletePlan = await captureAndExplainMongoQuery({
          model: getMongoModel(),
          method: 'find',
          run: () =>
            repo.deleteBySource({
              sourceType: ChatSourceTypeEnum.app,
              sourceId,
              chatIds: ['chat-a'],
              limit: 2
            })
        });
        expect(deletePlan.explain.hasCollscan).toBe(false);
        expect(deletePlan.explain.usesIndex('fg_chat_memo_chat_idx')).toBe(true);

        expect(
          await repo.deleteBySource({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatIds: ['chat-a'],
            limit: 2
          })
        ).toBe(1);
        expect(
          await repo.deleteBySource({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatIds: []
          })
        ).toBe(0);
        expect(
          await repo.deleteBySource({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: 'not-an-object-id'
          })
        ).toBe(0);
        await expect(
          repo.deleteBySource({ sourceType: ChatSourceTypeEnum.app, sourceId, limit: 0 })
        ).rejects.toBeInstanceOf(RangeError);

        // Multi-chunk 501 chatIds (> 500 chunk size) paged deletion & cross-chunk shared limit
        const bulkSourceId = createEntityId();
        const bulkChatIds = Array.from({ length: 501 }, (_, idx) => `bulk-chat-${idx}`);
        const makeBulkDoc = (bulkChatId: string, runPrefix: string, idx: number) => ({
          _id: new Types.ObjectId(),
          teamId: new Types.ObjectId(teamId),
          sourceType: ChatSourceTypeEnum.app,
          sourceId: new Types.ObjectId(bulkSourceId),
          chatId: bulkChatId,
          runId: `${runPrefix}-${idx}`,
          epoch: 1,
          memoKey: `root::${runPrefix}-${idx}::0`,
          outputPayload: { idx },
          createdAt: T1,
          expiresAt: new Date(T1.getTime() + 60_000)
        });
        await getMongoModel().collection.insertMany(
          bulkChatIds.map((bulkChatId, idx) => makeBulkDoc(bulkChatId, 'bulk', idx))
        );
        expect(
          await repo.deleteBySource({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: bulkSourceId,
            chatIds: bulkChatIds,
            limit: 500
          })
        ).toBe(500);
        expect(
          await repo.deleteBySource({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: bulkSourceId,
            chatIds: bulkChatIds,
            limit: 500
          })
        ).toBe(1);
        await getMongoModel().collection.insertMany(
          [bulkChatIds[0], bulkChatIds[1], bulkChatIds[2], bulkChatIds[500], 'bulk-chat-501'].map(
            (id, idx) => makeBulkDoc(id, 'cross', idx)
          )
        );
        expect(
          await repo.deleteBySource({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: bulkSourceId,
            chatIds: [...bulkChatIds, 'bulk-chat-501'],
            limit: 4
          })
        ).toBe(4);
        expect(
          await repo.deleteBySource({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: bulkSourceId,
            chatIds: [...bulkChatIds, 'bulk-chat-501'],
            limit: 4
          })
        ).toBe(1);
        expect(await repo.findByRunId({ runId: 'run-sibling' })).toHaveLength(1);

        // Transaction rollback leaves chat-b intact; commit deletes it while preserving sibling source
        await expect(
          runInTransaction(async (tx) => {
            expect(
              await repo.deleteBySource({ sourceType: ChatSourceTypeEnum.app, sourceId, tx })
            ).toBe(1);
            throw new Error('force-rollback');
          })
        ).rejects.toThrow('force-rollback');
        expect(await repo.findByRunId({ runId: 'run-3' })).toHaveLength(1);

        // Foreign-dialect tx guard runs before early returns on find, upsert, and delete
        const foreignSession = createManagedDbSession({
          dialect: 'oceanbase',
          datasource: 'main',
          nativeTx: {}
        });
        try {
          await expect(
            repo.findByRunId({ runId: '', tx: foreignSession.session })
          ).rejects.toBeInstanceOf(DbConfigurationError);
          await expect(
            repo.upsertByRunAndKey({
              data: {
                teamId,
                sourceType: ChatSourceTypeEnum.app,
                sourceId,
                chatId: 'chat-x',
                runId: 'run-x',
                epoch: 1,
                memoKey: 'root::x::0',
                outputPayload: { ok: 1 }
              },
              tx: foreignSession.session
            })
          ).rejects.toBeInstanceOf(DbConfigurationError);
          await expect(
            repo.deleteBySource({
              sourceType: ChatSourceTypeEnum.app,
              sourceId: 'not-an-object-id',
              chatIds: [],
              tx: foreignSession.session
            })
          ).rejects.toBeInstanceOf(DbConfigurationError);
        } finally {
          foreignSession.dispose('aborted');
        }

        await runInTransaction(async (tx) => {
          expect(
            await repo.deleteBySource({ sourceType: ChatSourceTypeEnum.app, sourceId, tx })
          ).toBe(1);
        });
        expect(await repo.findByRunId({ runId: 'run-3' })).toEqual([]);
        expect(await repo.findByRunId({ runId: 'run-sibling' })).toHaveLength(1);
      });
    });
  }
});
