import {
  Mongoose,
  Schema,
  Types,
  type FilterQuery,
  type Model,
  type ProjectionType
} from 'mongoose';
import { sql, type CompiledQuery, type Kysely } from 'kysely';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { APP_SANDBOX_ENABLED_CHAT_METADATA_KEY } from '@fastgpt/global/core/ai/sandbox/constants';
import {
  ChatRoleEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import type { MongoCollectionIndexDef } from '@fastgpt/dal/db/mongo/collection';
import { sqlOceanBaseJson } from '@fastgpt/dal/db/oceanbase/base';
import { closeDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMongoTestHarness,
  createOceanBaseExplainCapture,
  getCurrentMongoServerTime,
  inspectMongoExplainResult,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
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
import {
  CHAT_OCEANBASE_DDL,
  ChatTableName,
  type ChatDatabase
} from '../../../../db/repos/chat/oceanbase/table';
import { chatItemMongoCollection } from '../../../../db/repos/chatItem/mongo/schema';
import {
  CHAT_ITEM_OCEANBASE_DDL,
  ChatItemTableName
} from '../../../../db/repos/chatItem/oceanbase/table';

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
        .filter(
          (index) =>
            index.options?.name !== 'fg_chats_retention_cursor' &&
            index.options?.name !== 'fg_chats_pending_cleanup'
        )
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
      expect(report.created).toHaveLength(2);
      expect(liveIndexes).toHaveLength(19);
      expect(liveIndexes.find((index) => index.name === 'fg_chats_history_page')).toBeUndefined();
      expect(liveIndexes.find((index) => index.name === 'fg_chats_pending_cleanup')).toMatchObject({
        key: { cleanupId: 1 },
        partialFilterExpression: { cleanupId: { $exists: true } }
      });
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

describe('ChatRepository live contract', () => {
  const backends = createContractBackends({
    mongoCollections: [chatMongoCollection],
    oceanBaseTables: [ChatTableName],
    oceanBaseDdls: [CHAT_OCEANBASE_DDL]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(ChatRepoToken);

      const getObDb = () =>
        getDbRuntime().getOceanBaseExecutorResolver()({
          datasource: 'main',
          useReadReplica: false
        }) as Kysely<ChatDatabase>;

      const getServerNow = async (): Promise<Date> => {
        if (backend.dialect === 'mongo') {
          return getCurrentMongoServerTime(chatMongoCollection);
        }
        const res = await sql<{ now: Date }>`SELECT UTC_TIMESTAMP(3) AS now`.execute(getObDb());
        const raw = res.rows[0]?.now;
        return raw instanceof Date ? raw : new Date(String(raw));
      };

      const insertChatRow = async (input: {
        id?: string;
        teamId: string;
        tmbId?: string;
        appId: string;
        sourceType?: ChatSourceTypeEnum;
        chatId: string;
        source?: ChatSourceEnum;
        title?: string;
        customTitle?: string;
        welcomeText?: string;
        publishSourceType?: string | null;
        publishSourceId?: string | null;
        top?: boolean;
        createTime?: Date;
        updateTime?: Date;
        deleteTime?: Date | null;
      }) => {
        const id = input.id ?? createEntityId();
        if (backend.dialect === 'mongo') {
          await ctx.insertRawRow({
            table: ChatCollectionName,
            row: {
              _id: new Types.ObjectId(id),
              teamId: new Types.ObjectId(input.teamId),
              ...(input.tmbId ? { tmbId: new Types.ObjectId(input.tmbId) } : {}),
              appId: new Types.ObjectId(input.appId),
              ...(input.sourceType ? { sourceType: input.sourceType } : {}),
              chatId: input.chatId,
              source: input.source ?? ChatSourceEnum.online,
              ...(input.title !== undefined ? { title: input.title } : {}),
              ...(input.customTitle !== undefined ? { customTitle: input.customTitle } : {}),
              ...(input.welcomeText !== undefined ? { welcomeText: input.welcomeText } : {}),
              ...(input.top !== undefined ? { top: input.top } : {}),
              ...(input.createTime ? { createTime: input.createTime } : {}),
              ...(input.updateTime ? { updateTime: input.updateTime } : {}),
              ...(input.deleteTime !== undefined ? { deleteTime: input.deleteTime } : {})
            }
          });
        } else {
          await ctx.insertRawRow({
            table: ChatTableName,
            row: {
              _id: id,
              team_id: input.teamId,
              tmb_id: input.tmbId ?? createEntityId(),
              app_id: input.appId,
              source_type: input.sourceType ?? ChatSourceTypeEnum.app,
              chat_id: Buffer.from(input.chatId, 'utf8'),
              source: input.source ?? ChatSourceEnum.online,
              title: input.title ?? '',
              custom_title: input.customTitle ?? null,
              welcome_text: input.welcomeText ?? null,
              publish_source_type:
                input.publishSourceType !== null && input.publishSourceType !== undefined
                  ? Buffer.from(input.publishSourceType, 'utf8')
                  : null,
              publish_source_id: input.publishSourceId ?? null,
              top: input.top ? 1 : 0,
              create_time: input.createTime ?? null,
              update_time: input.updateTime ?? null,
              delete_time: input.deleteTime ?? null
            }
          });
        }
        return id;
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
        const now = new Date('2026-12-01T00:00:00.000Z');
        const invalid = {
          sourceType: ChatSourceTypeEnum.app,
          sourceId: 'bad',
          cleanupId: createEntityId()
        };
        try {
          await expect(
            repo.confirmExpiredForCleanup({
              sourceType: ChatSourceTypeEnum.app,
              sourceId: createEntityId(),
              teamId: createEntityId(),
              before: now,
              candidates: [],
              tx: foreignManaged.session
            })
          ).rejects.toThrow(DbConfigurationError);
          await expect(
            repo.findInitDetailBySourceChatId({
              sourceType: ChatSourceTypeEnum.app,
              sourceId: createEntityId(),
              chatId: 'hybrid-chat',
              tx: foreignManaged.session
            })
          ).rejects.toThrow(DbConfigurationError);
          await expect(
            repo.markCleanupBatch({ ...invalid, chatIds: [], tx: foreignManaged.session })
          ).rejects.toThrow(DbConfigurationError);
          await expect(
            repo.listCleanupBatch({ ...invalid, tx: foreignManaged.session })
          ).rejects.toThrow(DbConfigurationError);
          await expect(
            repo.markAsRead({
              sourceType: ChatSourceTypeEnum.app,
              sourceId: createEntityId(),
              chatId: 'hybrid-chat',
              tx: foreignManaged.session
            })
          ).rejects.toThrow(DbConfigurationError);
          await expect(
            repo.lockForFeedbackUpdate({
              sourceType: ChatSourceTypeEnum.app,
              sourceId: 'bad',
              chatId: 'hybrid-chat',
              tx: foreignManaged.session
            })
          ).rejects.toThrow(DbConfigurationError);
          await expect(
            repo.lockForFeedbackUpdate({
              sourceType: ChatSourceTypeEnum.app,
              sourceId: createEntityId(),
              chatId: '',
              tx: foreignManaged.session
            })
          ).rejects.toThrow(DbConfigurationError);
        } finally {
          await foreignManaged.dispose('aborted');
        }
      });

      it('resumes a bounded cleanup by batch identity, including legacy app rows only', async () => {
        const sourceId = createEntityId();
        const teamId = createEntityId();
        const batch = { sourceType: ChatSourceTypeEnum.app, sourceId, cleanupId: createEntityId() };
        if (backend.dialect === 'mongo') {
          const base = { appId: new Types.ObjectId(sourceId), teamId: new Types.ObjectId(teamId) };
          for (const row of [
            { ...base, chatId: 'legacy' },
            { ...base, chatId: 'current', sourceType: batch.sourceType },
            { ...base, chatId: 'invalid', sourceType: null },
            { ...base, chatId: 'current', sourceType: ChatSourceTypeEnum.skillEdit }
          ])
            await ctx.insertRawRow({
              table: ChatCollectionName,
              row: { ...row, _id: new Types.ObjectId() }
            });
        } else {
          await insertChatRow({
            teamId,
            appId: sourceId,
            chatId: 'legacy',
            sourceType: ChatSourceTypeEnum.app
          });
          await insertChatRow({
            teamId,
            appId: sourceId,
            chatId: 'current',
            sourceType: batch.sourceType
          });
          await insertChatRow({
            teamId,
            appId: sourceId,
            chatId: 'current',
            sourceType: ChatSourceTypeEnum.skillEdit
          });
        }

        await runInTransaction(
          async (tx) => {
            const input = {
              ...batch,
              scope: { teamId },
              chatIds: ['legacy', 'current', 'invalid'],
              tx
            };
            expect(await repo.markCleanupBatch({ ...input, sourceId: 'bad' })).toBe(0);
            expect(await repo.markCleanupBatch(input)).toBe(2);
            expect(await repo.markCleanupBatch({ ...input, cleanupId: createEntityId() })).toBe(0);
            expect(
              await repo.listCleanupBatch({ ...batch, cleanupId: createEntityId(), tx })
            ).toEqual([]);
            expect(
              (await repo.listCleanupBatch({ ...batch, tx })).map((row) => row.chatId).sort()
            ).toEqual(['current', 'legacy']);
          },
          { repos: [ChatRepoToken] }
        );

        if (backend.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<ChatMongoDoc, Model<ChatMongoDoc>>(
            chatMongoCollection
          );
          const plan = await captureAndExplainMongoQuery({
            model,
            method: 'find',
            run: async () => {
              const rows = await Array.fromAsync(repo.iteratePendingCleanups(0));
              expect(rows).toEqual([batch]);
            }
          });
          expect(plan.explain.usesIndex('fg_chats_pending_cleanup')).toBe(true);
          expect(plan.explain.hasSort).toBe(false);
          const source = { sourceType: batch.sourceType, sourceId };
          await expect(repo.deleteBySource({ ...source, limit: 0 })).rejects.toThrow(RangeError);
          expect(await repo.deleteBySource({ ...source, limit: 1 })).toBe(1);
          expect(await repo.deleteBySource({ ...source, limit: 1 })).toBe(1);
          expect(await repo.deleteBySource({ ...source, limit: 1 })).toBe(0);
          expect(await model.collection.countDocuments({})).toBe(2);
        } else {
          const rows = await Array.fromAsync(repo.iteratePendingCleanups(0));
          expect(rows).toEqual([batch]);
          const source = { sourceType: batch.sourceType, sourceId };
          await expect(repo.deleteBySource({ ...source, limit: 0 })).rejects.toThrow(RangeError);
          expect(await repo.deleteBySource({ ...source, limit: 1 })).toBe(1);
          expect(await repo.deleteBySource({ ...source, limit: 1 })).toBe(1);
          expect(await repo.deleteBySource({ ...source, limit: 1 })).toBe(0);
          const left = await getObDb()
            .selectFrom('chats')
            .select((eb) => eb.fn.countAll<number>().as('cnt'))
            .executeTakeFirstOrThrow();
          expect(Number(left.cnt)).toBe(1);
        }
      });

      it('enforces source-aware isolation and unique constraint mapping to DbUniqueConflictError', async () => {
        const now = await getServerNow();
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

        if (backend.dialect === 'oceanbase') {
          // Case A1: 真实 NO_BACKSLASH_ESCAPES 会话模式下验证 chatSearch 字面量转义与 PAD SPACE 尾空格区分
          const specialChatId = 'a\\b%c_d!e';
          const decoyChatId = 'a\\bxcd!e';
          await repo.createPublishSourceChat({
            data: {
              sourceType: ChatSourceTypeEnum.app,
              sourceId,
              chatId: specialChatId,
              teamId,
              tmbId,
              publishSource: { type: ChatSourceEnum.online },
              source: ChatSourceEnum.online,
              now
            }
          });
          await repo.createPublishSourceChat({
            data: {
              sourceType: ChatSourceTypeEnum.app,
              sourceId,
              chatId: decoyChatId,
              teamId,
              tmbId,
              publishSource: { type: ChatSourceEnum.online },
              source: ChatSourceEnum.online,
              now
            }
          });
          expect(
            (
              await repo.findInitDetailBySourceChatId({
                sourceType: ChatSourceTypeEnum.app,
                sourceId,
                chatId: specialChatId
              })
            )?.chatId
          ).toBe(specialChatId);
          expect(
            await repo.findInitDetailBySourceChatId({
              sourceType: ChatSourceTypeEnum.app,
              sourceId,
              chatId: 'shared-chat-id '
            })
          ).toBeNull();
          expect(
            await repo.listAccessRecordsBySource({
              sourceType: ChatSourceTypeEnum.app,
              sourceId,
              chatIds: ['shared-chat-id ', specialChatId]
            })
          ).toEqual([{ chatId: specialChatId, teamId, tmbId }]);

          const likeFilter = {
            appId: sourceId,
            dateStart: new Date(now.getTime() - HOUR_MS),
            dateEnd: new Date(now.getTime() + HOUR_MS)
          };
          const obDbForA1 = getObDb();
          await obDbForA1.connection().execute(async (conn) => {
            const origModeRow = await sql<{
              mode: string;
            }>`SELECT @@SESSION.sql_mode AS mode`.execute(conn);
            const origMode = String(origModeRow.rows[0]?.mode ?? '');
            const managed = createManagedDbSession({
              dialect: 'oceanbase',
              datasource: 'main',
              nativeTx: conn
            });
            try {
              await sql`SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',NO_BACKSLASH_ESCAPES')`.execute(
                conn
              );
              const matched = await repo.listAppLogsPage({
                filter: { ...likeFilter, chatSearch: specialChatId },
                sort: { updateTime: -1, _id: -1 },
                limit: 10,
                tx: managed.session,
                useReadReplica: false
              });
              expect(matched.map((r) => r.chatId)).toEqual([specialChatId]);
              // VARBINARY fuzzy search must still fold ASCII case via CONVERT(... USING utf8mb4).
              const matchedCaseInsensitive = await repo.listAppLogsPage({
                filter: { ...likeFilter, chatSearch: specialChatId.toUpperCase() },
                sort: { updateTime: -1, _id: -1 },
                limit: 10,
                tx: managed.session,
                useReadReplica: false
              });
              expect(matchedCaseInsensitive.map((r) => r.chatId)).toEqual([specialChatId]);
              const exactHit = await repo.listAppLogsPage({
                filter: { ...likeFilter, searchType: 'chatId', chatSearch: specialChatId },
                sort: { updateTime: -1, _id: -1 },
                limit: 10,
                tx: managed.session,
                useReadReplica: false
              });
              expect(exactHit.map((r) => r.chatId)).toEqual([specialChatId]);
              const exactTrail = await repo.listAppLogsPage({
                filter: { ...likeFilter, searchType: 'chatId', chatSearch: `${specialChatId} ` },
                sort: { updateTime: -1, _id: -1 },
                limit: 10,
                tx: managed.session,
                useReadReplica: false
              });
              expect(exactTrail).toEqual([]);
            } finally {
              await managed.dispose('committed');
              await sql`SET SESSION sql_mode = ${origMode}`.execute(conn);
            }
          });

          // Case B1: tmbIds / outLinkUids > 500 互斥切片计数、分页归并、流式导出（含 '' 与 tmbIds 交集去重）
          const sliceAppId = createEntityId();
          const sliceTmbA = createEntityId();
          const sliceTmbB = createEntityId();
          await insertChatRow({
            teamId,
            tmbId: sliceTmbA,
            appId: sliceAppId,
            chatId: 'slice-null-uid',
            updateTime: new Date(now.getTime() + 3000)
          });
          await obDbForA1
            .insertInto(ChatTableName)
            .values({
              _id: createEntityId(),
              team_id: teamId,
              tmb_id: sliceTmbA,
              app_id: sliceAppId,
              source_type: ChatSourceTypeEnum.app,
              chat_id: Buffer.from('slice-empty-uid', 'utf8'),
              source: ChatSourceEnum.online,
              title: '',
              custom_title: null,
              welcome_text: null,
              publish_source_type: null,
              publish_source_id: null,
              out_link_uid: Buffer.alloc(0),
              top: 0,
              create_time: null,
              update_time: new Date(now.getTime() + 2000),
              delete_time: null,
              error_count: 0,
              summary_llm_input_tokens: 0,
              summary_llm_output_tokens: 0
            })
            .execute();
          await obDbForA1
            .insertInto(ChatTableName)
            .values({
              _id: createEntityId(),
              team_id: teamId,
              tmb_id: sliceTmbB,
              app_id: sliceAppId,
              source_type: ChatSourceTypeEnum.app,
              chat_id: Buffer.from('slice-hit-uid', 'utf8'),
              source: ChatSourceEnum.online,
              title: '',
              custom_title: null,
              welcome_text: null,
              publish_source_type: null,
              publish_source_id: null,
              out_link_uid: Buffer.from('uid-target', 'utf8'),
              top: 0,
              create_time: null,
              update_time: new Date(now.getTime() + 1000),
              delete_time: null,
              error_count: 0,
              summary_llm_input_tokens: 0,
              summary_llm_output_tokens: 0
            })
            .execute();
          const bigFilter = {
            appId: sliceAppId,
            dateStart: new Date(now.getTime() - HOUR_MS),
            dateEnd: new Date(now.getTime() + HOUR_MS),
            tmbIds: [sliceTmbA, ...Array.from({ length: 505 }, () => createEntityId())],
            outLinkUids: ['', 'uid-target', ...Array.from({ length: 505 }, (_, i) => `u-${i}`)]
          };
          expect(await repo.countAppLogs({ filter: bigFilter })).toBe(3);
          const bigPage = await repo.listAppLogsPage({
            filter: bigFilter,
            sort: { updateTime: -1, _id: -1 },
            skip: 0,
            limit: 10
          });
          expect(bigPage.map((r) => r.chatId)).toEqual([
            'slice-null-uid',
            'slice-empty-uid',
            'slice-hit-uid'
          ]);
          const bigStream = repo.openAppLogExportStream({
            filter: bigFilter,
            needVersionName: false,
            needVariables: false,
            batchSize: 1
          });
          const bigExported: string[] = [];
          try {
            for await (const row of bigStream) {
              bigExported.push(row.chatId);
            }
          } finally {
            await bigStream.close();
          }
          expect(bigExported).toEqual(['slice-null-uid', 'slice-empty-uid', 'slice-hit-uid']);

          // Case C3: MEDIUMTEXT 80KB 文本与非 24-hex publishSource.id 容错
          const largeText = '长'.repeat(30_000);
          await insertChatRow({
            teamId,
            tmbId,
            appId: sourceId,
            sourceType: ChatSourceTypeEnum.app,
            chatId: 'large-text-chat',
            title: largeText,
            customTitle: largeText,
            welcomeText: largeText,
            publishSourceType: ChatSourceEnum.share,
            publishSourceId: 'non-24-hex-legacy-share-id',
            updateTime: now
          });
          const largeInit = await repo.findInitDetailBySourceChatId({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: 'large-text-chat'
          });
          expect(largeInit?.title).toBe(largeText);
          expect(largeInit?.welcomeText).toBe(largeText);
          expect(
            await repo.findPublishSourceGuardBySourceChatId({
              sourceType: ChatSourceTypeEnum.app,
              sourceId,
              chatId: 'large-text-chat'
            })
          ).toMatchObject({ publishSource: { type: ChatSourceEnum.share } });
        }

        if (backend.dialect === 'mongo') {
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
        } else {
          // OceanBase 下缺 tmb/team 为 NOT NULL；验证 source: 'test' 与损坏团队字段拒绝读取
          const legacySourceAppId = createEntityId();
          await insertChatRow({
            teamId,
            tmbId,
            appId: legacySourceAppId,
            chatId: 'legacy-test-source-chat',
            source: ChatSourceEnum.test,
            updateTime: now
          });
          expect(
            (
              await repo.findInitDetailBySourceChatId({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: legacySourceAppId,
                chatId: 'legacy-test-source-chat'
              })
            )?.source
          ).toBe(ChatSourceEnum.test);
        }
      });

      it('executes publishSource CAS, round lifecycle writes, feedback partial-index flags, and markAsRead updateTime semantics', async () => {
        const now = await getServerNow();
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

        const tRead = new Date(now.getTime() + 60_000);
        if (backend.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<ChatMongoDoc, Model<ChatMongoDoc>>(
            chatMongoCollection
          );
          const rawAfterCas = await model.collection.findOne({
            _id: new Types.ObjectId(guard!._id)
          });
          expect(rawAfterCas?.sourceName).toBeUndefined();
          expect(rawAfterCas?.outLinkUid).toBeUndefined();

          // markAsRead 不传 updateTime 时保持原时间戳；传入 updateTime 时同步更新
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
        } else {
          const obDb = getObDb();
          const loadRow = () =>
            obDb
              .selectFrom('chats')
              .select([
                'source_name',
                'out_link_uid',
                'update_time',
                'has_been_read',
                'has_good_feedback',
                'has_bad_feedback',
                'has_unread_good_feedback',
                'has_unread_bad_feedback'
              ])
              .where('_id', '=', guard!._id)
              .executeTakeFirstOrThrow();

          const rawAfterCas = await loadRow();
          expect(rawAfterCas.source_name).toBeNull();
          expect(rawAfterCas.out_link_uid).toBeNull();

          await repo.markAsRead({
            sourceType: ChatSourceTypeEnum.app,
            sourceId,
            chatId: 'cas-chat'
          });
          expect((await loadRow()).update_time).toEqual(now);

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
          expect((await loadRow()).has_been_read).toBe(1);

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
          const flagged = await loadRow();
          expect(flagged.has_good_feedback).toBe(1);
          expect(flagged.has_bad_feedback).toBeNull();
          expect(flagged.has_unread_good_feedback).toBe(1);
          expect(flagged.has_unread_bad_feedback).toBeNull();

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
          const clearedFlags = await loadRow();
          expect(clearedFlags.has_good_feedback).toBeNull();
          expect(clearedFlags.has_unread_good_feedback).toBeNull();
        }
      });

      it('handles chunked soft-deletes and hard-deletes over CHAT_CHUNK_SIZE + 1, history paging, and workflowBuilder CAS', async () => {
        const now = await getServerNow();
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const appId = createEntityId();

        const totalDocs = CHAT_CHUNK_SIZE + 1;
        const chatIds = Array.from({ length: totalDocs }, (_, i) => `bulk-chat-${i}`);
        if (backend.dialect === 'oceanbase') {
          const bulkRows = chatIds.map((cid, i) => ({
            _id: createEntityId(),
            team_id: teamId,
            tmb_id: tmbId,
            app_id: appId,
            source_type: ChatSourceTypeEnum.app,
            chat_id: Buffer.from(cid, 'utf8'),
            source: ChatSourceEnum.online,
            title: `T-${i}`,
            custom_title: null,
            welcome_text: null,
            publish_source_type: null,
            publish_source_id: null,
            top: i === totalDocs - 1 ? 1 : 0,
            create_time: new Date(now.getTime() + i * 10),
            update_time: new Date(now.getTime() + i * 10),
            delete_time: null,
            error_count: 0,
            summary_llm_input_tokens: 0,
            summary_llm_output_tokens: 0
          }));
          const obDb = getObDb();
          for (let i = 0; i < bulkRows.length; i += 100) {
            await obDb
              .insertInto(ChatTableName)
              .values(bulkRows.slice(i, i + 100))
              .execute();
          }
        } else {
          for (let i = 0; i < totalDocs; i++) {
            await insertChatRow({
              teamId,
              tmbId,
              appId,
              sourceType: ChatSourceTypeEnum.app,
              chatId: chatIds[i]!,
              source: ChatSourceEnum.online,
              title: `T-${i}`,
              top: i === totalDocs - 1,
              createTime: new Date(now.getTime() + i * 10),
              updateTime: new Date(now.getTime() + i * 10),
              deleteTime: null
            });
          }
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
        await insertChatRow({
          teamId: emptyIdTeam,
          appId: emptyIdApp,
          chatId: '',
          source: ChatSourceEnum.online,
          updateTime: pastTime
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
        await insertChatRow({
          teamId: emptyHistoryTeam,
          tmbId: emptyHistoryMember,
          appId: emptyHistoryApp,
          chatId: '',
          source: ChatSourceEnum.online,
          title: 'Legacy empty chatId',
          createTime: now,
          updateTime: now,
          deleteTime: null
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
        const now = await getServerNow();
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

        const runCommonChecks = async (verifyReadOptions?: () => void) => {
          const page = await repo.listAppLogsPage({
            filter,
            sort: { updateTime: -1, _id: -1 },
            limit: 3
          });
          expect(page).toHaveLength(3);
          expect(page[0].originIp).toBe('10.0.0.1');
          verifyReadOptions?.();

          const total = await repo.countAppLogs({ filter });
          expect(total).toBe(6);

          const expectInvalidAppLogFilter = async (
            filterOverride: Partial<ChatAppLogFilter>,
            expectedPath: 'feedbackType' | 'errorFilter'
          ) => {
            const error = await repo
              .listAppLogsPage({
                filter: { ...filter, ...filterOverride },
                sort: { updateTime: -1, _id: -1 },
                limit: 3
              })
              .catch((err: unknown) => err);
            expect(error).toBeInstanceOf(ZodError);
            expect((error as ZodError).issues).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  code: 'invalid_value',
                  path: [expectedPath]
                })
              ])
            );
          };
          await expectInvalidAppLogFilter(
            { feedbackType: JSON.parse('"invalid_feedback"') },
            'feedbackType'
          );
          await expectInvalidAppLogFilter(
            { errorFilter: JSON.parse('"invalid_error"') },
            'errorFilter'
          );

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
        };

        if (backend.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<ChatMongoDoc, Model<ChatMongoDoc>>(
            chatMongoCollection
          );
          const findSpy = vi.spyOn(model, 'find');
          const getFindOptions = (spy: { mock: { calls: unknown[][] } }) =>
            spy.mock.calls[0]?.[2] as
              | { readPreference?: unknown; readConcern?: unknown }
              | undefined;
          try {
            await runCommonChecks(() => {
              expect(getFindOptions(findSpy)).toMatchObject({
                readPreference: 'secondaryPreferred',
                readConcern: { level: 'local' }
              });
            });
          } finally {
            findSpy.mockRestore();
          }

          await repo.syncFeedbackFlags({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'log-chat-0',
            flags: {
              hasGoodFeedback: true,
              hasBadFeedback: true,
              hasUnreadGoodFeedback: true,
              hasUnreadBadFeedback: true
            }
          });
          const logPlan = await captureAndExplainMongoQuery({
            model,
            method: 'find',
            run: () => repo.listAppLogsPage({ filter, sort: { updateTime: -1 }, limit: 3 })
          });
          expect(logPlan.explain.hasCollscan).toBe(false);
          expect(logPlan.explain.hasSort).toBe(false);
          expect(logPlan.explain.usesIndex('appId_1_updateTime_-1__id_-1')).toBe(true);

          const filteredMongoCases: Array<{
            label: string;
            extra: Partial<ChatAppLogFilter>;
            indexName: string;
          }> = [
            {
              label: 'tmbIds',
              extra: { tmbIds: [tmbId] },
              indexName: 'appId_1_tmbId_1_updateTime_-1'
            },
            {
              label: 'good',
              extra: { feedbackType: 'good' },
              indexName: 'appId_1_hasGoodFeedback_1_updateTime_-1'
            },
            {
              label: 'bad',
              extra: { feedbackType: 'bad' },
              indexName: 'appId_1_hasBadFeedback_1_updateTime_-1'
            },
            {
              label: 'unreadGood',
              extra: { feedbackType: 'good', unreadOnly: true },
              indexName: 'appId_1_hasUnreadGoodFeedback_1_updateTime_-1'
            },
            {
              label: 'unreadBad',
              extra: { feedbackType: 'bad', unreadOnly: true },
              indexName: 'appId_1_hasUnreadBadFeedback_1_updateTime_-1'
            },
            {
              label: 'hasError',
              extra: { errorFilter: 'has_error' },
              indexName: 'appId_1_updateTime_-1__id_-1'
            }
          ];
          for (const testCase of filteredMongoCases) {
            const filteredPlan = await captureAndExplainMongoQuery({
              model,
              method: 'find',
              run: () =>
                repo.listAppLogsPage({
                  filter: { ...filter, ...testCase.extra },
                  sort: { updateTime: -1 },
                  limit: 3
                })
            });
            expect(filteredPlan.explain.hasCollscan, testCase.label).toBe(false);
            expect(filteredPlan.explain.hasSort, testCase.label).toBe(false);
            expect(filteredPlan.explain.usesIndex(testCase.indexName), testCase.label).toBe(true);
          }

          const cursorTmbFilter: ChatAppLogFilter = {
            ...filter,
            tmbIds: [tmbId],
            cursor: {
              id: createEntityId(),
              timestamp: now.getTime()
            }
          };
          const cursorListPlan = await captureAndExplainMongoQuery({
            model,
            method: 'find',
            run: () =>
              repo.listAppLogsPage({
                filter: cursorTmbFilter,
                sort: { updateTime: -1 },
                limit: 3
              })
          });
          expect(cursorListPlan.explain.hasCollscan).toBe(false);
          expect(cursorListPlan.explain.hasSort).toBe(false);
          expect(cursorListPlan.explain.usesIndex('appId_1_tmbId_1_updateTime_-1')).toBe(true);

          const exportFilteredPlan = await captureAndExplainMongoQuery({
            model,
            method: 'find',
            run: async () => {
              const stream = repo.openAppLogExportStream({
                filter: { ...filter, feedbackType: 'good' },
                needVersionName: false,
                needVariables: false,
                batchSize: 2
              });
              await Array.fromAsync(stream);
            }
          });
          expect(exportFilteredPlan.explain.hasCollscan).toBe(false);
          expect(exportFilteredPlan.explain.hasSort).toBe(false);
          expect(
            exportFilteredPlan.explain.usesIndex('appId_1_hasGoodFeedback_1_updateTime_-1')
          ).toBe(true);

          const exportCursorPlan = await captureAndExplainMongoQuery({
            model,
            method: 'find',
            run: async () => {
              const stream = repo.openAppLogExportStream({
                filter: cursorTmbFilter,
                needVersionName: false,
                needVariables: false,
                batchSize: 2
              });
              await Array.fromAsync(stream);
            }
          });
          expect(exportCursorPlan.explain.hasCollscan).toBe(false);
          expect(exportCursorPlan.explain.hasSort).toBe(false);
          expect(exportCursorPlan.explain.usesIndex('appId_1_tmbId_1_updateTime_-1')).toBe(true);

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

          const expiredPlan = await captureAndExplainMongoQuery({
            model,
            method: 'find',
            run: () => repo.listExpiredForCleanup({ teamId, before: now })
          });
          expect(expiredPlan.explain.hasCollscan).toBe(false);
          expect(expiredPlan.explain.hasSort).toBe(false);
          expect(expiredPlan.explain.usesIndex('fg_chats_retention_cursor')).toBe(true);
        } else {
          await runCommonChecks();

          await repo.syncFeedbackFlags({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'log-chat-0',
            flags: {
              hasGoodFeedback: true,
              hasBadFeedback: true,
              hasUnreadGoodFeedback: true,
              hasUnreadBadFeedback: true
            }
          });
          const obDb = getObDb();
          // Keep target tenant clearly in the minority (< 20%) so CBO index plans reflect production selectivity.
          const baseNoiseRows = Array.from({ length: 480 }, (_, i) => ({
            _id: createEntityId(),
            team_id: createEntityId(),
            tmb_id: createEntityId(),
            app_id: createEntityId(),
            source_type: ChatSourceTypeEnum.app,
            chat_id: Buffer.from(`noise-${i}`, 'utf8'),
            source: ChatSourceEnum.online,
            title: '',
            custom_title: null,
            welcome_text: null,
            publish_source_type: null,
            publish_source_id: null,
            top: 0,
            create_time: null,
            update_time: new Date(now.getTime() - i * 1000),
            delete_time: null,
            error_count: i % 5 === 0 ? 1 : 0,
            has_good_feedback: i % 7 === 0 ? 1 : null,
            has_bad_feedback: i % 11 === 0 ? 1 : null,
            summary_llm_input_tokens: 0,
            summary_llm_output_tokens: 0
          }));
          // Seed 101 distinct pending cleanup batches so iteratePendingCleanups(0) enters page 2.
          const staleDeleteTime = new Date(now.getTime() - 10_000);
          const pendingCleanupRows = Array.from({ length: 101 }, (_, i) => ({
            _id: createEntityId(),
            team_id: teamId,
            tmb_id: tmbId,
            app_id: appId,
            source_type: ChatSourceTypeEnum.app,
            chat_id: Buffer.from(`cleanup-batch-${i}`, 'utf8'),
            source: ChatSourceEnum.online,
            title: '',
            custom_title: null,
            welcome_text: null,
            publish_source_type: null,
            publish_source_id: null,
            top: 0,
            create_time: staleDeleteTime,
            update_time: staleDeleteTime,
            cleanup_id: createEntityId(),
            delete_time: staleDeleteTime,
            error_count: 0,
            summary_llm_input_tokens: 0,
            summary_llm_output_tokens: 0
          }));
          for (let i = 0; i < baseNoiseRows.length; i += 200) {
            await obDb
              .insertInto(ChatTableName)
              .values(baseNoiseRows.slice(i, i + 200))
              .execute();
          }
          await obDb.insertInto(ChatTableName).values(pendingCleanupRows).execute();
          await insertChatRow({
            teamId,
            tmbId,
            appId,
            chatId: 'expired-page-1',
            updateTime: new Date(now.getTime() - 5000)
          });
          await insertChatRow({
            teamId,
            tmbId,
            appId,
            chatId: 'expired-page-2',
            updateTime: new Date(now.getTime() - 5000)
          });
          await repo.createPublishSourceChat({
            data: {
              sourceType: ChatSourceTypeEnum.workflowBuilder,
              sourceId: appId,
              chatId: 'explain-wb-chat',
              teamId,
              tmbId,
              publishSource: { type: ChatSourceEnum.test },
              source: ChatSourceEnum.test,
              now
            }
          });
          const explainShareId = createEntityId();
          await repo.createPublishSourceChat({
            data: {
              sourceType: ChatSourceTypeEnum.app,
              sourceId: appId,
              chatId: 'explain-share-chat',
              teamId,
              tmbId,
              publishSource: { type: ChatSourceEnum.share, id: explainShareId },
              source: ChatSourceEnum.share,
              outLinkUid: 'explain-share-uid',
              now
            }
          });
          // Seed sibling rows sharing (app_id, out_link_uid) outside filter window so CBO prefers fg_chats_pub_outlink_utime.
          const pubOutlinkNoiseRows = Array.from({ length: 40 }, (_, i) => ({
            _id: createEntityId(),
            team_id: teamId,
            tmb_id: tmbId,
            app_id: appId,
            source_type: ChatSourceTypeEnum.app,
            chat_id: Buffer.from(`pub-noise-${i}`, 'utf8'),
            source: ChatSourceEnum.share,
            title: '',
            custom_title: null,
            welcome_text: null,
            publish_source_type: Buffer.from(ChatSourceEnum.share, 'utf8'),
            publish_source_id: createEntityId(),
            out_link_uid: Buffer.from('explain-share-uid', 'utf8'),
            top: 0,
            create_time: new Date(now.getTime() - 10 * HOUR_MS),
            update_time: new Date(now.getTime() - 10 * HOUR_MS),
            delete_time: null,
            error_count: 0,
            summary_llm_input_tokens: 0,
            summary_llm_output_tokens: 0
          }));
          await obDb.insertInto(ChatTableName).values(pubOutlinkNoiseRows).execute();
          await sql`ANALYZE TABLE chats`.execute(obDb);

          const extractTopLevelUpdateTimeLeParams = (q: {
            sql: string;
            parameters: readonly unknown[];
          }): Date[] => {
            const matched: Date[] = [];
            let paramIdx = 0;
            let parenDepth = 0;
            let inSingleQuote = false;
            const text = q.sql;
            for (let i = 0; i < text.length; i += 1) {
              const ch = text[i];
              if (inSingleQuote) {
                if (ch === "'") {
                  if (text[i + 1] === "'") {
                    i += 1;
                  } else {
                    inSingleQuote = false;
                  }
                }
                continue;
              }
              if (ch === "'") {
                inSingleQuote = true;
              } else if (ch === '(') {
                parenDepth += 1;
              } else if (ch === ')') {
                parenDepth = Math.max(0, parenDepth - 1);
              } else if (ch === '?') {
                const before = text.slice(Math.max(0, i - 32), i);
                if (parenDepth === 0 && /`update_time`\s*<=\s*$/i.test(before)) {
                  const val = q.parameters[paramIdx];
                  if (val instanceof Date) matched.push(val);
                }
                paramIdx += 1;
              }
            }
            return matched;
          };

          const capture = createOceanBaseExplainCapture({
            executor: obDb,
            repoToken: ChatRepoToken
          });
          let expiredBatch: Awaited<ReturnType<typeof repo.listExpiredForCleanup>> = [];
          let publishGuard: Awaited<ReturnType<typeof repo.findPublishSourceGuardBySourceChatId>> =
            null;
          const cleanupSampleId = pendingCleanupRows[0]!.cleanup_id;
          const exportEndDate = new Date(now.getTime() + 60_000);
          const exportExplainFilter: ChatAppLogFilter = {
            ...filter,
            dateEnd: exportEndDate
          };
          const multiExportTmbIds = [tmbId, ...Array.from({ length: 500 }, () => createEntityId())];

          let singleExportRows: Awaited<
            ReturnType<
              typeof Array.fromAsync<
                Awaited<ReturnType<typeof repo.openAppLogExportStream>> extends AsyncIterable<
                  infer R
                >
                  ? R
                  : never
              >
            >
          > = [];
          const singleExportCaptured = await capture.captureNonTx(async () => {
            singleExportRows = await Array.fromAsync(
              repo.openAppLogExportStream({
                filter: exportExplainFilter,
                needVersionName: false,
                needVariables: false,
                limit: 5,
                batchSize: 2
              })
            );
          });
          expect(singleExportRows.length).toBeGreaterThanOrEqual(3);
          const singleCursorTime = singleExportRows[1]!.updateTime!;
          expect(singleCursorTime.getTime()).toBeLessThan(exportEndDate.getTime());
          expect(singleExportCaptured.length).toBeGreaterThanOrEqual(2);
          expect(
            extractTopLevelUpdateTimeLeParams(singleExportCaptured[1]!).map((d) => d.getTime())
          ).toContain(singleCursorTime.getTime());
          const singleExportPlans = await capture.explainQueries(singleExportCaptured);
          for (const { sql: qSql, plan } of singleExportPlans) {
            expect(plan, qSql).not.toMatch(/TABLE FULL SCAN/i);
            expect(plan, qSql).toMatch(/fg_chats_app_utime_id/i);
          }

          let multiExportRows: typeof singleExportRows = [];
          const multiExportCaptured = await capture.captureNonTx(async () => {
            multiExportRows = await Array.fromAsync(
              repo.openAppLogExportStream({
                filter: { ...exportExplainFilter, tmbIds: multiExportTmbIds },
                needVersionName: false,
                needVariables: false,
                limit: 5,
                batchSize: 2
              })
            );
          });
          expect(multiExportRows.length).toBeGreaterThanOrEqual(3);
          const multiCursorTime = multiExportRows[1]!.updateTime!;
          expect(multiCursorTime.getTime()).toBeLessThan(exportEndDate.getTime());
          const multiContinuationQuery = multiExportCaptured.find(({ sql: qSql }) =>
            /`update_time`\s*<=\s*\?\s+and\s+\(`update_time`\s*<\s*\?/i.test(qSql)
          );
          expect(multiContinuationQuery).toBeDefined();
          expect(
            extractTopLevelUpdateTimeLeParams(multiContinuationQuery!).map((d) => d.getTime())
          ).toContain(multiCursorTime.getTime());
          const multiExportPlans = await capture.explainQueries(multiExportCaptured);
          for (const { sql: qSql, plan } of multiExportPlans) {
            expect(plan, qSql).not.toMatch(/TABLE FULL SCAN/i);
            expect(plan, qSql).toMatch(/fg_chats_app_utime_id|fg_chats_app_tmb_utime/i);
          }

          const expiredCleanupCaptured = await capture.captureNonTx(async () => {
            const exp1 = await repo.listExpiredForCleanup({ teamId, before: now, limit: 1 });
            expect(exp1).toHaveLength(1);
            expiredBatch = exp1;
            const exp2 = await repo.listExpiredForCleanup({
              teamId,
              before: now,
              after: { _id: exp1[0]!._id, updateTime: exp1[0]!.updateTime },
              limit: 1
            });
            expect(exp2).toHaveLength(1);
          });
          expect(expiredCleanupCaptured).toHaveLength(2);
          expect(expiredBatch[0]!.updateTime.getTime()).toBeLessThan(now.getTime());
          expect(
            extractTopLevelUpdateTimeLeParams(expiredCleanupCaptured[1]!).map((d) => d.getTime())
          ).toContain(expiredBatch[0]!.updateTime.getTime());
          const expiredCleanupPlans = await capture.explainQueries(expiredCleanupCaptured);
          for (const { sql: qSql, plan } of expiredCleanupPlans) {
            expect(plan, qSql).not.toMatch(/TABLE FULL SCAN/i);
            expect(plan, qSql).toMatch(/fg_chats_retention_cursor/i);
          }

          const publishHistoryCaptured = await capture.captureNonTx(async () => {
            const pubHistory = await repo.listHistoryPage({
              scope: {
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                publishSourceType: ChatSourceEnum.share,
                publishSourceId: explainShareId,
                outLinkUid: 'explain-share-uid'
              },
              limit: 5
            });
            expect(pubHistory.total).toBe(1);
            expect(pubHistory.list.map((item) => item.chatId)).toEqual(['explain-share-chat']);
          });
          expect(publishHistoryCaptured[0]!.sql).not.toMatch(
            /CAST\(`?publish_source_type`?\s+AS\s+BINARY\)/i
          );
          const publishHistoryPlans = await capture.explainQueries(publishHistoryCaptured);
          for (const { sql: qSql, plan } of publishHistoryPlans) {
            expect(plan, qSql).not.toMatch(/TABLE FULL SCAN/i);
            expect(plan, qSql).toMatch(/fg_chats_pub_outlink_utime/i);
          }

          const nonTxCaptured = await capture.captureNonTx(async () => {
            expect(
              await repo.listAppLogsPage({ filter, sort: { updateTime: -1, _id: -1 }, limit: 2 })
            ).toHaveLength(2);
            expect(
              await repo.listAppLogsPage({
                filter: { ...filter, tmbIds: [tmbId] },
                sort: { updateTime: 1 },
                limit: 2
              })
            ).toHaveLength(2);
            expect(
              await repo.listAppLogsPage({
                filter: { ...filter, errorFilter: 'has_error' },
                sort: { updateTime: -1 },
                limit: 2
              })
            ).toHaveLength(2);
            expect(
              await repo.listAppLogsPage({
                filter: { ...filter, feedbackType: 'good' },
                sort: { updateTime: -1 },
                limit: 2
              })
            ).toHaveLength(1);
            expect(
              await repo.listAppLogsPage({
                filter: { ...filter, feedbackType: 'bad', unreadOnly: true },
                sort: { updateTime: -1 },
                limit: 2
              })
            ).toHaveLength(1);
            // 6 log-chat-* + 101 pendingCleanupRows + 2 expired-page-* + 1 explain-share-chat + 40 pubOutlinkNoiseRows share appId inside the time window.
            expect(await repo.countAppLogs({ filter })).toBe(150);
            expect(
              await repo.listHistoryPage({
                scope: { sourceType: ChatSourceTypeEnum.app, sourceId: appId, teamId, tmbId },
                limit: 5
              })
            ).toMatchObject({ total: expect.any(Number) });
            expect(
              await repo.findInitDetailBySourceChatId({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatId: 'log-chat-0'
              })
            ).not.toBeNull();
            expect(
              await repo.findLogPushBySourceChatId({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatId: 'log-chat-0'
              })
            ).not.toBeNull();
            expect(
              await repo.existsByScope({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatId: 'log-chat-0',
                teamId,
                tmbId,
                activeOnly: true
              })
            ).toBe(true);
            expect(
              await repo.findAuthCheckBySourceChatId({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatId: 'log-chat-0'
              })
            ).not.toBeNull();
            publishGuard = await repo.findPublishSourceGuardBySourceChatId({
              sourceType: ChatSourceTypeEnum.app,
              sourceId: appId,
              chatId: 'log-chat-0'
            });
            expect(publishGuard).not.toBeNull();
            expect(
              await repo.findVariablesBySourceChatId({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatId: 'log-chat-0'
              })
            ).not.toBeNull();
            expect(
              await repo.findMetadataBySourceChatId({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatId: 'log-chat-0',
                teamId,
                tmbId,
                activeOnly: true
              })
            ).not.toBeNull();
            expect(
              await repo.findTitleStateBySourceChatId({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatId: 'log-chat-0'
              })
            ).not.toBeNull();
            expect(
              await repo.findWorkflowBuilderTaskSlot({
                sourceId: appId,
                teamId,
                tmbId,
                chatId: 'explain-wb-chat',
                taskHashKey: 'hash_explain'
              })
            ).not.toBeNull();
            expect(
              (
                await repo.listActiveChatIdsByHistoryScope({
                  scope: { sourceType: ChatSourceTypeEnum.app, sourceId: appId, teamId, tmbId }
                })
              ).length
            ).toBeGreaterThanOrEqual(6);
            expect(
              await repo.listCleanupBatch({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                cleanupId: cleanupSampleId
              })
            ).toHaveLength(1);
            const pendingBatches = await Array.fromAsync(repo.iteratePendingCleanups(0));
            expect(pendingBatches).toHaveLength(101);
            await repo.listTeamIdsUpdatedBefore({ before: now });
            expect(
              await repo.listHistoryStatuses({
                scope: { sourceType: ChatSourceTypeEnum.app, sourceId: appId, teamId, tmbId },
                chatIds: ['log-chat-0']
              })
            ).toHaveLength(1);
            expect(
              await repo.listAccessRecordsBySource({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatIds: ['log-chat-0']
              })
            ).toHaveLength(1);
          });
          const txCaptured = await capture.captureRolledBackTx(async (tx) => {
            expect(
              await repo.confirmExpiredForCleanup({
                sourceType: expiredBatch[0]!.sourceType,
                sourceId: expiredBatch[0]!.sourceId,
                teamId,
                before: now,
                candidates: expiredBatch,
                tx
              })
            ).toHaveLength(1);
            expect(
              await repo.lockForFeedbackUpdate({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatId: 'log-chat-0',
                tx
              })
            ).toBe(true);
            expect(
              await repo.updateHistoryFields({
                scope: { sourceType: ChatSourceTypeEnum.app, sourceId: appId, teamId, tmbId },
                chatId: 'log-chat-0',
                data: { customTitle: 'explain-custom', top: true, updateTime: now },
                tx
              })
            ).toBe(true);
            expect(
              await repo.updateInteractiveRound({
                data: {
                  sourceType: ChatSourceTypeEnum.app,
                  sourceId: appId,
                  chatId: 'log-chat-0',
                  updateTime: now,
                  llmInputTokensDelta: 1,
                  llmOutputTokensDelta: 1,
                  errorCountDelta: 0
                },
                tx
              })
            ).toBe(true);
            expect(
              await repo.markRoundFailed({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatId: 'log-chat-0',
                updateTime: now,
                tx
              })
            ).toBe(true);
            expect(
              await repo.updateGeneratedTitle({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatId: 'log-chat-0',
                title: 'explain-title',
                tx
              })
            ).toBe(true);
            expect(
              await repo.syncFeedbackFlags({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatId: 'log-chat-0',
                flags: {
                  hasGoodFeedback: true,
                  hasBadFeedback: false,
                  hasUnreadGoodFeedback: true,
                  hasUnreadBadFeedback: false
                },
                tx
              })
            ).toBe(true);
            expect(
              await repo.compareAndSetPublishSource({
                data: {
                  id: publishGuard!._id,
                  teamId,
                  guardMode: 'publishSourceAndUser',
                  expectedPublishSource: publishGuard!.publishSource,
                  expectedOutLinkUid: publishGuard!.outLinkUid,
                  sourceType: ChatSourceTypeEnum.app,
                  sourceId: appId,
                  chatId: 'log-chat-0',
                  tmbId,
                  publishSource: { type: ChatSourceEnum.online },
                  source: ChatSourceEnum.online,
                  now
                },
                tx
              })
            ).toBe(true);
            const explainWbTask = { taskId: 'wb-task-explain', state: 'running' };
            expect(
              await repo.compareAndSetWorkflowBuilderTask({
                sourceId: appId,
                teamId,
                tmbId,
                chatId: 'explain-wb-chat',
                taskHashKey: 'hash_explain',
                task: explainWbTask,
                tx
              })
            ).toBe(true);
            expect(
              await repo.clearWorkflowBuilderCurrentTask({
                sourceId: appId,
                teamId,
                tmbId,
                chatId: 'explain-wb-chat',
                expectedTask: explainWbTask,
                tx
              })
            ).toBe(true);
            expect(
              await repo.softDeleteByHistoryScope({
                scope: { sourceType: ChatSourceTypeEnum.app, sourceId: appId, teamId, tmbId },
                chatId: 'log-chat-1',
                deleteTime: now,
                tx
              })
            ).toBe(1);
            expect(
              await repo.markCleanupBatch({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                scope: { teamId },
                chatIds: ['log-chat-2'],
                cleanupId: createEntityId(),
                tx
              })
            ).toBe(1);
            expect(
              await repo.finalizeRound({
                data: {
                  sourceType: ChatSourceTypeEnum.app,
                  sourceId: appId,
                  chatId: 'log-chat-0',
                  teamId,
                  tmbId,
                  variables: { k: 'v-explain' },
                  metadata: { originIp: '10.0.0.1' },
                  updateTime: now,
                  llmInputTokensDelta: 1,
                  llmOutputTokensDelta: 2,
                  errorCountDelta: 0
                },
                tx
              })
            ).toBe(true);
            expect(
              await repo.markAsRead({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatId: 'log-chat-0',
                tx
              })
            ).toBe(true);
            expect(
              await repo.reassignChatId({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                fromChatId: 'log-chat-0',
                toChatId: 'log-chat-0-rebound',
                tx
              })
            ).toBe(1);
            expect(
              await repo.deleteBySource({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatIds: ['log-chat-0-rebound'],
                limit: 1,
                tx
              })
            ).toBe(1);
          });
          const plans = await capture.explainQueries([...nonTxCaptured, ...txCaptured]);
          const tablePlans = plans.filter(
            ({ sql: qSql }) => !/^\s*select\s+utc_timestamp\(/i.test(qSql)
          );
          expect(tablePlans.length).toBeGreaterThanOrEqual(39);

          for (const { sql: qSql, plan } of tablePlans) {
            expect(plan, qSql).not.toMatch(/TABLE FULL SCAN/i);
            const whereIdx = qSql.search(/\bwhere\b/i);
            const whereClause = whereIdx >= 0 ? qSql.slice(whereIdx) : '';
            const isDelete = /^\s*delete\s+from\s+`?chats`?/i.test(qSql);
            if (isDelete) {
              expect(plan, qSql).toMatch(/TABLE GET\|chats\b/i);
              expect(plan, qSql).toMatch(/range_key\(\[chats\._id\]\)/i);
              continue;
            }
            const expectedIndex = (() => {
              if (/^\s*select\s+`cleanup_id`/i.test(qSql)) return /fg_chats_pending_cleanup/i;
              if (/`cleanup_id`\s*=\s*\?/i.test(whereClause)) return /fg_chats_src_cleanup/i;
              if (/^\s*select\s+distinct\s+`team_id`/i.test(qSql)) return /fg_chats_utime_team/i;
              if (/`_id`\s*=\s*\?/i.test(whereClause)) {
                return /range_key\(\[chats\._id\]\)/i;
              }
              if (/`team_id`\s*=\s*\?\s+and\s+`update_time`\s*<\s*\?/i.test(whereClause)) {
                return /fg_chats_retention_cursor/i;
              }
              if (
                /`delete_time`\s+is\s+null/i.test(whereClause) &&
                /`tmb_id`\s*=\s*\?/i.test(whereClause)
              ) {
                return /`chat_id`\s*=\s*\?/i.test(whereClause)
                  ? /fg_chats_src_app_chat_u/i
                  : /fg_chats_tmb_app_del_top_utime/i;
              }
              if (/`has_error`\s*=\s*\?/i.test(whereClause)) {
                return /fg_chats_app_err_utime/i;
              }
              if (/`has_good_feedback`\s*=\s*\?/i.test(whereClause)) {
                return /fg_chats_app_good_fb/i;
              }
              if (/`has_unread_bad_feedback`\s*=\s*\?/i.test(whereClause)) {
                return /fg_chats_app_unread_bad/i;
              }
              if (
                /`app_id`\s*=\s*\?/i.test(whereClause) &&
                /`tmb_id`\s+(?:=\s*\?|in\s*\()/i.test(whereClause) &&
                /`update_time`/i.test(whereClause)
              ) {
                return /fg_chats_app_tmb_utime/i;
              }
              if (/`update_time`\s+is\s+not\s+null/i.test(whereClause)) {
                return /^\s*select\s+count\(\*\)/i.test(qSql)
                  ? /fg_chats_app_utime_id|fg_chats_src_app_chat_u/i
                  : /fg_chats_app_utime_id/i;
              }
              if (
                /`app_id`\s*=\s*\?/i.test(whereClause) &&
                /`source_type`\s*=\s*\?/i.test(whereClause)
              ) {
                return /fg_chats_src_app_chat_u/i;
              }
              return /fg_chats_app_utime_id/i;
            })();
            expect(plan, qSql).toMatch(expectedIndex);
          }
        }
      }, 120_000);

      it('supports 1024-char outLinkUid, trailing-space chatId uniqueness, history intersection/tie-break, and CAS unique conflict parity', async () => {
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const appId = createEntityId();
        const now = new Date('2026-10-01T12:00:00.000Z');

        // Must-Fix 4: 1024-char outLinkUid round-trip on both Mongo and OceanBase.
        const maxUid = 'u'.repeat(1024);
        await repo.createPublishSourceChat({
          data: {
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'max-uid-chat',
            teamId,
            tmbId,
            publishSource: { type: ChatSourceEnum.share, id: createEntityId() },
            source: ChatSourceEnum.share,
            outLinkUid: maxUid,
            now
          }
        });
        const maxUidDetail = await repo.findInitDetailBySourceChatId({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatId: 'max-uid-chat'
        });
        expect(maxUidDetail?.outLinkUid).toBe(maxUid);

        // Must-Fix 5: 'a' and 'a ' stay distinct under unique constraint, lookup, update, and delete.
        await repo.createPublishSourceChat({
          data: {
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'a',
            teamId,
            tmbId,
            publishSource: { type: ChatSourceEnum.online },
            source: ChatSourceEnum.online,
            now
          }
        });
        await repo.createPublishSourceChat({
          data: {
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'a ',
            teamId,
            tmbId,
            publishSource: { type: ChatSourceEnum.online },
            source: ChatSourceEnum.online,
            now
          }
        });
        expect(
          await repo.updateGeneratedTitle({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'a',
            title: 'plain-a'
          })
        ).toBe(true);
        expect(
          (
            await repo.findTitleStateBySourceChatId({
              sourceType: ChatSourceTypeEnum.app,
              sourceId: appId,
              chatId: 'a'
            })
          )?.title
        ).toBe('plain-a');
        expect(
          (
            await repo.findTitleStateBySourceChatId({
              sourceType: ChatSourceTypeEnum.app,
              sourceId: appId,
              chatId: 'a '
            })
          )?.title ?? ''
        ).toBe('');
        expect(
          await repo.deleteBySource({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatIds: ['a']
          })
        ).toBe(1);
        expect(
          await repo.findTitleStateBySourceChatId({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'a '
          })
        ).not.toBeNull();
        expect(
          await repo.deleteBySource({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatIds: ['a ']
          })
        ).toBe(1);

        // Must-Fix 7a: listHistoryPage intersects scope.minUpdateTime with start/endUpdateTime.
        const minTime = new Date('2026-10-10T00:00:00.000Z');
        const olderTime = new Date('2026-10-05T00:00:00.000Z');
        const insideTime = new Date('2026-10-15T00:00:00.000Z');
        const tieIds = [
          '000000000000000000000001',
          '000000000000000000000002',
          '000000000000000000000003'
        ].map((suffix) => `${appId.slice(0, 12)}${suffix.slice(12)}`);
        await insertChatRow({
          id: tieIds[0],
          teamId,
          tmbId,
          appId,
          sourceType: ChatSourceTypeEnum.app,
          chatId: 'hist-older',
          source: ChatSourceEnum.online,
          top: false,
          createTime: olderTime,
          updateTime: olderTime,
          deleteTime: null
        });
        await insertChatRow({
          id: tieIds[1],
          teamId,
          tmbId,
          appId,
          sourceType: ChatSourceTypeEnum.app,
          chatId: 'hist-tie-low',
          source: ChatSourceEnum.online,
          top: false,
          createTime: insideTime,
          updateTime: insideTime,
          deleteTime: null
        });
        await insertChatRow({
          id: tieIds[2],
          teamId,
          tmbId,
          appId,
          sourceType: ChatSourceTypeEnum.app,
          chatId: 'hist-tie-high',
          source: ChatSourceEnum.online,
          top: false,
          createTime: insideTime,
          updateTime: insideTime,
          deleteTime: null
        });

        const earlierEnd = await repo.listHistoryPage({
          scope: {
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            teamId,
            tmbId,
            minUpdateTime: minTime
          },
          startUpdateTime: new Date('2026-10-01T00:00:00.000Z'),
          endUpdateTime: new Date('2026-10-08T00:00:00.000Z')
        });
        expect(earlierEnd).toEqual({ list: [], total: 0 });

        // Must-Fix 7b: same-ms updateTime tie-breaking uses _id DESC on both engines (same params, same order).
        const tiePage = await repo.listHistoryPage({
          scope: {
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            teamId,
            tmbId,
            minUpdateTime: minTime
          },
          offset: 0,
          limit: 2
        });
        expect(tiePage.total).toBe(2);
        expect(tiePage.list.map((item) => item.chatId)).toEqual(['hist-tie-high', 'hist-tie-low']);

        // Split-boundary same-ms history coverage: pinned (top: true), unpinned (top: false), and missing top.
        const splitHistAppId = createEntityId();
        const splitHistTime = new Date('2026-10-12T10:00:00.000Z');
        const splitNewerTime = new Date('2026-10-12T10:01:00.000Z');
        const splitOlderTime = new Date('2026-10-12T09:59:00.000Z');
        const splitInsertOrder = [3, 6, 1, 5, 2, 4];
        const insertRawHistoryRow = async (opts: {
          id: string;
          chatId: string;
          top?: boolean | null;
          updateTime: Date;
        }) => {
          if (backend.dialect === 'mongo') {
            await ctx.insertRawRow({
              table: ChatCollectionName,
              row: {
                _id: new Types.ObjectId(opts.id),
                teamId: new Types.ObjectId(teamId),
                tmbId: new Types.ObjectId(tmbId),
                appId: new Types.ObjectId(splitHistAppId),
                sourceType: ChatSourceTypeEnum.app,
                chatId: opts.chatId,
                source: ChatSourceEnum.online,
                title: opts.chatId,
                ...(opts.top !== undefined ? { top: opts.top } : {}),
                createTime: opts.updateTime,
                updateTime: opts.updateTime,
                deleteTime: null
              }
            });
          } else {
            await ctx.insertRawRow({
              table: ChatTableName,
              row: {
                _id: opts.id,
                team_id: teamId,
                tmb_id: tmbId,
                app_id: splitHistAppId,
                source_type: ChatSourceTypeEnum.app,
                chat_id: Buffer.from(opts.chatId, 'utf8'),
                source: ChatSourceEnum.online,
                title: opts.chatId,
                top: opts.top === true ? 1 : opts.top === false ? 0 : null,
                create_time: opts.updateTime,
                update_time: opts.updateTime,
                delete_time: null
              }
            });
          }
        };
        await insertRawHistoryRow({
          id: '691000000000000000000091',
          chatId: 'pin-newer',
          top: true,
          updateTime: splitNewerTime
        });
        for (const n of splitInsertOrder) {
          await insertRawHistoryRow({
            id: `69100000000000000000001${n}`,
            chatId: `pin-tie-${n}`,
            top: true,
            updateTime: splitHistTime
          });
        }
        await insertRawHistoryRow({
          id: '691000000000000000000092',
          chatId: 'pin-older',
          top: true,
          updateTime: splitOlderTime
        });
        for (const n of splitInsertOrder) {
          await insertRawHistoryRow({
            id: `69100000000000000000002${n}`,
            chatId: `unpin-tie-${n}`,
            top: false,
            updateTime: splitHistTime
          });
        }
        for (const n of splitInsertOrder) {
          await insertRawHistoryRow({
            id: `69100000000000000000003${n}`,
            chatId: `missing-top-${n}`,
            updateTime: splitHistTime
          });
        }
        const expectedHistOrder = [
          'pin-newer',
          'pin-tie-6',
          'pin-tie-5',
          'pin-tie-4',
          'pin-tie-3',
          'pin-tie-2',
          'pin-tie-1',
          'pin-older',
          'unpin-tie-6',
          'unpin-tie-5',
          'unpin-tie-4',
          'unpin-tie-3',
          'unpin-tie-2',
          'unpin-tie-1',
          'missing-top-6',
          'missing-top-5',
          'missing-top-4',
          'missing-top-3',
          'missing-top-2',
          'missing-top-1'
        ];
        const histPagesCollected: string[] = [];
        for (let offset = 0; offset < expectedHistOrder.length; offset += 2) {
          const page = await repo.listHistoryPage({
            scope: { sourceType: ChatSourceTypeEnum.app, sourceId: splitHistAppId, teamId, tmbId },
            offset,
            limit: 2
          });
          expect(page.total).toBe(expectedHistOrder.length);
          histPagesCollected.push(...page.list.map((item) => item.chatId));
        }
        expect(histPagesCollected).toEqual(expectedHistOrder);
        // Single tie-group strictly inside both leftSplit and rightSplit (firstKey === lastKey).
        const innerPinTie = await repo.listHistoryPage({
          scope: { sourceType: ChatSourceTypeEnum.app, sourceId: splitHistAppId, teamId, tmbId },
          offset: 3,
          limit: 2
        });
        expect(innerPinTie.list.map((item) => item.chatId)).toEqual(['pin-tie-4', 'pin-tie-3']);
        // Window spanning leftSplit + middle group + rightSplit.
        const crossGroupHist = await repo.listHistoryPage({
          scope: { sourceType: ChatSourceTypeEnum.app, sourceId: splitHistAppId, teamId, tmbId },
          offset: 5,
          limit: 6
        });
        expect(crossGroupHist.list.map((item) => item.chatId)).toEqual([
          'pin-tie-2',
          'pin-tie-1',
          'pin-older',
          'unpin-tie-6',
          'unpin-tie-5',
          'unpin-tie-4'
        ]);

        // Must-Fix 7c: compareAndSetPublishSource maps target collision to DbUniqueConflictError on both engines.
        const guard = await repo.findPublishSourceGuardBySourceChatId({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatId: 'hist-tie-low'
        });
        await expect(
          repo.compareAndSetPublishSource({
            data: {
              id: guard!._id,
              teamId,
              guardMode: 'none',
              sourceType: ChatSourceTypeEnum.app,
              sourceId: appId,
              chatId: 'hist-tie-high',
              tmbId,
              publishSource: { type: ChatSourceEnum.online },
              source: ChatSourceEnum.online,
              now
            }
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);
      });
    });
  }
});

describe('ChatRepository concurrent cleanup and feedback serialization', () => {
  const backends = createContractBackends({
    mongoCollections: [chatMongoCollection, chatItemMongoCollection],
    oceanBaseTables: [ChatTableName, ChatItemTableName],
    oceanBaseDdls: [CHAT_OCEANBASE_DDL, CHAT_ITEM_OCEANBASE_DDL]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const chatRepo = injectRepo(ChatRepoToken);
      const chatItemRepo = injectRepo(ChatItemRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      });
      beforeEach(async () => {
        await ctx.clearAll();
      });
      afterAll(async () => {
        await backend.teardown();
      });

      it('serializes cleanup confirmation against concurrent continuation and rebind deletes', async () => {
        if (backend.dialect !== 'oceanbase') {
          return;
        }
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const appId = createEntityId();
        const oldTime = new Date('2026-01-01T00:00:00.000Z');
        const cutoff = new Date('2026-06-01T00:00:00.000Z');
        const newTime = new Date('2026-10-01T00:00:00.000Z');

        // Case A: cleanup holds FOR UPDATE first -> concurrent finalizeRound blocks until delete commits and returns false.
        await chatRepo.createPublishSourceChat({
          data: {
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'race-clean-first',
            teamId,
            tmbId,
            publishSource: { type: ChatSourceEnum.online },
            source: ChatSourceEnum.online,
            now: oldTime
          }
        });
        const [candA] = await chatRepo.listExpiredForCleanup({ teamId, before: cutoff });
        let lockedA!: () => void;
        let releaseA!: () => void;
        const aLocked = new Promise<void>((resolve) => {
          lockedA = resolve;
        });
        const aRelease = new Promise<void>((resolve) => {
          releaseA = resolve;
        });

        const txCleanup = runInTransaction(
          async (tx) => {
            const confirmed = await chatRepo.confirmExpiredForCleanup({
              sourceType: ChatSourceTypeEnum.app,
              sourceId: appId,
              teamId,
              before: cutoff,
              candidates: [candA!],
              tx
            });
            expect(confirmed).toHaveLength(1);
            lockedA();
            await aRelease;
            await chatRepo.deleteBySource({
              sourceType: ChatSourceTypeEnum.app,
              sourceId: appId,
              chatIds: ['race-clean-first'],
              scope: { teamId },
              tx
            });
          },
          { repos: [ChatRepoToken] }
        );

        await aLocked;
        let bFinished = false;
        const txContinue = runInTransaction(
          async (tx) => {
            const updated = await chatRepo.finalizeRound({
              data: {
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatId: 'race-clean-first',
                teamId,
                tmbId,
                variables: {},
                metadata: {},
                updateTime: newTime,
                llmInputTokensDelta: 1,
                llmOutputTokensDelta: 1,
                errorCountDelta: 0
              },
              tx
            });
            bFinished = true;
            return updated;
          },
          { repos: [ChatRepoToken] }
        );

        // Give txContinue time to attempt the UPDATE and verify it is blocked by FOR UPDATE.
        await new Promise((resolve) => setTimeout(resolve, 120));
        expect(bFinished).toBe(false);
        releaseA();
        await txCleanup;
        expect(await txContinue).toBe(false);

        // Case B: continuation updates first -> cleanup wakes up after commit, sees new update_time, skips row.
        await chatRepo.createPublishSourceChat({
          data: {
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'race-cont-first',
            teamId,
            tmbId,
            publishSource: { type: ChatSourceEnum.online },
            source: ChatSourceEnum.online,
            now: oldTime
          }
        });
        const [candB] = await chatRepo.listExpiredForCleanup({ teamId, before: cutoff });
        let lockedB!: () => void;
        let releaseB!: () => void;
        const bLocked = new Promise<void>((resolve) => {
          lockedB = resolve;
        });
        const bRelease = new Promise<void>((resolve) => {
          releaseB = resolve;
        });

        const txContFirst = runInTransaction(
          async (tx) => {
            const ok = await chatRepo.finalizeRound({
              data: {
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatId: 'race-cont-first',
                teamId,
                tmbId,
                variables: {},
                metadata: {},
                updateTime: newTime,
                llmInputTokensDelta: 1,
                llmOutputTokensDelta: 1,
                errorCountDelta: 0
              },
              tx
            });
            expect(ok).toBe(true);
            lockedB();
            await bRelease;
          },
          { repos: [ChatRepoToken] }
        );
        await bLocked;
        const confirmAfterCont = runInTransaction(
          (tx) =>
            chatRepo.confirmExpiredForCleanup({
              sourceType: ChatSourceTypeEnum.app,
              sourceId: appId,
              teamId,
              before: cutoff,
              candidates: [candB!],
              tx
            }),
          { repos: [ChatRepoToken] }
        );
        await new Promise((resolve) => setTimeout(resolve, 120));
        releaseB();
        await txContFirst;
        expect(await confirmAfterCont).toEqual([]);

        // Case C: paged deleteBySource re-applies chat_id predicate on DELETE (verified via SQL capture).
        const obDb = getDbRuntime().getOceanBaseExecutorResolver()({
          datasource: 'main',
          useReadReplica: false
        }) as Kysely<ChatDatabase>;
        const capture = createOceanBaseExplainCapture({
          executor: obDb,
          repoToken: ChatRepoToken
        });
        const delCaptured = await capture.captureNonTx(async () => {
          await chatRepo.deleteBySource({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatIds: ['race-cont-first'],
            scope: { teamId },
            limit: 10
          });
        });
        const delStmt = delCaptured.find((p) => /^\s*delete\b/i.test(p.sql));
        expect(delStmt?.sql).toMatch(/chat_id/i);
        expect(delStmt?.parameters).toEqual(
          expect.arrayContaining([Buffer.from('race-cont-first', 'utf8')])
        );
      });

      it('returns false from lockForFeedbackUpdate for invalid sourceId, empty chatId, or missing chat', async () => {
        const appId = createEntityId();
        await runInTransaction(
          async (tx) => {
            expect(
              await chatRepo.lockForFeedbackUpdate({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: 'bad',
                chatId: 'any-chat',
                tx
              })
            ).toBe(false);
            expect(
              await chatRepo.lockForFeedbackUpdate({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatId: '',
                tx
              })
            ).toBe(false);
            expect(
              await chatRepo.lockForFeedbackUpdate({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatId: 'missing-chat',
                tx
              })
            ).toBe(false);
          },
          { repos: [ChatRepoToken] }
        );
      });

      it('serializes concurrent double-like and concurrent unlikes on the same chat via parent row lock', async () => {
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const appId = createEntityId();
        const chatId = 'fb-race-chat';
        const now = new Date('2026-10-01T12:00:00.000Z');

        await chatRepo.createPublishSourceChat({
          data: {
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId,
            teamId,
            tmbId,
            publishSource: { type: ChatSourceEnum.online },
            source: ChatSourceEnum.online,
            now
          }
        });
        await chatItemRepo.createMany({
          items: [
            {
              teamId,
              tmbId,
              sourceType: ChatSourceTypeEnum.app,
              sourceId: appId,
              chatId,
              dataId: 'm1',
              obj: ChatRoleEnum.AI
            },
            {
              teamId,
              tmbId,
              sourceType: ChatSourceTypeEnum.app,
              sourceId: appId,
              chatId,
              dataId: 'm2',
              obj: ChatRoleEnum.AI
            }
          ]
        });

        // (a) Concurrent double-like on m1 -> dispatched goodFeedbackDelta sums to +1 (not +2).
        const dispatchedDeltas: number[] = [];
        const runLike = (dataId: string) =>
          runInTransaction(
            async (tx) => {
              await chatRepo.lockForFeedbackUpdate({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatId,
                tx
              });
              const prev = await chatItemRepo.findAiUserFeedbackByDataId({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatId,
                dataId,
                tx
              });
              await chatItemRepo.updateUserFeedback({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatId,
                dataId,
                userGoodFeedback: 'great',
                tx
              });
              const stats = await chatItemRepo.aggregateFeedbackStats({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatId,
                tx
              });
              await chatRepo.syncFeedbackFlags({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatId,
                flags: {
                  hasGoodFeedback: stats.goodFeedbackCount > 0,
                  hasBadFeedback: stats.badFeedbackCount > 0,
                  hasUnreadGoodFeedback: stats.unreadGoodFeedbackCount > 0,
                  hasUnreadBadFeedback: stats.unreadBadFeedbackCount > 0
                },
                tx
              });
              const delta = 1 - Number(!!prev?.userGoodFeedback);
              if (delta !== 0) {
                tx.afterCommit(() => {
                  dispatchedDeltas.push(delta);
                });
              }
            },
            { repos: [ChatItemRepoToken, ChatRepoToken] }
          );

        await Promise.all([runLike('m1'), runLike('m1')]);
        expect(dispatchedDeltas.reduce((sum, v) => sum + v, 0)).toBe(1);

        // Like m2 too so both m1 and m2 are liked and unread.
        await runLike('m2');

        // (b) Concurrent unlikes on m1 and m2 -> final flags must both be cleared (null).
        const runUnlike = (dataId: string) =>
          runInTransaction(
            async (tx) => {
              await chatRepo.lockForFeedbackUpdate({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatId,
                tx
              });
              await chatItemRepo.updateUserFeedback({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatId,
                dataId,
                userGoodFeedback: undefined,
                tx
              });
              const stats = await chatItemRepo.aggregateFeedbackStats({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatId,
                tx
              });
              await chatRepo.syncFeedbackFlags({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatId,
                flags: {
                  hasGoodFeedback: stats.goodFeedbackCount > 0,
                  hasBadFeedback: stats.badFeedbackCount > 0,
                  hasUnreadGoodFeedback: stats.unreadGoodFeedbackCount > 0,
                  hasUnreadBadFeedback: stats.unreadBadFeedbackCount > 0
                },
                tx
              });
            },
            { repos: [ChatItemRepoToken, ChatRepoToken] }
          );

        await Promise.all([runUnlike('m1'), runUnlike('m2')]);

        const finalStats = await chatItemRepo.aggregateFeedbackStats({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatId
        });
        expect(finalStats.goodFeedbackCount).toBe(0);
        expect(finalStats.unreadGoodFeedbackCount).toBe(0);

        if (backend.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<ChatMongoDoc, Model<ChatMongoDoc>>(
            chatMongoCollection
          );
          const chatDoc = await model.collection.findOne(
            {
              sourceType: ChatSourceTypeEnum.app,
              appId: new Types.ObjectId(appId),
              chatId
            },
            {
              projection: {
                hasGoodFeedback: 1,
                hasUnreadGoodFeedback: 1,
                updateTime: 1
              }
            }
          );
          expect(chatDoc?.hasGoodFeedback).toBeUndefined();
          expect(chatDoc?.hasUnreadGoodFeedback).toBeUndefined();
          expect(chatDoc?.updateTime?.getTime()).toBe(now.getTime());

          const initDetail = await chatRepo.findInitDetailBySourceChatId({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId
          });
          expect(initDetail).not.toBeNull();
          expect(initDetail).not.toHaveProperty('__v');
        } else {
          const obDb = getDbRuntime().getOceanBaseExecutorResolver()({
            datasource: 'main',
            useReadReplica: false
          }) as Kysely<ChatDatabase>;
          const chatRow = await obDb
            .selectFrom(ChatTableName)
            .select(['has_good_feedback', 'has_unread_good_feedback', 'update_time'])
            .where('source_type', '=', ChatSourceTypeEnum.app)
            .where('app_id', '=', appId)
            .where('chat_id', '=', chatId)
            .executeTakeFirst();
          expect(chatRow?.has_good_feedback).toBeNull();
          expect(chatRow?.has_unread_good_feedback).toBeNull();
          expect(chatRow?.update_time?.getTime()).toBe(now.getTime());
        }
      });

      it('preserves sparse DTO keys and publishSource defaults across Mongo and OceanBase (including NO_BACKSLASH_ESCAPES JSON writes)', async () => {
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const appId = createEntityId();
        const now = new Date('2026-10-02T08:00:00.000Z');
        const sparseRowId = createEntityId();

        // P1-1: raw row omitting title / customTitle / sourceName / outLinkUid / variables / metadata.
        if (backend.dialect === 'mongo') {
          await ctx.insertRawRow({
            table: ChatCollectionName,
            row: {
              _id: new Types.ObjectId(sparseRowId),
              chatId: 'sparse-log-chat',
              teamId: new Types.ObjectId(teamId),
              tmbId: new Types.ObjectId(tmbId),
              sourceType: ChatSourceTypeEnum.app,
              appId: new Types.ObjectId(appId),
              source: ChatSourceEnum.online,
              errorCount: 0,
              createTime: now,
              updateTime: now
            }
          });
        } else {
          await ctx.insertRawRow({
            table: ChatTableName,
            row: {
              _id: sparseRowId,
              chat_id: 'sparse-log-chat',
              team_id: teamId,
              tmb_id: tmbId,
              source_type: ChatSourceTypeEnum.app,
              app_id: appId,
              source: ChatSourceEnum.online,
              title: null,
              custom_title: null,
              source_name: null,
              out_link_uid: null,
              variables: null,
              metadata: null,
              error_count: 0,
              summary_llm_input_tokens: 0,
              summary_llm_output_tokens: 0,
              create_time: now,
              update_time: now
            }
          });
        }

        const sparseFilter: ChatAppLogFilter = {
          appId,
          dateStart: new Date(now.getTime() - HOUR_MS),
          dateEnd: new Date(now.getTime() + HOUR_MS)
        };
        const sparsePage = await chatRepo.listAppLogsPage({
          filter: sparseFilter,
          sort: { updateTime: -1, _id: -1 },
          limit: 10
        });
        expect(sparsePage).toHaveLength(1);
        for (const omittedKey of ['title', 'customTitle', 'sourceName', 'outLinkUid'] as const) {
          expect(Object.hasOwn(sparsePage[0]!, omittedKey)).toBe(false);
        }

        const sparseExportStream = chatRepo.openAppLogExportStream({
          filter: sparseFilter,
          needVersionName: true,
          needVariables: true,
          batchSize: 10
        });
        const sparseExportRows = await Array.fromAsync(sparseExportStream);
        expect(sparseExportRows).toHaveLength(1);
        for (const omittedKey of [
          'title',
          'customTitle',
          'sourceName',
          'outLinkUid',
          'variables',
          'metadata'
        ] as const) {
          expect(Object.hasOwn(sparseExportRows[0]!, omittedKey)).toBe(false);
        }

        // P1-2: createPublishSourceChat defaults without appSandboxEnabled & compareAndSetPublishSource metadata preservation.
        const pubChatId = 'pub-defaults-chat';
        await chatRepo.createPublishSourceChat({
          data: {
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: pubChatId,
            teamId,
            tmbId,
            publishSource: { type: ChatSourceEnum.online },
            source: ChatSourceEnum.online,
            now
          }
        });

        const initDetail = await chatRepo.findInitDetailBySourceChatId({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatId: pubChatId
        });
        expect(initDetail).not.toBeNull();
        expect(initDetail!.variableList).toEqual([]);
        expect(initDetail!.pluginInputs).toEqual([]);
        expect(Object.hasOwn(initDetail!, 'variables')).toBe(false);
        expect(Object.hasOwn(initDetail!, 'metadata')).toBe(false);

        const varsDto = await chatRepo.findVariablesBySourceChatId({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatId: pubChatId
        });
        expect(varsDto).toEqual({ _id: initDetail!._id });
        expect(Object.hasOwn(varsDto!, 'variables')).toBe(false);

        const metaDto = await chatRepo.findMetadataBySourceChatId({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatId: pubChatId
        });
        expect(metaDto).toEqual({ _id: initDetail!._id });
        expect(Object.hasOwn(metaDto!, 'metadata')).toBe(false);

        const pubExportRows = await Array.fromAsync(
          chatRepo.openAppLogExportStream({
            filter: { ...sparseFilter, searchType: 'chatId', chatSearch: pubChatId },
            needVersionName: false,
            needVariables: true,
            batchSize: 10
          })
        );
        expect(pubExportRows).toHaveLength(1);
        expect(Object.hasOwn(pubExportRows[0]!, 'variables')).toBe(false);
        expect(Object.hasOwn(pubExportRows[0]!, 'metadata')).toBe(false);
        expect(Object.hasOwn(pubExportRows[0]!, 'sourceName')).toBe(false);
        expect(Object.hasOwn(pubExportRows[0]!, 'customTitle')).toBe(false);

        // compareAndSetPublishSource WITHOUT appSandboxEnabled must keep metadata omitted/null.
        expect(
          await chatRepo.compareAndSetPublishSource({
            data: {
              id: initDetail!._id,
              teamId,
              guardMode: 'publishSourceAndUser',
              expectedPublishSource: { type: ChatSourceEnum.online },
              sourceType: ChatSourceTypeEnum.app,
              sourceId: appId,
              chatId: pubChatId,
              tmbId,
              publishSource: { type: ChatSourceEnum.online },
              source: ChatSourceEnum.online,
              now: new Date(now.getTime() + 1000)
            }
          })
        ).toBe(true);
        const metaAfterCasNoFlag = await chatRepo.findMetadataBySourceChatId({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatId: pubChatId
        });
        expect(Object.hasOwn(metaAfterCasNoFlag!, 'metadata')).toBe(false);

        // compareAndSetPublishSource WITH appSandboxEnabled and createPublishSourceChat WITH appSandboxEnabled (safe under NO_BACKSLASH_ESCAPES).
        const verifySandboxMetadataWrites = async (
          tx?: Parameters<typeof chatRepo.createPublishSourceChat>[0]['tx']
        ) => {
          expect(
            await chatRepo.compareAndSetPublishSource({
              data: {
                id: initDetail!._id,
                teamId,
                guardMode: 'publishSourceAndUser',
                expectedPublishSource: { type: ChatSourceEnum.online },
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatId: pubChatId,
                tmbId,
                publishSource: { type: ChatSourceEnum.online },
                source: ChatSourceEnum.online,
                appSandboxEnabled: true,
                now: new Date(now.getTime() + 2000)
              },
              tx
            })
          ).toBe(true);
          const metaAfterCasWithFlag = await chatRepo.findMetadataBySourceChatId({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: pubChatId,
            tx
          });
          expect(metaAfterCasWithFlag?.metadata).toEqual({
            [APP_SANDBOX_ENABLED_CHAT_METADATA_KEY]: true
          });

          const flagChatId = 'pub-sandbox-flag-chat';
          await chatRepo.createPublishSourceChat({
            data: {
              sourceType: ChatSourceTypeEnum.app,
              sourceId: appId,
              chatId: flagChatId,
              teamId,
              tmbId,
              publishSource: { type: ChatSourceEnum.online },
              source: ChatSourceEnum.online,
              appSandboxEnabled: false,
              now: new Date(now.getTime() + 3000)
            },
            tx
          });
          const flagMeta = await chatRepo.findMetadataBySourceChatId({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: flagChatId,
            tx
          });
          expect(flagMeta?.metadata).toEqual({
            [APP_SANDBOX_ENABLED_CHAT_METADATA_KEY]: false
          });
        };

        if (backend.dialect === 'oceanbase') {
          const obDb = getDbRuntime().getOceanBaseExecutorResolver()({
            datasource: 'main',
            useReadReplica: false
          }) as Kysely<ChatDatabase>;
          await obDb.connection().execute(async (conn) => {
            const origModeRow = await sql<{
              mode: string;
            }>`SELECT @@SESSION.sql_mode AS mode`.execute(conn);
            const origMode = String(origModeRow.rows[0]?.mode ?? '');
            const managed = createManagedDbSession({
              dialect: 'oceanbase',
              datasource: 'main',
              nativeTx: conn
            });
            try {
              await sql`SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',NO_BACKSLASH_ESCAPES')`.execute(
                conn
              );
              await verifySandboxMetadataWrites(managed.session);
            } finally {
              await managed.dispose('committed');
              await sql`SET SESSION sql_mode = ${origMode}`.execute(conn);
            }
          });
        } else {
          await verifySandboxMetadataWrites();
        }
      });

      it('preserves explicit null vs missing vs string three-states, ties same-ms log sort with _id, and survives NO_BACKSLASH_ESCAPES writes', async () => {
        const chatRepo = injectRepo(ChatRepoToken);
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const appId = createEntityId();
        const sameTime = new Date('2026-12-01T12:00:00.123Z');

        // 1. Must-Fix 2: missing vs explicit null vs empty/valid string in listAppLogsPage & openAppLogExportStream.
        const nullRowId = createEntityId();
        const missingRowId = createEntityId();
        const emptyRowId = createEntityId();
        const validRowId = createEntityId();
        if (backend.dialect === 'mongo') {
          await ctx.insertRawRow({
            table: ChatCollectionName,
            row: {
              _id: new Types.ObjectId(nullRowId),
              chatId: 'three-null',
              teamId: new Types.ObjectId(teamId),
              tmbId: new Types.ObjectId(tmbId),
              sourceType: ChatSourceTypeEnum.app,
              appId: new Types.ObjectId(appId),
              source: ChatSourceEnum.online,
              title: null,
              customTitle: null,
              sourceName: null,
              outLinkUid: null,
              variables: null,
              errorCount: 0,
              createTime: sameTime,
              updateTime: sameTime
            }
          });
          await ctx.insertRawRow({
            table: ChatCollectionName,
            row: {
              _id: new Types.ObjectId(missingRowId),
              chatId: 'three-missing',
              teamId: new Types.ObjectId(teamId),
              tmbId: new Types.ObjectId(tmbId),
              sourceType: ChatSourceTypeEnum.app,
              appId: new Types.ObjectId(appId),
              source: ChatSourceEnum.online,
              errorCount: 0,
              createTime: sameTime,
              updateTime: sameTime
            }
          });
          await ctx.insertRawRow({
            table: ChatCollectionName,
            row: {
              _id: new Types.ObjectId(emptyRowId),
              chatId: 'three-empty',
              teamId: new Types.ObjectId(teamId),
              tmbId: new Types.ObjectId(tmbId),
              sourceType: ChatSourceTypeEnum.app,
              appId: new Types.ObjectId(appId),
              source: ChatSourceEnum.online,
              title: '',
              customTitle: '',
              sourceName: '',
              outLinkUid: '',
              variables: {},
              errorCount: 0,
              createTime: sameTime,
              updateTime: sameTime
            }
          });
          await ctx.insertRawRow({
            table: ChatCollectionName,
            row: {
              _id: new Types.ObjectId(validRowId),
              chatId: 'three-valid',
              teamId: new Types.ObjectId(teamId),
              tmbId: new Types.ObjectId(tmbId),
              sourceType: ChatSourceTypeEnum.app,
              appId: new Types.ObjectId(appId),
              source: ChatSourceEnum.online,
              title: 't-ok',
              customTitle: 'ct-ok',
              sourceName: 'sn-ok',
              outLinkUid: 'uid-ok',
              variables: { k: 'v' },
              metadata: { originIp: '1.2.3.4' },
              errorCount: 0,
              createTime: sameTime,
              updateTime: sameTime
            }
          });
        } else {
          await ctx.insertRawRow({
            table: ChatTableName,
            row: {
              _id: nullRowId,
              chat_id: Buffer.from('three-null', 'utf8'),
              team_id: teamId,
              tmb_id: tmbId,
              source_type: ChatSourceTypeEnum.app,
              app_id: appId,
              source: ChatSourceEnum.online,
              title: null,
              title_is_null: 1,
              custom_title: null,
              custom_title_is_null: 1,
              source_name: null,
              source_name_is_null: 1,
              out_link_uid: null,
              out_link_uid_is_null: 1,
              variables: sqlOceanBaseJson(null),
              error_count: 0,
              summary_llm_input_tokens: 0,
              summary_llm_output_tokens: 0,
              create_time: sameTime,
              update_time: sameTime
            }
          });
          await ctx.insertRawRow({
            table: ChatTableName,
            row: {
              _id: missingRowId,
              chat_id: Buffer.from('three-missing', 'utf8'),
              team_id: teamId,
              tmb_id: tmbId,
              source_type: ChatSourceTypeEnum.app,
              app_id: appId,
              source: ChatSourceEnum.online,
              title: null,
              title_is_null: 0,
              custom_title: null,
              custom_title_is_null: 0,
              source_name: null,
              source_name_is_null: 0,
              out_link_uid: null,
              out_link_uid_is_null: 0,
              variables: null,
              error_count: 0,
              summary_llm_input_tokens: 0,
              summary_llm_output_tokens: 0,
              create_time: sameTime,
              update_time: sameTime
            }
          });
          await ctx.insertRawRow({
            table: ChatTableName,
            row: {
              _id: emptyRowId,
              chat_id: Buffer.from('three-empty', 'utf8'),
              team_id: teamId,
              tmb_id: tmbId,
              source_type: ChatSourceTypeEnum.app,
              app_id: appId,
              source: ChatSourceEnum.online,
              title: '',
              title_is_null: 0,
              custom_title: '',
              custom_title_is_null: 0,
              source_name: '',
              source_name_is_null: 0,
              out_link_uid: Buffer.alloc(0),
              out_link_uid_is_null: 0,
              variables: sqlOceanBaseJson({}),
              error_count: 0,
              summary_llm_input_tokens: 0,
              summary_llm_output_tokens: 0,
              create_time: sameTime,
              update_time: sameTime
            }
          });
          await ctx.insertRawRow({
            table: ChatTableName,
            row: {
              _id: validRowId,
              chat_id: Buffer.from('three-valid', 'utf8'),
              team_id: teamId,
              tmb_id: tmbId,
              source_type: ChatSourceTypeEnum.app,
              app_id: appId,
              source: ChatSourceEnum.online,
              title: 't-ok',
              title_is_null: 0,
              custom_title: 'ct-ok',
              custom_title_is_null: 0,
              source_name: 'sn-ok',
              source_name_is_null: 0,
              out_link_uid: Buffer.from('uid-ok', 'utf8'),
              out_link_uid_is_null: 0,
              variables: sqlOceanBaseJson({ k: 'v' }),
              metadata: sqlOceanBaseJson({ originIp: '1.2.3.4' }),
              error_count: 0,
              summary_llm_input_tokens: 0,
              summary_llm_output_tokens: 0,
              create_time: sameTime,
              update_time: sameTime
            }
          });
        }

        const filter: ChatAppLogFilter = {
          appId,
          dateStart: new Date(sameTime.getTime() - HOUR_MS),
          dateEnd: new Date(sameTime.getTime() + HOUR_MS)
        };
        const listRows = await chatRepo.listAppLogsPage({ filter, limit: 10 });
        const exportRows = await Array.fromAsync(
          chatRepo.openAppLogExportStream({
            filter,
            needVersionName: true,
            needVariables: true,
            batchSize: 10
          })
        );
        const multiSliceExportRows = await Array.fromAsync(
          chatRepo.openAppLogExportStream({
            filter: {
              ...filter,
              tmbIds: [tmbId, ...Array.from({ length: 500 }, () => createEntityId())],
              outLinkUids: ['uid-ok']
            },
            needVersionName: false,
            needVariables: true,
            batchSize: 10
          })
        );
        for (const rows of [listRows, exportRows, multiSliceExportRows]) {
          const byChatId = new Map(rows.map((row) => [row.chatId, row]));
          for (const field of ['title', 'customTitle', 'sourceName', 'outLinkUid'] as const) {
            expect(Object.hasOwn(byChatId.get('three-null')!, field)).toBe(true);
            expect(byChatId.get('three-null')![field]).toBeNull();
            expect(Object.hasOwn(byChatId.get('three-missing')!, field)).toBe(false);
            expect(Object.hasOwn(byChatId.get('three-empty')!, field)).toBe(true);
            expect(byChatId.get('three-empty')![field]).toBe('');
            expect(Object.hasOwn(byChatId.get('three-valid')!, field)).toBe(true);
          }
          expect(byChatId.get('three-valid')?.sourceName).toBe('sn-ok');
          expect(byChatId.get('three-valid')?.outLinkUid).toBe('uid-ok');
        }
        // Must-Fix 1 (Review #6437109627): preserve 4-value variables semantics in both single-slice and multi-slice exports.
        for (const rows of [exportRows, multiSliceExportRows]) {
          const byChatId = new Map(rows.map((row) => [row.chatId, row]));
          expect(Object.hasOwn(byChatId.get('three-missing')!, 'variables')).toBe(false);
          expect(Object.hasOwn(byChatId.get('three-null')!, 'variables')).toBe(true);
          expect(byChatId.get('three-null')!.variables).toBeNull();
          expect(Object.hasOwn(byChatId.get('three-empty')!, 'variables')).toBe(true);
          expect(byChatId.get('three-empty')!.variables).toEqual({});
          expect(Object.hasOwn(byChatId.get('three-valid')!, 'variables')).toBe(true);
          expect(byChatId.get('three-valid')!.variables).toEqual({ k: 'v' });
          expect(byChatId.get('three-valid')!.metadata).toEqual({ originIp: '1.2.3.4' });
          expect(Object.hasOwn(byChatId.get('three-missing')!, 'metadata')).toBe(false);
        }

        // 2. Must-Fix 2: same-millisecond log ordering with non-monotonic _id inserts (3,6,1,5,2,4) & ascending (11..16).
        const sortAppId = createEntityId();
        const insertOrder = [3, 6, 1, 5, 2, 4];
        const makeId = (n: number) => `6900000000000000000000${String(n).padStart(2, '0')}`;
        const insertSortLogRow = async (opts: {
          appId: string;
          id: string;
          chatId: string;
          updateTime: Date;
          goodFeedback?: boolean;
          badFeedback?: boolean;
          errorCount?: number;
        }) => {
          if (backend.dialect === 'mongo') {
            await ctx.insertRawRow({
              table: ChatCollectionName,
              row: {
                _id: new Types.ObjectId(opts.id),
                chatId: opts.chatId,
                teamId: new Types.ObjectId(teamId),
                tmbId: new Types.ObjectId(tmbId),
                sourceType: ChatSourceTypeEnum.app,
                appId: new Types.ObjectId(opts.appId),
                source: ChatSourceEnum.online,
                title: '',
                ...(opts.goodFeedback ? { hasGoodFeedback: true } : {}),
                ...(opts.badFeedback ? { hasBadFeedback: true } : {}),
                errorCount: opts.errorCount ?? 0,
                createTime: opts.updateTime,
                updateTime: opts.updateTime
              }
            });
          } else {
            await ctx.insertRawRow({
              table: ChatTableName,
              row: {
                _id: opts.id,
                chat_id: Buffer.from(opts.chatId, 'utf8'),
                team_id: teamId,
                tmb_id: tmbId,
                source_type: ChatSourceTypeEnum.app,
                app_id: opts.appId,
                source: ChatSourceEnum.online,
                title: '',
                title_is_null: 0,
                has_good_feedback: opts.goodFeedback ? 1 : null,
                has_bad_feedback: opts.badFeedback ? 1 : null,
                error_count: opts.errorCount ?? 0,
                summary_llm_input_tokens: 0,
                summary_llm_output_tokens: 0,
                create_time: opts.updateTime,
                update_time: opts.updateTime
              }
            });
          }
        };
        for (const n of insertOrder) {
          await insertSortLogRow({
            appId: sortAppId,
            id: makeId(n),
            chatId: `log-${n}`,
            updateTime: sameTime,
            goodFeedback: true,
            badFeedback: true,
            errorCount: 1
          });
        }
        const sortFilter: ChatAppLogFilter = {
          appId: sortAppId,
          dateStart: new Date(sameTime.getTime() - HOUR_MS),
          dateEnd: new Date(sameTime.getTime() + HOUR_MS)
        };
        const expectedDesc = ['log-6', 'log-5', 'log-4', 'log-3', 'log-2', 'log-1'];
        // Default sort (no explicit _id) across tmbIds, good, bad, has_error filters.
        for (const extra of [
          { tmbIds: [tmbId] },
          { feedbackType: 'good' as const },
          { feedbackType: 'bad' as const },
          { errorFilter: 'has_error' as const }
        ]) {
          const pages = [
            ...(await chatRepo.listAppLogsPage({
              filter: { ...sortFilter, ...extra },
              skip: 0,
              limit: 2
            })),
            ...(await chatRepo.listAppLogsPage({
              filter: { ...sortFilter, ...extra },
              skip: 2,
              limit: 2
            })),
            ...(await chatRepo.listAppLogsPage({
              filter: { ...sortFilter, ...extra },
              skip: 4,
              limit: 2
            }))
          ];
          expect(pages.map((r) => r.chatId)).toEqual(expectedDesc);

          // Filtered export with limit splitting the same-ms group + cursor continuation.
          const exp1 = await Array.fromAsync(
            chatRepo.openAppLogExportStream({
              filter: { ...sortFilter, ...extra },
              needVersionName: false,
              needVariables: false,
              limit: 3,
              batchSize: 2
            })
          );
          expect(exp1.map((r) => r.chatId)).toEqual(['log-6', 'log-5', 'log-4']);
          const exp2 = await Array.fromAsync(
            chatRepo.openAppLogExportStream({
              filter: {
                ...sortFilter,
                ...extra,
                cursor: { id: exp1[2]!._id, timestamp: exp1[2]!.updateTime!.getTime() }
              },
              needVersionName: false,
              needVariables: false,
              limit: 3,
              batchSize: 2
            })
          );
          expect(exp2.map((r) => r.chatId)).toEqual(['log-3', 'log-2', 'log-1']);
        }
        // Default cursor page 1 -> page 2 continuation (no drops, no duplicates) for both non-monotonic & ascending inserts.
        const cursorP1 = await chatRepo.listAppLogsPage({
          filter: { ...sortFilter, tmbIds: [tmbId] },
          limit: 3
        });
        expect(cursorP1.map((r) => r.chatId)).toEqual(['log-6', 'log-5', 'log-4']);
        const cursorP2 = await chatRepo.listAppLogsPage({
          filter: {
            ...sortFilter,
            tmbIds: [tmbId],
            cursor: { id: cursorP1[2]!._id, timestamp: cursorP1[2]!.updateTime!.getTime() }
          },
          limit: 3
        });
        expect(cursorP2.map((r) => r.chatId)).toEqual(['log-3', 'log-2', 'log-1']);

        const ascAppId = createEntityId();
        for (const n of [11, 12, 13, 14, 15, 16]) {
          await insertSortLogRow({
            appId: ascAppId,
            id: makeId(n),
            chatId: `asc-${n}`,
            updateTime: sameTime
          });
        }
        const ascFilter: ChatAppLogFilter = {
          appId: ascAppId,
          dateStart: new Date(sameTime.getTime() - HOUR_MS),
          dateEnd: new Date(sameTime.getTime() + HOUR_MS),
          tmbIds: [tmbId]
        };
        const ascP1 = await chatRepo.listAppLogsPage({ filter: ascFilter, limit: 3 });
        expect(ascP1.map((r) => r.chatId)).toEqual(['asc-16', 'asc-15', 'asc-14']);
        const ascP2 = await chatRepo.listAppLogsPage({
          filter: {
            ...ascFilter,
            cursor: { id: ascP1[2]!._id, timestamp: ascP1[2]!.updateTime!.getTime() }
          },
          limit: 3
        });
        expect(ascP2.map((r) => r.chatId)).toEqual(['asc-13', 'asc-12', 'asc-11']);

        const ascNoTmb = await chatRepo.listAppLogsPage({
          filter: sortFilter,
          sort: { updateTime: 1 },
          limit: 10
        });
        expect(ascNoTmb.map((r) => r.chatId)).toEqual([
          'log-1',
          'log-2',
          'log-3',
          'log-4',
          'log-5',
          'log-6'
        ]);
        const explicitCrossSort = await chatRepo.listAppLogsPage({
          filter: sortFilter,
          sort: { updateTime: 1, _id: -1 },
          limit: 10
        });
        expect(explicitCrossSort.map((r) => r.chatId)).toEqual([
          'log-6',
          'log-5',
          'log-4',
          'log-3',
          'log-2',
          'log-1'
        ]);

        // Surround the same-ms group with newer & older rows to test leftSplit + rightSplit + firstKey === lastKey.
        await insertSortLogRow({
          appId: sortAppId,
          id: makeId(90),
          chatId: 'log-newer',
          updateTime: new Date(sameTime.getTime() + 1000)
        });
        await insertSortLogRow({
          appId: sortAppId,
          id: makeId(91),
          chatId: 'log-older',
          updateTime: new Date(sameTime.getTime() - 1000)
        });
        const surroundedFilter: ChatAppLogFilter = { ...sortFilter, tmbIds: [tmbId] };
        const innerTieSlice = await chatRepo.listAppLogsPage({
          filter: surroundedFilter,
          skip: 3,
          limit: 2
        });
        expect(innerTieSlice.map((r) => r.chatId)).toEqual(['log-4', 'log-3']);
        const fullSurrounded = [
          ...(await chatRepo.listAppLogsPage({ filter: surroundedFilter, skip: 0, limit: 3 })),
          ...(await chatRepo.listAppLogsPage({ filter: surroundedFilter, skip: 3, limit: 3 })),
          ...(await chatRepo.listAppLogsPage({ filter: surroundedFilter, skip: 6, limit: 3 }))
        ];
        expect(fullSurrounded.map((r) => r.chatId)).toEqual([
          'log-newer',
          ...expectedDesc,
          'log-older'
        ]);

        // 3. Must-Fix 1: NO_BACKSLASH_ESCAPES write -> restore default -> cross-mode byte-exact read-back.
        if (backend.dialect === 'oceanbase') {
          const obDb = getDbRuntime().getOceanBaseExecutorResolver()({
            datasource: 'main',
            useReadReplica: false
          }) as Kysely<ChatDatabase>;
          const strictChatId = 'id\\with_%_!';
          const strictTrailChatId = 'id\\with_%_! ';
          const strictUid = 'uid\\with_%_! ';
          const strictAppId = createEntityId();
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
              await chatRepo.createPublishSourceChat({
                data: {
                  sourceType: ChatSourceTypeEnum.workflowBuilder,
                  sourceId: strictAppId,
                  chatId: strictChatId,
                  teamId,
                  tmbId,
                  publishSource: { type: ChatSourceEnum.online },
                  source: ChatSourceEnum.online,
                  sourceName: 'sn\\"1\\2 ',
                  outLinkUid: strictUid,
                  appSandboxEnabled: true,
                  now: sameTime
                },
                tx: managed.session
              });
              await chatRepo.createPublishSourceChat({
                data: {
                  sourceType: ChatSourceTypeEnum.workflowBuilder,
                  sourceId: strictAppId,
                  chatId: strictTrailChatId,
                  teamId,
                  tmbId,
                  publishSource: { type: ChatSourceEnum.online },
                  source: ChatSourceEnum.online,
                  now: sameTime
                },
                tx: managed.session
              });
              expect(
                await chatRepo.finalizeRound({
                  data: {
                    sourceType: ChatSourceTypeEnum.workflowBuilder,
                    sourceId: strictAppId,
                    chatId: strictChatId,
                    teamId,
                    tmbId,
                    variables: { a: 'b\\"c\\d' },
                    metadata: { k: 'v\\"x\\y' },
                    variableList: [],
                    pluginInputs: [],
                    welcomeText: 'hi\\"\\_%_! ',
                    updateTime: new Date(sameTime.getTime() + 100),
                    llmInputTokensDelta: 1,
                    llmOutputTokensDelta: 2,
                    errorCountDelta: 0
                  },
                  tx: managed.session
                })
              ).toBe(true);
              expect(
                await chatRepo.updateInteractiveRound({
                  data: {
                    sourceType: ChatSourceTypeEnum.workflowBuilder,
                    sourceId: strictAppId,
                    chatId: strictChatId,
                    variables: { a: 'b2\\"c\\d' },
                    appSandboxEnabled: false,
                    updateTime: new Date(sameTime.getTime() + 200),
                    llmInputTokensDelta: 0,
                    llmOutputTokensDelta: 0,
                    errorCountDelta: 0
                  },
                  tx: managed.session
                })
              ).toBe(true);
              expect(
                await chatRepo.updateHistoryFields({
                  scope: {
                    sourceType: ChatSourceTypeEnum.workflowBuilder,
                    sourceId: strictAppId,
                    teamId,
                    tmbId
                  },
                  chatId: strictChatId,
                  data: {
                    title: 't\\"1\\2 ',
                    customTitle: 'ct\\"1\\2 ',
                    updateTime: new Date(sameTime.getTime() + 300)
                  },
                  tx: managed.session
                })
              ).toBe(true);
              expect(
                await chatRepo.compareAndSetWorkflowBuilderTask({
                  sourceId: strictAppId,
                  teamId,
                  tmbId,
                  chatId: strictChatId,
                  taskHashKey: 'hash_1',
                  task: { taskId: 'task\\1', payload: 'p\\"v\\z' },
                  tx: managed.session
                })
              ).toBe(true);
              expect(
                await chatRepo.clearWorkflowBuilderCurrentTask({
                  sourceId: strictAppId,
                  teamId,
                  tmbId,
                  chatId: strictChatId,
                  expectedTask: { taskId: 'task\\1', payload: 'p\\"v\\z' },
                  tx: managed.session
                })
              ).toBe(true);
            } finally {
              await managed.dispose('committed');
              await sql`SET SESSION sql_mode = ${origMode}`.execute(conn);
            }
          });
          const readBack = await chatRepo.findInitDetailBySourceChatId({
            sourceType: ChatSourceTypeEnum.workflowBuilder,
            sourceId: strictAppId,
            chatId: strictChatId
          });
          expect(readBack).not.toBeNull();
          expect(Buffer.from(readBack!.chatId, 'utf8')).toEqual(Buffer.from(strictChatId, 'utf8'));
          expect(readBack!.outLinkUid).toBe(strictUid);
          expect(readBack!.title).toBe('t\\"1\\2 ');
          expect(readBack!.customTitle).toBe('ct\\"1\\2 ');
          expect(readBack!.welcomeText).toBe('hi\\"\\_%_! ');
          expect(readBack!.variables).toEqual({ a: 'b2\\"c\\d' });
          expect(readBack!.metadata).toMatchObject({
            k: 'v\\"x\\y',
            [APP_SANDBOX_ENABLED_CHAT_METADATA_KEY]: false
          });
          const trailBack = await chatRepo.findInitDetailBySourceChatId({
            sourceType: ChatSourceTypeEnum.workflowBuilder,
            sourceId: strictAppId,
            chatId: strictTrailChatId
          });
          expect(trailBack).not.toBeNull();
          expect(trailBack!._id).not.toBe(readBack!._id);
        }
      });

      if (backend.dialect === 'oceanbase') {
        it('uses fg_chats_src_app_chat_u without sort or full scan on interleaved whole-source paged deletes', async () => {
          const obDb = getDbRuntime().getOceanBaseExecutorResolver()({
            datasource: 'main',
            useReadReplica: false
          }) as Kysely<ChatDatabase>;
          const targetTeamId = createEntityId();
          const tmbId = createEntityId();
          const targetAppId = createEntityId();
          const sameTenantOtherAppId = createEntityId();
          const otherTeamId = createEntityId();
          const otherTeamAppId = createEntityId();
          const now = new Date('2026-12-01T00:00:00.000Z');

          const makeRow = (teamId: string, appId: string, chatId: string) => ({
            _id: createEntityId(),
            chat_id: Buffer.from(chatId, 'utf8'),
            team_id: teamId,
            tmb_id: tmbId,
            source_type: ChatSourceTypeEnum.app,
            app_id: appId,
            source: ChatSourceEnum.online,
            title: '',
            title_is_null: 0,
            custom_title: null,
            custom_title_is_null: 0,
            source_name: null,
            source_name_is_null: 0,
            out_link_uid: null,
            out_link_uid_is_null: 0,
            top: 0,
            create_time: now,
            update_time: now,
            error_count: 0,
            summary_llm_input_tokens: 0,
            summary_llm_output_tokens: 0
          });

          const rows: Array<ReturnType<typeof makeRow>> = [];
          const totalTarget = 4001;
          const totalSameTenantOther = 600;
          const totalOtherTenant = 4005;
          for (let i = 0; i < Math.max(totalTarget, totalOtherTenant); i++) {
            if (i < totalTarget) {
              rows.push(makeRow(targetTeamId, targetAppId, `ws-target-${i}`));
            }
            if (i < totalSameTenantOther) {
              rows.push(makeRow(targetTeamId, sameTenantOtherAppId, `ws-other-src-${i}`));
            }
            if (i < totalOtherTenant) {
              rows.push(makeRow(otherTeamId, otherTeamAppId, `ws-other-tenant-${i}`));
            }
          }
          for (let i = 0; i < rows.length; i += 400) {
            await obDb
              .insertInto(ChatTableName)
              .values(rows.slice(i, i + 400))
              .execute();
          }
          await sql`ANALYZE TABLE chats`.execute(obDb);

          const capture = createOceanBaseExplainCapture({
            executor: obDb,
            repoToken: ChatRepoToken
          });
          const page1 = await capture.captureNonTx(async () => {
            expect(
              await chatRepo.deleteBySource({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: targetAppId,
                limit: 2000
              })
            ).toBe(2000);
          });
          const page2 = await capture.captureNonTx(async () => {
            expect(
              await chatRepo.deleteBySource({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: targetAppId,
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
            expect(plan, qSql).toMatch(/fg_chats_src_app_chat_u/i);
            expect(plan, qSql).not.toMatch(/TOP-N SORT|\bSORT\b/i);
          }

          const countByApp = async (appId: string) => {
            const res = await obDb
              .selectFrom(ChatTableName)
              .select((eb) => eb.fn.countAll<string>().as('cnt'))
              .where('app_id', '=', appId)
              .executeTakeFirstOrThrow();
            return Number(res.cnt);
          };
          expect(await countByApp(targetAppId)).toBe(1);
          expect(await countByApp(sameTenantOtherAppId)).toBe(totalSameTenantOther);
          expect(await countByApp(otherTeamAppId)).toBe(totalOtherTenant);

          // Single & multi chatIds deleteBySource EXPLAIN must not regress.
          const chatIdAppId = createEntityId();
          await obDb
            .insertInto(ChatTableName)
            .values([
              makeRow(targetTeamId, chatIdAppId, 'cid-1'),
              makeRow(targetTeamId, chatIdAppId, 'cid-2'),
              makeRow(targetTeamId, chatIdAppId, 'cid-3')
            ])
            .execute();
          const cidCaptured = await capture.captureNonTx(async () => {
            expect(
              await chatRepo.deleteBySource({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: chatIdAppId,
                chatIds: ['cid-1'],
                limit: 10
              })
            ).toBe(1);
            expect(
              await chatRepo.deleteBySource({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: chatIdAppId,
                chatIds: ['cid-2', 'cid-3'],
                limit: 10
              })
            ).toBe(2);
          });
          const cidPlans = await capture.explainQueries(cidCaptured);
          expect(cidPlans.length).toBeGreaterThanOrEqual(4);
          const cidSelectPlans = cidPlans.filter(({ sql: qSql }) => /^\s*select\b/i.test(qSql));
          const cidDeletePlans = cidPlans.filter(({ sql: qSql }) => /^\s*delete\b/i.test(qSql));
          expect(cidSelectPlans.length).toBeGreaterThanOrEqual(2);
          expect(cidDeletePlans.length).toBeGreaterThanOrEqual(2);
          for (const { sql: qSql, plan } of cidSelectPlans) {
            expect(plan, qSql).not.toMatch(/TABLE FULL SCAN/i);
            expect(plan, qSql).toMatch(/fg_chats_src_app_chat_u/i);
          }
          for (const { sql: qSql, plan } of cidDeletePlans) {
            expect(plan, qSql).not.toMatch(/TABLE FULL SCAN/i);
            expect(plan, qSql).toMatch(/TABLE GET\|chats\b/i);
            expect(plan, qSql).toMatch(/range_key\(\[chats\._id\]\)/i);
          }
        }, 120_000);
      }

      it('validates listExpiredForCleanup cursors, projects only metadata.originIp, enforces PAD SPACE on sources/publishSourceType, and hydrates multi-shard log pages minimally', async () => {
        const chatRepo = injectRepo(ChatRepoToken);
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const appId = createEntityId();
        const now = new Date('2026-10-15T12:00:00.000Z');

        // 1. listExpiredForCleanup cursor validation matches applyKeysetCursor (throws RangeError / ZodError).
        await expect(
          chatRepo.listExpiredForCleanup({
            teamId,
            before: now,
            after: { _id: 'not-a-valid-id', updateTime: now }
          })
        ).rejects.toThrow(RangeError);
        await expect(
          chatRepo.listExpiredForCleanup({
            teamId,
            before: now,
            after: { _id: createEntityId(), updateTime: new Date('invalid') }
          })
        ).rejects.toThrow(RangeError);

        // 2. metadata.originIp projection parity + strips huge extra metadata keys.
        const seedMeta = async (
          chatId: string,
          updateOffsetMs: number,
          metadata: Record<string, unknown> | null
        ) => {
          const updateTime = new Date(now.getTime() + updateOffsetMs);
          await chatRepo.createPublishSourceChat({
            data: {
              sourceType: ChatSourceTypeEnum.app,
              sourceId: appId,
              chatId,
              teamId,
              tmbId,
              publishSource: { type: ChatSourceEnum.online },
              source: ChatSourceEnum.online,
              now: updateTime
            }
          });
          if (metadata !== null) {
            await chatRepo.finalizeRound({
              data: {
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatId,
                teamId,
                tmbId,
                variables: {},
                metadata,
                updateTime,
                llmInputTokensDelta: 0,
                llmOutputTokensDelta: 0,
                errorCountDelta: 0
              }
            });
          }
        };
        await seedMeta('meta-str', 1, { originIp: '123', extra: 'secret-large' });
        await seedMeta('meta-num', 2, { originIp: 123, extra: 'secret-large' });
        await seedMeta('meta-null-ip', 3, { originIp: null, extra: 'secret-large' });
        await seedMeta('meta-empty', 4, { extra: 'secret-large' });
        await seedMeta('meta-none', 5, null);

        const filter: ChatAppLogFilter = {
          appId,
          dateStart: new Date(now.getTime() - HOUR_MS),
          dateEnd: new Date(now.getTime() + HOUR_MS)
        };
        const pageRows = await chatRepo.listAppLogsPage({ filter, limit: 10 });
        const pageByChat = new Map(pageRows.map((row) => [row.chatId, row]));
        expect(pageByChat.get('meta-str')?.originIp).toBe('123');
        expect(pageByChat.get('meta-num')?.originIp).toBe(123);
        expect(pageByChat.get('meta-null-ip')?.originIp).toBeNull();
        expect(Object.hasOwn(pageByChat.get('meta-empty')!, 'originIp')).toBe(false);
        expect(Object.hasOwn(pageByChat.get('meta-none')!, 'originIp')).toBe(false);

        const exportedRows = await Array.fromAsync(
          chatRepo.openAppLogExportStream({
            filter,
            needVersionName: false,
            needVariables: false,
            batchSize: 10
          })
        );
        const expByChat = new Map(exportedRows.map((row) => [row.chatId, row]));
        expect(expByChat.get('meta-str')?.metadata).toEqual({ originIp: '123' });
        expect(expByChat.get('meta-num')?.metadata).toEqual({ originIp: 123 });
        expect(expByChat.get('meta-null-ip')?.metadata).toEqual({ originIp: null });
        expect(expByChat.get('meta-empty')?.metadata).toEqual({});
        expect(Object.hasOwn(expByChat.get('meta-str')!.metadata!, 'extra')).toBe(false);

        // 3. PAD SPACE exact matching on sources / publishSourceType.
        const paddedSource = `${ChatSourceEnum.online} ` as ChatSourceEnum;
        expect(
          await chatRepo.listAppLogsPage({ filter: { ...filter, sources: [paddedSource] } })
        ).toEqual([]);
        expect(
          await chatRepo.listHistoryPage({
            scope: {
              sourceType: ChatSourceTypeEnum.app,
              sourceId: appId,
              teamId,
              tmbId,
              publishSourceType: paddedSource
            }
          })
        ).toEqual({ list: [], total: 0 });
        expect(
          await chatRepo.listHistoryPage({
            scope: {
              sourceType: ChatSourceTypeEnum.app,
              sourceId: appId,
              teamId,
              tmbId,
              sources: [paddedSource]
            }
          })
        ).toEqual({ list: [], total: 0 });

        // 4. Multi-shard listAppLogsPage (>500 tmbIds) fetches bounded key batches per shard, hydrates only winning IDs, and survives deep offsets.
        const multiTmbIds = [tmbId, ...Array.from({ length: 500 }, () => createEntityId())];
        if (backend.dialect === 'oceanbase') {
          const obDb = getDbRuntime().getOceanBaseExecutorResolver()({
            datasource: 'main',
            useReadReplica: false
          }) as Kysely<ChatDatabase>;
          await sql`ANALYZE TABLE chats`.execute(obDb);
          const capture = createOceanBaseExplainCapture({
            executor: obDb,
            repoToken: ChatRepoToken
          });
          const captured = await capture.captureNonTx(async () => {
            const multiRows = await chatRepo.listAppLogsPage({
              filter: { ...filter, tmbIds: multiTmbIds },
              skip: 1,
              limit: 2
            });
            expect(multiRows.map((row) => row.chatId)).toEqual(['meta-empty', 'meta-null-ip']);
            expect(multiRows[1]?.originIp).toBeNull();
          });
          expect(captured).toHaveLength(3);
          expect(captured[0]!.sql).toMatch(/^\s*select\s+`_id`,\s*`update_time`/i);
          expect(captured[1]!.sql).toMatch(/^\s*select\s+`_id`,\s*`update_time`/i);
          expect(captured[2]!.sql).not.toMatch(/,\s*`metadata`\s*(?:,|\bfrom\b)/i);
          expect(captured[2]!.sql).toMatch(/JSON_EXTRACT\(metadata,\s*'\$\.originIp'\)/i);
          expect(captured[2]!.sql).toMatch(/`_id`\s+in\s*\(/i);
          expect(captured[2]!.sql).toMatch(/`app_id`\s*=\s*\?/i);
          expect(captured[2]!.parameters.length).toBeLessThanOrEqual(1000);
          const multiPlans = await capture.explainQueries(captured);
          for (const { sql: qSql, plan } of multiPlans) {
            expect(plan, qSql).not.toMatch(/TABLE FULL SCAN/i);
          }
          expect(multiPlans[0]!.plan).toMatch(/fg_chats_app_utime_id|fg_chats_app_tmb_utime/i);
          expect(multiPlans[1]!.plan).toMatch(/fg_chats_app_utime_id|fg_chats_app_tmb_utime/i);
          expect(multiPlans[2]!.plan).toMatch(/range_key\(\[chats\._id\]\)/i);

          // Deep-offset multi-shard regression: bounded SQL LIMIT <= 1000, zero RangeError, interleaved shards, exact page rows.
          const deepAppId = createEntityId();
          const shard1TmbId = multiTmbIds[500]!;
          const deepBaseMs = now.getTime() - 10_000_000;
          const deepRows = Array.from({ length: 1250 }, (_, i) => ({
            _id: createEntityId(),
            chat_id: Buffer.from(`deep-${i}`, 'utf8'),
            team_id: teamId,
            tmb_id: i % 6 === 0 ? shard1TmbId : tmbId,
            source_type: ChatSourceTypeEnum.app,
            app_id: deepAppId,
            source: ChatSourceEnum.online,
            title: '',
            title_is_null: 0,
            error_count: 0,
            summary_llm_input_tokens: 0,
            summary_llm_output_tokens: 0,
            create_time: new Date(deepBaseMs + i * 1000),
            update_time: new Date(deepBaseMs + i * 1000)
          }));
          // Seed minority selectivity background noise so SeekDB CBO chooses index scans over full scan.
          const deepNoiseRows = Array.from({ length: 2500 }, (_, i) => ({
            _id: createEntityId(),
            chat_id: Buffer.from(`deep-noise-${i}`, 'utf8'),
            team_id: createEntityId(),
            tmb_id: createEntityId(),
            source_type: ChatSourceTypeEnum.app,
            app_id: createEntityId(),
            source: ChatSourceEnum.online,
            title: '',
            title_is_null: 0,
            error_count: 0,
            summary_llm_input_tokens: 0,
            summary_llm_output_tokens: 0,
            create_time: new Date(deepBaseMs + i * 1000),
            update_time: new Date(deepBaseMs + i * 1000)
          }));
          for (const batch of [deepRows, deepNoiseRows]) {
            for (let i = 0; i < batch.length; i += 250) {
              await obDb
                .insertInto(ChatTableName)
                .values(batch.slice(i, i + 250))
                .execute();
            }
          }
          await sql`ANALYZE TABLE chats`.execute(obDb);
          const deepFilter: ChatAppLogFilter = {
            appId: deepAppId,
            dateStart: new Date(deepBaseMs - HOUR_MS),
            dateEnd: new Date(deepBaseMs + 20_000_000),
            tmbIds: multiTmbIds
          };
          const deepCaptured = await capture.captureNonTx(async () => {
            const deepPage = await chatRepo.listAppLogsPage({
              filter: deepFilter,
              skip: 1200,
              limit: 5
            });
            expect(deepPage.map((row) => row.chatId)).toEqual([
              'deep-49',
              'deep-48',
              'deep-47',
              'deep-46',
              'deep-45'
            ]);
          });
          const deepKeyQueries = deepCaptured.filter((q) =>
            /^\s*select\s+`_id`,\s*`update_time`/i.test(q.sql)
          );
          expect(deepKeyQueries.length).toBeGreaterThanOrEqual(3);
          for (const q of deepKeyQueries) {
            const limitParam = q.parameters[q.parameters.length - 1];
            expect(Number(limitParam)).toBeLessThanOrEqual(1000);
          }
          const deepHydrateQueries = deepCaptured.filter(
            (q) => !/^\s*select\s+`_id`,\s*`update_time`/i.test(q.sql)
          );
          expect(deepHydrateQueries).toHaveLength(2);
          for (const hq of deepHydrateQueries) {
            expect(hq.sql).toMatch(/`_id`\s+in\s*\(/i);
            expect(hq.sql).toMatch(/`app_id`\s*=\s*\?/i);
            expect(hq.parameters.length).toBeLessThanOrEqual(1000);
          }
          const deepPlans = await capture.explainQueries([
            ...deepKeyQueries,
            ...deepHydrateQueries
          ]);
          for (const keyPlan of deepPlans.slice(0, deepKeyQueries.length)) {
            expect(keyPlan.plan, keyPlan.sql).not.toMatch(/TABLE FULL SCAN/i);
            expect(keyPlan.plan, keyPlan.sql).toMatch(
              /fg_chats_app_utime_id|fg_chats_app_tmb_utime/i
            );
          }
          for (const hydratePlan of deepPlans.slice(deepKeyQueries.length)) {
            expect(hydratePlan.plan, hydratePlan.sql).not.toMatch(/TABLE FULL SCAN/i);
            expect(hydratePlan.plan, hydratePlan.sql).toMatch(/range_key\(\[chats\._id\]\)/i);
          }

          // Extreme offset (130,000) must not throw RangeError or send LIMIT = skip + limit.
          const extremeCaptured = await capture.captureNonTx(async () => {
            expect(
              await chatRepo.listAppLogsPage({
                filter: deepFilter,
                skip: 130_000,
                limit: 20
              })
            ).toEqual([]);
          });
          for (const q of extremeCaptured) {
            const limitParam = q.parameters[q.parameters.length - 1];
            expect(Number(limitParam)).toBeLessThanOrEqual(1000);
          }

          // Trailing-space publish_source_type isolation under VARBINARY(256) + CAS guard read parity.
          const pubTestAppId = createEntityId();
          const pubTestId = createEntityId();
          const pubExactId = createEntityId();
          const pubPadId = createEntityId();
          await ctx.insertRawRow({
            table: ChatTableName,
            row: {
              _id: pubExactId,
              chat_id: Buffer.from('pub-exact', 'utf8'),
              team_id: teamId,
              tmb_id: tmbId,
              source_type: ChatSourceTypeEnum.app,
              app_id: pubTestAppId,
              source: ChatSourceEnum.share,
              publish_source_type: Buffer.from(ChatSourceEnum.share, 'utf8'),
              publish_source_id: pubTestId,
              out_link_uid: Buffer.from('pub-u1', 'utf8'),
              title: '',
              title_is_null: 0,
              error_count: 0,
              summary_llm_input_tokens: 0,
              summary_llm_output_tokens: 0,
              create_time: now,
              update_time: now
            }
          });
          await ctx.insertRawRow({
            table: ChatTableName,
            row: {
              _id: pubPadId,
              chat_id: Buffer.from('pub-padded', 'utf8'),
              team_id: teamId,
              tmb_id: tmbId,
              source_type: ChatSourceTypeEnum.app,
              app_id: pubTestAppId,
              source: ChatSourceEnum.share,
              publish_source_type: Buffer.from(`${ChatSourceEnum.share} `, 'utf8'),
              publish_source_id: pubTestId,
              out_link_uid: Buffer.from('pub-u1', 'utf8'),
              title: '',
              title_is_null: 0,
              error_count: 0,
              summary_llm_input_tokens: 0,
              summary_llm_output_tokens: 0,
              create_time: now,
              update_time: now
            }
          });
          const exactHist = await chatRepo.listHistoryPage({
            scope: {
              sourceType: ChatSourceTypeEnum.app,
              sourceId: pubTestAppId,
              publishSourceType: ChatSourceEnum.share,
              publishSourceId: pubTestId,
              outLinkUid: 'pub-u1'
            }
          });
          expect(exactHist.list.map((row) => row.chatId)).toEqual(['pub-exact']);
          expect(
            await chatRepo.compareAndSetPublishSource({
              data: {
                id: pubExactId,
                teamId,
                guardMode: 'publishSourceAndUser',
                expectedPublishSource: { type: ChatSourceEnum.share, id: pubTestId },
                expectedOutLinkUid: 'pub-u1',
                sourceType: ChatSourceTypeEnum.app,
                sourceId: pubTestAppId,
                chatId: 'pub-exact',
                tmbId,
                publishSource: { type: ChatSourceEnum.online },
                source: ChatSourceEnum.online,
                now
              }
            })
          ).toBe(true);
          expect(
            await chatRepo.compareAndSetPublishSource({
              data: {
                id: pubPadId,
                teamId,
                guardMode: 'publishSourceAndUser',
                expectedPublishSource: { type: ChatSourceEnum.share, id: pubTestId },
                expectedOutLinkUid: 'pub-u1',
                sourceType: ChatSourceTypeEnum.app,
                sourceId: pubTestAppId,
                chatId: 'pub-padded',
                tmbId,
                publishSource: { type: ChatSourceEnum.online },
                source: ChatSourceEnum.online,
                now
              }
            })
          ).toBe(false);
        } else {
          const multiRows = await chatRepo.listAppLogsPage({
            filter: { ...filter, tmbIds: multiTmbIds },
            skip: 1,
            limit: 2
          });
          expect(multiRows.map((row) => row.chatId)).toEqual(['meta-empty', 'meta-null-ip']);
        }
      }, 120_000);

      it('streams filtered app log exports across tie-group boundaries with bounded queries and exact parity', async () => {
        const chatRepo = injectRepo(ChatRepoToken);
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const exportAppId = createEntityId();
        const baseTime = new Date('2026-12-10T10:00:00.000Z');
        const idPrefix = createEntityId().slice(0, 16);
        const makeId = (n: number) => `${idPrefix}${n.toString(16).padStart(8, '0')}`;

        const insertExportRow = async (opts: {
          id: string;
          chatId: string;
          updateTime: Date;
          variables: Record<string, unknown>;
        }) => {
          if (backend.dialect === 'mongo') {
            await ctx.insertRawRow({
              table: ChatCollectionName,
              row: {
                _id: new Types.ObjectId(opts.id),
                chatId: opts.chatId,
                teamId: new Types.ObjectId(teamId),
                tmbId: new Types.ObjectId(tmbId),
                sourceType: ChatSourceTypeEnum.app,
                appId: new Types.ObjectId(exportAppId),
                source: ChatSourceEnum.online,
                title: '',
                variables: opts.variables,
                errorCount: 0,
                createTime: opts.updateTime,
                updateTime: opts.updateTime
              }
            });
          } else {
            await ctx.insertRawRow({
              table: ChatTableName,
              row: {
                _id: opts.id,
                chat_id: Buffer.from(opts.chatId, 'utf8'),
                team_id: teamId,
                tmb_id: tmbId,
                source_type: ChatSourceTypeEnum.app,
                app_id: exportAppId,
                source: ChatSourceEnum.online,
                title: '',
                title_is_null: 0,
                variables: sqlOceanBaseJson(opts.variables),
                error_count: 0,
                summary_llm_input_tokens: 0,
                summary_llm_output_tokens: 0,
                create_time: opts.updateTime,
                update_time: opts.updateTime
              }
            });
          }
        };

        await insertExportRow({
          id: makeId(90),
          chatId: 'exp-newer',
          updateTime: new Date(baseTime.getTime() + 1000),
          variables: { tag: 'newer' }
        });
        for (const n of [4, 1, 6, 2, 5, 3]) {
          await insertExportRow({
            id: makeId(n),
            chatId: `exp-tie-${n}`,
            updateTime: baseTime,
            variables: { tag: `tie-${n}` }
          });
        }
        await insertExportRow({
          id: makeId(80),
          chatId: 'exp-older-1',
          updateTime: new Date(baseTime.getTime() - 1000),
          variables: { tag: 'older-1' }
        });
        await insertExportRow({
          id: makeId(70),
          chatId: 'exp-older-2',
          updateTime: new Date(baseTime.getTime() - 2000),
          variables: { tag: 'older-2' }
        });

        const filter: ChatAppLogFilter = {
          appId: exportAppId,
          dateStart: new Date(baseTime.getTime() - HOUR_MS),
          dateEnd: new Date(baseTime.getTime() + HOUR_MS),
          tmbIds: [tmbId]
        };

        const runExport = (opts: {
          limit: number;
          batchSize: number;
          cursor?: ChatAppLogFilter['cursor'];
        }) =>
          Array.fromAsync(
            chatRepo.openAppLogExportStream({
              filter: opts.cursor ? { ...filter, cursor: opts.cursor } : filter,
              needVersionName: false,
              needVariables: true,
              limit: opts.limit,
              batchSize: opts.batchSize
            })
          );

        expect((await runExport({ limit: 1, batchSize: 2 })).map((r) => r.chatId)).toEqual([
          'exp-newer'
        ]);
        const top3 = await runExport({ limit: 3, batchSize: 2 });
        expect(top3.map((r) => r.chatId)).toEqual(['exp-newer', 'exp-tie-6', 'exp-tie-5']);
        expect(top3.map((r) => r.variables)).toEqual([
          { tag: 'newer' },
          { tag: 'tie-6' },
          { tag: 'tie-5' }
        ]);
        expect((await runExport({ limit: 5, batchSize: 2 })).map((r) => r.chatId)).toEqual([
          'exp-newer',
          'exp-tie-6',
          'exp-tie-5',
          'exp-tie-4',
          'exp-tie-3'
        ]);
        const fullRows = await runExport({ limit: 20, batchSize: 2 });
        expect(fullRows.map((r) => r.chatId)).toEqual([
          'exp-newer',
          'exp-tie-6',
          'exp-tie-5',
          'exp-tie-4',
          'exp-tie-3',
          'exp-tie-2',
          'exp-tie-1',
          'exp-older-1',
          'exp-older-2'
        ]);
        const afterTie5 = await runExport({
          limit: 3,
          batchSize: 2,
          cursor: { id: top3[2]!._id, timestamp: baseTime.getTime() }
        });
        expect(afterTie5.map((r) => r.chatId)).toEqual(['exp-tie-4', 'exp-tie-3', 'exp-tie-2']);

        const earlyStream = chatRepo.openAppLogExportStream({
          filter,
          needVersionName: false,
          needVariables: true,
          limit: 5,
          batchSize: 2
        });
        const earlyIds: string[] = [];
        for await (const row of earlyStream) {
          earlyIds.push(row.chatId);
          await earlyStream.close();
        }
        expect(earlyIds).toEqual(['exp-newer']);

        if (backend.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<ChatMongoDoc, Model<ChatMongoDoc>>(
            chatMongoCollection
          );
          const origFind = model.find.bind(model) as (...args: unknown[]) => unknown;
          const findCalls: unknown[][] = [];
          const findSpy = vi.spyOn(model, 'find').mockImplementation((...args: unknown[]) => {
            findCalls.push(args);
            return origFind(...args) as ReturnType<typeof model.find>;
          });
          try {
            const spyRows = await runExport({ limit: 3, batchSize: 2 });
            expect(spyRows.map((r) => r.chatId)).toEqual(['exp-newer', 'exp-tie-6', 'exp-tie-5']);
            // Window (keys only), prefix hydrate (1 row), tie-group keys ({ _id: 1 }), tie-group hydrate (2 rows).
            expect(findCalls).toHaveLength(4);
            expect(findCalls[0]?.[1]).toEqual({ _id: 1, updateTime: 1 });
            expect(findCalls[2]?.[1]).toEqual({ _id: 1 });
            expect(findCalls[1]?.[1]).toMatchObject({ variables: 1 });
            expect(findCalls[3]?.[1]).toMatchObject({ variables: 1 });
          } finally {
            findSpy.mockRestore();
          }
        }
      });

      if (backend.dialect === 'mongo') {
        it('handles a 100,001-row same-ms filtered export with small limit and keeps error-filter early stop', async () => {
          const chatRepo = injectRepo(ChatRepoToken);
          const model = getDbRuntime().bindMongoModel<ChatMongoDoc, Model<ChatMongoDoc>>(
            chatMongoCollection
          );
          const teamId = createEntityId();
          const tmbId = createEntityId();
          const hugeAppId = createEntityId();
          const errAppId = createEntityId();
          const hugeTime = new Date('2026-12-11T12:00:00.000Z');
          const prefix = createEntityId().slice(0, 16);
          const makeSeqId = (n: number) => `${prefix}${n.toString(16).padStart(8, '0')}`;
          const teamOid = new Types.ObjectId(teamId);
          const tmbOid = new Types.ObjectId(tmbId);
          const hugeAppOid = new Types.ObjectId(hugeAppId);
          const errAppOid = new Types.ObjectId(errAppId);

          try {
            const totalSameMs = 100_001;
            const insertChunkSize = 10_000;
            for (let start = 0; start < totalSameMs; start += insertChunkSize) {
              const end = Math.min(totalSameMs, start + insertChunkSize);
              const batch = Array.from({ length: end - start }, (_, offset) => {
                const idx = start + offset;
                return {
                  _id: new Types.ObjectId(makeSeqId(idx)),
                  chatId: `huge-${idx}`,
                  teamId: teamOid,
                  tmbId: tmbOid,
                  sourceType: ChatSourceTypeEnum.app,
                  appId: hugeAppOid,
                  source: ChatSourceEnum.online,
                  title: '',
                  variables: { pad: 'v' },
                  errorCount: 0,
                  createTime: hugeTime,
                  updateTime: hugeTime
                };
              });
              await model.collection.insertMany(batch, { ordered: false });
            }
            await model.collection.insertMany(
              [
                {
                  _id: new Types.ObjectId(makeSeqId(totalSameMs + 1)),
                  chatId: 'huge-older-1',
                  teamId: teamOid,
                  tmbId: tmbOid,
                  sourceType: ChatSourceTypeEnum.app,
                  appId: hugeAppOid,
                  source: ChatSourceEnum.online,
                  title: '',
                  variables: { pad: 'old-1' },
                  errorCount: 0,
                  createTime: new Date(hugeTime.getTime() - 1000),
                  updateTime: new Date(hugeTime.getTime() - 1000)
                },
                {
                  _id: new Types.ObjectId(makeSeqId(totalSameMs + 2)),
                  chatId: 'huge-older-2',
                  teamId: teamOid,
                  tmbId: tmbOid,
                  sourceType: ChatSourceTypeEnum.app,
                  appId: hugeAppOid,
                  source: ChatSourceEnum.online,
                  title: '',
                  variables: { pad: 'old-2' },
                  errorCount: 0,
                  createTime: new Date(hugeTime.getTime() - 2000),
                  updateTime: new Date(hugeTime.getTime() - 2000)
                }
              ],
              { ordered: false }
            );

            const hugeFilter: ChatAppLogFilter = {
              appId: hugeAppId,
              dateStart: new Date(hugeTime.getTime() - HOUR_MS),
              dateEnd: new Date(hugeTime.getTime() + HOUR_MS),
              tmbIds: [tmbId]
            };

            const origFind1 = model.find.bind(model) as (...args: unknown[]) => unknown;
            const findCalls: unknown[][] = [];
            const findSpy = vi.spyOn(model, 'find').mockImplementation((...args: unknown[]) => {
              findCalls.push(args);
              return origFind1(...args) as ReturnType<typeof model.find>;
            });
            try {
              const limit1 = await Array.fromAsync(
                chatRepo.openAppLogExportStream({
                  filter: hugeFilter,
                  needVersionName: false,
                  needVariables: true,
                  limit: 1,
                  batchSize: 1000
                })
              );
              expect(limit1.map((r) => r.chatId)).toEqual(['huge-100000']);
              expect(limit1[0]?.variables).toEqual({ pad: 'v' });
              expect(findCalls).toHaveLength(3);
              expect(findCalls[0]?.[1]).toEqual({ _id: 1, updateTime: 1 });
              expect(findCalls[1]?.[1]).toEqual({ _id: 1 });
              const hydrateFilter1 = findCalls[2]?.[0] as {
                $and?: Array<{ _id?: { $in?: unknown[] } }>;
              };
              expect(hydrateFilter1.$and).toHaveLength(2);
              expect(hydrateFilter1.$and?.[1]?._id?.$in).toHaveLength(1);
            } finally {
              findSpy.mockRestore();
            }

            const limit3 = await Array.fromAsync(
              chatRepo.openAppLogExportStream({
                filter: hugeFilter,
                needVersionName: false,
                needVariables: true,
                limit: 3,
                batchSize: 1000
              })
            );
            expect(limit3.map((r) => r.chatId)).toEqual([
              'huge-100000',
              'huge-99999',
              'huge-99998'
            ]);

            await model.collection.insertOne({
              _id: new Types.ObjectId(makeSeqId(totalSameMs + 3)),
              chatId: 'huge-newer',
              teamId: teamOid,
              tmbId: tmbOid,
              sourceType: ChatSourceTypeEnum.app,
              appId: hugeAppOid,
              source: ChatSourceEnum.online,
              title: '',
              variables: { pad: 'newer' },
              errorCount: 0,
              createTime: new Date(hugeTime.getTime() + 1000),
              updateTime: new Date(hugeTime.getTime() + 1000)
            });

            const withNewer = await Array.fromAsync(
              chatRepo.openAppLogExportStream({
                filter: hugeFilter,
                needVersionName: false,
                needVariables: true,
                limit: 3,
                batchSize: 1000
              })
            );
            expect(withNewer.map((r) => r.chatId)).toEqual([
              'huge-newer',
              'huge-100000',
              'huge-99999'
            ]);

            // Early close after yielding the prefix row must not query the 100,001-row tie group.
            const closeSpy = vi.spyOn(model, 'find');
            try {
              const stream = chatRepo.openAppLogExportStream({
                filter: hugeFilter,
                needVersionName: false,
                needVariables: true,
                limit: 3,
                batchSize: 1000
              });
              const got: string[] = [];
              for await (const row of stream) {
                got.push(row.chatId);
                await stream.close();
              }
              expect(got).toEqual(['huge-newer']);
              expect(closeSpy.mock.calls).toHaveLength(2);
            } finally {
              closeSpy.mockRestore();
            }

            // Dispersed error-filter early-stop plan regression (10,000 normal + 1,000 error, limit=7).
            const totalErrDataset = 11_000;
            const errStartMs = hugeTime.getTime() - 20_000_000;
            for (let start = 0; start < totalErrDataset; start += 5_500) {
              const end = Math.min(totalErrDataset, start + 5_500);
              const batch = Array.from({ length: end - start }, (_, offset) => {
                const idx = start + offset;
                const ts = new Date(errStartMs + idx * 1000);
                return {
                  _id: new Types.ObjectId(),
                  chatId: `err-ds-${idx}`,
                  teamId: teamOid,
                  tmbId: tmbOid,
                  sourceType: ChatSourceTypeEnum.app,
                  appId: errAppOid,
                  source: ChatSourceEnum.online,
                  title: '',
                  errorCount: idx % 11 === 10 ? 1 : 0,
                  createTime: ts,
                  updateTime: ts
                };
              });
              await model.collection.insertMany(batch, { ordered: false });
            }

            const errFilter: ChatAppLogFilter = {
              appId: errAppId,
              dateStart: new Date(errStartMs - 1000),
              dateEnd: new Date(errStartMs + totalErrDataset * 1000 + 1000),
              errorFilter: 'has_error'
            };
            let capturedFilter: FilterQuery<ChatMongoDoc> | undefined;
            let capturedProjection: ProjectionType<ChatMongoDoc> | undefined;
            let capturedSort: Record<string, 1 | -1> | undefined;
            let capturedLimit: number | undefined;
            const origFind = model.find.bind(model) as (...args: unknown[]) => unknown;
            const errSpy = vi.spyOn(model, 'find').mockImplementation((...args: unknown[]) => {
              const isFirst = capturedFilter === undefined;
              if (isFirst) {
                capturedFilter = args[0] as FilterQuery<ChatMongoDoc>;
                capturedProjection = args[1] as ProjectionType<ChatMongoDoc>;
              }
              const q = origFind(...args) as {
                sort: (s: Record<string, 1 | -1>) => unknown;
                limit: (n: number) => unknown;
              };
              if (isFirst) {
                const origSort = q.sort.bind(q);
                q.sort = (s) => {
                  capturedSort = s;
                  return origSort(s);
                };
                const origLimit = q.limit.bind(q);
                q.limit = (n) => {
                  capturedLimit = n;
                  return origLimit(n);
                };
              }
              return q as ReturnType<typeof model.find>;
            });
            let exportedErrIds: string[] = [];
            try {
              const rows = await Array.fromAsync(
                chatRepo.openAppLogExportStream({
                  filter: errFilter,
                  needVersionName: false,
                  needVariables: false,
                  limit: 7,
                  batchSize: 1000
                })
              );
              exportedErrIds = rows.map((r) => r.chatId);
            } finally {
              errSpy.mockRestore();
            }
            expect(exportedErrIds).toEqual([
              'err-ds-10999',
              'err-ds-10988',
              'err-ds-10977',
              'err-ds-10966',
              'err-ds-10955',
              'err-ds-10944',
              'err-ds-10933'
            ]);
            expect(capturedLimit).toBe(8);
            const rawErrExplain = await model
              .find(capturedFilter!, capturedProjection!)
              .sort(capturedSort!)
              .limit(capturedLimit!)
              .explain('executionStats');
            const errPlan = inspectMongoExplainResult(rawErrExplain);
            expect(errPlan.hasCollscan).toBe(false);
            expect(errPlan.hasSort).toBe(false);
            expect(errPlan.explain.executionStats.totalDocsExamined).toBeLessThan(200);
          } finally {
            await model.collection.deleteMany({ appId: { $in: [hugeAppOid, errAppOid] } });
          }
        }, 120_000);

        it('skips concurrently mutated rows during Mongo filtered app log export hydration', async () => {
          const chatRepo = injectRepo(ChatRepoToken);
          const model = getDbRuntime().bindMongoModel<ChatMongoDoc, Model<ChatMongoDoc>>(
            chatMongoCollection
          );
          const teamId = createEntityId();
          const tmbId = createEntityId();
          const appId = createEntityId();
          const baseMs = Date.parse('2026-12-12T00:00:00.000Z');
          const atSec = (sec: number) => new Date(baseMs + sec * 1000);
          const dateStart = atSec(0);
          const dateEnd = atSec(100); // 00:01:40Z

          const seedScenario = async (
            rows: Array<{
              chatId: string;
              updateTime: Date;
              variables: Record<string, unknown>;
              hasGoodFeedback?: boolean;
            }>
          ) => {
            await model.collection.deleteMany({ appId: new Types.ObjectId(appId) });
            await model.collection.insertMany(
              rows.map((r) => ({
                _id: new Types.ObjectId(),
                chatId: r.chatId,
                teamId: new Types.ObjectId(teamId),
                tmbId: new Types.ObjectId(tmbId),
                sourceType: ChatSourceTypeEnum.app,
                appId: new Types.ObjectId(appId),
                source: ChatSourceEnum.online,
                title: '',
                variables: r.variables,
                errorCount: 0,
                ...(r.hasGoodFeedback !== undefined ? { hasGoodFeedback: r.hasGoodFeedback } : {}),
                createTime: r.updateTime,
                updateTime: r.updateTime
              }))
            );
          };

          const runExportWithHydrateHook = async (opts: {
            filter: ChatAppLogFilter;
            limit: number;
            batchSize: number;
            onHydrate?: (callIndex: number) => Promise<void>;
          }) => {
            const origFind = model.find.bind(model) as (...args: unknown[]) => unknown;
            let hydrateCount = 0;
            let inHook = false;
            const spy = vi.spyOn(model, 'find').mockImplementation((...args: unknown[]) => {
              const proj = args[1] as Record<string, unknown> | undefined;
              const isHydrate = Boolean(proj && 'variables' in proj);
              const q = origFind(...args) as { lean: () => Promise<unknown[]> };
              if (isHydrate && opts.onHydrate && !inHook) {
                const currentIdx = hydrateCount;
                hydrateCount += 1;
                const origLean = q.lean.bind(q);
                q.lean = async () => {
                  inHook = true;
                  try {
                    await opts.onHydrate!(currentIdx);
                  } finally {
                    inHook = false;
                  }
                  return origLean();
                };
              }
              return q as ReturnType<typeof model.find>;
            });
            try {
              return await Array.fromAsync(
                chatRepo.openAppLogExportStream({
                  filter: opts.filter,
                  needVersionName: false,
                  needVariables: true,
                  limit: opts.limit,
                  batchSize: opts.batchSize
                })
              );
            } finally {
              spy.mockRestore();
            }
          };

          const mutateRound = (chatId: string, newTime: Date, variables: Record<string, unknown>) =>
            chatRepo.finalizeRound({
              data: {
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatId,
                teamId,
                tmbId,
                variables,
                metadata: {},
                updateTime: newTime,
                llmInputTokensDelta: 1,
                llmOutputTokensDelta: 1,
                errorCountDelta: 0
              }
            });

          const baseRows = () => [
            { chatId: 'c-100', updateTime: atSec(100), variables: { round: 1 } },
            { chatId: 'c-080', updateTime: atSec(80), variables: { round: 1 } },
            { chatId: 'c-070', updateTime: atSec(70), variables: { round: 1 } },
            { chatId: 'c-060', updateTime: atSec(60), variables: { round: 1 } },
            { chatId: 'c-050', updateTime: atSec(50), variables: { round: 1 } },
            { chatId: 'c-040', updateTime: atSec(40), variables: { round: 1 } }
          ];
          const tmbFilter: ChatAppLogFilter = {
            appId,
            dateStart,
            dateEnd,
            tmbIds: [tmbId]
          };

          try {
            // 1. Control without mutation
            await seedScenario(baseRows());
            const control = await runExportWithHydrateHook({
              filter: tmbFilter,
              limit: 5,
              batchSize: 5
            });
            expect(control.map((r) => r.chatId)).toEqual([
              'c-100',
              'c-080',
              'c-070',
              'c-060',
              'c-050'
            ]);

            // 2. Normal window: finalizeRound moves c-080 past dateEnd (00:03:20Z) with round-2 variables
            await seedScenario(baseRows());
            const outOfRange = await runExportWithHydrateHook({
              filter: tmbFilter,
              limit: 5,
              batchSize: 5,
              onHydrate: async (idx) => {
                if (idx === 0) {
                  expect(await mutateRound('c-080', atSec(200), { round: 2 })).toBe(true);
                }
              }
            });
            expect(outOfRange.map((r) => r.chatId)).toEqual([
              'c-100',
              'c-070',
              'c-060',
              'c-050',
              'c-040'
            ]);
            expect(outOfRange.every((r) => r.variables?.round === 1)).toBe(true);

            // 3. Normal window: finalizeRound moves c-080 inside dateEnd (00:01:35Z) -> skipped to preserve sort order
            await seedScenario(baseRows());
            const movedInRange = await runExportWithHydrateHook({
              filter: tmbFilter,
              limit: 5,
              batchSize: 5,
              onHydrate: async (idx) => {
                if (idx === 0) {
                  expect(await mutateRound('c-080', atSec(95), { round: 2 })).toBe(true);
                }
              }
            });
            expect(movedInRange.map((r) => r.chatId)).toEqual([
              'c-100',
              'c-070',
              'c-060',
              'c-050',
              'c-040'
            ]);

            // 4. Split same-ms tie-group: mutate prefix row and tie-group row before their hydrations
            await seedScenario([
              { chatId: 'split-prefix', updateTime: atSec(90), variables: { round: 1 } },
              { chatId: 'split-tie-a', updateTime: atSec(80), variables: { round: 1 } },
              { chatId: 'split-tie-b', updateTime: atSec(80), variables: { round: 1 } },
              { chatId: 'split-tie-c', updateTime: atSec(80), variables: { round: 1 } },
              { chatId: 'split-older-1', updateTime: atSec(70), variables: { round: 1 } },
              { chatId: 'split-older-2', updateTime: atSec(60), variables: { round: 1 } }
            ]);
            const splitRes = await runExportWithHydrateHook({
              filter: tmbFilter,
              limit: 3,
              batchSize: 2,
              onHydrate: async (idx) => {
                if (idx === 0) {
                  expect(await mutateRound('split-prefix', atSec(210), { round: 2 })).toBe(true);
                } else if (idx === 1) {
                  // Tie-group returns _id DESC; mutate the newest row by finding its chatId via real DB read
                  const topTie = await model
                    .find(
                      { appId: new Types.ObjectId(appId), updateTime: atSec(80) },
                      { chatId: 1 }
                    )
                    .sort({ _id: -1 })
                    .limit(1)
                    .lean();
                  expect(topTie).toHaveLength(1);
                  expect(await mutateRound(topTie[0]!.chatId, atSec(220), { round: 2 })).toBe(true);
                }
              }
            });
            expect(splitRes).toHaveLength(3);
            expect(splitRes.map((r) => r.chatId)).not.toContain('split-prefix');
            expect(splitRes.every((r) => r.variables?.round === 1)).toBe(true);
            const splitTimes = splitRes.map((r) => r.updateTime!.getTime());
            expect(splitTimes).toEqual([...splitTimes].sort((a, b) => b - a));
            expect(splitRes[2]?.chatId).toBe('split-older-1');

            // 5. Feedback export: syncFeedbackFlags clears hasGoodFeedback between key-fetch and hydrate
            await seedScenario(baseRows().map((r) => ({ ...r, hasGoodFeedback: true })));
            const goodFilter: ChatAppLogFilter = {
              appId,
              dateStart,
              dateEnd,
              feedbackType: 'good'
            };
            const unlikedRes = await runExportWithHydrateHook({
              filter: goodFilter,
              limit: 5,
              batchSize: 5,
              onHydrate: async (idx) => {
                if (idx === 0) {
                  expect(
                    await chatRepo.syncFeedbackFlags({
                      sourceType: ChatSourceTypeEnum.app,
                      sourceId: appId,
                      chatId: 'c-080',
                      flags: {
                        hasGoodFeedback: false,
                        hasBadFeedback: false,
                        hasUnreadGoodFeedback: false,
                        hasUnreadBadFeedback: false
                      }
                    })
                  ).toBe(true);
                }
              }
            });
            expect(unlikedRes.map((r) => r.chatId)).toEqual([
              'c-100',
              'c-070',
              'c-060',
              'c-050',
              'c-040'
            ]);
          } finally {
            await model.collection.deleteMany({ appId: new Types.ObjectId(appId) });
          }
        }, 60_000);
      }

      if (backend.dialect === 'oceanbase') {
        it('skips concurrently mutated rows during OceanBase multi-slice listAppLogsPage hydration', async () => {
          const chatRepo = injectRepo(ChatRepoToken);
          const obDb = getDbRuntime().getOceanBaseExecutorResolver()({
            datasource: 'main',
            useReadReplica: false
          }) as Kysely<ChatDatabase>;
          const teamId = createEntityId();
          const tmbShard0 = createEntityId();
          const tmbShard1 = createEntityId();
          const multiTmbIds = [
            tmbShard0,
            ...Array.from({ length: 499 }, () => createEntityId()),
            tmbShard1
          ];
          const appId = createEntityId();
          const baseMs = Date.parse('2026-12-12T00:00:00.000Z');
          const atMin = (min: number) => new Date(baseMs + min * 60_000);
          const dateStart = atMin(0);
          const dateEnd = atMin(120); // 02:00Z

          const seedRows = async (
            rows: Array<{
              chatId: string;
              tmbId: string;
              updateTime: Date;
              hasGoodFeedback?: number;
            }>
          ) => {
            await sql`DELETE FROM chats WHERE app_id = ${appId}`.execute(obDb);
            await obDb
              .insertInto(ChatTableName)
              .values(
                rows.map((r) => ({
                  _id: createEntityId(),
                  chat_id: Buffer.from(r.chatId, 'utf8'),
                  team_id: teamId,
                  tmb_id: r.tmbId,
                  source_type: ChatSourceTypeEnum.app,
                  app_id: appId,
                  source: ChatSourceEnum.online,
                  title: '',
                  title_is_null: 0,
                  error_count: 0,
                  summary_llm_input_tokens: 0,
                  summary_llm_output_tokens: 0,
                  ...(r.hasGoodFeedback !== undefined
                    ? { has_good_feedback: r.hasGoodFeedback }
                    : {}),
                  create_time: r.updateTime,
                  update_time: r.updateTime
                }))
              )
              .execute();
          };

          const runListWithHydrateHook = async (opts: {
            filter: ChatAppLogFilter;
            limit: number;
            onBeforeFirstHydrate: () => Promise<void>;
          }) => {
            const capture = createOceanBaseExplainCapture({
              executor: obDb,
              repoToken: ChatRepoToken
            });
            const executor = obDb.getExecutor();
            const originalExecuteDescriptor = Object.getOwnPropertyDescriptor(
              executor,
              'executeQuery'
            );
            const origExecuteQuery = executor.executeQuery as (...args: unknown[]) => unknown;
            const capturedQueries: CompiledQuery[] = [];
            let hookFired = false;
            let inHook = false;
            Object.defineProperty(executor, 'executeQuery', {
              value: function (this: unknown, compiledQuery: CompiledQuery, ...rest: unknown[]) {
                if (!inHook && compiledQuery !== undefined) {
                  const isHydrate =
                    !/^\s*select\s+`_id`,\s*`update_time`/i.test(compiledQuery.sql) &&
                    /`_id`\s+in\s*\(/i.test(compiledQuery.sql);
                  if (isHydrate && !hookFired) {
                    hookFired = true;
                    inHook = true;
                    return (async () => {
                      try {
                        await opts.onBeforeFirstHydrate();
                        capturedQueries.push(compiledQuery);
                        return await origExecuteQuery.call(this, compiledQuery, ...rest);
                      } finally {
                        inHook = false;
                      }
                    })();
                  }
                  capturedQueries.push(compiledQuery);
                }
                return origExecuteQuery.call(this, compiledQuery, ...rest);
              },
              configurable: true,
              writable: true
            });
            let rows: Awaited<ReturnType<typeof chatRepo.listAppLogsPage>> = [];
            try {
              rows = await chatRepo.listAppLogsPage({
                filter: opts.filter,
                limit: opts.limit
              });
            } finally {
              if (originalExecuteDescriptor !== undefined) {
                Object.defineProperty(executor, 'executeQuery', originalExecuteDescriptor);
              } else {
                Reflect.deleteProperty(executor, 'executeQuery');
              }
            }
            expect(hookFired).toBe(true);
            const hydrateQueries = capturedQueries.filter((q) => /`_id`\s+in\s*\(/i.test(q.sql));
            expect(hydrateQueries.length).toBeGreaterThanOrEqual(1);
            for (const hq of hydrateQueries) {
              expect(hq.parameters.length).toBeLessThanOrEqual(1000);
            }
            const plans = await capture.explainQueries(capturedQueries);
            for (const { sql: qSql, plan } of plans) {
              expect(plan, qSql).not.toMatch(/TABLE FULL SCAN/i);
            }
            return rows;
          };

          const baseFilter: ChatAppLogFilter = {
            appId,
            dateStart,
            dateEnd,
            tmbIds: multiTmbIds
          };

          try {
            // Case A: 3 rows only, 01:30 moves past dateEnd (03:00Z) -> must return [01:45, 01:00], never 03:00
            await seedRows([
              { chatId: 'm-0145', tmbId: tmbShard0, updateTime: atMin(105) },
              { chatId: 'm-0130', tmbId: tmbShard1, updateTime: atMin(90) },
              { chatId: 'm-0100', tmbId: tmbShard0, updateTime: atMin(60) }
            ]);
            const threeRowRes = await runListWithHydrateHook({
              filter: baseFilter,
              limit: 3,
              onBeforeFirstHydrate: async () => {
                expect(
                  await chatRepo.updateInteractiveRound({
                    data: {
                      sourceType: ChatSourceTypeEnum.app,
                      sourceId: appId,
                      chatId: 'm-0130',
                      updateTime: atMin(180),
                      llmInputTokensDelta: 1,
                      llmOutputTokensDelta: 1,
                      errorCountDelta: 0
                    }
                  })
                ).toBe(true);
              }
            });
            expect(threeRowRes.map((r) => r.chatId)).toEqual(['m-0145', 'm-0100']);

            // Case B: 4 rows with backup 00:30, 01:30 moves to 03:00 -> replenishes to [01:45, 01:00, 00:30]
            await seedRows([
              { chatId: 'm-0145', tmbId: tmbShard0, updateTime: atMin(105) },
              { chatId: 'm-0130', tmbId: tmbShard1, updateTime: atMin(90) },
              { chatId: 'm-0100', tmbId: tmbShard0, updateTime: atMin(60) },
              { chatId: 'm-0030', tmbId: tmbShard0, updateTime: atMin(30) }
            ]);
            const replenishedRes = await runListWithHydrateHook({
              filter: baseFilter,
              limit: 3,
              onBeforeFirstHydrate: async () => {
                expect(
                  await chatRepo.updateInteractiveRound({
                    data: {
                      sourceType: ChatSourceTypeEnum.app,
                      sourceId: appId,
                      chatId: 'm-0130',
                      updateTime: atMin(180),
                      llmInputTokensDelta: 1,
                      llmOutputTokensDelta: 1,
                      errorCountDelta: 0
                    }
                  })
                ).toBe(true);
              }
            });
            expect(replenishedRes.map((r) => r.chatId)).toEqual(['m-0145', 'm-0100', 'm-0030']);

            // Case C: 01:30 moves to 01:40 (still <= dateEnd) -> skipped to keep descending order
            await seedRows([
              { chatId: 'm-0145', tmbId: tmbShard0, updateTime: atMin(105) },
              { chatId: 'm-0130', tmbId: tmbShard1, updateTime: atMin(90) },
              { chatId: 'm-0100', tmbId: tmbShard0, updateTime: atMin(60) },
              { chatId: 'm-0030', tmbId: tmbShard0, updateTime: atMin(30) }
            ]);
            const inRangeRes = await runListWithHydrateHook({
              filter: baseFilter,
              limit: 3,
              onBeforeFirstHydrate: async () => {
                expect(
                  await chatRepo.updateInteractiveRound({
                    data: {
                      sourceType: ChatSourceTypeEnum.app,
                      sourceId: appId,
                      chatId: 'm-0130',
                      updateTime: atMin(100),
                      llmInputTokensDelta: 1,
                      llmOutputTokensDelta: 1,
                      errorCountDelta: 0
                    }
                  })
                ).toBe(true);
              }
            });
            expect(inRangeRes.map((r) => r.chatId)).toEqual(['m-0145', 'm-0100', 'm-0030']);

            // Case D: feedbackType 'good' with concurrent unlike via syncFeedbackFlags
            await seedRows([
              { chatId: 'm-0145', tmbId: tmbShard0, updateTime: atMin(105), hasGoodFeedback: 1 },
              { chatId: 'm-0130', tmbId: tmbShard1, updateTime: atMin(90), hasGoodFeedback: 1 },
              { chatId: 'm-0100', tmbId: tmbShard0, updateTime: atMin(60), hasGoodFeedback: 1 },
              { chatId: 'm-0030', tmbId: tmbShard0, updateTime: atMin(30), hasGoodFeedback: 1 }
            ]);
            const unlikedRes = await runListWithHydrateHook({
              filter: { ...baseFilter, feedbackType: 'good' },
              limit: 3,
              onBeforeFirstHydrate: async () => {
                expect(
                  await chatRepo.syncFeedbackFlags({
                    sourceType: ChatSourceTypeEnum.app,
                    sourceId: appId,
                    chatId: 'm-0130',
                    flags: {
                      hasGoodFeedback: false,
                      hasBadFeedback: false,
                      hasUnreadGoodFeedback: false,
                      hasUnreadBadFeedback: false
                    }
                  })
                ).toBe(true);
              }
            });
            expect(unlikedRes.map((r) => r.chatId)).toEqual(['m-0145', 'm-0100', 'm-0030']);
          } finally {
            await sql`DELETE FROM chats WHERE app_id = ${appId}`.execute(obDb);
          }
        }, 120_000);

        it('uses fg_chats_app_err_utime without SORT or TABLE FULL SCAN on skewed SeekDB error exports', async () => {
          const chatRepo = injectRepo(ChatRepoToken);
          const obDb = getDbRuntime().getOceanBaseExecutorResolver()({
            datasource: 'main',
            useReadReplica: false
          }) as Kysely<ChatDatabase>;
          const teamId = createEntityId();
          const tmbId = createEntityId();
          const otherAppId = createEntityId();
          const targetAppId = createEntityId();
          const baseMs = Date.parse('2026-12-12T00:00:00.000Z');
          const baseDate = new Date(baseMs);
          const totalOtherNoise = 100_004;
          const totalTargetRows = 11_000; // every 11th row has error_count = 1 => 1,000 error rows

          const digitsTable = sql.raw(
            `(SELECT 0 n UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL SELECT 5 UNION ALL SELECT 6 UNION ALL SELECT 7 UNION ALL SELECT 8 UNION ALL SELECT 9)`
          );
          // 单条 SQL 生成批量样本行（每批 ≤ 10,000 行，低于 SeekDB 默认 60s ob_query_timeout）。
          const insertSkewedRange = async (opts: {
            appId: string;
            teamId: string;
            tmbId: string;
            chatPrefix: string;
            offset: number;
            idOffset: number;
            count: number;
            markEvery11: boolean;
          }) => {
            if (opts.count <= 0) return;
            await sql`
              INSERT INTO chats (
                _id, chat_id, team_id, tmb_id, source_type, app_id, source, title, title_is_null,
                error_count, summary_llm_input_tokens, summary_llm_output_tokens, create_time, update_time
              )
              SELECT
                LOWER(LPAD(CONV(seq.n + ${opts.idOffset}, 10, 16), 24, '0')),
                CAST(CONCAT(${opts.chatPrefix}, seq.n) AS BINARY),
                ${opts.teamId},
                ${opts.tmbId},
                'app',
                ${opts.appId},
                'online',
                '',
                0,
                ${opts.markEvery11 ? sql`CASE WHEN MOD(seq.n, 11) = 10 THEN 1 ELSE 0 END` : sql`0`},
                0,
                0,
                TIMESTAMPADD(SECOND, seq.n, ${baseDate}),
                TIMESTAMPADD(SECOND, seq.n, ${baseDate})
              FROM (
                SELECT local.n + ${opts.offset} AS n
                FROM (
                  SELECT d0.n + d1.n * 10 + d2.n * 100 + d3.n * 1000 + d4.n * 10000 AS n
                  FROM ${digitsTable} d0
                  CROSS JOIN ${digitsTable} d1
                  CROSS JOIN ${digitsTable} d2
                  CROSS JOIN ${digitsTable} d3
                  CROSS JOIN (SELECT 0 n UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4) d4
                ) local
                WHERE local.n < ${opts.count}
              ) seq
            `.execute(obDb);
          };

          const otherTeamId = createEntityId();
          const otherTmbId = createEntityId();
          for (let offset = 0; offset < totalOtherNoise; offset += 10_000) {
            await insertSkewedRange({
              appId: otherAppId,
              teamId: otherTeamId,
              tmbId: otherTmbId,
              chatPrefix: 'err-noise-',
              offset,
              idOffset: 0,
              count: Math.min(10_000, totalOtherNoise - offset),
              markEvery11: false
            });
          }

          const expectedErrorIdsDesc: string[] = [];
          for (let offset = 0; offset < totalTargetRows; offset += 10_000) {
            const count = Math.min(10_000, totalTargetRows - offset);
            await insertSkewedRange({
              appId: targetAppId,
              teamId,
              tmbId,
              chatPrefix: 'skew-err-',
              offset,
              idOffset: 500_000,
              count,
              markEvery11: true
            });
            for (let i = offset; i < offset + count; i += 1) {
              if (i % 11 === 10) expectedErrorIdsDesc.push(`skew-err-${i}`);
            }
          }
          expectedErrorIdsDesc.reverse();
          expect(expectedErrorIdsDesc).toHaveLength(1000);

          await sql`ANALYZE TABLE chats`.execute(obDb);

          const errFilter: ChatAppLogFilter = {
            appId: targetAppId,
            dateStart: new Date(baseMs - 1000),
            dateEnd: new Date(baseMs + totalTargetRows * 1000 + 1000),
            errorFilter: 'has_error'
          };
          const capture = createOceanBaseExplainCapture({
            executor: obDb,
            repoToken: ChatRepoToken
          });

          // 1. Export limit=7, batchSize=1000
          const smallCaptured = await capture.captureNonTx(async () => {
            const rows = await Array.fromAsync(
              chatRepo.openAppLogExportStream({
                filter: errFilter,
                needVersionName: false,
                needVariables: false,
                limit: 7,
                batchSize: 1000
              })
            );
            expect(rows.map((r) => r.chatId)).toEqual(expectedErrorIdsDesc.slice(0, 7));
          });
          expect(smallCaptured).toHaveLength(1);
          const smallPlans = await capture.explainQueries(smallCaptured);
          for (const { sql: qSql, plan } of smallPlans) {
            expect(plan, qSql).not.toMatch(/TABLE FULL SCAN/i);
            expect(plan, qSql).not.toMatch(/TOP-N SORT|\bSORT\b/i);
            expect(plan, qSql).toMatch(/fg_chats_app_err_utime/i);
          }

          // 2. Default batchSize=1000 with non-empty continuation page (1000 + 200)
          const defaultBatchCaptured = await capture.captureNonTx(async () => {
            const rows = await Array.fromAsync(
              chatRepo.openAppLogExportStream({
                filter: errFilter,
                needVersionName: false,
                needVariables: false,
                limit: 1500,
                batchSize: 1000
              })
            );
            expect(rows.map((r) => r.chatId)).toEqual(expectedErrorIdsDesc);
          });
          expect(defaultBatchCaptured).toHaveLength(2);
          const defaultBatchPlans = await capture.explainQueries(defaultBatchCaptured);
          for (const { sql: qSql, plan } of defaultBatchPlans) {
            expect(plan, qSql).not.toMatch(/TABLE FULL SCAN/i);
            expect(plan, qSql).not.toMatch(/TOP-N SORT|\bSORT\b/i);
            expect(plan, qSql).toMatch(/fg_chats_app_err_utime/i);
          }

          // 3. batchSize=400 with two non-empty continuation pages (400 + 400 + 100)
          const b400Captured = await capture.captureNonTx(async () => {
            const rows = await Array.fromAsync(
              chatRepo.openAppLogExportStream({
                filter: errFilter,
                needVersionName: false,
                needVariables: false,
                limit: 900,
                batchSize: 400
              })
            );
            expect(rows.map((r) => r.chatId)).toEqual(expectedErrorIdsDesc.slice(0, 900));
          });
          expect(b400Captured).toHaveLength(3);
          const b400Plans = await capture.explainQueries(b400Captured);
          for (const { sql: qSql, plan } of b400Plans) {
            expect(plan, qSql).not.toMatch(/TABLE FULL SCAN/i);
            expect(plan, qSql).not.toMatch(/TOP-N SORT|\bSORT\b/i);
            expect(plan, qSql).toMatch(/fg_chats_app_err_utime/i);
          }

          // 4. Symmetric listAppLogsPage and countAppLogs
          const listCaptured = await capture.captureNonTx(async () => {
            const rows = await chatRepo.listAppLogsPage({
              filter: { ...errFilter, feedbackType: 'all' },
              limit: 500
            });
            expect(rows.map((r) => r.chatId)).toEqual(expectedErrorIdsDesc.slice(0, 500));
            expect(await chatRepo.countAppLogs({ filter: errFilter })).toBe(1000);
          });
          expect(listCaptured).toHaveLength(2);
          const listPlans = await capture.explainQueries(listCaptured);
          expect(listPlans[0]!.plan, listPlans[0]!.sql).not.toMatch(/TABLE FULL SCAN/i);
          expect(listPlans[0]!.plan, listPlans[0]!.sql).not.toMatch(/TOP-N SORT|\bSORT\b/i);
          expect(listPlans[0]!.plan, listPlans[0]!.sql).toMatch(/fg_chats_app_err_utime/i);
          expect(listPlans[1]!.plan, listPlans[1]!.sql).not.toMatch(/TABLE FULL SCAN/i);
          expect(listPlans[1]!.plan, listPlans[1]!.sql).toMatch(/fg_chats_app_err_utime/i);

          // 5. Negative controls: feedbackType / tmbIds / exact chatId must NOT emit error-index hint
          const negCaptured = await capture.captureNonTx(async () => {
            await Array.fromAsync(
              chatRepo.openAppLogExportStream({
                filter: { ...errFilter, feedbackType: 'good' },
                needVersionName: false,
                needVariables: false,
                limit: 10,
                batchSize: 10
              })
            );
            await Array.fromAsync(
              chatRepo.openAppLogExportStream({
                filter: { ...errFilter, tmbIds: [tmbId] },
                needVersionName: false,
                needVariables: false,
                limit: 10,
                batchSize: 10
              })
            );
            await Array.fromAsync(
              chatRepo.openAppLogExportStream({
                filter: { ...errFilter, chatSearch: 'skew-err-10', searchType: 'chatId' },
                needVersionName: false,
                needVariables: false,
                limit: 10,
                batchSize: 10
              })
            );
          });
          for (const q of negCaptured) {
            expect(q.sql).not.toMatch(/fg_chats_app_err_utime/i);
          }
        }, 300_000);
      }
    });
  }
});
