import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Types } from 'mongoose';
import { ZodError } from 'zod';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError, DbRecordCorruptedError } from '@fastgpt/dal/db/errors';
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
        // 传入异方言事务会话且即使 ID 无效，全部读写方法都必须先触发会话方言校验（DbConfigurationError）而非早退或抛 BSONError
        const foreignScope = {
          sourceType: ChatSourceTypeEnum.app,
          sourceId: 'not-a-valid-oid',
          chatId: 'hybrid-chat',
          tx: foreignOceanBaseSession
        };
        const foreignMeta = {
          ...foreignScope,
          teamId: 'not-a-valid-oid',
          aiChatItemDataId: 'ai-1',
          runId: 'run-foreign'
        };
        for (const call of [
          () => repo.findByChat(foreignScope),
          () => repo.findActiveRunByChat(foreignScope),
          () =>
            repo.upsertByChat({
              data: {
                teamId: 'not-a-valid-oid',
                sourceType: ChatSourceTypeEnum.app,
                sourceId: 'not-a-valid-oid',
                chatId: 'hybrid-chat',
                aiChatItemDataId: 'ai-1',
                scopes: sampleScopes(),
                pendingInterrupts: [sampleInterrupt()]
              },
              tx: foreignOceanBaseSession
            }),
          () => repo.initActiveRun({ ...foreignMeta, initialActiveEntries: [sampleInterrupt()] }),
          () => repo.registerActiveRunInterrupt({ ...foreignMeta, entry: sampleInterrupt() }),
          () =>
            repo.enqueueActiveRunAnswers({
              ...foreignScope,
              runId: 'run-foreign',
              answers: [{ interruptId: 'int-1', payload: 'A' }]
            }),
          () =>
            repo.ackQueuedAnswers({
              ...foreignScope,
              runId: 'run-foreign',
              interruptIds: ['int-1']
            }),
          () => repo.trySealActiveRun({ ...foreignScope, runId: 'run-foreign' }),
          () => repo.clearActiveRun({ ...foreignScope, runId: 'run-foreign' })
        ]) {
          await expect(call()).rejects.toBeInstanceOf(DbConfigurationError);
        }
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

      const activeRunCapture = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () =>
          repo.findActiveRunByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: 'explain-chat'
          })
      });
      expect(activeRunCapture.explain).toMatchObject({ hasCollscan: false, hasSort: false });
      expect(activeRunCapture.explain.usesIndex('fg_chat_ckpt_chat_u')).toBe(true);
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

        // 空入队 / 空确认不修改 queuedAnswers
        expect(
          await repo.enqueueActiveRunAnswers({ ...scope, runId: 'run-fresh-1', answers: [] })
        ).toEqual({ status: 'invalid_interrupt', interruptId: '' });
        expect(
          await repo.ackQueuedAnswers({ ...scope, runId: 'run-fresh-1', interruptIds: [] })
        ).toBe(0);
        expect(
          (await repo.findActiveRunByChat(scope))?.queuedAnswers.map((item) => item.interruptId)
        ).toEqual(['int-a']);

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

        const insertRawCheckpoint = (chatId: string, overrides: Record<string, unknown> = {}) =>
          ctx.insertRawRow({
            table: ChatCheckpointCollectionName,
            row: {
              _id: new Types.ObjectId(createEntityId()),
              teamId: new Types.ObjectId(teamId),
              sourceType: ChatSourceTypeEnum.app,
              sourceId: new Types.ObjectId(sourceId),
              chatId,
              aiChatItemDataId: 'ai-raw',
              scopes: sampleScopes(),
              pendingInterrupts: [intA, intB],
              createdAt: T1,
              updatedAt: T1,
              ...overrides
            }
          });

        // 非法 ID 按写严读宽契约处理：读/条件操作安全早退，写入口 init/register 抛明确 ZodError（绝不泄漏 BSONError）
        const invalidScope = {
          sourceType: ChatSourceTypeEnum.app,
          sourceId: 'not-an-oid',
          chatId: 'chat-invalid'
        };
        expect(await repo.findActiveRunByChat(invalidScope)).toBeNull();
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
        for (const [field, override] of [
          ['sourceId', { sourceId: 'not-an-oid' }],
          ['teamId', { teamId: 'not-an-oid' }]
        ] as const) {
          const badMeta = {
            teamId,
            ...scope,
            aiChatItemDataId: 'ai-bad',
            runId: 'run-bad',
            ...override
          };
          for (const writeCall of [
            () =>
              repo.upsertByChat({
                data: {
                  teamId,
                  ...scope,
                  aiChatItemDataId: 'ai-bad',
                  scopes: sampleScopes(),
                  pendingInterrupts: [intA],
                  ...override
                }
              }),
            () => repo.initActiveRun({ ...badMeta, initialActiveEntries: [intA] }),
            () => repo.registerActiveRunInterrupt({ ...badMeta, entry: intA })
          ]) {
            await expect(writeCall()).rejects.toSatisfy(
              (err: unknown) =>
                err instanceof ZodError && err.issues.some((issue) => issue.path[0] === field)
            );
          }
        }

        // 2) 独立原始样本直测显式 version: null、缺失与 0：initActiveRun 与 upsertByChat 均原子递增至 1 且安全存储 $ 前缀字面量
        const dollarEntry = sampleInterrupt({
          interruptId: 'int-dollar',
          prompt: {
            type: 'userSelect',
            params: { description: '$100 price', userSelectOptions: [{ key: 'a', value: '$A' }] }
          }
        });
        for (const [label, versionField] of [
          ['null', { version: null }],
          ['missing', {}],
          ['zero', { version: 0 }]
        ] as const) {
          const initChatId = `chat-ver-init-${label}`;
          const upsertChatId = `chat-ver-upsert-${label}`;
          await insertRawCheckpoint(initChatId, { activeRun: null, ...versionField });
          await insertRawCheckpoint(upsertChatId, { activeRun: null, ...versionField });

          await repo.initActiveRun({
            teamId,
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: initChatId,
            aiChatItemDataId: 'ai-raw',
            runId: `run-init-${label}`,
            initialActiveEntries: [dollarEntry],
            now: T1
          });
          const afterRawInit = await repo.findByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: initChatId
          });
          expect(afterRawInit?.version).toBe(1);
          expect(afterRawInit?.pendingInterrupts.map((item) => item.interruptId)).toEqual([
            'int-a',
            'int-b'
          ]);
          expect(afterRawInit?.activeRun?.activeInterrupts[0]?.prompt.params).toMatchObject({
            description: '$100 price'
          });

          const afterRawUpsert = await seedCheckpoint({
            teamId,
            sourceId,
            chatId: upsertChatId,
            aiChatItemDataId: '$ai-literal',
            usageId: '$usage-literal',
            pendingInterrupts: [intC]
          });
          expect(afterRawUpsert).toMatchObject({
            version: 1,
            aiChatItemDataId: '$ai-literal',
            usageId: '$usage-literal'
          });
        }

        // 3) 窄投影热路径免疫无关冷字段（scopes / 非数组 pendingInterrupts）损坏，全量 findByChat 仍 Fail-Fast 且非数组脏冷断点不被误删
        const corruptColdScope = {
          sourceType: ChatSourceTypeEnum.app,
          sourceId,
          chatId: 'chat-corrupt-cold'
        };
        await insertRawCheckpoint('chat-corrupt-cold', {
          scopes: 'corrupted-not-an-object',
          pendingInterrupts: 'corrupted-not-an-array',
          version: 2,
          activeRun: {
            runId: 'run-corrupt',
            activeInterrupts: [intA],
            consumedInterruptIds: [],
            queuedAnswers: []
          }
        });
        await expect(repo.findByChat(corruptColdScope)).rejects.toBeInstanceOf(
          DbRecordCorruptedError
        );
        expect((await repo.findActiveRunByChat(corruptColdScope))?.runId).toBe('run-corrupt');
        expect(
          await repo.registerActiveRunInterrupt({
            teamId,
            ...corruptColdScope,
            aiChatItemDataId: 'ai-raw',
            runId: 'run-corrupt',
            entry: intB,
            allowBootstrap: false,
            now: T1
          })
        ).toBe(true);
        expect(
          await repo.enqueueActiveRunAnswers({
            ...corruptColdScope,
            runId: 'run-corrupt',
            answers: [{ interruptId: 'int-a', payload: 'A' }],
            now: T1
          })
        ).toEqual({ status: 'accepted', acceptedInterruptIds: ['int-a'], runId: 'run-corrupt' });
        expect(
          await repo.ackQueuedAnswers({
            ...corruptColdScope,
            runId: 'run-corrupt',
            interruptIds: ['int-a']
          })
        ).toBe(1);
        expect(await repo.trySealActiveRun({ ...corruptColdScope, runId: 'run-corrupt' })).toEqual({
          status: 'sealed'
        });
        expect(await repo.findActiveRunByChat(corruptColdScope)).toBeNull();
        await expect(repo.findByChat(corruptColdScope)).rejects.toBeInstanceOf(
          DbRecordCorruptedError
        );

        // 4) 存量显式 null 冷断点：registerActiveRunInterrupt / clearActiveRun / upsertByChat 保留冷断点
        const legacyScope = { sourceType: ChatSourceTypeEnum.app, sourceId, chatId: 'chat-legacy' };
        await insertRawCheckpoint('chat-legacy', { version: null, activeRun: null });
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
