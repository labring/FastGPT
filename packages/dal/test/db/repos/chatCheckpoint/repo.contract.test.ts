import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Types } from 'mongoose';
import { injectRepo } from '@fastgpt/dal/db/container';
import { sql } from 'kysely';
import { DbConfigurationError, DbRecordCorruptedError } from '@fastgpt/dal/db/errors';
import { ChatCheckpointRepoToken } from '@fastgpt/dal/db/repos/chatCheckpoint/repo';
import {
  CHAT_CHECKPOINT_OCEANBASE_DDL,
  ChatCheckpointTableName,
  type ChatCheckpointDatabase
} from '../../../../db/repos/chatCheckpoint/oceanbase/table';
import {
  ChatCheckpointCollectionName,
  chatCheckpointMongoCollection
} from '../../../../db/repos/chatCheckpoint/mongo/schema';
import { getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  captureAndExplainMongoQuery,
  createContractBackends,
  createMongoTestHarness,
  explainCapturedOceanBaseQueries,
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

describe('ChatCheckpointRepository Mongo index guard', () => {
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
    mongoCollections: [chatCheckpointMongoCollection],
    oceanBaseTables: [ChatCheckpointTableName],
    oceanBaseDdls: [CHAT_CHECKPOINT_OCEANBASE_DDL]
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

      it('rejects foreign-dialect transactions even on early-return inputs', async () => {
        const foreignDialect = backend.dialect === 'oceanbase' ? 'mongo' : 'oceanbase';
        const foreignManaged = createManagedDbSession({
          dialect: foreignDialect,
          datasource: 'main',
          nativeTx: {}
        });
        try {
          await expect(
            repo.findByChat({
              sourceType: ChatSourceTypeEnum.app,
              sourceId: 'not-a-valid-oid',
              chatId: 'hybrid-chat',
              tx: foreignManaged.session
            })
          ).rejects.toThrow(DbConfigurationError);
          await expect(
            repo.deleteByChats({
              sourceType: ChatSourceTypeEnum.app,
              sourceId: 'bad',
              chatIds: [],
              tx: foreignManaged.session
            })
          ).rejects.toThrow(DbConfigurationError);
        } finally {
          await foreignManaged.dispose('aborted');
        }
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
        expect(Object.hasOwn(second, 'usageId')).toBe(false);

        const scope = { sourceType: ChatSourceTypeEnum.app, sourceId, chatId: longChatId };
        expect(await repo.findByChat({ ...scope, teamId: createEntityId() })).toBeNull();
        const foundSecond = await repo.findByChat({ ...scope, teamId });
        expect(foundSecond).toEqual(second);
        expect(Object.hasOwn(foundSecond!, 'usageId')).toBe(false);

        // Must-Fix 4: >1024 chars aiChatItemDataId stored via raw driver (legacy/MEDIUMTEXT) round-trips without truncation.
        const archiveDataId = `__cancelled_${'z'.repeat(1024)}_abcd1234`;
        const archiveRowId = createEntityId();
        if (backend.dialect === 'mongo') {
          await ctx.insertRawRow({
            table: ChatCheckpointCollectionName,
            row: {
              _id: new Types.ObjectId(archiveRowId),
              teamId: new Types.ObjectId(teamId),
              sourceType: ChatSourceTypeEnum.app,
              sourceId: new Types.ObjectId(sourceId),
              chatId: 'archive-data-id-chat',
              aiChatItemDataId: archiveDataId,
              scopes: sampleScopes(),
              pendingInterrupts: [sampleInterrupt()],
              createdAt: t2,
              updatedAt: t2
            }
          });
        } else {
          await ctx.insertRawRow({
            table: ChatCheckpointTableName,
            row: {
              _id: archiveRowId,
              team_id: teamId,
              source_type: ChatSourceTypeEnum.app,
              source_id: sourceId,
              chat_id: 'archive-data-id-chat',
              ai_chat_item_data_id: archiveDataId,
              scopes: JSON.stringify(sampleScopes()),
              pending_interrupts: JSON.stringify([sampleInterrupt()]),
              created_at: t2,
              updated_at: t2
            }
          });
        }
        expect(
          (
            await repo.findByChat({
              sourceType: ChatSourceTypeEnum.app,
              sourceId,
              chatId: 'archive-data-id-chat'
            })
          )?.aiChatItemDataId
        ).toBe(archiveDataId);
        expect(
          await repo.deleteByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: 'archive-data-id-chat',
            aiChatItemDataId: archiveDataId
          })
        ).toBe(1);

        // Must-Fix 5: trailing space chatIds remain distinct across unique upsert, read, update, and delete.
        const padA = await seedCheckpoint({
          teamId,
          sourceId,
          chatId: 'a',
          aiChatItemDataId: 'ai-no-space',
          now: T1
        });
        const padB = await seedCheckpoint({
          teamId,
          sourceId,
          chatId: 'a ',
          aiChatItemDataId: 'ai-with-space',
          now: T1
        });
        expect(padB._id).not.toBe(padA._id);
        expect(
          (
            await repo.findByChat({
              sourceType: ChatSourceTypeEnum.app,
              sourceId,
              chatId: 'a'
            })
          )?.aiChatItemDataId
        ).toBe('ai-no-space');
        expect(
          (
            await repo.findByChat({
              sourceType: ChatSourceTypeEnum.app,
              sourceId,
              chatId: 'a '
            })
          )?.aiChatItemDataId
        ).toBe('ai-with-space');
        const padAUpdated = await seedCheckpoint({
          teamId,
          sourceId,
          chatId: 'a',
          aiChatItemDataId: 'ai-no-space-v2',
          now: t2
        });
        expect(padAUpdated._id).toBe(padA._id);
        expect(
          (
            await repo.findByChat({
              sourceType: ChatSourceTypeEnum.app,
              sourceId,
              chatId: 'a '
            })
          )?.aiChatItemDataId
        ).toBe('ai-with-space');
        expect(
          await repo.deleteByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: 'a'
          })
        ).toBe(1);
        expect(
          await repo.findByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: 'a '
          })
        ).not.toBeNull();
        expect(
          await repo.deleteByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: 'a '
          })
        ).toBe(1);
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
          await repo.deleteByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: sourceA,
            chatId: 'c3',
            interruptId: ''
          })
        ).toBe(1);
        expect(
          await repo.deleteBySource({ sourceType: ChatSourceTypeEnum.app, sourceId: sourceA })
        ).toBe(0);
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

        if (backend.dialect === 'mongo') {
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
        } else {
          await ctx.insertRawRow({
            table: ChatCheckpointTableName,
            row: {
              _id: createEntityId(),
              team_id: createEntityId(),
              source_type: ChatSourceTypeEnum.app,
              source_id: sourceId,
              chat_id: 'chat-bad',
              ai_chat_item_data_id: 'ai-1',
              scopes: JSON.stringify('not-an-object'),
              pending_interrupts: JSON.stringify([{ interruptId: 123 }]),
              created_at: T1,
              updated_at: T1
            }
          });
        }
        await expect(
          repo.findByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: 'chat-bad'
          })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);

        if (backend.dialect === 'oceanbase') {
          const obDb = getDbRuntime().getOceanBaseExecutorResolver()({
            datasource: 'main',
            useReadReplica: false
          }) as import('kysely').Kysely<ChatCheckpointDatabase>;
          const explainSource = createEntityId();
          const noiseRows = Array.from({ length: 60 }, (_, i) => ({
            _id: createEntityId(),
            team_id: createEntityId(),
            source_type: ChatSourceTypeEnum.app,
            source_id: createEntityId(),
            chat_id: `noise-${i}`,
            ai_chat_item_data_id: 'ai-1',
            scopes: JSON.stringify(sampleScopes()),
            pending_interrupts: JSON.stringify([sampleInterrupt()]),
            created_at: T1,
            updated_at: T1
          }));
          await obDb.insertInto(ChatCheckpointTableName).values(noiseRows).execute();
          await seedCheckpoint({ sourceId: explainSource, chatId: 'explain-ob' });
          await sql`ANALYZE TABLE chat_checkpoints`.execute(obDb);
          const plans = await explainCapturedOceanBaseQueries({
            db: obDb,
            run: async () => {
              await repo.findByChat({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: explainSource,
                chatId: 'explain-ob'
              });
              await repo.deleteByChat({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: explainSource,
                chatId: 'explain-ob'
              });
            }
          });
          expect(plans.length).toBeGreaterThanOrEqual(2);
          for (const { plan } of plans) {
            expect(plan).not.toMatch(/TABLE FULL SCAN/i);
          }
        }
      });
    });
  }
});
