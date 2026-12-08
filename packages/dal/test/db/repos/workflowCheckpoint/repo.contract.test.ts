import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import type {
  PendingInterruptEntry,
  ScopeCheckpoint
} from '@fastgpt/global/core/workflow/checkpoint/type';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbRecordCorruptedError, DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { WorkflowCheckpointRepoToken } from '@fastgpt/dal/db/repos/workflowCheckpoint/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertPhase1APureOceanBaseFailClosed,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMongoTestHarness,
  runPhase1AHybridVerification,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import {
  WorkflowCheckpointCollectionName,
  workflowCheckpointMongoCollection
} from '../../../../db/repos/workflowCheckpoint/mongo/schema';

const createSampleInterrupt = (
  overrides: Partial<PendingInterruptEntry> = {}
): PendingInterruptEntry => ({
  interruptId: 'int-1',
  scopePath: 'root/select1',
  continuationMode: 'submit',
  priority: 1,
  rootEntryNodeId: 'select1',
  sourceNodeId: 'select1',
  prompt: {
    type: 'userSelect',
    params: {
      description: 'Choose an option',
      userSelectOptions: [
        { key: 'opt-a', value: 'Option A' },
        { key: 'opt-b', value: 'Option B' }
      ]
    }
  },
  ...overrides
});

const createSampleScopes = (): Record<string, ScopeCheckpoint> => ({
  root: {
    dag: {
      pausedNodes: {
        select1: {
          entryMode: 'mid_node',
          consumedIncomingEdges: {
            'start|start-right|select1|select1-left': 'active'
          },
          nodeResponseId: 'resp-1'
        }
      },
      edgeStates: {
        'start|start-right|select1|select1-left': 'active'
      },
      nodeOutputs: [{ nodeId: 'start', key: 'userChatInput', value: 'hello' }],
      skipNodeQueue: []
    }
  }
});

describe('WorkflowCheckpointRepository Phase 1A topology & hybrid guards', () => {
  it('fails closed in pure OceanBase mode without fallbackMongo and routes to mongo in hybrid mode', async () => {
    const teamId = createEntityId();
    const sourceId = createEntityId();
    const now = new Date('2026-06-01T10:00:00.000Z');
    const expiresAt = new Date('2026-06-08T10:00:00.000Z');

    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () =>
          injectRepo(WorkflowCheckpointRepoToken).findActiveByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: 'chat-1'
          }),
        () =>
          injectRepo(WorkflowCheckpointRepoToken).upsertActive({
            data: {
              teamId,
              sourceType: ChatSourceTypeEnum.app,
              sourceId,
              chatId: 'chat-1',
              aiChatItemDataId: 'ai-1',
              scopes: {},
              pendingInterrupts: [createSampleInterrupt()],
              expiresAt
            },
            now
          })
      ]
    });

    await runPhase1AHybridVerification({
      collections: [workflowCheckpointMongoCollection],
      verify: async ({ foreignOceanBaseSession }) => {
        const repo = injectRepo(WorkflowCheckpointRepoToken);
        const saved = await runInTransaction(
          async (tx) => {
            expect(tx.dialect).toBe('mongo');
            return repo.upsertActive({
              data: {
                teamId,
                sourceType: ChatSourceTypeEnum.app,
                sourceId,
                chatId: 'hybrid-chat',
                aiChatItemDataId: 'ai-1',
                scopes: createSampleScopes(),
                pendingInterrupts: [createSampleInterrupt()],
                expiresAt
              },
              now,
              tx
            });
          },
          { repos: [WorkflowCheckpointRepoToken] }
        );

        expect(
          await repo.findActiveByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: 'hybrid-chat',
            now
          })
        ).toEqual(saved);
        await expect(
          repo.findActiveByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: 'hybrid-chat',
            tx: foreignOceanBaseSession
          })
        ).rejects.toThrow();
      }
    });
  });

  it('uses fg_wf_ckpt_one_active_u index for findActiveByChat without COLLSCAN or blocking SORT', async () => {
    const harness = await createMongoTestHarness({
      collections: [workflowCheckpointMongoCollection]
    });
    try {
      const repo = injectRepo(WorkflowCheckpointRepoToken);
      const teamId = createEntityId();
      const sourceId = createEntityId();
      const now = new Date('2026-06-01T10:00:00.000Z');
      const expiresAt = new Date('2026-06-08T10:00:00.000Z');

      await repo.upsertActive({
        data: {
          teamId,
          sourceType: ChatSourceTypeEnum.app,
          sourceId,
          chatId: 'explain-chat',
          aiChatItemDataId: 'ai-1',
          scopes: createSampleScopes(),
          pendingInterrupts: [createSampleInterrupt()],
          expiresAt
        },
        now
      });

      const capture = await captureAndExplainMongoQuery({
        model: harness.getModel(workflowCheckpointMongoCollection),
        method: 'findOne',
        run: () =>
          repo.findActiveByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: 'explain-chat',
            now
          })
      });
      expect(capture.explain.hasCollscan).toBe(false);
      expect(capture.explain.hasSort).toBe(false);
      expect(capture.explain.usesIndex('fg_wf_ckpt_one_active_u')).toBe(true);
    } finally {
      await harness.close();
    }
  });
});

