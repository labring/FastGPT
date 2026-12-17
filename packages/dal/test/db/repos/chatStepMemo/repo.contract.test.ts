import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Types, type Model } from 'mongoose';
import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatStepMemoRepoToken } from '@fastgpt/dal/db/repos/chatStepMemo/repo';
import {
  CHAT_STEP_MEMO_TTL_SECONDS,
  ChatStepMemoCorruptedError,
  UpsertChatStepMemoWriteSchema
} from '@fastgpt/dal/db/repos/chatStepMemo/repo.type';
import {
  ChatStepMemoCollectionName,
  chatStepMemoMongoCollection,
  type ChatStepMemoMongoDoc
} from '../../../../db/repos/chatStepMemo/mongo/schema';
import { getDbRuntime } from '@fastgpt/dal/db/runtime';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertPhase1APureOceanBaseFailClosed,
  captureAndExplainMongoQuery,
  createContractBackends,
  runPhase1AHybridVerification,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';

const T1 = new Date();
const T2 = new Date(T1.getTime() + 60 * 60 * 1000);

describe('ChatStepMemoRepository Phase 1A topology, schema & index guards', () => {
  it('declares chat_step_memos with exact 3 managed fg_ indexes (all <= 23B) and enforces XOR payload/spillRef', () => {
    expect(ChatStepMemoCollectionName).toBe('chat_step_memos');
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
      memoKey: 'root::node-1::0',
      inputDigest: 'sha256-abc'
    };
    expect(UpsertChatStepMemoWriteSchema.safeParse(base).success).toBe(false);
    expect(
      UpsertChatStepMemoWriteSchema.safeParse({
        ...base,
        outputPayload: { ok: true },
        spillRef: 'memo_12345678'
      }).success
    ).toBe(false);
    expect(
      UpsertChatStepMemoWriteSchema.safeParse({
        ...base,
        outputPayload: { ok: true }
      }).success
    ).toBe(true);
    expect(
      UpsertChatStepMemoWriteSchema.safeParse({
        ...base,
        spillRef: 'memo_12345678'
      }).success
    ).toBe(true);
  });

  it('fails closed in pure OceanBase mode without fallbackMongo and routes to mongo in hybrid mode', async () => {
    const teamId = createEntityId();
    const sourceId = createEntityId();
    const repo = injectRepo(ChatStepMemoRepoToken);

    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () => repo.findByRunId({ runId: 'run-1' }),
        () =>
          repo.upsertByRunAndKey({
            data: {
              teamId,
              sourceType: ChatSourceTypeEnum.app,
              sourceId,
              chatId: 'chat-1',
              runId: 'run-1',
              epoch: 1,
              memoKey: 'root::n1::0',
              inputDigest: 'digest-1',
              outputPayload: { answer: 'ok' }
            },
            now: T1
          }),
        () =>
          repo.deleteByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: 'chat-1'
          }),
        () =>
          repo.deleteByChats({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatIds: ['chat-1']
          }),
        () =>
          repo.deleteBySource({
            sourceType: ChatSourceTypeEnum.app,
            sourceId
          })
      ],
      expectedMessagePattern: /ChatStepMemoRepository/
    });

    await runPhase1AHybridVerification({
      collections: [chatStepMemoMongoCollection],
      verify: async ({ getOceanBaseTxCalls, assertRejectsOceanBaseTx }) => {
        const saved = await runInTransaction(
          async (tx) => {
            expect(tx.dialect).toBe('mongo');
            return repo.upsertByRunAndKey({
              data: {
                teamId,
                sourceType: ChatSourceTypeEnum.app,
                sourceId,
                chatId: 'hybrid-chat',
                runId: 'run-hybrid',
                epoch: 1,
                memoKey: 'root::n1::0',
                inputDigest: 'digest-h',
                outputPayload: { value: 42 },
                nodeResponseId: 'nr_1234'
              },
              now: T1,
              tx
            });
          },
          { repos: [ChatStepMemoRepoToken] }
        );
        expect(getOceanBaseTxCalls()).toBe(0);
        expect(saved.expiresAt.getTime() - saved.createdAt.getTime()).toBe(
          CHAT_STEP_MEMO_TTL_SECONDS * 1000
        );

        await assertRejectsOceanBaseTx((obTx) =>
          repo.findByRunId({ runId: 'run-hybrid', tx: obTx })
        );
      }
    });
  });
});

