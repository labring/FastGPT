import { Mongoose, Schema, Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ChatSourceEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbRecordCorruptedError, DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import type { MongoCollectionIndexDef } from '@fastgpt/dal/db/mongo/collection';
import { closeDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  assertPhase1APureOceanBaseFailClosed,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMongoTestHarness,
  getCurrentMongoServerTime,
  runPhase1AHybridVerification,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import {
  CHAT_CHUNK_SIZE,
  ChatAccessRecordReadSchema,
  ChatAppLogExportRowReadSchema,
  ChatAppLogRowReadSchema,
  ChatAuthCheckReadSchema,
  ChatInitDetailReadSchema,
  ChatPublishSourceGuardReadSchema,
  CreatePublishSourceChatWriteSchema,
  type ChatAppLogFilter
} from '@fastgpt/dal/db/repos/chat/repo.type';
import {
  ChatCollectionName,
  chatMongoCollection,
  type ChatMongoDoc
} from '../../../../db/repos/chat/mongo/schema';

const HOUR_MS = 60 * 60 * 1000;

const buildLegacyChatSchema = () => {
  const publishSourceSchema = new Schema(
    {
      type: { type: String, enum: Object.values(ChatSourceEnum), required: true },
      id: Schema.Types.ObjectId
    },
    { _id: false }
  );

  return new Schema({
    chatId: { type: String, require: true },
    teamId: { type: Schema.Types.ObjectId, required: true },
    tmbId: { type: Schema.Types.ObjectId, required: true },
    sourceType: { type: String, enum: Object.values(ChatSourceTypeEnum), required: true },
    appId: { type: Schema.Types.ObjectId, required: true },
    appVersionId: { type: Schema.Types.ObjectId },
    createTime: { type: Date, default: () => new Date() },
    updateTime: { type: Date, default: () => new Date() },
    title: {
      type: String,
      trim: true,
      maxlength: [100, 'Title cannot exceed 100 characters'],
      default: ''
    },
    customTitle: { type: String },
    top: { type: Boolean, default: false },
    publishSource: { type: publishSourceSchema },
    source: { type: String, required: true, enum: Object.values(ChatSourceEnum) },
    sourceName: String,
    shareId: String,
    outLinkUid: { type: String },
    variableList: { type: Array },
    welcomeText: { type: String },
    variables: { type: Object, default: {} },
    pluginInputs: Array,
    metadata: { type: Object, default: {} },
    hasGoodFeedback: Boolean,
    hasBadFeedback: Boolean,
    hasUnreadGoodFeedback: Boolean,
    hasUnreadBadFeedback: Boolean,
    errorCount: { type: Number, default: 0 },
    summary: {
      type: {
        llmInputTokens: { type: Number, default: 0 },
        llmOutputTokens: { type: Number, default: 0 }
      },
      _id: false,
      default: () => ({ llmInputTokens: 0, llmOutputTokens: 0 })
    },
    searchKey: String,
    deleteTime: { type: Date, default: null, select: false },
    hasBeenRead: { type: Boolean, default: false },
    userId: Schema.Types.ObjectId
  });
};

const LEGACY_CHAT_INDEXES: readonly MongoCollectionIndexDef[] = [
  { key: { chatId: 1 as const } },
  {
    key: { sourceType: 1 as const, appId: 1 as const, chatId: 1 as const },
    options: { unique: true }
  },
  { key: { updateTime: -1 as const, teamId: 1 as const } },
  { key: { teamId: 1 as const, updateTime: -1 as const } },
  {
    key: {
      tmbId: 1 as const,
      appId: 1 as const,
      deleteTime: 1 as const,
      top: -1 as const,
      updateTime: -1 as const
    }
  },
  {
    key: { appId: 1 as const, outLinkUid: 1 as const, tmbId: 1 as const },
    options: { partialFilterExpression: { outLinkUid: { $exists: true } } }
  },
  {
    key: { shareId: 1 as const, outLinkUid: 1 as const, updateTime: -1 as const },
    options: { partialFilterExpression: { shareId: { $exists: true } } }
  },
  {
    key: {
      'publishSource.type': 1 as const,
      'publishSource.id': 1 as const,
      outLinkUid: 1 as const,
      updateTime: -1 as const
    },
    options: { partialFilterExpression: { 'publishSource.id': { $exists: true } } }
  },
  { key: { appId: 1 as const, updateTime: -1 as const, _id: -1 as const } },
  { key: { appId: 1 as const, tmbId: 1 as const, updateTime: -1 as const } },
  { key: { appId: 1 as const, source: 1 as const, tmbId: 1 as const, updateTime: -1 as const } },
  {
    key: { appId: 1 as const, hasGoodFeedback: 1 as const, updateTime: -1 as const },
    options: { partialFilterExpression: { hasGoodFeedback: true } }
  },
  {
    key: { appId: 1 as const, hasBadFeedback: 1 as const, updateTime: -1 as const },
    options: { partialFilterExpression: { hasBadFeedback: true } }
  },
  {
    key: { appId: 1 as const, hasUnreadGoodFeedback: 1 as const, updateTime: -1 as const },
    options: { partialFilterExpression: { hasUnreadGoodFeedback: true } }
  },
  {
    key: { appId: 1 as const, hasUnreadBadFeedback: 1 as const, updateTime: -1 as const },
    options: { partialFilterExpression: { hasUnreadBadFeedback: true } }
  },
  {
    key: { appId: 1 as const, errorCount: 1 as const, updateTime: -1 as const },
    options: { partialFilterExpression: { errorCount: { $gt: 0 } } }
  }
];

describe('ChatRepository Phase 1A purity, schema & OceanBase guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('preserves collection name chats, main datasource, required sourceType without default, legacy validation parity, and exact 16 legacy indexes', async () => {
    expect(ChatCollectionName).toBe('chats');
    expect(chatMongoCollection.datasource).toBe('main');
    expect(chatMongoCollection.schema.get('timestamps')).toBe(false);
    expect(chatMongoCollection.schema.get('versionKey')).toBe(false);

    const sourceTypePath = chatMongoCollection.schema.path('sourceType');
    expect(sourceTypePath?.options.required).toBe(true);
    expect(sourceTypePath?.options.default).toBeUndefined();

    const probeMongoose = new Mongoose();
    const LegacyProbeModel = probeMongoose.model('legacy_chat_probe', buildLegacyChatSchema());
    const DalProbeModel = probeMongoose.model('dal_chat_probe', chatMongoCollection.schema);
    const payload = {
      teamId: new Types.ObjectId(),
      tmbId: new Types.ObjectId(),
      appId: new Types.ObjectId(),
      sourceType: ChatSourceTypeEnum.app,
      source: ChatSourceEnum.online,
      chatId: ''
    };
    await expect(new LegacyProbeModel(payload).validate()).resolves.toBeUndefined();
    await expect(new DalProbeModel(payload).validate()).resolves.toBeUndefined();

    const retiredLegacyIndexKeys = new Set([
      JSON.stringify({ teamId: 1, updateTime: -1 }),
      JSON.stringify({ shareId: 1, outLinkUid: 1, updateTime: -1 })
    ]);
    expect(
      chatMongoCollection.indexes
        .filter((index) => index.options?.name !== 'fg_chats_retention_cursor')
        .map(({ key, options }) => ({
          key,
          unique: options?.unique,
          partialFilterExpression: options?.partialFilterExpression
        }))
    ).toEqual(
      LEGACY_CHAT_INDEXES.filter(({ key }) => !retiredLegacyIndexKeys.has(JSON.stringify(key))).map(
        ({ key, options }) => ({
          key,
          unique: options?.unique,
          partialFilterExpression: options?.partialFilterExpression
        })
      )
    );
  });

  it('normalizes legacy rows cleanly without falsifying hasBeenRead, mutating CAS publishSource, or dropping dirty export rows', () => {
    const id = createEntityId();
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const sourceId = createEntityId();

    const initMissingRead = ChatInitDetailReadSchema.parse({
      _id: new Types.ObjectId(id),
      chatId: 'chat-legacy',
      teamId: new Types.ObjectId(teamId),
      tmbId: new Types.ObjectId(tmbId),
      sourceType: null,
      sourceId: new Types.ObjectId(sourceId),
      source: ['api'],
      hasBeenRead: null
    });
    expect(initMissingRead.sourceType).toBe(ChatSourceTypeEnum.app);
    expect(Object.hasOwn(initMissingRead, 'source')).toBe(false);
    expect(Object.hasOwn(initMissingRead, 'hasBeenRead')).toBe(false);

    const missingTmbId = ChatInitDetailReadSchema.parse({
      _id: new Types.ObjectId(id),
      chatId: 'chat-no-tmb',
      teamId: new Types.ObjectId(teamId),
      sourceId: new Types.ObjectId(sourceId)
    });
    expect(Object.hasOwn(missingTmbId, 'tmbId')).toBe(false);
    const authMissingTmbId = ChatAuthCheckReadSchema.parse({
      _id: new Types.ObjectId(id),
      teamId: new Types.ObjectId(teamId)
    });
    expect(Object.hasOwn(authMissingTmbId, 'tmbId')).toBe(false);
    const accessMissingTmbId = ChatAccessRecordReadSchema.parse({
      chatId: 'chat-no-tmb',
      teamId: new Types.ObjectId(teamId)
    });
    expect(Object.hasOwn(accessMissingTmbId, 'tmbId')).toBe(false);

    const casGuard = ChatPublishSourceGuardReadSchema.parse({
      _id: new Types.ObjectId(id),
      teamId: new Types.ObjectId(teamId),
      publishSource: { type: 'future-channel', id: new Types.ObjectId(sourceId) }
    });
    expect(casGuard.publishSource).toEqual({ type: 'future-channel', id: sourceId });

    const logRow = ChatAppLogRowReadSchema.parse({
      _id: new Types.ObjectId(id),
      chatId: 'c1',
      source: '历史渠道',
      publishSource: { type: 'future-channel', id: null },
      updateTime: '2026-11-01T10:00:00.000Z',
      createTime: '',
      errorCount: Number.NaN,
      tmbId: null
    });
    expect(logRow.source).toBe(ChatSourceEnum.unknown);
    expect(logRow.publishSource).toEqual({ type: ChatSourceEnum.unknown });
    expect(logRow.updateTime).toBeInstanceOf(Date);
    expect(Object.hasOwn(logRow, 'createTime')).toBe(false);
    expect(Object.hasOwn(logRow, 'errorCount')).toBe(false);
    expect(logRow.tmbId).toBeNull();

    const dirtyPublishSourceRow = ChatAppLogRowReadSchema.parse({
      _id: new Types.ObjectId(id),
      chatId: 'c-dirty-ps',
      source: 'online',
      publishSource: 'non-object-legacy',
      updateTime: '2026-11-01T10:00:00.000Z'
    });
    expect(Object.hasOwn(dirtyPublishSourceRow, 'publishSource')).toBe(false);

    const dirtyPublishSourceIdRow = ChatAppLogRowReadSchema.parse({
      _id: new Types.ObjectId(id),
      chatId: 'c-dirty-ps-id',
      source: 'online',
      publishSource: { type: 'share', id: 'not-a-24-hex-id' },
      updateTime: '2026-11-01T10:00:00.000Z'
    });
    expect(dirtyPublishSourceIdRow.publishSource).toEqual({ type: ChatSourceEnum.share });

    const exportRow = ChatAppLogExportRowReadSchema.parse({
      _id: new Types.ObjectId(id),
      chatId: 'c-export',
      source: 'legacy',
      updateTime: '',
      createTime: null,
      variables: 'invalid-non-record'
    });
    expect(exportRow._id).toBe(id);
    expect(Object.hasOwn(exportRow, 'updateTime')).toBe(false);
    expect(Object.hasOwn(exportRow, 'createTime')).toBe(false);
    expect(Object.hasOwn(exportRow, 'variables')).toBe(false);

    expect(
      CreatePublishSourceChatWriteSchema.safeParse({
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        chatId: '',
        teamId,
        tmbId,
        publishSource: { type: ChatSourceEnum.online },
        source: ChatSourceEnum.online,
        now: new Date()
      }).success
    ).toBe(false);
  });

  it('fails closed under pure oceanbase dialect without fallbackMongo across all methods', async () => {
    const repo = injectRepo(ChatRepoToken);
    const scope = { sourceType: ChatSourceTypeEnum.app, sourceId: 'invalid' };
    const chatScope = { ...scope, chatId: '' };
    const historyScope = { sourceType: ChatSourceTypeEnum.app, sourceId: 'invalid' };
    const now = new Date('2026-12-01T00:00:00.000Z');

    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () => repo.findInitDetailBySourceChatId(chatScope),
        () => repo.findAuthCheckBySourceChatId(chatScope),
        () => repo.findPublishSourceGuardBySourceChatId(chatScope),
        () => repo.findVariablesBySourceChatId(chatScope),
        () => repo.findMetadataBySourceChatId(chatScope),
        () => repo.findTitleStateBySourceChatId(chatScope),
        () => repo.findLogPushBySourceChatId(chatScope),
        () => repo.existsByScope(chatScope),
        () => repo.listAccessRecordsBySource({ ...scope, chatIds: [] }),
        () => repo.listHistoryPage({ scope: historyScope }),
        () => repo.listHistoryStatuses({ scope: historyScope, chatIds: [] }),
        () => repo.listActiveChatIdsByHistoryScope({ scope: historyScope }),
        () => repo.softDeleteByHistoryScope({ scope: historyScope, chatIds: [] }),
        () =>
          repo.updateHistoryFields({
            scope: historyScope,
            chatId: '',
            data: { updateTime: now }
          }),
        () =>
          repo.createPublishSourceChat({
            data: {
              sourceType: ChatSourceTypeEnum.app,
              sourceId: createEntityId(),
              chatId: 'c1',
              teamId: createEntityId(),
              tmbId: createEntityId(),
              publishSource: { type: ChatSourceEnum.online },
              source: ChatSourceEnum.online,
              now
            }
          }),
        () =>
          repo.compareAndSetPublishSource({
            data: {
              id: createEntityId(),
              teamId: createEntityId(),
              guardMode: 'none',
              sourceType: ChatSourceTypeEnum.app,
              sourceId: createEntityId(),
              chatId: 'c1',
              tmbId: createEntityId(),
              publishSource: { type: ChatSourceEnum.online },
              source: ChatSourceEnum.online,
              now
            }
          }),
        () =>
          repo.claimGenerationEpoch({
            data: {
              sourceType: ChatSourceTypeEnum.app,
              sourceId: createEntityId(),
              chatId: 'c1',
              genRunId: 'run-1',
              genEpoch: 1
            }
          }),
        () =>
          repo.finalizeRound({
            data: {
              sourceType: ChatSourceTypeEnum.app,
              sourceId: createEntityId(),
              chatId: 'c1',
              teamId: createEntityId(),
              tmbId: createEntityId(),
              variables: {},
              metadata: {},
              updateTime: now,
              llmInputTokensDelta: 0,
              llmOutputTokensDelta: 0,
              errorCountDelta: 0
            }
          }),
        () =>
          repo.updateInteractiveRound({
            data: {
              sourceType: ChatSourceTypeEnum.app,
              sourceId: createEntityId(),
              chatId: 'c1',
              updateTime: now,
              llmInputTokensDelta: 0,
              llmOutputTokensDelta: 0,
              errorCountDelta: 0
            }
          }),
        () => repo.markRoundFailed(chatScope),
        () => repo.markAsRead(chatScope),
        () => repo.updateGeneratedTitle({ ...chatScope, title: 'T' }),
        () =>
          repo.syncFeedbackFlags({
            ...chatScope,
            flags: {
              hasGoodFeedback: false,
              hasBadFeedback: false,
              hasUnreadGoodFeedback: false,
              hasUnreadBadFeedback: false
            }
          }),
        () => repo.reassignChatId({ ...scope, fromChatId: '', toChatId: '' }),
        () => repo.deleteBySource({ ...scope, chatIds: [] }),
        () => repo.listAppLogsPage({ filter: { appId: 'invalid', dateStart: now, dateEnd: now } }),
        () => repo.countAppLogs({ filter: { appId: 'invalid', dateStart: now, dateEnd: now } }),
        () =>
          repo.openAppLogExportStream({
            filter: { appId: 'invalid', dateStart: now, dateEnd: now },
            needVersionName: false,
            needVariables: false
          }),
        () =>
          repo.findWorkflowBuilderTaskSlot({
            sourceId: 'invalid',
            teamId: 'invalid',
            tmbId: 'invalid',
            chatId: ''
          }),
        () =>
          repo.compareAndSetWorkflowBuilderTask({
            sourceId: 'invalid',
            teamId: 'invalid',
            tmbId: 'invalid',
            chatId: '',
            taskHashKey: 'abc',
            task: { taskId: 't1' }
          }),
        () =>
          repo.clearWorkflowBuilderCurrentTask({
            sourceId: 'invalid',
            teamId: 'invalid',
            tmbId: 'invalid',
            chatId: '',
            expectedTask: { taskId: 't1' }
          }),
        () => repo.listTeamIdsUpdatedBefore({ before: now }),
        () => repo.listExpiredForCleanup({ teamId: 'invalid', before: now })
      ],
      expectedMessagePattern: /ChatRepository/
    });
  });

  it('upgrades all 16 legacy indexes in place with zero drift warnings', async () => {
    const harness = await createMongoTestHarness({ collections: [] });
    try {
      const legacyProbe = new Mongoose();
      const legacyModel = legacyProbe.model('chats', buildLegacyChatSchema());
      expect(legacyModel.collection.name).toBe(ChatCollectionName);

      const { report, liveIndexes } = await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: chatMongoCollection,
        legacyIndexes: LEGACY_CHAT_INDEXES
      });
      expect(report.created).toHaveLength(1);
      expect(liveIndexes).toHaveLength(18);
      expect(liveIndexes.find((index) => index.name === 'fg_chats_retention_cursor')?.key).toEqual({
        teamId: 1,
        updateTime: -1,
        _id: -1
      });

      const inspect = await inspectMongoIndexes({
        client: harness.client,
        collections: [chatMongoCollection],
        datasource: 'main'
      });
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);
      expect(inspect.extraManagedIndexes).toEqual([]);
    } finally {
      await harness.close();
    }
  });
});

