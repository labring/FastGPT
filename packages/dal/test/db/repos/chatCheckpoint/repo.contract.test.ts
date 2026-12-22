import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Types } from 'mongoose';
import { injectRepo } from '@fastgpt/dal/db/container';
import { sql } from 'kysely';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { OceanBaseChatCheckpointRepository } from '../../../../db/repos/chatCheckpoint/oceanbase/repo';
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
import { sqlOceanBaseJson } from '@fastgpt/dal/db/oceanbase/base';
import { DbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  captureAndExplainMongoQuery,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { createOceanBaseExplainCapture } from '../oceanbaseExplainTestHelpers';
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

        // Must-Fix 2: verify missing, explicit null, and valid usageId three-state parity (own-key omission on both engines).
        const teamId = createEntityId();
        const nullUsageSourceId = createEntityId();
        if (backend.dialect === 'mongo') {
          await ctx.insertRawRow({
            table: ChatCheckpointCollectionName,
            row: {
              _id: new Types.ObjectId(createEntityId()),
              teamId: new Types.ObjectId(teamId),
              sourceType: ChatSourceTypeEnum.app,
              sourceId: new Types.ObjectId(nullUsageSourceId),
              chatId: 'usage-null',
              aiChatItemDataId: 'ai-u1',
              usageId: null,
              scopes: sampleScopes(),
              pendingInterrupts: [sampleInterrupt()],
              createdAt: T1,
              updatedAt: T1
            }
          });
          await ctx.insertRawRow({
            table: ChatCheckpointCollectionName,
            row: {
              _id: new Types.ObjectId(createEntityId()),
              teamId: new Types.ObjectId(teamId),
              sourceType: ChatSourceTypeEnum.app,
              sourceId: new Types.ObjectId(nullUsageSourceId),
              chatId: 'usage-missing',
              aiChatItemDataId: 'ai-u2',
              scopes: sampleScopes(),
              pendingInterrupts: [sampleInterrupt()],
              createdAt: T1,
              updatedAt: T1
            }
          });
        } else {
          await ctx.insertRawRow({
            table: ChatCheckpointTableName,
            row: {
              _id: createEntityId(),
              team_id: teamId,
              source_type: ChatSourceTypeEnum.app,
              source_id: nullUsageSourceId,
              chat_id: Buffer.from('usage-null', 'utf8'),
              ai_chat_item_data_id: 'ai-u1',
              usage_id: null,
              scopes: JSON.stringify(sampleScopes()),
              pending_interrupts: JSON.stringify([sampleInterrupt()]),
              created_at: T1,
              updated_at: T1
            }
          });
          await ctx.insertRawRow({
            table: ChatCheckpointTableName,
            row: {
              _id: createEntityId(),
              team_id: teamId,
              source_type: ChatSourceTypeEnum.app,
              source_id: nullUsageSourceId,
              chat_id: Buffer.from('usage-missing', 'utf8'),
              ai_chat_item_data_id: 'ai-u2',
              scopes: JSON.stringify(sampleScopes()),
              pending_interrupts: JSON.stringify([sampleInterrupt()]),
              created_at: T1,
              updated_at: T1
            }
          });
        }
        await seedCheckpoint({
          sourceId: nullUsageSourceId,
          chatId: 'usage-valid',
          usageId: 'usage-ok-1'
        });
        const usageNull = await repo.findByChat({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: nullUsageSourceId,
          chatId: 'usage-null'
        });
        const usageMissing = await repo.findByChat({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: nullUsageSourceId,
          chatId: 'usage-missing'
        });
        const usageValid = await repo.findByChat({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: nullUsageSourceId,
          chatId: 'usage-valid'
        });
        expect(usageNull).not.toBeNull();
        expect(usageMissing).not.toBeNull();
        expect(Object.hasOwn(usageNull!, 'usageId')).toBe(false);
        expect(Object.hasOwn(usageMissing!, 'usageId')).toBe(false);
        expect(usageValid?.usageId).toBe('usage-ok-1');
        expect(Object.hasOwn(usageValid!, 'usageId')).toBe(true);

        if (backend.dialect === 'oceanbase') {
          const obDb = getDbRuntime().getOceanBaseExecutorResolver()({
            datasource: 'main',
            useReadReplica: false
          }) as import('kysely').Kysely<ChatCheckpointDatabase>;
          // Case A1: write JSON + backslash + trailing-space chatId/aiChatItemDataId/usageId under NO_BACKSLASH_ESCAPES, then read back across modes.
          const strictSourceId = createEntityId();
          const specialChatId = 'ckpt\\id_%_! ';
          const specialDataId = 'ai\\data_%_! ';
          const specialUsageId = 'u\\1 ';
          const specialScopes = sampleScopes();
          specialScopes.root!.dag!.nodeOutputs = [
            { nodeId: 'start', key: 'userChatInput', value: 'a\\"b\\c' }
          ];
          await obDb.connection().execute(async (conn) => {
            const origRow = await sql<{ mode: string }>`SELECT @@SESSION.sql_mode AS mode`.execute(
              conn
            );
            const origMode = String(origRow.rows[0]?.mode ?? '');
            const managed = createManagedDbSession({
              dialect: 'oceanbase',
              datasource: 'main',
              nativeTx: conn
            });
            try {
              await sql`SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',NO_BACKSLASH_ESCAPES')`.execute(
                conn
              );
              const inserted = await repo.upsertByChat({
                data: {
                  teamId,
                  sourceType: ChatSourceTypeEnum.app,
                  sourceId: strictSourceId,
                  chatId: specialChatId,
                  aiChatItemDataId: specialDataId,
                  usageId: specialUsageId,
                  scopes: specialScopes,
                  pendingInterrupts: [sampleInterrupt({ interruptId: 'int\\1' })]
                },
                now: T1,
                tx: managed.session
              });
              expect(inserted.chatId).toBe(specialChatId);
              // Update path under NO_BACKSLASH_ESCAPES
              await repo.upsertByChat({
                data: {
                  teamId,
                  sourceType: ChatSourceTypeEnum.app,
                  sourceId: strictSourceId,
                  chatId: specialChatId,
                  aiChatItemDataId: specialDataId,
                  usageId: specialUsageId,
                  scopes: specialScopes,
                  pendingInterrupts: [sampleInterrupt({ interruptId: 'int\\2' })]
                },
                now: T1,
                tx: managed.session
              });
            } finally {
              await managed.dispose('committed');
              await sql`SET SESSION sql_mode = ${origMode}`.execute(conn);
            }
          });
          const readBack = await repo.findByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: strictSourceId,
            chatId: specialChatId
          });
          expect(readBack).not.toBeNull();
          expect(Buffer.from(readBack!.chatId, 'utf8')).toEqual(Buffer.from(specialChatId, 'utf8'));
          expect(readBack!.aiChatItemDataId).toBe(specialDataId);
          expect(readBack!.usageId).toBe(specialUsageId);
          expect(readBack!.scopes).toEqual(specialScopes);
          expect(readBack!.pendingInterrupts[0]?.interruptId).toBe('int\\2');
          expect(
            await repo.findByChat({
              sourceType: ChatSourceTypeEnum.app,
              sourceId: strictSourceId,
              chatId: specialChatId.trimEnd()
            })
          ).toBeNull();
          expect(
            await repo.deleteByChat({
              sourceType: ChatSourceTypeEnum.app,
              sourceId: strictSourceId,
              chatId: specialChatId,
              aiChatItemDataId: specialDataId.trimEnd()
            })
          ).toBe(0);
          expect(
            await repo.deleteByChat({
              sourceType: ChatSourceTypeEnum.app,
              sourceId: strictSourceId,
              chatId: specialChatId,
              aiChatItemDataId: specialDataId,
              interruptId: 'int\\2'
            })
          ).toBe(1);

          const explainSource = createEntityId();
          const explainDeleteSource = createEntityId();
          const explainDeleteAllSource = createEntityId();
          const noiseRows = Array.from({ length: 80 }, (_, i) => ({
            _id: createEntityId(),
            team_id: createEntityId(),
            source_type: ChatSourceTypeEnum.app,
            source_id: createEntityId(),
            chat_id: Buffer.from(`noise-${i}`, 'utf8'),
            ai_chat_item_data_id: 'ai-1',
            scopes: sqlOceanBaseJson(sampleScopes()),
            pending_interrupts: sqlOceanBaseJson([sampleInterrupt()]),
            created_at: T1,
            updated_at: T1
          }));
          await obDb.insertInto(ChatCheckpointTableName).values(noiseRows).execute();
          // Isolate delete samples from explain-ob-update so upsertByChat genuinely hits the UPDATE branch.
          const seededUpdate = await seedCheckpoint({
            teamId,
            sourceId: explainSource,
            chatId: 'explain-ob-update'
          });
          await seedCheckpoint({
            teamId,
            sourceId: explainSource,
            chatId: 'explain-ob-del-chats'
          });
          await seedCheckpoint({
            teamId,
            sourceId: explainDeleteSource,
            chatId: 'explain-ob-del-source'
          });
          await seedCheckpoint({
            teamId,
            sourceId: explainDeleteAllSource,
            chatId: 'explain-ob-del-all'
          });
          await sql`ANALYZE TABLE chat_checkpoints`.execute(obDb);

          const capture = createOceanBaseExplainCapture({
            executor: obDb,
            repoToken: ChatCheckpointRepoToken
          });
          const nonTxCaptured = await capture.captureNonTx(async () => {
            expect(
              await repo.findByChat({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: explainSource,
                chatId: 'explain-ob-update'
              })
            ).not.toBeNull();
            expect(
              await repo.findByChat({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: explainSource,
                chatId: 'explain-ob-update',
                teamId
              })
            ).not.toBeNull();
            expect(
              await repo.deleteByChats({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: explainSource,
                chatIds: ['explain-ob-del-chats']
              })
            ).toBe(1);
            expect(
              await repo.deleteBySource({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: explainDeleteSource,
                limit: 1
              })
            ).toBe(1);
            expect(
              await repo.deleteBySource({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: explainDeleteAllSource
              })
            ).toBe(1);
          });
          const txCaptured = await capture.captureRolledBackTx(async (tx) => {
            const updated = await repo.upsertByChat({
              data: {
                teamId,
                sourceType: ChatSourceTypeEnum.app,
                sourceId: explainSource,
                chatId: 'explain-ob-update',
                aiChatItemDataId: 'ai-updated',
                scopes: sampleScopes(),
                pendingInterrupts: [sampleInterrupt({ interruptId: 'int-updated' })]
              },
              now: T1,
              tx
            });
            expect(updated._id).toBe(seededUpdate._id);
            const inserted = await repo.upsertByChat({
              data: {
                teamId,
                sourceType: ChatSourceTypeEnum.app,
                sourceId: explainSource,
                chatId: 'explain-ob-new',
                aiChatItemDataId: 'ai-new',
                scopes: sampleScopes(),
                pendingInterrupts: [sampleInterrupt({ interruptId: 'int-new' })]
              },
              now: T1,
              tx
            });
            expect(inserted._id).not.toBe(seededUpdate._id);
            expect(
              await repo.deleteByChat({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: explainSource,
                chatId: 'explain-ob-update',
                aiChatItemDataId: 'ai-updated',
                interruptId: 'int-updated',
                tx
              })
            ).toBe(1);
          });
          const plans = await capture.explainQueries([...nonTxCaptured, ...txCaptured]);
          const updatePlans = plans.filter(({ sql: qSql }) =>
            /^\s*update\s+`?chat_checkpoints`?/i.test(qSql)
          );
          expect(updatePlans.length).toBeGreaterThanOrEqual(1);
          for (const { sql: qSql, plan } of updatePlans) {
            expect(plan, qSql).not.toMatch(/TABLE FULL SCAN/i);
            expect(plan, qSql).toMatch(/PRIMARY|range_key\(\[chat_checkpoints\._id\]\)/i);
          }
          expect(plans.length).toBeGreaterThanOrEqual(11);
          for (const { sql: qSql, plan } of plans) {
            expect(plan, qSql).not.toMatch(/TABLE FULL SCAN/i);
            if (/^\s*update\s+`?chat_checkpoints`?/i.test(qSql)) {
              expect(plan, qSql).toMatch(/PRIMARY|range_key\(\[chat_checkpoints\._id\]\)/i);
            } else if (/^\s*delete\s+from\s+`?chat_checkpoints`?.*`_id`\s*=/is.test(qSql)) {
              expect(plan, qSql).toMatch(/PRIMARY|range_key\(\[chat_checkpoints\._id\]\)/i);
            } else if (/^\s*delete\s+from\s+`?chat_checkpoints`?.*`_id`\s+IN\s*\(/is.test(qSql)) {
              expect(plan, qSql).toMatch(
                /PRIMARY|range_key\(\[chat_checkpoints\._id\]\)|fg_chat_ckpt_chat_u/i
              );
            } else {
              expect(plan, qSql).toMatch(/fg_chat_ckpt_chat_u/i);
            }
          }
        }
      });

      if (backend.dialect === 'oceanbase') {
        it('uses fg_chat_ckpt_chat_u without sort or full scan on interleaved whole-source paged deletes', async () => {
          const obDb = getDbRuntime().getOceanBaseExecutorResolver()({
            datasource: 'main',
            useReadReplica: false
          }) as import('kysely').Kysely<ChatCheckpointDatabase>;
          const targetTeamId = createEntityId();
          const targetSourceId = createEntityId();
          const sameTenantOtherSourceId = createEntityId();
          const otherTeamId = createEntityId();
          const otherTeamSourceId = createEntityId();

          const makeRow = (teamId: string, sourceId: string, chatId: string) => ({
            _id: createEntityId(),
            team_id: teamId,
            source_type: ChatSourceTypeEnum.app,
            source_id: sourceId,
            chat_id: Buffer.from(chatId, 'utf8'),
            ai_chat_item_data_id: 'ai-ws',
            scopes: sqlOceanBaseJson(sampleScopes()),
            pending_interrupts: sqlOceanBaseJson([sampleInterrupt()]),
            created_at: T1,
            updated_at: T1
          });

          const rows: Array<ReturnType<typeof makeRow>> = [];
          const totalTarget = 4001;
          const totalSameTenantOther = 600;
          const totalOtherTenant = 4005;
          for (let i = 0; i < Math.max(totalTarget, totalOtherTenant); i++) {
            if (i < totalTarget) {
              rows.push(makeRow(targetTeamId, targetSourceId, `ws-target-${i}`));
            }
            if (i < totalSameTenantOther) {
              rows.push(makeRow(targetTeamId, sameTenantOtherSourceId, `ws-other-src-${i}`));
            }
            if (i < totalOtherTenant) {
              rows.push(makeRow(otherTeamId, otherTeamSourceId, `ws-other-tenant-${i}`));
            }
          }
          for (let i = 0; i < rows.length; i += 400) {
            await obDb
              .insertInto(ChatCheckpointTableName)
              .values(rows.slice(i, i + 400))
              .execute();
          }
          await sql`ANALYZE TABLE chat_checkpoints`.execute(obDb);

          const capture = createOceanBaseExplainCapture({
            executor: obDb,
            repoToken: ChatCheckpointRepoToken
          });
          const page1 = await capture.captureNonTx(async () => {
            expect(
              await repo.deleteBySource({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: targetSourceId,
                limit: 2000
              })
            ).toBe(2000);
          });
          const page2 = await capture.captureNonTx(async () => {
            expect(
              await repo.deleteBySource({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: targetSourceId,
                limit: 2000
              })
            ).toBe(2000);
          });
          const selectPlans = await capture.explainQueries(
            [...page1, ...page2].filter((q) => /^\s*select\b/i.test(q.sql))
          );
          expect(selectPlans).toHaveLength(2);
          for (const { sql: qSql, plan } of selectPlans) {
            expect(plan, qSql).not.toMatch(/TABLE FULL SCAN/i);
            expect(plan, qSql).toMatch(/fg_chat_ckpt_chat_u/i);
            expect(plan, qSql).not.toMatch(/TOP-N SORT|\bSORT\b/i);
          }

          const countBySource = async (sourceId: string) => {
            const res = await obDb
              .selectFrom(ChatCheckpointTableName)
              .select((eb) => eb.fn.countAll<string>().as('cnt'))
              .where('source_id', '=', sourceId)
              .executeTakeFirstOrThrow();
            return Number(res.cnt);
          };
          expect(await countBySource(targetSourceId)).toBe(1);
          expect(await countBySource(sameTenantOtherSourceId)).toBe(totalSameTenantOther);
          expect(await countBySource(otherTeamSourceId)).toBe(totalOtherTenant);
        }, 120_000);

        it('preserves DbUniqueConflictError.constraint on non-target unique conflicts in upsertByChat', async () => {
          const { db: conflictDb } = createMockOceanBaseKysely((compiled) => {
            if (/^\s*select\b/i.test(compiled.sql)) {
              return { rows: [] };
            }
            const err = Object.assign(new Error("Duplicate entry 'x' for key 'PRIMARY'"), {
              errno: 1062,
              code: 'ER_DUP_ENTRY',
              sqlMessage: "Duplicate entry 'x' for key 'chat_checkpoints.PRIMARY'"
            });
            throw err;
          });
          const mockRuntime = new DbRuntime({
            dialect: 'oceanbase',
            mainWriteUrl: 'mysql://root@127.0.0.1:2881/mock',
            oceanBaseExecutorResolver: () => conflictDb
          });
          const mockRepo = new OceanBaseChatCheckpointRepository(mockRuntime);
          const managed = createManagedDbSession({
            dialect: 'oceanbase',
            datasource: 'main',
            nativeTx: conflictDb
          });
          try {
            const thrown = await mockRepo
              .upsertByChat({
                data: {
                  teamId: createEntityId(),
                  sourceType: ChatSourceTypeEnum.app,
                  sourceId: createEntityId(),
                  chatId: 'constraint-chat',
                  aiChatItemDataId: 'ai-1',
                  scopes: sampleScopes(),
                  pendingInterrupts: [sampleInterrupt({ interruptId: 'int-1' })]
                },
                now: T1,
                tx: managed.session
              })
              .catch((err: unknown) => err);
            expect(thrown).toBeInstanceOf(DbUniqueConflictError);
            expect((thrown as DbUniqueConflictError).table).toBe(ChatCheckpointTableName);
            expect((thrown as DbUniqueConflictError).constraint).toBe('PRIMARY');
          } finally {
            await managed.dispose('aborted');
          }
        });
      }
    });
  }
});