describe('ChatStepMemoRepository live contract (Phase 1A MongoDB)', () => {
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

      it('upserts idempotently by (runId, memoKey), switches inline/spillRef cleanly, and supports cascade deletes with indexed queries', async () => {
        const teamId = createEntityId();
        const appA = createEntityId();
        const appB = createEntityId();

        // 1. 首次写入内联备忘并验证默认 24h TTL
        const first = await repo.upsertByRunAndKey({
          data: {
            teamId,
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appA,
            chatId: 'chat-a1',
            runId: 'run-a1',
            epoch: 1,
            memoKey: 'root::node-1::0',
            inputDigest: 'digest-1',
            outputPayload: { text: 'inline result' },
            nodeResponseId: 'nr_node1'
          },
          now: T1
        });
        expect(first.outputPayload).toEqual({ text: 'inline result' });
        expect(first.spillRef).toBeUndefined();
        expect(first.nodeResponseId).toBe('nr_node1');
        expect(first.expiresAt.getTime()).toBe(T1.getTime() + CHAT_STEP_MEMO_TTL_SECONDS * 1000);

        // 2. 同 (runId, memoKey) 原位覆盖为 spillRef，同时 $unset 旧 outputPayload 且保留原 _id 与 createdAt
        const overwritten = await repo.upsertByRunAndKey({
          data: {
            teamId,
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appA,
            chatId: 'chat-a1',
            runId: 'run-a1',
            epoch: 2,
            memoKey: 'root::node-1::0',
            inputDigest: 'digest-2',
            spillRef: 'memo_abcdef1234567890'
          },
          now: T2
        });
        expect(overwritten._id).toBe(first._id);
        expect(overwritten.createdAt).toEqual(T1);
        expect(overwritten.epoch).toBe(2);
        expect(overwritten.outputPayload).toBeUndefined();
        expect(overwritten.spillRef).toBe('memo_abcdef1234567890');
        expect(overwritten.nodeResponseId).toBeUndefined();

        const mongoModel = getDbRuntime().bindMongoModel<
          ChatStepMemoMongoDoc,
          Model<ChatStepMemoMongoDoc>
        >(chatStepMemoMongoCollection);
        const rawOverwritten = await mongoModel
          .findOne({ _id: new Types.ObjectId(first._id) })
          .lean();
        expect(rawOverwritten).not.toHaveProperty('outputPayload');
        expect(rawOverwritten?.spillRef).toBe('memo_abcdef1234567890');

        // 3. 写入兄弟节点、兄弟会话与其他应用备忘用于校验索引与级联隔离
        await repo.upsertByRunAndKey({
          data: {
            teamId,
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appA,
            chatId: 'chat-a1',
            runId: 'run-a1',
            epoch: 1,
            memoKey: 'root::node-2::0',
            inputDigest: 'digest-n2',
            outputPayload: { items: [1, 2] }
          },
          now: T1
        });
        await repo.upsertByRunAndKey({
          data: {
            teamId,
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appA,
            chatId: 'chat-a2',
            runId: 'run-a2',
            epoch: 1,
            memoKey: 'root::node-1::0',
            inputDigest: 'digest-a2',
            outputPayload: { ok: true }
          },
          now: T1
        });
        await repo.upsertByRunAndKey({
          data: {
            teamId,
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appB,
            chatId: 'chat-b1',
            runId: 'run-b1',
            epoch: 1,
            memoKey: 'root::node-1::0',
            inputDigest: 'digest-b1',
            outputPayload: { ok: true }
          },
          now: T1
        });

        // 4. 验证 findByRunId 命中 fg_chat_memo_run_key_u 索引且零 COLLSCAN
        const runMemos = await repo.findByRunId({ runId: 'run-a1' });
        expect(runMemos).toHaveLength(2);
        const { explain: runExplain } = await captureAndExplainMongoQuery({
          model: mongoModel,
          method: 'find',
          run: () => repo.findByRunId({ runId: 'run-a1' })
        });
        expect(runExplain.hasCollscan).toBe(false);
        expect(runExplain.usesIndex('fg_chat_memo_run_key_u')).toBe(true);

        // 4b. 在线 TTL 兜底与损坏备忘 fail-closed：未及 TTL 后台扫除的过期文档不得命中；损坏文档必须抛 ChatStepMemoCorruptedError
        const now = new Date();
        await mongoModel.collection.insertMany([
          {
            _id: new Types.ObjectId(),
            teamId: new Types.ObjectId(teamId),
            sourceType: ChatSourceTypeEnum.app,
            sourceId: new Types.ObjectId(appA),
            chatId: 'chat-ttl',
            runId: 'run-ttl-filter',
            epoch: 1,
            memoKey: 'root::expired::0',
            inputDigest: 'd-exp',
            outputPayload: { stale: true },
            createdAt: new Date(now.getTime() - 10_000),
            expiresAt: new Date(now.getTime() - 1_000)
          },
          {
            _id: new Types.ObjectId(),
            teamId: new Types.ObjectId(teamId),
            sourceType: ChatSourceTypeEnum.app,
            sourceId: new Types.ObjectId(appA),
            chatId: 'chat-ttl',
            runId: 'run-ttl-filter',
            epoch: 1,
            memoKey: 'root::live::0',
            inputDigest: 'd-live',
            outputPayload: { fresh: true },
            createdAt: now,
            expiresAt: new Date(now.getTime() + 60_000)
          }
        ]);
        const filteredMemos = await repo.findByRunId({ runId: 'run-ttl-filter' });
        expect(filteredMemos.map((m) => m.memoKey)).toEqual(['root::live::0']);

        await mongoModel.collection.insertOne({
          _id: new Types.ObjectId(),
          teamId: new Types.ObjectId(teamId),
          sourceType: ChatSourceTypeEnum.app,
          sourceId: new Types.ObjectId(appA),
          chatId: 'chat-corrupt',
          runId: 'run-corrupt',
          epoch: 0,
          memoKey: 'root::broken::0',
          inputDigest: '',
          createdAt: now,
          expiresAt: new Date(now.getTime() + 60_000)
        });
        await expect(repo.findByRunId({ runId: 'run-corrupt' })).rejects.toBeInstanceOf(
          ChatStepMemoCorruptedError
        );
        await repo.deleteByChats({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appA,
          chatIds: ['chat-ttl', 'chat-corrupt']
        });

        // 5. 并发首次 upsert 同 (runId, memoKey) 幂等收敛
        const [concA, concB] = await Promise.all([
          repo.upsertByRunAndKey({
            data: {
              teamId,
              sourceType: ChatSourceTypeEnum.app,
              sourceId: appA,
              chatId: 'chat-conc',
              runId: 'run-conc',
              epoch: 1,
              memoKey: 'root::conc::0',
              inputDigest: 'digest-c',
              outputPayload: { writer: 'A' }
            },
            now: T1
          }),
          repo.upsertByRunAndKey({
            data: {
              teamId,
              sourceType: ChatSourceTypeEnum.app,
              sourceId: appA,
              chatId: 'chat-conc',
              runId: 'run-conc',
              epoch: 1,
              memoKey: 'root::conc::0',
              inputDigest: 'digest-c',
              outputPayload: { writer: 'B' }
            },
            now: T1
          })
        ]);
        expect(concA._id).toBe(concB._id);
        expect(await repo.findByRunId({ runId: 'run-conc' })).toHaveLength(1);

        // 6. deleteByChat / deleteByChats / deleteBySource 均精准隔离
        expect(
          await repo.deleteByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appA,
            chatId: 'chat-a1'
          })
        ).toBe(2);
        expect(await repo.findByRunId({ runId: 'run-a1' })).toEqual([]);
        expect(await repo.findByRunId({ runId: 'run-a2' })).toHaveLength(1);

        expect(
          await repo.deleteBySource({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appA
          })
        ).toBe(2);
        expect(await repo.findByRunId({ runId: 'run-a2' })).toEqual([]);
        expect(await repo.findByRunId({ runId: 'run-conc' })).toEqual([]);
        // 应用 B 的备忘毫发无损，并验证 deleteByChats 跨 500 分片边界（501 个不同 chatId）删净末片且不误删其他来源
        expect(await repo.findByRunId({ runId: 'run-b1' })).toHaveLength(1);
        const tailChatId = 'chat-chunk-500';
        await repo.upsertByRunAndKey({
          data: {
            teamId,
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appB,
            chatId: tailChatId,
            runId: 'run-b-tail',
            epoch: 1,
            memoKey: 'root::tail::0',
            inputDigest: 'd-tail',
            outputPayload: { ok: true }
          },
          now
        });
        await repo.upsertByRunAndKey({
          data: {
            teamId,
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appA,
            chatId: tailChatId,
            runId: 'run-a-tail-keep',
            epoch: 1,
            memoKey: 'root::tail-keep::0',
            inputDigest: 'd-tail-keep',
            outputPayload: { ok: true }
          },
          now
        });
        const chunkedChatIds = [
          'chat-b1',
          ...Array.from({ length: 499 }, (_, idx) => `chat-pad-${idx}`),
          tailChatId
        ];
        expect(chunkedChatIds).toHaveLength(501);
        expect(
          await repo.deleteByChats({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appB,
            chatIds: chunkedChatIds
          })
        ).toBe(2);
        expect(await repo.findByRunId({ runId: 'run-b1' })).toEqual([]);
        expect(await repo.findByRunId({ runId: 'run-b-tail' })).toEqual([]);
        expect(await repo.findByRunId({ runId: 'run-a-tail-keep' })).toHaveLength(1);
      });
    });
  }
});