describe('ChatRepository live contract (Phase 1A MongoDB)', () => {
  const backends = createContractBackends({
    mongoCollections: [chatMongoCollection]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(ChatRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      });

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      it('enforces source-aware isolation and unique constraint mapping to DbUniqueConflictError', async () => {
        const now = await getCurrentMongoServerTime(chatMongoCollection);
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const sourceId = createEntityId();

        await repo.createPublishSourceChat({
          data: {
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: 'shared-chat-id',
            teamId,
            tmbId,
            publishSource: { type: ChatSourceEnum.online },
            source: ChatSourceEnum.online,
            now
          }
        });

        await expect(
          repo.createPublishSourceChat({
            data: {
              sourceType: ChatSourceTypeEnum.app,
              sourceId,
              chatId: 'shared-chat-id',
              teamId,
              tmbId,
              publishSource: { type: ChatSourceEnum.online },
              source: ChatSourceEnum.online,
              now
            }
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);

        // 同物理 appId、不同 sourceType 允许相同 chatId 且相互隔离
        await repo.createPublishSourceChat({
          data: {
            sourceType: ChatSourceTypeEnum.skillEdit,
            sourceId,
            chatId: 'shared-chat-id',
            teamId,
            tmbId,
            publishSource: { type: ChatSourceEnum.test },
            source: ChatSourceEnum.test,
            now
          }
        });

        // 历史缺失 sourceType 归入 app 域，显式 null 不匹配任何源
        await ctx.insertRawRow({
          table: ChatCollectionName,
          row: {
            _id: new Types.ObjectId(),
            teamId: new Types.ObjectId(teamId),
            tmbId: new Types.ObjectId(tmbId),
            appId: new Types.ObjectId(sourceId),
            chatId: 'legacy-app-chat',
            source: ChatSourceEnum.online,
            updateTime: now
          }
        });
        await ctx.insertRawRow({
          table: ChatCollectionName,
          row: {
            _id: new Types.ObjectId(),
            teamId: new Types.ObjectId(teamId),
            tmbId: new Types.ObjectId(tmbId),
            appId: new Types.ObjectId(sourceId),
            sourceType: null,
            chatId: 'null-source-chat',
            source: ChatSourceEnum.online,
            updateTime: now
          }
        });

        const candidates = await repo.listExpiredForCleanup({
          teamId,
          before: new Date(now.getTime() + 1000)
        });
        expect(candidates.map((item) => item.chatId)).toContain('legacy-app-chat');
        expect(candidates.map((item) => item.chatId)).not.toContain('null-source-chat');

        expect(
          (
            await repo.findInitDetailBySourceChatId({
              sourceType: ChatSourceTypeEnum.app,
              sourceId,
              chatId: 'legacy-app-chat'
            })
          )?.sourceType
        ).toBe(ChatSourceTypeEnum.app);
        expect(
          await repo.findInitDetailBySourceChatId({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: 'null-source-chat'
          })
        ).toBeNull();
        expect(
          await repo.findInitDetailBySourceChatId({
            sourceType: ChatSourceTypeEnum.skillEdit,
            sourceId,
            chatId: 'legacy-app-chat'
          })
        ).toBeNull();

        // 存量缺失 tmbId 记录单查与全源权限核对均放行，但缺失 teamId 时两种读路径都必须 fail-closed 拒绝
        const noTmbSourceId = createEntityId();
        await ctx.insertRawRow({
          table: ChatCollectionName,
          row: {
            _id: new Types.ObjectId(),
            teamId: new Types.ObjectId(teamId),
            appId: new Types.ObjectId(noTmbSourceId),
            chatId: 'missing-tmb-chat',
            source: ChatSourceEnum.online,
            updateTime: now
          }
        });
        const initNoTmb = await repo.findInitDetailBySourceChatId({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: noTmbSourceId,
          chatId: 'missing-tmb-chat'
        });
        expect(initNoTmb?.tmbId).toBeUndefined();
        const authNoTmb = await repo.findAuthCheckBySourceChatId({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: noTmbSourceId,
          chatId: 'missing-tmb-chat'
        });
        expect(authNoTmb?.tmbId).toBeUndefined();
        expect(
          await repo.listAccessRecordsBySource({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: noTmbSourceId
          })
        ).toEqual([{ chatId: 'missing-tmb-chat', teamId }]);

        await ctx.insertRawRow({
          table: ChatCollectionName,
          row: {
            _id: new Types.ObjectId(),
            appId: new Types.ObjectId(noTmbSourceId),
            chatId: 'corrupt-team-chat',
            source: ChatSourceEnum.online,
            updateTime: now
          }
        });
        await expect(
          repo.listAccessRecordsBySource({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: noTmbSourceId
          })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);

        // 历史非字符串 source: ['api'] 不得阻断初始化读取；旧版 source: 'test' 仍保留以供沙盒可用性识别
        const legacySourceAppId = createEntityId();
        await ctx.insertRawRow({
          table: ChatCollectionName,
          row: {
            _id: new Types.ObjectId(),
            teamId: new Types.ObjectId(teamId),
            tmbId: new Types.ObjectId(tmbId),
            appId: new Types.ObjectId(legacySourceAppId),
            chatId: 'array-source-chat',
            source: ['api'],
            title: '历史数组渠道标题',
            variables: { region: 'hangzhou' },
            welcomeText: '欢迎',
            updateTime: now
          }
        });
        await ctx.insertRawRow({
          table: ChatCollectionName,
          row: {
            _id: new Types.ObjectId(),
            teamId: new Types.ObjectId(teamId),
            tmbId: new Types.ObjectId(tmbId),
            appId: new Types.ObjectId(legacySourceAppId),
            chatId: 'legacy-test-source-chat',
            source: ChatSourceEnum.test,
            metadata: { appSandboxEnabled: true },
            updateTime: now
          }
        });
        const arraySourceInit = await repo.findInitDetailBySourceChatId({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: legacySourceAppId,
          chatId: 'array-source-chat'
        });
        expect(arraySourceInit).toMatchObject({
          chatId: 'array-source-chat',
          title: '历史数组渠道标题',
          variables: { region: 'hangzhou' },
          welcomeText: '欢迎'
        });
        expect(arraySourceInit?.source).toBeUndefined();
        expect(Object.hasOwn(arraySourceInit ?? {}, 'source')).toBe(false);

        const legacyTestInit = await repo.findInitDetailBySourceChatId({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: legacySourceAppId,
          chatId: 'legacy-test-source-chat'
        });
        expect(legacyTestInit?.source).toBe(ChatSourceEnum.test);
      });

      it('executes publishSource CAS, round lifecycle writes, feedback partial-index flags, and markAsRead updateTime semantics', async () => {
        const now = await getCurrentMongoServerTime(chatMongoCollection);
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const sourceId = createEntityId();
        const linkId = createEntityId();

        await repo.createPublishSourceChat({
          data: {
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: 'cas-chat',
            teamId,
            tmbId,
            publishSource: { type: ChatSourceEnum.share, id: linkId },
            source: ChatSourceEnum.share,
            sourceName: '官网渠道',
            outLinkUid: 'u1',
            now
          }
        });

        const guard = await repo.findPublishSourceGuardBySourceChatId({
          sourceType: ChatSourceTypeEnum.app,
          sourceId,
          chatId: 'cas-chat'
        });
        expect(guard).not.toBeNull();

        // 错误快照不命中 CAS
        expect(
          await repo.compareAndSetPublishSource({
            data: {
              id: guard!._id,
              teamId,
              guardMode: 'publishSourceAndUser',
              expectedPublishSource: { type: ChatSourceEnum.share, id: linkId },
              expectedOutLinkUid: 'wrong-user',
              sourceType: ChatSourceTypeEnum.app,
              sourceId,
              chatId: 'cas-chat',
              tmbId,
              publishSource: { type: ChatSourceEnum.online },
              source: ChatSourceEnum.online,
              now
            }
          })
        ).toBe(false);

        // 正确快照切回 online 时清除 sourceName 与 outLinkUid
        expect(
          await repo.compareAndSetPublishSource({
            data: {
              id: guard!._id,
              teamId,
              guardMode: 'publishSourceAndUser',
              expectedPublishSource: guard!.publishSource,
              expectedOutLinkUid: guard!.outLinkUid,
              sourceType: ChatSourceTypeEnum.app,
              sourceId,
              chatId: 'cas-chat',
              tmbId,
              publishSource: { type: ChatSourceEnum.online },
              source: ChatSourceEnum.online,
              now
            }
          })
        ).toBe(true);

        const model = getDbRuntime().bindMongoModel<ChatMongoDoc, Model<ChatMongoDoc>>(
          chatMongoCollection
        );
        const rawAfterCas = await model.collection.findOne({ _id: new Types.ObjectId(guard!._id) });
        expect(rawAfterCas?.sourceName).toBeUndefined();
        expect(rawAfterCas?.outLinkUid).toBeUndefined();

        // markAsRead 不传 updateTime 时保持原时间戳；传入 updateTime 时同步更新
        const tRead = new Date(now.getTime() + 60_000);
        await repo.markAsRead({
          sourceType: ChatSourceTypeEnum.app,
          sourceId,
          chatId: 'cas-chat'
        });
        expect(
          (await model.collection.findOne({ _id: new Types.ObjectId(guard!._id) }))?.updateTime
        ).toEqual(now);

        await repo.markRoundFailed({
          sourceType: ChatSourceTypeEnum.app,
          sourceId,
          chatId: 'cas-chat',
          updateTime: tRead
        });
        await repo.markAsRead({
          sourceType: ChatSourceTypeEnum.app,
          sourceId,
          chatId: 'cas-chat',
          updateTime: new Date(tRead.getTime() + 1000)
        });
        expect(
          (await model.collection.findOne({ _id: new Types.ObjectId(guard!._id) }))?.hasBeenRead
        ).toBe(true);

        // syncFeedbackFlags 仅写入 true 标记并 $unset false 标记，保护部分索引稀疏度
        await repo.syncFeedbackFlags({
          sourceType: ChatSourceTypeEnum.app,
          sourceId,
          chatId: 'cas-chat',
          flags: {
            hasGoodFeedback: true,
            hasBadFeedback: false,
            hasUnreadGoodFeedback: true,
            hasUnreadBadFeedback: false
          }
        });
        const flagged = await model.collection.findOne({ _id: new Types.ObjectId(guard!._id) });
        expect(flagged?.hasGoodFeedback).toBe(true);
        expect(flagged).not.toHaveProperty('hasBadFeedback');
        expect(flagged?.hasUnreadGoodFeedback).toBe(true);
        expect(flagged).not.toHaveProperty('hasUnreadBadFeedback');

        await repo.syncFeedbackFlags({
          sourceType: ChatSourceTypeEnum.app,
          sourceId,
          chatId: 'cas-chat',
          flags: {
            hasGoodFeedback: false,
            hasBadFeedback: false,
            hasUnreadGoodFeedback: false,
            hasUnreadBadFeedback: false
          }
        });
        const clearedFlags = await model.collection.findOne({
          _id: new Types.ObjectId(guard!._id)
        });
        expect(clearedFlags).not.toHaveProperty('hasGoodFeedback');
        expect(clearedFlags).not.toHaveProperty('hasUnreadGoodFeedback');
      });

      it('handles chunked soft-deletes and hard-deletes over CHAT_CHUNK_SIZE + 1, history paging, and workflowBuilder CAS', async () => {
        const now = await getCurrentMongoServerTime(chatMongoCollection);
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const appId = createEntityId();

        const totalDocs = CHAT_CHUNK_SIZE + 1;
        const chatIds: string[] = [];
        for (let i = 0; i < totalDocs; i++) {
          const cid = `bulk-chat-${i}`;
          chatIds.push(cid);
          await ctx.insertRawRow({
            table: ChatCollectionName,
            row: {
              _id: new Types.ObjectId(),
              teamId: new Types.ObjectId(teamId),
              tmbId: new Types.ObjectId(tmbId),
              appId: new Types.ObjectId(appId),
              sourceType: ChatSourceTypeEnum.app,
              chatId: cid,
              source: ChatSourceEnum.online,
              title: `T-${i}`,
              top: i === totalDocs - 1,
              createTime: new Date(now.getTime() + i * 10),
              updateTime: new Date(now.getTime() + i * 10),
              deleteTime: null
            }
          });
        }

        // 无上限列举所有活跃 chatId（> 500）
        const activeIds = await repo.listActiveChatIdsByHistoryScope({
          scope: { sourceType: ChatSourceTypeEnum.app, sourceId: appId, teamId, tmbId }
        });
        expect(activeIds).toHaveLength(totalDocs);

        // 分页置顶优先
        const page1 = await repo.listHistoryPage({
          scope: { sourceType: ChatSourceTypeEnum.app, sourceId: appId, teamId, tmbId },
          offset: 0,
          limit: 5
        });
        expect(page1.total).toBe(totalDocs);
        expect(page1.list[0].chatId).toBe(`bulk-chat-${totalDocs - 1}`);

        // 分片软删 CHAT_CHUNK_SIZE + 1 条
        const softDeleted = await repo.softDeleteByHistoryScope({
          scope: { sourceType: ChatSourceTypeEnum.app, sourceId: appId, teamId, tmbId },
          chatIds
        });
        expect(softDeleted).toBe(totalDocs);

        // 分片硬删 CHAT_CHUNK_SIZE + 1 条
        const deleted = await repo.deleteBySource({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatIds
        });
        expect(deleted).toBe(totalDocs);

        // Workflow Builder CAS & 清理
        const wbChatId = 'wb-cas-chat';
        await repo.createPublishSourceChat({
          data: {
            sourceType: ChatSourceTypeEnum.workflowBuilder,
            sourceId: appId,
            chatId: wbChatId,
            teamId,
            tmbId,
            publishSource: { type: ChatSourceEnum.test },
            source: ChatSourceEnum.test,
            now
          }
        });
        const taskA = { taskId: 'task-a', state: 'running' };
        expect(
          await repo.compareAndSetWorkflowBuilderTask({
            sourceId: appId,
            teamId,
            tmbId,
            chatId: wbChatId,
            taskHashKey: 'hash_a',
            task: taskA
          })
        ).toBe(true);
        expect(
          await repo.compareAndSetWorkflowBuilderTask({
            sourceId: appId,
            teamId,
            tmbId,
            chatId: wbChatId,
            taskHashKey: 'hash_a',
            task: { taskId: 'task-a', state: 'done' },
            expectedTask: { taskId: 'task-a', state: 'stale' }
          })
        ).toBe(false);
        expect(
          await repo.compareAndSetWorkflowBuilderTask({
            sourceId: appId,
            teamId,
            tmbId,
            chatId: wbChatId,
            taskHashKey: 'hash_a',
            task: { taskId: 'task-a', state: 'done' },
            expectedTask: taskA
          })
        ).toBe(true);
        const slot = await repo.findWorkflowBuilderTaskSlot({
          sourceId: appId,
          teamId,
          tmbId,
          chatId: wbChatId,
          taskHashKey: 'hash_a'
        });
        expect(slot?.currentTask).toEqual({ taskId: 'task-a', state: 'done' });
        expect(slot?.taskByKey).toEqual({ taskId: 'task-a', state: 'done' });
        expect(
          await repo.clearWorkflowBuilderCurrentTask({
            sourceId: appId,
            teamId,
            tmbId,
            chatId: wbChatId,
            expectedTask: { taskId: 'task-a', state: 'done' }
          })
        ).toBe(true);
        const slotAfterClear = await repo.findWorkflowBuilderTaskSlot({
          sourceId: appId,
          teamId,
          tmbId,
          chatId: wbChatId,
          taskHashKey: 'hash_a'
        });
        expect(slotAfterClear?.currentTask).toBeUndefined();
        expect(slotAfterClear?.taskByKey).toEqual({ taskId: 'task-a', state: 'done' });
        const staleTeams = await repo.listTeamIdsUpdatedBefore({
          before: new Date(now.getTime() + 1000)
        });
        expect(staleTeams).toContain(teamId);
        const expired = await repo.listExpiredForCleanup({
          teamId,
          before: new Date(now.getTime() + 1000)
        });
        expect(expired.some((item) => item.chatId === wbChatId)).toBe(true);

        // chatId: '' 且缺少 tmbId/outLinkUid 的过期记录：清理需精确匹配并删除空串 chatId（空数组仍为 no-op）
        const emptyIdTeam = createEntityId();
        const emptyIdApp = createEntityId();
        const pastTime = new Date(now.getTime() - HOUR_MS);
        await ctx.insertRawRow({
          table: ChatCollectionName,
          row: {
            _id: new Types.ObjectId(),
            teamId: new Types.ObjectId(emptyIdTeam),
            appId: new Types.ObjectId(emptyIdApp),
            chatId: '',
            source: ChatSourceEnum.online,
            updateTime: pastTime
          }
        });
        expect(await repo.listExpiredForCleanup({ teamId: emptyIdTeam, before: now })).toEqual([
          {
            sourceType: ChatSourceTypeEnum.app,
            _id: expect.any(String),
            updateTime: pastTime,
            sourceId: emptyIdApp,
            chatId: ''
          }
        ]);
        expect(
          await repo.deleteBySource({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: emptyIdApp,
            chatIds: []
          })
        ).toBe(0);
        expect(
          await repo.deleteBySource({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: emptyIdApp,
            chatIds: ['']
          })
        ).toBe(1);
        expect(await repo.listExpiredForCleanup({ teamId: emptyIdTeam, before: now })).toEqual([]);

        // 可见的 chatId: '' 旧会话（含成员与 online 渠道 scope）：清空历史不得遗漏空 ID
        const emptyHistoryTeam = createEntityId();
        const emptyHistoryMember = createEntityId();
        const emptyHistoryOtherMember = createEntityId();
        const emptyHistoryApp = createEntityId();
        await ctx.insertRawRow({
          table: ChatCollectionName,
          row: {
            _id: new Types.ObjectId(),
            teamId: new Types.ObjectId(emptyHistoryTeam),
            tmbId: new Types.ObjectId(emptyHistoryMember),
            appId: new Types.ObjectId(emptyHistoryApp),
            chatId: '',
            source: ChatSourceEnum.online,
            title: 'Legacy empty chatId',
            createTime: now,
            updateTime: now,
            deleteTime: null
          }
        });
        const emptyHistoryScope = {
          sourceType: ChatSourceTypeEnum.app,
          sourceId: emptyHistoryApp,
          teamId: emptyHistoryTeam,
          tmbId: emptyHistoryMember,
          sources: [ChatSourceEnum.online]
        };
        const emptyPageBefore = await repo.listHistoryPage({ scope: emptyHistoryScope });
        expect(emptyPageBefore.total).toBe(1);
        expect(emptyPageBefore.list[0].chatId).toBe('');
        expect(await repo.listActiveChatIdsByHistoryScope({ scope: emptyHistoryScope })).toEqual([
          ''
        ]);
        expect(await repo.softDeleteByHistoryScope({ scope: emptyHistoryScope, chatIds: [] })).toBe(
          0
        );
        expect(
          await repo.softDeleteByHistoryScope({
            scope: { ...emptyHistoryScope, tmbId: emptyHistoryOtherMember },
            chatIds: ['']
          })
        ).toBe(0);
        expect(
          await repo.softDeleteByHistoryScope({
            scope: { ...emptyHistoryScope, sources: [ChatSourceEnum.api] },
            chatIds: ['']
          })
        ).toBe(0);
        expect(
          await repo.softDeleteByHistoryScope({ scope: emptyHistoryScope, chatIds: [''] })
        ).toBe(1);
        expect(await repo.listHistoryPage({ scope: emptyHistoryScope })).toEqual({
          list: [],
          total: 0
        });
        expect(await repo.listActiveChatIdsByHistoryScope({ scope: emptyHistoryScope })).toEqual(
          []
        );
      });

      it('streams app logs with readReplica local readConcern and verifies index explain plans with zero COLLSCAN', async () => {
        const now = await getCurrentMongoServerTime(chatMongoCollection);
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const appId = createEntityId();

        for (let i = 0; i < 6; i++) {
          const recordTime = new Date(now.getTime() - i * HOUR_MS);
          await repo.createPublishSourceChat({
            data: {
              sourceType: ChatSourceTypeEnum.app,
              sourceId: appId,
              chatId: `log-chat-${i}`,
              teamId,
              tmbId,
              publishSource: { type: ChatSourceEnum.online },
              source: ChatSourceEnum.online,
              now: recordTime
            }
          });
          await repo.finalizeRound({
            data: {
              sourceType: ChatSourceTypeEnum.app,
              sourceId: appId,
              chatId: `log-chat-${i}`,
              teamId,
              tmbId,
              variables: { k: `v-${i}` },
              metadata: { originIp: '10.0.0.1' },
              updateTime: recordTime,
              llmInputTokensDelta: 10,
              llmOutputTokensDelta: 20,
              errorCountDelta: i % 2 === 0 ? 1 : 0
            }
          });
        }

        const filter = {
          appId,
          dateStart: new Date(now.getTime() - 24 * HOUR_MS),
          dateEnd: new Date(now.getTime() + HOUR_MS)
        };

        const model = getDbRuntime().bindMongoModel<ChatMongoDoc, Model<ChatMongoDoc>>(
          chatMongoCollection
        );
        const findSpy = vi.spyOn(model, 'find');
        const getFindOptions = (spy: { mock: { calls: unknown[][] } }) =>
          spy.mock.calls[0]?.[2] as { readPreference?: unknown; readConcern?: unknown } | undefined;
        try {
          const page = await repo.listAppLogsPage({
            filter,
            sort: { updateTime: -1, _id: -1 },
            limit: 3
          });
          expect(page).toHaveLength(3);
          expect(page[0].originIp).toBe('10.0.0.1');
          expect(getFindOptions(findSpy)).toMatchObject({
            readPreference: 'secondaryPreferred',
            readConcern: { level: 'local' }
          });

          const total = await repo.countAppLogs({ filter });
          expect(total).toBe(6);

          const invalidFeedbackFilter: ChatAppLogFilter = {
            ...filter,
            feedbackType: JSON.parse('"invalid_feedback"')
          };
          const invalidErrorFilter: ChatAppLogFilter = {
            ...filter,
            errorFilter: JSON.parse('"invalid_error"')
          };
          await expect(
            repo.listAppLogsPage({
              filter: invalidFeedbackFilter,
              sort: { updateTime: -1, _id: -1 },
              limit: 3
            })
          ).rejects.toThrow();
          await expect(
            repo.listAppLogsPage({
              filter: invalidErrorFilter,
              sort: { updateTime: -1, _id: -1 },
              limit: 3
            })
          ).rejects.toThrow();

          const stream = repo.openAppLogExportStream({
            filter,
            needVersionName: true,
            needVariables: true,
            batchSize: 2
          });
          const exported: string[] = [];
          try {
            for await (const row of stream) {
              exported.push(row.chatId);
            }
          } finally {
            await stream.close();
          }
          expect(exported).toHaveLength(6);
        } finally {
          findSpy.mockRestore();
        }

        const logPlan = await captureAndExplainMongoQuery({
          model,
          method: 'find',
          run: () => repo.listAppLogsPage({ filter, sort: { updateTime: -1, _id: -1 }, limit: 3 })
        });
        expect(logPlan.explain.hasCollscan).toBe(false);
        expect(logPlan.explain.hasSort).toBe(false);
        expect(logPlan.explain.usesIndex('appId_1_updateTime_-1__id_-1')).toBe(true);

        const historyPlan = await captureAndExplainMongoQuery({
          model,
          method: 'find',
          run: () =>
            repo.listHistoryPage({
              scope: { sourceType: ChatSourceTypeEnum.app, sourceId: appId, teamId, tmbId },
              limit: 5
            })
        });
        expect(historyPlan.explain.hasCollscan).toBe(false);
        expect(historyPlan.explain.hasSort).toBe(false);
        expect(
          historyPlan.explain.usesIndex('tmbId_1_appId_1_deleteTime_1_top_-1_updateTime_-1')
        ).toBe(true);

        const pointLookupPlan = await captureAndExplainMongoQuery({
          model,
          method: 'findOne',
          run: () =>
            repo.findInitDetailBySourceChatId({
              sourceType: ChatSourceTypeEnum.workflowBuilder,
              sourceId: appId,
              chatId: 'missing'
            })
        });
        expect(pointLookupPlan.explain.hasCollscan).toBe(false);
        expect(pointLookupPlan.explain.usesIndex('sourceType_1_appId_1_chatId_1')).toBe(true);

        const genStatePlan = await captureAndExplainMongoQuery({
          model,
          method: 'findOne',
          run: () =>
            repo.findGenerationStateBySourceChatId({
              sourceType: ChatSourceTypeEnum.workflowBuilder,
              sourceId: appId,
              chatId: 'missing'
            })
        });
        expect(genStatePlan.explain.hasCollscan).toBe(false);
        expect(genStatePlan.explain.hasSort).toBe(false);
        expect(genStatePlan.explain.usesIndex('sourceType_1_appId_1_chatId_1')).toBe(true);

        const expiredPlan = await captureAndExplainMongoQuery({
          model,
          method: 'find',
          run: () => repo.listExpiredForCleanup({ teamId, before: now })
        });
        expect(expiredPlan.explain.hasCollscan).toBe(false);
        expect(expiredPlan.explain.hasSort).toBe(false);
        expect(expiredPlan.explain.usesIndex('fg_chats_retention_cursor')).toBe(true);
      });

      it('enforces multi-epoch generation CAS on claimGenerationEpoch, finalizeRound, updateInteractiveRound, and markRoundFailed', async () => {
        const now = await getCurrentMongoServerTime(chatMongoCollection);
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const sourceId = createEntityId();
        const chatId = 'epoch-cas-chat';

        await repo.createPublishSourceChat({
          data: {
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId,
            teamId,
            tmbId,
            publishSource: { type: ChatSourceEnum.online },
            source: ChatSourceEnum.online,
            genRunId: 'run-1',
            now
          }
        });

        const model = getDbRuntime().bindMongoModel<ChatMongoDoc, Model<ChatMongoDoc>>(
          chatMongoCollection
        );

        // 1. preChatRound 预锚定 run-1（genEpoch=0, genFinalized=false）后原子认领 epoch 1；重复认领同代次必须拒绝
        await expect(
          repo.claimGenerationEpoch({
            data: {
              sourceType: ChatSourceTypeEnum.app,
              sourceId,
              chatId,
              genRunId: 'run-1',
              genEpoch: 1
            }
          })
        ).resolves.toBe(true);
        await expect(
          repo.claimGenerationEpoch({
            data: {
              sourceType: ChatSourceTypeEnum.app,
              sourceId,
              chatId,
              genRunId: 'run-1',
              genEpoch: 1
            }
          })
        ).resolves.toBe(false);

        // 2. 同 run-1 单调推进至 epoch 2；旧 epoch 1 无法倒退认领也无法提交终态/失败
        await expect(
          repo.claimGenerationEpoch({
            data: {
              sourceType: ChatSourceTypeEnum.app,
              sourceId,
              chatId,
              genRunId: 'run-1',
              genEpoch: 2
            }
          })
        ).resolves.toBe(true);
        await expect(
          repo.claimGenerationEpoch({
            data: {
              sourceType: ChatSourceTypeEnum.app,
              sourceId,
              chatId,
              genRunId: 'run-1',
              genEpoch: 1
            }
          })
        ).resolves.toBe(false);

        await expect(
          repo.finalizeRound({
            data: {
              sourceType: ChatSourceTypeEnum.app,
              sourceId,
              chatId,
              teamId,
              tmbId,
              variables: { stale: true },
              metadata: { originIp: '1.1.1.1' },
              updateTime: now,
              llmInputTokensDelta: 100,
              llmOutputTokensDelta: 50,
              errorCountDelta: 0,
              generationGuard: { genRunId: 'run-1', genEpoch: 1 }
            }
          })
        ).resolves.toBe(false);
        await expect(
          repo.updateInteractiveRound({
            data: {
              sourceType: ChatSourceTypeEnum.app,
              sourceId,
              chatId,
              variables: { staleInteractive: true },
              updateTime: now,
              llmInputTokensDelta: 10,
              llmOutputTokensDelta: 10,
              errorCountDelta: 0,
              generationGuard: { genRunId: 'run-1', genEpoch: 1 }
            }
          })
        ).resolves.toBe(false);
        await expect(
          repo.markRoundFailed({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId,
            updateTime: now,
            generationGuard: { genRunId: 'run-1', genEpoch: 1 },
            metadataPatch: { terminationStatus: 'interrupted' }
          })
        ).resolves.toBe(false);

        const afterStale = await model.collection.findOne({ chatId });
        expect(afterStale?.genRunId).toBe('run-1');
        expect(afterStale?.genEpoch).toBe(2);
        expect(afterStale?.variables).toBeUndefined();

        // 3. 活跃 epoch 2 命中 CAS 并清空 genRunId/genEpoch；重复提交返回 false
        await expect(
          repo.finalizeRound({
            data: {
              sourceType: ChatSourceTypeEnum.app,
              sourceId,
              chatId,
              teamId,
              tmbId,
              variables: { winner: 'epoch-2' },
              metadata: { originIp: '2.2.2.2' },
              updateTime: now,
              llmInputTokensDelta: 20,
              llmOutputTokensDelta: 30,
              errorCountDelta: 0,
              generationGuard: { genRunId: 'run-1', genEpoch: 2 }
            }
          })
        ).resolves.toBe(true);
        await expect(
          repo.finalizeRound({
            data: {
              sourceType: ChatSourceTypeEnum.app,
              sourceId,
              chatId,
              teamId,
              tmbId,
              variables: { duplicate: true },
              metadata: { originIp: '3.3.3.3' },
              updateTime: now,
              llmInputTokensDelta: 99,
              llmOutputTokensDelta: 99,
              errorCountDelta: 0,
              generationGuard: { genRunId: 'run-1', genEpoch: 2 }
            }
          })
        ).resolves.toBe(false);

        const afterCommit = await model.collection.findOne({ chatId });
        // 终态保留 { genRunId, genEpoch } 高水位并置 genFinalized=true，严禁 $unset 导致同轮僵尸 epoch 1 复活
        expect(afterCommit?.genRunId).toBe('run-1');
        expect(afterCommit?.genEpoch).toBe(2);
        expect(afterCommit?.genFinalized).toBe(true);
        expect(afterCommit?.variables).toEqual({ winner: 'epoch-2' });
        expect(afterCommit?.summary).toEqual({ llmInputTokens: 20, llmOutputTokens: 30 });

        await expect(
          repo.claimGenerationEpoch({
            data: {
              sourceType: ChatSourceTypeEnum.app,
              sourceId,
              chatId,
              genRunId: 'run-1',
              genEpoch: 1
            }
          })
        ).resolves.toBe(false);

        // 4. 跨轮隔离：仅由 preChatRound（compareAndSetPublishSource 写入新 genRunId）合法交接下一轮；
        //    迟到的旧轮次无法通过无序 $ne 劫持正在运行的 run-next
        const guardSnap = await repo.findPublishSourceGuardBySourceChatId({
          sourceType: ChatSourceTypeEnum.app,
          sourceId,
          chatId
        });
        expect(guardSnap?._id).toBeTruthy();
        await expect(
          repo.compareAndSetPublishSource({
            data: {
              id: guardSnap!._id,
              teamId,
              guardMode: 'none',
              sourceType: ChatSourceTypeEnum.app,
              sourceId,
              chatId,
              tmbId,
              publishSource: { type: ChatSourceEnum.online },
              source: ChatSourceEnum.online,
              genRunId: 'run-next',
              now
            }
          })
        ).resolves.toBe(true);
        await expect(
          repo.claimGenerationEpoch({
            data: {
              sourceType: ChatSourceTypeEnum.app,
              sourceId,
              chatId,
              genRunId: 'run-stale-old',
              genEpoch: 1
            }
          })
        ).resolves.toBe(false);
        await expect(
          repo.claimGenerationEpoch({
            data: {
              sourceType: ChatSourceTypeEnum.app,
              sourceId,
              chatId,
              genRunId: 'run-next',
              genEpoch: 1
            }
          })
        ).resolves.toBe(true);

        // 5. markRoundFailed 支持 metadataPatch 并保留高水位置 genFinalized=true；fenceRunId 可阻断后续复活
        await expect(
          repo.markRoundFailed({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId,
            updateTime: now,
            generationGuard: { genRunId: 'run-next', genEpoch: 1 },
            metadataPatch: {
              terminationStatus: 'interrupted',
              terminationReason: 'stall'
            }
          })
        ).resolves.toBe(true);
        const afterFail = await model.collection.findOne({ chatId });
        expect(afterFail?.genRunId).toBe('run-next');
        expect(afterFail?.genEpoch).toBe(1);
        expect(afterFail?.genFinalized).toBe(true);
        expect(afterFail?.metadata).toMatchObject({
          originIp: '2.2.2.2',
          terminationStatus: 'interrupted',
          terminationReason: 'stall'
        });

        // 6. 滚动混跑兼容：即使前一轮由旧版 Worker（未置 genFinalized=true）结束，
        //    持活跃 Redis 租约的 Old API -> New Worker（allowUnarmedEpoch1=true）仍可合法接管新轮次，
        //    同时对同 runId 复活仍保持严格拒绝；无 guard 收口亦无条件置 genFinalized=true
        await model.collection.updateOne(
          { chatId },
          { $set: { genRunId: 'run-old-worker', genEpoch: 0, genFinalized: false } }
        );
        await expect(
          repo.claimGenerationEpoch({
            data: {
              sourceType: ChatSourceTypeEnum.app,
              sourceId,
              chatId,
              genRunId: 'run-old-api-next',
              genEpoch: 1,
              allowUnarmedEpoch1: true
            }
          })
        ).resolves.toBe(true);
        await expect(
          repo.claimGenerationEpoch({
            data: {
              sourceType: ChatSourceTypeEnum.app,
              sourceId,
              chatId,
              genRunId: 'run-old-api-next',
              genEpoch: 1,
              allowUnarmedEpoch1: true
            }
          })
        ).resolves.toBe(false);
        await expect(
          repo.markRoundFailed({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId,
            updateTime: now
          })
        ).resolves.toBe(true);
        await expect(
          repo.findGenerationStateBySourceChatId({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId
          })
        ).resolves.toEqual({ genRunId: 'run-old-api-next', genEpoch: 1, genFinalized: true });
        const readGenState = (override?: Partial<{ sourceId: string; chatId: string }>) =>
          repo.findGenerationStateBySourceChatId({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: override?.sourceId ?? sourceId,
            chatId: override?.chatId ?? chatId
          });
        await expect(readGenState({ sourceId: 'invalid-id' })).resolves.toBeNull();
        await expect(readGenState({ chatId: '' })).resolves.toBeNull();
        // 历史缺失/null 代次字段归一为 {}；软删记录仍可被恢复探测读取以防误判归属
        await model.collection.updateOne(
          { chatId },
          { $set: { genRunId: null, genEpoch: null, genFinalized: null } }
        );
        await expect(readGenState()).resolves.toEqual({});
        await model.collection.updateOne(
          { chatId },
          {
            $set: { genRunId: 'run-soft-deleted', genEpoch: 2, genFinalized: true, deleteTime: now }
          }
        );
        await expect(readGenState()).resolves.toEqual({
          genRunId: 'run-soft-deleted',
          genEpoch: 2,
          genFinalized: true
        });
        await model.collection.updateOne({ chatId }, { $unset: { deleteTime: 1 } });
        await model.collection.updateOne(
          { chatId },
          { $set: { genRunId: 'run-unclaimed-qtimeout', genEpoch: 0, genFinalized: false } }
        );
        await expect(
          repo.markRoundFailed({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId,
            updateTime: now,
            generationGuard: { genRunId: 'run-unclaimed-qtimeout', genEpoch: 0 }
          })
        ).resolves.toBe(true);
      });
    });
  }
});

