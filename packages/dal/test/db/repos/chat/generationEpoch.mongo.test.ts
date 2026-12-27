import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Types, type Model } from 'mongoose';
import { ZodError } from 'zod';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import { chatMongoCollection, type ChatMongoDoc } from '../../../../db/repos/chat/mongo/schema';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import {
  ChatItemCollectionName,
  chatItemMongoCollection,
  type ChatItemMongoDoc
} from '../../../../db/repos/chatItem/mongo/schema';
import { ChatItemResponseRepoToken } from '@fastgpt/dal/db/repos/chatItemResponse/repo';
import { chatItemResponseMongoCollection } from '../../../../db/repos/chatItemResponse/mongo/schema';
import { getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import {
  captureAndExplainMongoQuery,
  createContractBackends,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  ChatRoleEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';

const T1 = new Date('2026-12-20T00:00:00.000Z');
const T2 = new Date('2026-12-20T00:01:00.000Z');
const T3 = new Date('2026-12-20T00:02:00.000Z');

describe('Phase 2 generation epoch CAS, partial AI error value & response runEpoch (MongoDB)', () => {
  const backends = createContractBackends({
    mongoCollections: [
      chatMongoCollection,
      chatItemMongoCollection,
      chatItemResponseMongoCollection
    ]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const chatRepo = injectRepo(ChatRepoToken);
      const chatItemRepo = injectRepo(ChatItemRepoToken);
      const chatItemResponseRepo = injectRepo(ChatItemResponseRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      });

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      const getChatItemModel = (): Model<ChatItemMongoDoc> =>
        getDbRuntime('mongo').bindMongoModel<ChatItemMongoDoc, Model<ChatItemMongoDoc>>(
          chatItemMongoCollection
        );
      const getChatModel = (): Model<ChatMongoDoc> =>
        getDbRuntime('mongo').bindMongoModel<ChatMongoDoc, Model<ChatMongoDoc>>(
          chatMongoCollection
        );

      it('enforces chats genRunId pre-anchoring, monotonic claimGenerationEpoch CAS, finalize/interactive/fail guards, and IXSCAN', async () => {
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const sourceId = createEntityId();
        const chatId = 'chat-epoch-cas';
        const scope = { sourceType: ChatSourceTypeEnum.app, sourceId, chatId };

        expect(
          await chatRepo.findGenerationStateBySourceChatId?.({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: 'invalid-oid',
            chatId
          })
        ).toBeNull();
        expect(await chatRepo.findGenerationStateBySourceChatId?.(scope)).toBeNull();

        // Pre-anchor round 1 via createPublishSourceChat
        await chatRepo.createPublishSourceChat({
          data: {
            chatId,
            teamId,
            tmbId,
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            publishSource: { type: ChatSourceEnum.online },
            source: ChatSourceEnum.online,
            genRunId: 'run-1',
            now: T1
          }
        });
        expect(await chatRepo.findGenerationStateBySourceChatId?.(scope)).toEqual({
          genRunId: 'run-1',
          genEpoch: 0,
          genFinalized: false
        });

        // 10-way concurrent claim for epoch 1 yields exactly 1 winner
        const claims = await Promise.all(
          Array.from({ length: 10 }, () =>
            chatRepo.claimGenerationEpoch?.({
              data: { ...scope, genRunId: 'run-1', genEpoch: 1 }
            })
          )
        );
        expect(claims.filter(Boolean)).toHaveLength(1);
        // Reject wrong runId, equal/lower epoch, and invalid sourceId
        expect(
          await chatRepo.claimGenerationEpoch?.({
            data: { ...scope, genRunId: 'run-other', genEpoch: 2 }
          })
        ).toBe(false);
        expect(
          await chatRepo.claimGenerationEpoch?.({
            data: { ...scope, genRunId: 'run-1', genEpoch: 1 }
          })
        ).toBe(false);
        const invalidClaimErr = await chatRepo
          .claimGenerationEpoch?.({
            data: { ...scope, sourceId: 'not-oid', genRunId: 'run-1', genEpoch: 2 }
          })
          .catch((err: unknown) => err);
        expect(invalidClaimErr).toBeInstanceOf(ZodError);
        expect((invalidClaimErr as ZodError).issues[0]?.path).toEqual(['sourceId']);

        // Verify foreign-dialect tx guard runs before early returns on both find and claim
        const foreignSession = createManagedDbSession({
          dialect: 'oceanbase',
          datasource: 'main',
          nativeTx: {}
        });
        try {
          await expect(
            chatRepo.findGenerationStateBySourceChatId?.({
              sourceType: ChatSourceTypeEnum.app,
              sourceId: 'invalid-oid',
              chatId: '',
              tx: foreignSession.session
            })
          ).rejects.toBeInstanceOf(DbConfigurationError);
          await expect(
            chatRepo.claimGenerationEpoch?.({
              data: { ...scope, genRunId: 'run-1', genEpoch: 2 },
              tx: foreignSession.session
            })
          ).rejects.toBeInstanceOf(DbConfigurationError);
        } finally {
          foreignSession.dispose('aborted');
        }

        // Verify Mongo IXSCAN (zero COLLSCAN) for both findGenerationStateBySourceChatId and claimGenerationEpoch
        const findStatePlan = await captureAndExplainMongoQuery({
          model: getChatModel(),
          method: 'findOne',
          run: async () => {
            expect(await chatRepo.findGenerationStateBySourceChatId?.(scope)).toEqual({
              genRunId: 'run-1',
              genEpoch: 1,
              genFinalized: false
            });
          }
        });
        expect(findStatePlan.explain.hasCollscan).toBe(false);
        expect(findStatePlan.explain.hasStage('IXSCAN')).toBe(true);

        const claimPlan = await captureAndExplainMongoQuery({
          model: getChatModel(),
          method: 'updateOne',
          run: async () => {
            expect(
              await chatRepo.claimGenerationEpoch?.({
                data: { ...scope, genRunId: 'run-1', genEpoch: 2 }
              })
            ).toBe(true);
          }
        });
        expect(claimPlan.explain.hasCollscan).toBe(false);
        expect(claimPlan.explain.hasStage('IXSCAN')).toBe(true);

        // Stale epoch 1 finalize / interactive / fail rejected; matching epoch 2 succeeds & seals genFinalized=true
        const baseFinalize = {
          ...scope,
          teamId,
          tmbId,
          variables: {},
          metadata: {},
          updateTime: T2,
          llmInputTokensDelta: 10,
          llmOutputTokensDelta: 5,
          errorCountDelta: 0
        };
        expect(
          await chatRepo.finalizeRound({
            data: { ...baseFinalize, generationGuard: { genRunId: 'run-1', genEpoch: 1 } }
          })
        ).toBe(false);
        expect(
          await chatRepo.updateInteractiveRound({
            data: {
              ...scope,
              updateTime: T2,
              llmInputTokensDelta: 0,
              llmOutputTokensDelta: 0,
              errorCountDelta: 0,
              generationGuard: { genRunId: 'run-1', genEpoch: 1 }
            }
          })
        ).toBe(false);
        expect(
          await chatRepo.finalizeRound({
            data: { ...baseFinalize, generationGuard: { genRunId: 'run-1', genEpoch: 2 } }
          })
        ).toBe(true);
        expect(await chatRepo.findGenerationStateBySourceChatId?.(scope)).toEqual({
          genRunId: 'run-1',
          genEpoch: 2,
          genFinalized: true
        });
        // Sealed round rejects higher epoch claim and duplicate finalize
        expect(
          await chatRepo.claimGenerationEpoch?.({
            data: { ...scope, genRunId: 'run-1', genEpoch: 3 }
          })
        ).toBe(false);
        expect(
          await chatRepo.finalizeRound({
            data: { ...baseFinalize, generationGuard: { genRunId: 'run-1', genEpoch: 2 } }
          })
        ).toBe(false);

        // Next round re-anchors via compareAndSetPublishSource, then fenceRunId seals with metadataPatch
        const existingChat = await getChatModel()
          .findOne({
            sourceType: ChatSourceTypeEnum.app,
            appId: new Types.ObjectId(sourceId),
            chatId
          })
          .lean();
        expect(existingChat?._id).toBeTruthy();
        expect(
          await chatRepo.compareAndSetPublishSource({
            data: {
              ...scope,
              id: String(existingChat!._id),
              teamId,
              tmbId,
              guardMode: 'none',
              publishSource: { type: ChatSourceEnum.online },
              source: ChatSourceEnum.online,
              genRunId: 'run-2',
              now: T3
            }
          })
        ).toBe(true);
        expect(
          await chatRepo.markRoundFailed({
            ...scope,
            fenceRunId: 'run-2',
            metadataPatch: { terminationStatus: 'interrupted', terminationReason: 'timeout' },
            updateTime: T3
          })
        ).toBe(true);
        // Second fence on same sealed run returns false
        expect(
          await chatRepo.markRoundFailed({ ...scope, fenceRunId: 'run-2', updateTime: T3 })
        ).toBe(false);
        const rawDoc = await getChatModel()
          .findOne({
            sourceType: ChatSourceTypeEnum.app,
            appId: new Types.ObjectId(sourceId),
            chatId
          })
          .lean();
        expect(rawDoc?.metadata).toMatchObject({
          terminationStatus: 'interrupted',
          terminationReason: 'timeout'
        });

        // Legacy doc without gen* fields returns empty object
        const legacyScope = { sourceType: ChatSourceTypeEnum.app, sourceId, chatId: 'chat-legacy' };
        await chatRepo.createPublishSourceChat({
          data: {
            chatId: 'chat-legacy',
            teamId,
            tmbId,
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            publishSource: { type: ChatSourceEnum.online },
            source: ChatSourceEnum.online,
            now: T1
          }
        });
        expect(await chatRepo.findGenerationStateBySourceChatId?.(legacyScope)).toEqual({});
      });

      it('protects active unfinalized genRunId via compareAndSetPublishSource expectedGeneration CAS', async () => {
        const [teamId, tmbId, sourceId] = [createEntityId(), createEntityId(), createEntityId()];
        const scope = {
          sourceType: ChatSourceTypeEnum.app,
          sourceId,
          chatId: 'chat-pre-anchor-cas'
        };
        const base = {
          ...scope,
          teamId,
          tmbId,
          publishSource: { type: ChatSourceEnum.online },
          source: ChatSourceEnum.online
        };
        const casPublish = (
          id: string,
          genRunId: string,
          expectedGeneration: { genRunId?: string; genEpoch?: number; genFinalized?: boolean },
          now: Date
        ) =>
          chatRepo.compareAndSetPublishSource({
            data: { ...base, id, guardMode: 'none', genRunId, expectedGeneration, now }
          });
        const genState = () => chatRepo.findGenerationStateBySourceChatId?.(scope);

        await chatRepo.createPublishSourceChat({ data: { ...base, now: T1 } });
        const snapA = await chatRepo.findPublishSourceGuardBySourceChatId(scope);
        expect([snapA?.genRunId, snapA?.genEpoch, snapA?.genFinalized]).toEqual([
          undefined,
          undefined,
          undefined
        ]);
        expect(await casPublish(snapA!._id, 'run-B', {}, T2)).toBe(true);
        expect(await chatRepo.findPublishSourceGuardBySourceChatId(scope)).toMatchObject({
          genRunId: 'run-B',
          genEpoch: 0,
          genFinalized: false
        });

        // Stale Request A (legacy {} or finalized snapshot) is rejected; run-B stays intact
        expect([
          await casPublish(snapA!._id, 'run-A-stale', {}, T3),
          await casPublish(snapA!._id, 'run-A-stale', { genRunId: 'run-B', genFinalized: true }, T3)
        ]).toEqual([false, false]);
        expect(await genState()).toEqual({ genRunId: 'run-B', genEpoch: 0, genFinalized: false });

        // After run-B finalizes, Request C matching finalized snapshot succeeds cleanly
        expect(
          await chatRepo.markRoundFailed({ ...scope, fenceRunId: 'run-B', updateTime: T3 })
        ).toBe(true);
        const finalized = await chatRepo.findPublishSourceGuardBySourceChatId(scope);
        expect(finalized).toMatchObject({ genRunId: 'run-B', genEpoch: 0, genFinalized: true });
        expect(
          await casPublish(
            finalized!._id,
            'run-C',
            { genRunId: 'run-B', genEpoch: 0, genFinalized: true },
            T3
          )
        ).toBe(true);
        expect(await genState()).toEqual({ genRunId: 'run-C', genEpoch: 0, genFinalized: false });
      });

      it('backfills setAiErrorMsg partialValue only on empty/null/missing AI placeholders without overwriting non-empty/[null]/legacy values', async () => {
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const sourceId = createEntityId();
        const chatId = 'chat-partial-err';
        const scope = { sourceType: ChatSourceTypeEnum.app, sourceId, chatId };
        const model = getChatItemModel();

        const seedRaw = async (
          dataId: string,
          valueField: { present: boolean; value?: unknown }
        ) => {
          const doc: Record<string, unknown> = {
            _id: new Types.ObjectId(),
            teamId: new Types.ObjectId(teamId),
            tmbId: new Types.ObjectId(tmbId),
            sourceType: ChatSourceTypeEnum.app,
            appId: new Types.ObjectId(sourceId),
            chatId,
            dataId,
            obj: ChatRoleEnum.AI,
            time: T1
          };
          if (valueField.present) doc.value = valueField.value;
          await ctx.insertRawRow({ table: ChatItemCollectionName, row: doc });
        };

        await seedRaw('d-empty', { present: true, value: [] });
        await seedRaw('d-null', { present: true, value: null });
        await seedRaw('d-missing', { present: false });
        await seedRaw('d-filled', { present: true, value: [{ text: { content: 'keep' } }] });
        await seedRaw('d-null-elem', { present: true, value: [null] });
        await seedRaw('d-legacy-obj', { present: true, value: { legacy: true } });

        const partialValue = [{ text: { content: 'partial-ok' } }];
        for (const dataId of [
          'd-empty',
          'd-null',
          'd-missing',
          'd-filled',
          'd-null-elem',
          'd-legacy-obj'
        ]) {
          expect(
            await chatItemRepo.setAiErrorMsg({
              ...scope,
              dataId,
              errorMsg: 'interrupted',
              partialValue
            })
          ).toBe(true);
        }

        const readRaw = async (dataId: string) =>
          model.collection.findOne({ chatId, dataId }, { projection: { value: 1, errorMsg: 1 } });

        expect((await readRaw('d-empty'))?.value).toEqual(partialValue);
        expect((await readRaw('d-null'))?.value).toEqual(partialValue);
        expect((await readRaw('d-missing'))?.value).toEqual(partialValue);
        expect((await readRaw('d-filled'))?.value).toEqual([{ text: { content: 'keep' } }]);
        expect((await readRaw('d-null-elem'))?.value).toEqual([null]);
        expect((await readRaw('d-legacy-obj'))?.value).toEqual({ legacy: true });
        expect((await readRaw('d-filled'))?.errorMsg).toBe('interrupted');
      });

      it('isolates setAiErrorMsg partialValue across sourceTypes sharing (sourceId, chatId, dataId) with IXSCAN', async () => {
        const [teamId, tmbId, sourceId] = [createEntityId(), createEntityId(), createEntityId()];
        const chatId = 'chat-cross-source-err';
        const model = getChatItemModel();
        const seedAi = async (dataId: string, sourceType?: ChatSourceTypeEnum) => {
          const _id = new Types.ObjectId();
          await ctx.insertRawRow({
            table: ChatItemCollectionName,
            row: {
              _id,
              teamId: new Types.ObjectId(teamId),
              tmbId: new Types.ObjectId(tmbId),
              ...(sourceType !== undefined ? { sourceType } : {}),
              appId: new Types.ObjectId(sourceId),
              chatId,
              dataId,
              obj: ChatRoleEnum.AI,
              value: [],
              time: T1
            }
          });
          return _id;
        };
        const readById = (_id: Types.ObjectId) =>
          model.collection.findOne({ _id }, { projection: { value: 1, errorMsg: 1 } });
        const callErr = (
          sourceType: ChatSourceTypeEnum,
          dataId: string,
          errorMsg: string,
          partialValue: { text: { content: string } }[]
        ) =>
          chatItemRepo.setAiErrorMsg({
            sourceType,
            sourceId,
            chatId,
            dataId,
            errorMsg,
            partialValue
          });
        const appPartial = [{ text: { content: 'app-partial' } }];
        const skillPartial = [{ text: { content: 'skill-partial' } }];

        // 先插 skillEdit 再插 app（同键碰撞顺序），验证判空 $or 不覆盖来源过滤且走 IXSCAN
        const skillId = await seedAi('ai-shared', ChatSourceTypeEnum.skillEdit);
        const appDocId = await seedAi('ai-shared', ChatSourceTypeEnum.app);
        const appPlan = await captureAndExplainMongoQuery({
          model,
          method: 'updateOne',
          run: async () => {
            expect(
              await callErr(ChatSourceTypeEnum.app, 'ai-shared', 'interrupted', appPartial)
            ).toBe(true);
          }
        });
        expect([appPlan.explain.hasCollscan, appPlan.explain.hasStage('IXSCAN')]).toEqual([
          false,
          true
        ]);
        expect(await readById(appDocId)).toMatchObject({
          value: appPartial,
          errorMsg: 'interrupted'
        });
        expect(await readById(skillId)).toEqual({ _id: skillId, value: [] });

        // 反向调用 skillEdit 不影响 app；历史缺失 sourceType 的 app 文档同样准确隔离
        expect(
          await callErr(ChatSourceTypeEnum.skillEdit, 'ai-shared', 'skill-err', skillPartial)
        ).toBe(true);
        expect(await readById(skillId)).toMatchObject({
          value: skillPartial,
          errorMsg: 'skill-err'
        });
        expect(await readById(appDocId)).toMatchObject({
          value: appPartial,
          errorMsg: 'interrupted'
        });

        const legacySkillId = await seedAi('ai-legacy', ChatSourceTypeEnum.skillEdit);
        const legacyAppId = await seedAi('ai-legacy');
        expect(await callErr(ChatSourceTypeEnum.app, 'ai-legacy', 'legacy-err', appPartial)).toBe(
          true
        );
        expect(await readById(legacyAppId)).toMatchObject({
          value: appPartial,
          errorMsg: 'legacy-err'
        });
        expect(await readById(legacySkillId)).toEqual({ _id: legacySkillId, value: [] });
      });

      it('persists and projects chatItemResponse data.runId and data.runEpoch across full/preview/quoteAuth reads', async () => {
        const teamId = createEntityId();
        const sourceId = createEntityId();
        const chatId = 'chat-resp-epoch';
        const chatItemDataId = 'ai-data-1';

        await chatItemResponseRepo.createMany({
          items: [
            {
              teamId,
              sourceType: ChatSourceTypeEnum.app,
              sourceId,
              chatId,
              chatItemDataId,
              data: {
                id: 'resp-node-1',
                nodeId: 'node-1',
                moduleName: 'LLM',
                moduleType: FlowNodeTypeEnum.chatNode,
                runId: 'run-epoch-1',
                runEpoch: 2,
                textOutput: 'hello'
              }
            }
          ]
        });

        const full = await chatItemResponseRepo.listByChatItemDataIds({
          sourceType: ChatSourceTypeEnum.app,
          sourceId,
          chatId,
          chatItemDataIds: [chatItemDataId],
          mode: 'full'
        });
        const preview = await chatItemResponseRepo.listByChatItemDataIds({
          sourceType: ChatSourceTypeEnum.app,
          sourceId,
          chatId,
          chatItemDataIds: [chatItemDataId],
          mode: 'preview'
        });
        const quoteAuth = await chatItemResponseRepo.listByChatItemDataIds({
          sourceType: ChatSourceTypeEnum.app,
          sourceId,
          chatId,
          chatItemDataIds: [chatItemDataId],
          mode: 'quoteAuth'
        });

        expect(full[0]?.data).toMatchObject({ runId: 'run-epoch-1', runEpoch: 2 });
        expect(preview[0]?.data).toMatchObject({ runId: 'run-epoch-1', runEpoch: 2 });
        expect(quoteAuth[0]?.data).toMatchObject({ runId: 'run-epoch-1', runEpoch: 2 });
      });
    });
  }
});
