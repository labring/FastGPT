import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Types } from 'mongoose';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbRecordCorruptedError, DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { WorkflowCheckpointRepoToken } from '@fastgpt/dal/db/repos/workflowCheckpoint/repo';
import {
  WorkflowCheckpointCollectionName,
  workflowCheckpointMongoCollection
} from '../../../../db/repos/workflowCheckpoint/mongo/schema';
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
const EXP_ACTIVE = new Date('2026-06-08T10:00:00.000Z');
const EXP_CONSUMED = new Date('2026-06-02T10:00:00.000Z');

const sampleInterrupt = (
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

describe('WorkflowCheckpointRepository Phase 1A topology & index guards', () => {
  it('fails closed in pure OceanBase mode without fallbackMongo and routes to mongo in hybrid mode', async () => {
    const teamId = createEntityId();
    const sourceId = createEntityId();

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
              pendingInterrupts: [sampleInterrupt()],
              expiresAt: EXP_ACTIVE
            },
            now: T1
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
                scopes: sampleScopes(),
                pendingInterrupts: [sampleInterrupt()],
                expiresAt: EXP_ACTIVE
              },
              now: T1,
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
            now: T1
          })
        ).toEqual(saved);
        // 传入异方言事务会话且即使 sourceId 无效，也必须先触发会话方言校验而非早退返回 null
        await expect(
          repo.findActiveByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: 'not-a-valid-oid',
            chatId: 'hybrid-chat',
            tx: foreignOceanBaseSession
          })
        ).rejects.toThrow();
        await expect(
          repo.findActiveHeadInterruptIdByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: 'not-a-valid-oid',
            chatId: 'hybrid-chat',
            tx: foreignOceanBaseSession
          })
        ).rejects.toThrow();
      }
    });
  });

  it('uses fg_wf_ckpt_one_active_u index for full & lightweight head-interrupt queries without COLLSCAN/SORT', async () => {
    const harness = await createMongoTestHarness({
      collections: [workflowCheckpointMongoCollection]
    });
    try {
      const repo = injectRepo(WorkflowCheckpointRepoToken);
      const sourceId = createEntityId();
      await repo.upsertActive({
        data: {
          teamId: createEntityId(),
          sourceType: ChatSourceTypeEnum.app,
          sourceId,
          chatId: 'explain-chat',
          aiChatItemDataId: 'ai-1',
          scopes: sampleScopes(),
          pendingInterrupts: [sampleInterrupt()],
          expiresAt: EXP_ACTIVE
        },
        now: T1
      });

      const model = harness.getModel(workflowCheckpointMongoCollection);
      const fullCapture = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () =>
          repo.findActiveByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: 'explain-chat',
            now: T1
          })
      });
      expect(fullCapture.explain).toMatchObject({ hasCollscan: false, hasSort: false });
      expect(fullCapture.explain.usesIndex('fg_wf_ckpt_one_active_u')).toBe(true);

      const findOneSpy = vi.spyOn(model, 'findOne');
      let headId: string | null = null;
      const headCapture = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: async () => {
          headId = await repo.findActiveHeadInterruptIdByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: 'explain-chat',
            now: T1
          });
        }
      });
      expect(headId).toBe('int-1');
      expect(headCapture.explain).toMatchObject({ hasCollscan: false, hasSort: false });
      expect(headCapture.explain.usesIndex('fg_wf_ckpt_one_active_u')).toBe(true);
      expect(findOneSpy.mock.calls[0]?.[1]).toEqual({ _id: 0, 'pendingInterrupts.interruptId': 1 });
      findOneSpy.mockRestore();

      expect(
        await repo.findActiveHeadInterruptIdByChat({
          sourceType: ChatSourceTypeEnum.app,
          sourceId,
          chatId: 'explain-chat',
          now: new Date(EXP_ACTIVE.getTime() + 1)
        })
      ).toBeNull();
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

      const seedActive = (
        overrides: Partial<Parameters<typeof repo.upsertActive>[0]['data']> & {
          now?: Date;
          tx?: Parameters<typeof repo.upsertActive>[0]['tx'];
        } = {}
      ) => {
        const { now = T1, tx, ...data } = overrides;
        return repo.upsertActive({
          data: {
            teamId: createEntityId(),
            sourceType: ChatSourceTypeEnum.app,
            sourceId: createEntityId(),
            chatId: 'chat-1',
            aiChatItemDataId: 'ai-1',
            scopes: sampleScopes(),
            pendingInterrupts: [sampleInterrupt()],
            expiresAt: EXP_ACTIVE,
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

      it('upserts active in place, enforces tenant/TTL isolation, and supports 1024B chatId & 256B dataId', async () => {
        const teamId = createEntityId();
        const sourceId = createEntityId();
        const longChatId = `chat-${'a'.repeat(1019)}`;
        const t2 = new Date('2026-06-01T11:00:00.000Z');
        const exp2 = new Date('2026-06-09T10:00:00.000Z');

        const first = await seedActive({
          teamId: teamId.toUpperCase(),
          sourceId: sourceId.toUpperCase(),
          chatId: longChatId,
          aiChatItemDataId: `ai-${'x'.repeat(253)}`,
          usageId: 'usage-1'
        });
        expect(first).toMatchObject({ teamId, sourceId, status: 'active', usageId: 'usage-1' });

        const second = await seedActive({
          teamId,
          sourceId,
          chatId: longChatId,
          aiChatItemDataId: `ai-${'y'.repeat(253)}`,
          scopes: { root: { nodeState: { step: 2 } } },
          pendingInterrupts: [sampleInterrupt({ interruptId: 'int-2' })],
          expiresAt: exp2,
          now: t2
        });
        expect(second._id).toBe(first._id);
        expect(second.createdAt).toEqual(T1);
        expect(second.usageId).toBeUndefined();

        const scope = { sourceType: ChatSourceTypeEnum.app, sourceId, chatId: longChatId };
        expect(
          await repo.findActiveByChat({ ...scope, teamId: createEntityId(), now: t2 })
        ).toBeNull();
        expect(await repo.findActiveByChat({ ...scope, teamId, now: exp2 })).toBeNull();
        expect(
          await repo.findActiveByChat({ ...scope, teamId, now: new Date(exp2.getTime() - 1) })
        ).toEqual(second);
      });

      it('enforces single-active uniqueness on markConsumed / reopenConsumed and 3-step delete-then-reopen', async () => {
        const teamId = createEntityId();
        const sourceId = createEntityId();
        const scope = { sourceType: ChatSourceTypeEnum.app, sourceId, chatId: 'chat-reopen' };
        const answeredDataId = `ans-${'z'.repeat(252)}`;

        const c1 = await seedActive({ teamId, ...scope, aiChatItemDataId: 'ai-1' });
        expect(
          await repo.markConsumed({
            id: c1._id,
            answeredByDataId: answeredDataId,
            expiresAt: EXP_CONSUMED,
            now: T1
          })
        ).toBe(true);
        expect(await repo.findActiveByChat({ ...scope, now: T1 })).toBeNull();

        const c2 = await seedActive({
          teamId,
          ...scope,
          aiChatItemDataId: 'ai-2',
          pendingInterrupts: [sampleInterrupt({ interruptId: 'int-2' })]
        });
        expect(c2._id).not.toBe(c1._id);

        await expect(
          repo.reopenConsumed({ id: c1._id, expiresAt: EXP_ACTIVE, now: T1 })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);

        expect(
          await repo.deleteByAiChatItemDataIds({ ...scope, aiChatItemDataIds: ['ai-2'] })
        ).toBe(1);
        expect(
          (
            await repo.findLatestConsumedByAnsweredDataIds({
              ...scope,
              answeredByDataIds: [answeredDataId],
              now: T1
            })
          )?._id
        ).toBe(c1._id);
        expect(
          await repo.findLatestConsumedByAnsweredDataIds({
            ...scope,
            answeredByDataIds: [answeredDataId],
            now: EXP_CONSUMED
          })
        ).toBeNull();

        const reopenExp = new Date('2026-06-09T10:00:00.000Z');
        expect(await repo.reopenConsumed({ id: c1._id, expiresAt: reopenExp, now: T1 })).toBe(true);
        const reopened = await repo.findActiveByChat({ ...scope, now: T1 });
        expect(reopened).toMatchObject({ _id: c1._id, status: 'active', expiresAt: reopenExp });
        expect(reopened?.answeredByDataId).toBeUndefined();
      });

      it('deletes by id, chat, chats, and source accurately', async () => {
        const teamId = createEntityId();
        const sourceA = createEntityId();
        const sourceB = createEntityId();
        const r1 = await seedActive({ teamId, sourceId: sourceA, chatId: 'c1' });
        await seedActive({ teamId, sourceId: sourceA, chatId: 'c2' });
        await seedActive({ teamId, sourceId: sourceA, chatId: 'c3' });
        const rB = await seedActive({ teamId, sourceId: sourceB, chatId: 'cb1' });

        expect(await repo.deleteById({ id: r1._id })).toBe(1);
        expect(await repo.deleteById({ id: r1._id })).toBe(0);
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
          await repo.findActiveByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: sourceB,
            chatId: 'cb1',
            now: T1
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
          const saved = await seedActive({ sourceId, chatId: 'tx-ok', tx });
          tx.afterCommit(() => events.push(saved._id));
          return saved;
        });
        expect(events).toEqual([committed._id]);

        const abortedHook = vi.fn();
        await expect(
          runInTransaction(async (tx) => {
            await seedActive({ sourceId, chatId: 'tx-abort', tx });
            tx.afterCommit(abortedHook);
            throw new Error('abort');
          })
        ).rejects.toThrow('abort');
        expect(abortedHook).not.toHaveBeenCalled();
        expect(
          await repo.findActiveByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: 'tx-abort',
            now: T1
          })
        ).toBeNull();

        await ctx.insertRawRow({
          table: WorkflowCheckpointCollectionName,
          row: {
            _id: new Types.ObjectId(createEntityId()),
            teamId: new Types.ObjectId(createEntityId()),
            sourceType: ChatSourceTypeEnum.app,
            sourceId: new Types.ObjectId(sourceId),
            chatId: 'chat-bad',
            aiChatItemDataId: 'ai-1',
            status: 'active',
            scopes: 'not-an-object',
            pendingInterrupts: [{ interruptId: 123 }],
            createdAt: T1,
            updatedAt: T1,
            expiresAt: EXP_ACTIVE
          }
        });
        await expect(
          repo.findActiveByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: 'chat-bad',
            now: T1
          })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);
        await expect(
          repo.findActiveHeadInterruptIdByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: 'chat-bad',
            now: T1
          })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);
      });
    });
  }
});