describe('ChatRepository Phase 1A hybrid OceanBase fallback verification', () => {
  it('routes Mongo-only transactions cleanly and rejects OceanBase DbSession', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const sourceId = createEntityId();

    await runPhase1AHybridVerification({
      collections: [chatMongoCollection],
      verify: async ({ getOceanBaseTxCalls, assertRejectsOceanBaseTx }) => {
        const repo = injectRepo(ChatRepoToken);
        const now = await getCurrentMongoServerTime(chatMongoCollection);

        await runInTransaction(
          async (tx) => {
            await repo.createPublishSourceChat({
              data: {
                sourceType: ChatSourceTypeEnum.app,
                sourceId,
                chatId: 'hybrid-chat',
                teamId,
                tmbId,
                publishSource: { type: ChatSourceEnum.online },
                source: ChatSourceEnum.online,
                now
              },
              tx
            });
            const found = await repo.findInitDetailBySourceChatId({
              sourceType: ChatSourceTypeEnum.app,
              sourceId,
              chatId: 'hybrid-chat',
              tx
            });
            expect(found?.chatId).toBe('hybrid-chat');
          },
          { repos: [ChatRepoToken] }
        );
        expect(getOceanBaseTxCalls()).toBe(0);

        await assertRejectsOceanBaseTx((tx) =>
          repo.confirmExpiredForCleanup({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            teamId,
            before: now,
            candidates: [],
            tx
          })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.findInitDetailBySourceChatId({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: 'hybrid-chat',
            tx: obTx
          })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.findGenerationStateBySourceChatId({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: 'hybrid-chat',
            tx: obTx
          })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.markAsRead({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: 'hybrid-chat',
            tx: obTx
          })
        );
      }
    });
  });
});
