import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Types } from 'mongoose';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbRecordCorruptedError } from '@fastgpt/dal/db/errors';
import { ChatCheckpointRepoToken } from '@fastgpt/dal/db/repos/chatCheckpoint/repo';
import {
  ChatCheckpointCollectionName,
  chatCheckpointMongoCollection
} from '../../../../db/repos/chatCheckpoint/mongo/schema';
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
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import type {
  PendingInterruptEntry,
  ScopeCheckpoint
} from '@fastgpt/global/core/workflow/checkpoint/type';

const T1 = new Date('2026-06-01T10:00:00.000Z');

const sampleInterrupt = (
  overrides: Partial<PendingInterruptEntry> = {}
): PendingInterruptEntry => ({
  interruptId: 'int-1',
  scopePath: 'root/select1',
  priority: 1,
  rootEntryNodeId: 'select1',
  sourceNodeId: 'select1',
  prompt: {
    type: 'userSelect',
    params: {
      description: 'Choose',
      userSelectOptions: [
        { key: 'a', value: 'A' },
        { key: 'b', value: 'B' }
      ]
    }
  },
  ...overrides
});

const sampleScopes = (): Record<string, ScopeCheckpoint> => ({
  root: {
    dag: {
      pausedNodes: {
        select1: {
          entryMode: 'mid_node',
          consumedIncomingEdges: { 'start|start-right|select1|select1-left': 'active' },
          nodeResponseId: 'resp-1'
        }
      },
      edgeStates: { 'start|start-right|select1|select1-left': 'active' },
      nodeOutputs: [{ nodeId: 'start', key: 'userChatInput', value: 'hello' }],
      skipNodeQueue: []
    }
  }
});

describe('ChatCheckpointRepository Phase 1A topology & index guards', () => {
  it('fails closed in pure OceanBase mode without fallbackMongo and routes to mongo in hybrid mode', async () => {
    const teamId = createEntityId();
    const sourceId = createEntityId();

    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () =>
          injectRepo(ChatCheckpointRepoToken).findByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: 'chat-1'
          }),
        () =>
          injectRepo(ChatCheckpointRepoToken).upsertByChat({
            data: {
              teamId,
              sourceType: ChatSourceTypeEnum.app,
              sourceId,
              chatId: 'chat-1',
              aiChatItemDataId: 'ai-1',
              scopes: {},
              pendingInterrupts: [sampleInterrupt()]
            },
            now: T1
          })
      ]
    });

    await runPhase1AHybridVerification({
      collections: [chatCheckpointMongoCollection],
      verify: async ({ foreignOceanBaseSession }) => {
        const repo = injectRepo(ChatCheckpointRepoToken);
        const saved = await runInTransaction(
          async (tx) => {
            expect(tx.dialect).toBe('mongo');
            return repo.upsertByChat({
              data: {
                teamId,
                sourceType: ChatSourceTypeEnum.app,
                sourceId,
                chatId: 'hybrid-chat',
                aiChatItemDataId: 'ai-1',
                scopes: sampleScopes(),
                pendingInterrupts: [sampleInterrupt()]
              },
              now: T1,
              tx
            });
          },
          { repos: [ChatCheckpointRepoToken] }
        );
        expect(
          await repo.findByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: 'hybrid-chat'
          })
        ).toEqual(saved);
        // 传入异方言事务会话且即使 sourceId 无效，也必须先触发会话方言校验而非早退返回 null
        await expect(
          repo.findByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: 'not-a-valid-oid',
            chatId: 'hybrid-chat',
            tx: foreignOceanBaseSession
          })
        ).rejects.toThrow();
        await expect(
          repo.enqueueActiveRunAnswers({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: 'not-a-valid-oid',
            chatId: 'hybrid-chat',
            runId: 'run-foreign',
            answers: [{ interruptId: 'int-1', payload: 'A' }],
            tx: foreignOceanBaseSession
          })
        ).rejects.toThrow();
        await expect(
          repo.trySealActiveRun({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: 'not-a-valid-oid',
            chatId: 'hybrid-chat',
            runId: 'run-foreign',
            tx: foreignOceanBaseSession
          })
        ).rejects.toThrow();
      }
    });
  });

  it('uses fg_chat_ckpt_chat_u index for chat lookup without COLLSCAN/SORT', async () => {
    const harness = await createMongoTestHarness({
      collections: [chatCheckpointMongoCollection]
    });
    try {
      const repo = injectRepo(ChatCheckpointRepoToken);
      const sourceId = createEntityId();
      await repo.upsertByChat({
        data: {
          teamId: createEntityId(),
          sourceType: ChatSourceTypeEnum.app,
          sourceId,
          chatId: 'explain-chat',
          aiChatItemDataId: 'ai-1',
          scopes: sampleScopes(),
          pendingInterrupts: [sampleInterrupt()]
        },
        now: T1
      });

      const model = harness.getModel(chatCheckpointMongoCollection);
      const fullCapture = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () =>
          repo.findByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: 'explain-chat'
          })
      });
      expect(fullCapture.explain).toMatchObject({ hasCollscan: false, hasSort: false });
      expect(fullCapture.explain.usesIndex('fg_chat_ckpt_chat_u')).toBe(true);
    } finally {
      await harness.close();
    }
  });
});