describe('WorkflowCheckpointRepository contract', () => {
  const backends = createContractBackends({
    mongoCollections: [workflowCheckpointMongoCollection]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(WorkflowCheckpointRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      });

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      it('upserts active checkpoint in place, refreshes aiChatItemDataId/expiresAt, and handles 1024B chatId & 256B dataId', async () => {
        const teamId = createEntityId();
        const sourceId = createEntityId();
        const longChatId = `chat-${'a'.repeat(1019)}`;
        const longAiDataId1 = `ai-${'x'.repeat(253)}`;
        const longAiDataId2 = `ai-${'y'.repeat(253)}`;
        const t1 = new Date('2026-06-01T10:00:00.000Z');
        const exp1 = new Date('2026-06-08T10:00:00.000Z');
        const t2 = new Date('2026-06-01T11:00:00.000Z');
        const exp2 = new Date('2026-06-08T11:00:00.000Z');

        const first = await repo.upsertActive({
          data: {
            teamId: teamId.toUpperCase(),
            sourceType: ChatSourceTypeEnum.app,
            sourceId: sourceId.toUpperCase(),
            chatId: longChatId,
            aiChatItemDataId: longAiDataId1,
            usageId: 'usage-1',
            scopes: createSampleScopes(),
            pendingInterrupts: [createSampleInterrupt()],
            expiresAt: exp1
          },
          now: t1
        });

        expect(first.teamId).toBe(teamId);
        expect(first.sourceId).toBe(sourceId);
        expect(first.status).toBe('active');
        expect(first.aiChatItemDataId).toBe(longAiDataId1);
        expect(first.usageId).toBe('usage-1');

        // 覆写唯一 active 断点：保持原 _id 与 createdAt，刷新 aiChatItemDataId、expiresAt、移除 usageId
        const second = await repo.upsertActive({
          data: {
            teamId,
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: longChatId,
            aiChatItemDataId: longAiDataId2,
            scopes: { root: { nodeState: { step: 2 } } },
            pendingInterrupts: [createSampleInterrupt({ interruptId: 'int-2' })],
            expiresAt: exp2
          },
          now: t2
        });

        expect(second._id).toBe(first._id);
        expect(second.createdAt).toEqual(t1);
        expect(second.updatedAt).toEqual(t2);
        expect(second.expiresAt).toEqual(exp2);
        expect(second.aiChatItemDataId).toBe(longAiDataId2);
        expect(second.usageId).toBeUndefined();
        expect(second.pendingInterrupts[0].interruptId).toBe('int-2');

        // 租户隔离与 expiresAt > now 过滤
        expect(
          await repo.findActiveByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: longChatId,
            teamId: createEntityId(),
            now: t2
          })
        ).toBeNull();
        expect(
          await repo.findActiveByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: longChatId,
            teamId,
            now: exp2
          })
        ).toBeNull();
        expect(
          await repo.findActiveByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: longChatId,
            teamId,
            now: new Date(exp2.getTime() - 1)
          })
        ).toEqual(second);
      });

      it('enforces single-active uniqueness on markConsumed / reopenConsumed and supports 3-step delete-then-reopen', async () => {
        const teamId = createEntityId();
        const sourceId = createEntityId();
        const chatId = 'chat-reopen';
        const answeredDataId = `ans-${'z'.repeat(252)}`;
        const t1 = new Date('2026-06-01T10:00:00.000Z');
        const activeExp = new Date('2026-06-08T10:00:00.000Z');
        const consumedExp = new Date('2026-06-02T10:00:00.000Z');

        const c1 = await repo.upsertActive({
          data: {
            teamId,
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId,
            aiChatItemDataId: 'ai-1',
            scopes: createSampleScopes(),
            pendingInterrupts: [
              createSampleInterrupt({
                interruptId: 'int-ask-1',
                continuationMode: 'query',
                prompt: {
                  type: 'agentAsk',
                  params: {
                    toolCallId: 'ask-1',
                    arguments: JSON.stringify({
                      reason: 'need input',
                      blockerType: 'user_choice',
                      questions: [
                        {
                          question: 'q1',
                          options: [
                            { summary: 'Option A', value: 'a' },
                            { summary: 'Option B', value: 'b' }
                          ]
                        }
                      ]
                    })
                  }
                }
              })
            ],
            expiresAt: activeExp
          },
          now: t1
        });

        expect(
          await repo.markConsumed({
            id: c1._id,
            answeredByDataId: answeredDataId,
            expiresAt: consumedExp,
            now: t1
          })
        ).toBe(true);
        expect(
          await repo.findActiveByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId,
            now: t1
          })
        ).toBeNull();

        // Turn 3 同会话产生新 active 断点 C2（因 C1 已 consumed，单活唯一键允许共存）
        const c2 = await repo.upsertActive({
          data: {
            teamId,
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId,
            aiChatItemDataId: 'ai-2',
            scopes: createSampleScopes(),
            pendingInterrupts: [createSampleInterrupt({ interruptId: 'int-2' })],
            expiresAt: activeExp
          },
          now: t1
        });
        expect(c2._id).not.toBe(c1._id);

        // 若未先删除 C2 就尝试重开 C1，必须命中 fg_wf_ckpt_one_active_u 唯一约束
        await expect(
          repo.reopenConsumed({
            id: c1._id,
            expiresAt: activeExp,
            now: t1
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);

        // 遵循 3 步软删顺序：先按 aiChatItemDataId 删除 C2，再反查并重开 C1
        expect(
          await repo.deleteByAiChatItemDataIds({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId,
            aiChatItemDataIds: ['ai-2']
          })
        ).toBe(1);

        const foundConsumed = await repo.findLatestConsumedByAnsweredDataIds({
          sourceType: ChatSourceTypeEnum.app,
          sourceId,
          chatId,
          answeredByDataIds: [answeredDataId],
          now: t1
        });
        expect(foundConsumed?._id).toBe(c1._id);

        expect(
          await repo.findLatestConsumedByAnsweredDataIds({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId,
            answeredByDataIds: [answeredDataId],
            now: consumedExp
          })
        ).toBeNull();

        const reopenExp = new Date('2026-06-09T10:00:00.000Z');
        expect(
          await repo.reopenConsumed({
            id: c1._id,
            expiresAt: reopenExp,
            now: t1
          })
        ).toBe(true);

        const reopened = await repo.findActiveByChat({
          sourceType: ChatSourceTypeEnum.app,
          sourceId,
          chatId,
          now: t1
        });
        expect(reopened?._id).toBe(c1._id);
        expect(reopened?.status).toBe('active');
        expect(reopened?.answeredByDataId).toBeUndefined();
        expect(reopened?.expiresAt).toEqual(reopenExp);
      });

      it('deletes by id, chat, chats, and source accurately', async () => {
        const teamId = createEntityId();
        const sourceA = createEntityId();
        const sourceB = createEntityId();
        const now = new Date('2026-06-01T12:00:00.000Z');
        const future = new Date('2026-06-08T12:00:00.000Z');

        const mk = (sourceId: string, chatId: string) =>
          repo.upsertActive({
            data: {
              teamId,
              sourceType: ChatSourceTypeEnum.app,
              sourceId,
              chatId,
              aiChatItemDataId: `ai-${chatId}`,
              scopes: createSampleScopes(),
              pendingInterrupts: [createSampleInterrupt()],
              expiresAt: future
            },
            now
          });

        const r1 = await mk(sourceA, 'chat-1');
        await mk(sourceA, 'chat-2');
        await mk(sourceA, 'chat-3');
        const rB = await mk(sourceB, 'chat-b1');

        expect(await repo.deleteById({ id: r1._id })).toBe(1);
        expect(await repo.deleteById({ id: r1._id })).toBe(0);

        expect(
          await repo.deleteByChats({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: sourceA,
            chatIds: ['chat-2']
          })
        ).toBe(1);

        expect(
          await repo.deleteBySource({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: sourceA
          })
        ).toBe(1);

        expect(
          await repo.findActiveByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: sourceB,
            chatId: 'chat-b1',
            now
          })
        ).toEqual(rB);

        expect(
          await repo.deleteByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: sourceB,
            chatId: 'chat-b1'
          })
        ).toBe(1);
      });

      it('commits with afterCommit and rolls back cleanly inside runInTransaction', async () => {
        const teamId = createEntityId();
        const sourceId = createEntityId();
        const now = new Date('2026-06-01T10:00:00.000Z');
        const expiresAt = new Date('2026-06-08T10:00:00.000Z');
        const events: string[] = [];

        const committed = await runInTransaction(async (tx) => {
          const saved = await repo.upsertActive({
            data: {
              teamId,
              sourceType: ChatSourceTypeEnum.app,
              sourceId,
              chatId: 'tx-commit',
              aiChatItemDataId: 'ai-tx-1',
              scopes: createSampleScopes(),
              pendingInterrupts: [createSampleInterrupt()],
              expiresAt
            },
            now,
            tx
          });
          tx.afterCommit(() => {
            events.push(saved._id);
          });
          return saved;
        });

        expect(events).toEqual([committed._id]);

        const abortedHook = vi.fn();
        await expect(
          runInTransaction(async (tx) => {
            await repo.upsertActive({
              data: {
                teamId,
                sourceType: ChatSourceTypeEnum.app,
                sourceId,
                chatId: 'tx-rollback',
                aiChatItemDataId: 'ai-tx-2',
                scopes: createSampleScopes(),
                pendingInterrupts: [createSampleInterrupt()],
                expiresAt
              },
              now,
              tx
            });
            tx.afterCommit(abortedHook);
            throw new Error('simulated abort');
          })
        ).rejects.toThrow('simulated abort');

        expect(abortedHook).not.toHaveBeenCalled();
        expect(
          await repo.findActiveByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: 'tx-rollback',
            now
          })
        ).toBeNull();
      });

      it('fails fast with DbRecordCorruptedError on corrupted persisted checkpoint row', async () => {
        const teamId = createEntityId();
        const sourceId = createEntityId();
        const corruptedId = createEntityId();
        const chatId = 'chat-corrupted';
        const now = new Date('2026-06-01T10:00:00.000Z');
        const expiresAt = new Date('2026-06-08T10:00:00.000Z');

        await ctx.insertRawRow({
          table: WorkflowCheckpointCollectionName,
          row: {
            _id: new Types.ObjectId(corruptedId),
            teamId: new Types.ObjectId(teamId),
            sourceType: ChatSourceTypeEnum.app,
            sourceId: new Types.ObjectId(sourceId),
            chatId,
            aiChatItemDataId: 'ai-1',
            status: 'active',
            scopes: 'not-an-object',
            pendingInterrupts: [],
            createdAt: now,
            updatedAt: now,
            expiresAt
          }
        });

        await expect(
          repo.findActiveByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId,
            now
          })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);
      });
    });
  }
});