describe('ChatCheckpointRepository contract', () => {
  const backends = createContractBackends({
    mongoCollections: [chatCheckpointMongoCollection]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(ChatCheckpointRepoToken);

      const seedCheckpoint = (
        overrides: Partial<Parameters<typeof repo.upsertByChat>[0]['data']> & {
          now?: Date;
          tx?: Parameters<typeof repo.upsertByChat>[0]['tx'];
        } = {}
      ) => {
        const { now = T1, tx, ...data } = overrides;
        return repo.upsertByChat({
          data: {
            teamId: createEntityId(),
            sourceType: ChatSourceTypeEnum.app,
            sourceId: createEntityId(),
            chatId: 'chat-1',
            aiChatItemDataId: 'ai-1',
            scopes: sampleScopes(),
            pendingInterrupts: [sampleInterrupt()],
            ...data
          },
          now,
          tx
        });
      };

      beforeAll(async () => {
        ctx = await backend.setup();
      });
      beforeEach(async () => {
        await ctx.clearAll();
      });
      afterAll(async () => {
        await backend.teardown();
      });

      it('upserts in place, enforces tenant isolation, and supports 1024B chatId & 256B dataId', async () => {
        const teamId = createEntityId();
        const sourceId = createEntityId();
        const longChatId = `chat-${'a'.repeat(1019)}`;
        const t2 = new Date('2026-06-01T11:00:00.000Z');

        const first = await seedCheckpoint({
          teamId: teamId.toUpperCase(),
          sourceId: sourceId.toUpperCase(),
          chatId: longChatId,
          aiChatItemDataId: `ai-${'x'.repeat(253)}`,
          usageId: 'usage-1'
        });
        expect(first).toMatchObject({ teamId, sourceId, usageId: 'usage-1' });

        const second = await seedCheckpoint({
          teamId,
          sourceId,
          chatId: longChatId,
          aiChatItemDataId: `ai-${'y'.repeat(253)}`,
          scopes: { root: { nodeState: { step: 2 } } },
          pendingInterrupts: [sampleInterrupt({ interruptId: 'int-2' })],
          now: t2
        });
        expect(second._id).toBe(first._id);
        expect(second.createdAt).toEqual(T1);
        expect(second.updatedAt).toEqual(t2);
        expect(second.usageId).toBeUndefined();

        const scope = { sourceType: ChatSourceTypeEnum.app, sourceId, chatId: longChatId };
        expect(await repo.findByChat({ ...scope, teamId: createEntityId() })).toBeNull();
        expect(await repo.findByChat({ ...scope, teamId })).toEqual(second);
      });

      it('deletes by chat, chats, and source accurately', async () => {
        const teamId = createEntityId();
        const sourceA = createEntityId();
        const sourceB = createEntityId();
        await seedCheckpoint({ teamId, sourceId: sourceA, chatId: 'c1' });
        await seedCheckpoint({ teamId, sourceId: sourceA, chatId: 'c2' });
        await seedCheckpoint({ teamId, sourceId: sourceA, chatId: 'c3' });
        const rB = await seedCheckpoint({ teamId, sourceId: sourceB, chatId: 'cb1' });

        expect(
          await repo.deleteByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: sourceA,
            chatId: 'c1',
            aiChatItemDataId: 'wrong-ai'
          })
        ).toBe(0);
        expect(
          await repo.deleteByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: sourceA,
            chatId: 'c1',
            interruptId: 'wrong-int'
          })
        ).toBe(0);
        expect(
          await repo.deleteByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: sourceA,
            chatId: 'c1',
            aiChatItemDataId: 'ai-1',
            interruptId: 'int-1'
          })
        ).toBe(1);
        expect(
          await repo.deleteByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: sourceA,
            chatId: 'c1'
          })
        ).toBe(0);
        expect(
          await repo.deleteByChats({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: sourceA,
            chatIds: ['c2']
          })
        ).toBe(1);
        expect(
          await repo.deleteBySource({ sourceType: ChatSourceTypeEnum.app, sourceId: sourceA })
        ).toBe(1);
        expect(
          await repo.findByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: sourceB,
            chatId: 'cb1'
          })
        ).toEqual(rB);
        expect(
          await repo.deleteByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: sourceB,
            chatId: 'cb1'
          })
        ).toBe(1);
      });

      it('commits with afterCommit, rolls back cleanly, and fails fast on corrupted rows', async () => {
        const sourceId = createEntityId();
        const events: string[] = [];
        const committed = await runInTransaction(async (tx) => {
          const saved = await seedCheckpoint({ sourceId, chatId: 'tx-ok', tx });
          tx.afterCommit(() => {
            events.push(saved._id);
          });
          return saved;
        });
        expect(events).toEqual([committed._id]);

        const abortedHook = vi.fn();
        await expect(
          runInTransaction(async (tx) => {
            await seedCheckpoint({ sourceId, chatId: 'tx-abort', tx });
            tx.afterCommit(abortedHook);
            throw new Error('abort');
          })
        ).rejects.toThrow('abort');
        expect(abortedHook).not.toHaveBeenCalled();
        expect(
          await repo.findByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: 'tx-abort'
          })
        ).toBeNull();

        await ctx.insertRawRow({
          table: ChatCheckpointCollectionName,
          row: {
            _id: new Types.ObjectId(createEntityId()),
            teamId: new Types.ObjectId(createEntityId()),
            sourceType: ChatSourceTypeEnum.app,
            sourceId: new Types.ObjectId(sourceId),
            chatId: 'chat-bad',
            aiChatItemDataId: 'ai-1',
            scopes: 'not-an-object',
            pendingInterrupts: [{ interruptId: 123 }],
            createdAt: T1,
            updatedAt: T1
          }
        });
        await expect(
          repo.findByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: 'chat-bad'
          })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);
      });

      it('manages activeRun durable inbox with version CAS, legacy doc compatibility, shell cleanup, and cold checkpoint isolation', async () => {
        const teamId = createEntityId();
        const sourceId = createEntityId();
        const scope = { sourceType: ChatSourceTypeEnum.app, sourceId, chatId: 'chat-active' };
        const intA = sampleInterrupt({ interruptId: 'int-a' });
        const intB = sampleInterrupt({ interruptId: 'int-b', sourceNodeId: 'select2' });
        const intC = sampleInterrupt({ interruptId: 'int-c', sourceNodeId: 'select3' });

        // 1) 全新运行懒创建临时外壳（pendingInterrupts=[]），空队列封口直接物理删除不留空壳
        expect(
          await repo.registerActiveRunInterrupt({
            teamId,
            ...scope,
            aiChatItemDataId: 'ai-fresh',
            runId: 'run-fresh-1',
            entry: intA,
            now: T1
          })
        ).toBe(true);
        // 并发向同一活跃 run 追加待办并提交答卷，单文档 CAS 线性化保证零丢写
        const [regB, enqA] = await Promise.all([
          repo.registerActiveRunInterrupt({
            teamId,
            ...scope,
            aiChatItemDataId: 'ai-fresh',
            runId: 'run-fresh-1',
            entry: intB,
            allowBootstrap: false,
            now: T1
          }),
          repo.enqueueActiveRunAnswers({
            ...scope,
            runId: 'run-fresh-1',
            answers: [{ interruptId: 'int-a', payload: 'A' }],
            now: T1
          })
        ]);
        expect(regB).toBe(true);
        expect(enqA).toEqual({
          status: 'accepted',
          acceptedInterruptIds: ['int-a'],
          runId: 'run-fresh-1'
        });

        // 重复提交与未知中断均原子拒绝，不污染 queuedAnswers
        expect(
          await repo.enqueueActiveRunAnswers({
            ...scope,
            runId: 'run-fresh-1',
            answers: [{ interruptId: 'int-a', payload: 'A' }]
          })
        ).toEqual({ status: 'already_submitted', interruptId: 'int-a' });
        expect(
          await repo.enqueueActiveRunAnswers({
            ...scope,
            runId: 'run-fresh-1',
            answers: [{ interruptId: 'int-unknown', payload: 'X' }]
          })
        ).toEqual({ status: 'invalid_interrupt', interruptId: 'int-unknown' });
        // 已消费 ID 绝不可重新登记为 active
        expect(
          await repo.registerActiveRunInterrupt({
            teamId,
            ...scope,
            aiChatItemDataId: 'ai-fresh',
            runId: 'run-fresh-1',
            entry: intA,
            allowBootstrap: false
          })
        ).toBe(false);

        // queuedAnswers 非空时 trySealActiveRun 绝不封口，原样返回待消费答卷
        expect(await repo.trySealActiveRun({ ...scope, runId: 'run-fresh-1' })).toEqual({
          status: 'has_pending_answers',
          answers: [{ interruptId: 'int-a', payload: 'A' }]
        });
        expect(
          await repo.ackQueuedAnswers({
            ...scope,
            runId: 'run-fresh-1',
            interruptIds: ['int-a']
          })
        ).toBe(1);
        expect(await repo.trySealActiveRun({ ...scope, runId: 'run-fresh-1' })).toEqual({
          status: 'sealed'
        });
        // 全新运行外壳在封口后已被物理删除
        expect(await repo.findByChat(scope)).toBeNull();
        // 已封口后 allowBootstrap=false 绝不复活 activeRun
        expect(
          await repo.registerActiveRunInterrupt({
            teamId,
            ...scope,
            aiChatItemDataId: 'ai-fresh',
            runId: 'run-fresh-1',
            entry: intC,
            allowBootstrap: false
          })
        ).toBe(false);

        // 非法 sourceId 按契约安全早退，不抛 BSONError
        const invalidScope = {
          sourceType: ChatSourceTypeEnum.app,
          sourceId: 'not-an-oid',
          chatId: 'chat-invalid'
        };
        expect(
          await repo.enqueueActiveRunAnswers({
            ...invalidScope,
            runId: 'run-1',
            answers: [{ interruptId: 'int-a', payload: 'A' }]
          })
        ).toEqual({ status: 'not_running' });
        expect(
          await repo.ackQueuedAnswers({ ...invalidScope, runId: 'run-1', interruptIds: ['int-a'] })
        ).toBe(0);
        expect(await repo.trySealActiveRun({ ...invalidScope, runId: 'run-1' })).toEqual({
          status: 'sealed'
        });
        await expect(
          repo.clearActiveRun({ ...invalidScope, runId: 'run-1' })
        ).resolves.toBeUndefined();

        // 2) 存量缺少 version / 显式 null 的冷断点文档：initActiveRun / clearActiveRun / trySealActiveRun 严格保留冷断点
        const legacyScope = { sourceType: ChatSourceTypeEnum.app, sourceId, chatId: 'chat-legacy' };
        await ctx.insertRawRow({
          table: ChatCheckpointCollectionName,
          row: {
            _id: new Types.ObjectId(createEntityId()),
            teamId: new Types.ObjectId(teamId),
            sourceType: ChatSourceTypeEnum.app,
            sourceId: new Types.ObjectId(sourceId),
            chatId: 'chat-legacy',
            aiChatItemDataId: 'ai-legacy',
            scopes: sampleScopes(),
            pendingInterrupts: [intA, intB],
            version: null,
            activeRun: null,
            createdAt: T1,
            updatedAt: T1
          }
        });
        // 显式 null 的 version/activeRun 同样支持懒引导与 CAS
        expect(
          await repo.registerActiveRunInterrupt({
            teamId,
            ...legacyScope,
            aiChatItemDataId: 'ai-legacy',
            runId: 'run-null-compat',
            entry: intA,
            now: T1
          })
        ).toBe(true);
        await repo.clearActiveRun({ ...legacyScope, runId: 'run-null-compat' });
        await repo.initActiveRun({
          teamId,
          ...legacyScope,
          aiChatItemDataId: 'ai-legacy',
          runId: 'run-cold-1',
          initialActiveEntries: [intB],
          initialConsumedIds: ['int-a'],
          now: T1
        });
        const afterInit = await repo.findByChat(legacyScope);
        expect(afterInit?.pendingInterrupts.map((item) => item.interruptId)).toEqual([
          'int-a',
          'int-b'
        ]);
        expect(afterInit?.activeRun?.runId).toBe('run-cold-1');
        expect(afterInit?.activeRun?.consumedInterruptIds).toEqual(['int-a']);

        // 异 runId clearActiveRun 绝不误清当前运行；同 runId clearActiveRun 仅移除 activeRun 并完好保留冷断点
        await repo.clearActiveRun({ ...legacyScope, runId: 'other-run' });
        expect((await repo.findByChat(legacyScope))?.activeRun?.runId).toBe('run-cold-1');
        await repo.clearActiveRun({ ...legacyScope, runId: 'run-cold-1' });
        const afterClear = await repo.findByChat(legacyScope);
        expect(afterClear?.activeRun).toBeUndefined();
        expect(afterClear?.pendingInterrupts.map((item) => item.interruptId)).toEqual([
          'int-a',
          'int-b'
        ]);

        // upsertByChat 覆写新冷断点时同步清理残留 activeRun 并递增 version
        await repo.initActiveRun({
          teamId,
          ...legacyScope,
          aiChatItemDataId: 'ai-legacy',
          runId: 'run-cold-2',
          initialActiveEntries: [intB]
        });
        const updatedCold = await seedCheckpoint({
          teamId,
          sourceId,
          chatId: 'chat-legacy',
          pendingInterrupts: [intC]
        });
        expect(updatedCold.activeRun).toBeUndefined();
        expect(updatedCold.pendingInterrupts.map((item) => item.interruptId)).toEqual(['int-c']);
      });
    });
  }
});
