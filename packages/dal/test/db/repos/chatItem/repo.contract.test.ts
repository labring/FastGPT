import { mongo, Mongoose, Schema, Types, type Model, type PipelineStage } from 'mongoose';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { ChatRoleEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { sql, type Kysely } from 'kysely';
import { DbConfigurationError, DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes, syncMongoCollectionIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { sqlOceanBaseJson } from '@fastgpt/dal/db/oceanbase/base';
import { closeDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMongoTestHarness,
  createOceanBaseExplainCapture,
  inspectMongoExplainResult,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { coreMongoCollections } from '@fastgpt/dal/db/repos/registry';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import {
  CHAT_ITEM_OCEANBASE_DDL,
  ChatItemTableName,
  type ChatItemDatabase
} from '../../../../db/repos/chatItem/oceanbase/table';
import {
  CHAT_ITEM_CHUNK_SIZE,
  ChatItemAppLogExportStatsRowSchema,
  ChatItemInlineResponseReadSchema,
  ChatItemInteractiveTailReadSchema,
  ChatItemInteractiveUpdateReadSchema,
  ChatItemLogPushReadSchema,
  ChatItemProjectedReadSchema,
  ChatItemReadSchema,
  ChatItemUserFeedbackReadSchema,
  CreateChatItemWriteSchema,
  FinalizeChatItemWriteSchema,
  UpdateUserFeedbackWriteSchema
} from '@fastgpt/dal/db/repos/chatItem/repo.type';
import {
  ChatItemCollectionName,
  chatItemMongoCollection,
  type ChatItemMongoDoc
} from '../../../../db/repos/chatItem/mongo/schema';

const makeWorkflowBuilderVersion = (
  versionNo = 1,
  checksum = `sha256:${String(versionNo).padStart(64, '0')}`
) => ({
  versionNo,
  name: `v${versionNo}`,
  filename: `v${versionNo}.json`,
  checksum,
  generatedAt: '2026-12-01T00:00:00.000Z',
  s3Key: `chat/wb/v${versionNo}.json`,
  expiresAt: '2026-12-02T00:00:00.000Z'
});

const buildLegacyChatItemSchema = () =>
  new Schema({
    teamId: { type: Schema.Types.ObjectId, required: true },
    tmbId: { type: Schema.Types.ObjectId, required: true },
    userId: { type: Schema.Types.ObjectId },
    chatId: { type: String, require: true },
    sourceType: {
      type: String,
      enum: Object.values(ChatSourceTypeEnum),
      required: true
    },
    dataId: { type: String, require: true },
    appId: { type: Schema.Types.ObjectId, required: true },
    time: { type: Date, default: () => new Date() },
    hideInUI: { type: Boolean, default: false },
    obj: { type: String, required: true, enum: Object.values(ChatRoleEnum) },
    value: { type: Array, default: [] },
    memories: Object,
    errorMsg: String,
    durationSeconds: Number,
    citeCollectionIds: [String],
    userGoodFeedback: String,
    userBadFeedback: String,
    customFeedbacks: [String],
    adminFeedback: {
      type: {
        datasetId: String,
        collectionId: String,
        feedbackDataId: String,
        dataId: String,
        q: String,
        a: String
      }
    },
    isFeedbackRead: Boolean,
    deleteTime: { type: Date, default: null },
    responseData: { type: Array, default: undefined }
  });

const captureAggregatePipeline = async <T>({
  model,
  run
}: {
  model: Model<ChatItemMongoDoc>;
  run: () => Promise<T>;
}) => {
  let capturedPipeline: PipelineStage[] | undefined;
  const originalAggregate = model.aggregate.bind(model);
  const aggregateSpy = vi.spyOn(model, 'aggregate').mockImplementation(((
    pipeline?: PipelineStage[],
    options?: unknown
  ) => {
    if (capturedPipeline === undefined && Array.isArray(pipeline)) {
      capturedPipeline = pipeline;
    }
    return (
      originalAggregate as (p?: PipelineStage[], o?: unknown) => ReturnType<typeof model.aggregate>
    )(pipeline, options);
  }) as typeof model.aggregate);
  try {
    const result = await run();
    expect(capturedPipeline).toBeDefined();
    return { result, pipeline: capturedPipeline! };
  } finally {
    aggregateSpy.mockRestore();
  }
};

describe('ChatItemRepository Phase 1A purity, schema & OceanBase guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('preserves physical collection name chatitems, main datasource, required sourceType without default, legacy validation parity, and exact 8 legacy indexes', async () => {
    expect(ChatItemCollectionName).toBe('chatitems');
    expect(chatItemMongoCollection.datasource).toBe('main');
    expect(chatItemMongoCollection.schema.get('versionKey')).toBe('__v');

    const sourceTypePath = chatItemMongoCollection.schema.path('sourceType');
    expect(sourceTypePath?.options.required).toBe(true);
    expect(sourceTypePath?.options.default).toBeUndefined();

    // 物理 Schema 与基线保持一致：chatId / dataId 因基线误写 require: true 而非必填，空串校验留在 WriteSchema 边界。
    const probeMongoose = new Mongoose();
    const LegacyProbeModel = probeMongoose.model(
      'legacy_validation_probe',
      buildLegacyChatItemSchema()
    );
    const DalProbeModel = probeMongoose.model(
      'dal_validation_probe',
      chatItemMongoCollection.schema
    );
    const emptyIdPayload = {
      teamId: new Types.ObjectId(),
      tmbId: new Types.ObjectId(),
      appId: new Types.ObjectId(),
      sourceType: ChatSourceTypeEnum.app,
      obj: ChatRoleEnum.AI,
      chatId: '',
      dataId: ''
    };
    await expect(new LegacyProbeModel(emptyIdPayload).validate()).resolves.toBeUndefined();
    await expect(new DalProbeModel(emptyIdPayload).validate()).resolves.toBeUndefined();

    expect(
      chatItemMongoCollection.indexes.map(({ key, options }) => ({
        key,
        name: options?.name,
        unique: options?.unique,
        expireAfterSeconds: options?.expireAfterSeconds
      }))
    ).toEqual([
      {
        key: { appId: 1, chatId: 1, dataId: 1 },
        name: undefined,
        unique: undefined,
        expireAfterSeconds: undefined
      },
      {
        key: { sourceType: 1, appId: 1, chatId: 1, dataId: 1 },
        name: undefined,
        unique: undefined,
        expireAfterSeconds: undefined
      },
      {
        key: { appId: 1, chatId: 1, deleteTime: 1 },
        name: undefined,
        unique: undefined,
        expireAfterSeconds: undefined
      },
      {
        key: { sourceType: 1, appId: 1, chatId: 1, deleteTime: 1 },
        name: undefined,
        unique: undefined,
        expireAfterSeconds: undefined
      },
      {
        key: { appId: 1, chatId: 1, _id: -1 },
        name: undefined,
        unique: undefined,
        expireAfterSeconds: undefined
      },
      {
        key: { sourceType: 1, appId: 1, chatId: 1, _id: -1 },
        name: undefined,
        unique: undefined,
        expireAfterSeconds: undefined
      },
      {
        key: { appId: 1, chatId: 1, obj: 1, _id: -1 },
        name: undefined,
        unique: undefined,
        expireAfterSeconds: undefined
      },
      {
        key: { sourceType: 1, appId: 1, chatId: 1, obj: 1, _id: -1 },
        name: undefined,
        unique: undefined,
        expireAfterSeconds: undefined
      }
    ]);
  });

  it('normalizes legacy nullish/dirty fields without dropping rows and preserves sparse/three-state ReadSchemas & strict WriteSchemas', () => {
    const id = createEntityId();
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const sourceId = createEntityId();
    const now = new Date('2026-12-01T00:00:00.000Z');

    // 1. 完整读契约：nullish sourceType 归约 app，保留 deleteTime/feedback/responseData null 三态
    const fullRow = ChatItemReadSchema.parse({
      _id: new Types.ObjectId(id),
      teamId: new Types.ObjectId(teamId),
      tmbId: new Types.ObjectId(tmbId),
      sourceType: null,
      sourceId: new Types.ObjectId(sourceId),
      chatId: 'chat-1',
      dataId: 'data-1',
      obj: ChatRoleEnum.AI,
      value: [{ text: { content: 'hi' } }],
      userGoodFeedback: null,
      userBadFeedback: undefined,
      deleteTime: null,
      time: now
    });
    expect(fullRow.sourceType).toBe(ChatSourceTypeEnum.app);
    expect(fullRow.userGoodFeedback).toBeNull();
    expect(Object.hasOwn(fullRow, 'userBadFeedback')).toBe(false);
    expect(fullRow.deleteTime).toBeNull();
    expect(Object.hasOwn(fullRow, 'responseData')).toBe(false);

    // 2. 动态受控投影读契约：未投影 value 严禁补默认 []；脏可选字段独立降级不丢整行
    const objOnlyRow = ChatItemProjectedReadSchema.parse({
      _id: new Types.ObjectId(id),
      dataId: 'data-obj-only',
      obj: ChatRoleEnum.Human
    });
    expect(objOnlyRow).toEqual({
      _id: id,
      dataId: 'data-obj-only',
      obj: ChatRoleEnum.Human
    });
    expect(Object.hasOwn(objOnlyRow, 'value')).toBe(false);

    const dirtyProjectedRow = ChatItemProjectedReadSchema.parse({
      _id: new Types.ObjectId(id),
      dataId: 'data-dirty',
      obj: ChatRoleEnum.AI,
      value: [{ text: { content: 'ok' } }],
      time: 'corrupted-date-string',
      durationSeconds: 'bad-number',
      customFeedbacks: ['valid', 123, null],
      citeCollectionIds: [new Types.ObjectId(sourceId), 'raw-col'],
      adminFeedback: { dataId: 'legacy-fb', kbId: 'legacy-kb', content: 'legacy-q' }
    });
    expect(dirtyProjectedRow._id).toBe(id);
    expect(Object.hasOwn(dirtyProjectedRow, 'time')).toBe(false);
    expect(Object.hasOwn(dirtyProjectedRow, 'durationSeconds')).toBe(false);
    expect(dirtyProjectedRow.customFeedbacks).toEqual(['valid']);
    expect(dirtyProjectedRow.citeCollectionIds).toEqual([sourceId, 'raw-col']);
    expect(dirtyProjectedRow.adminFeedback).toEqual({
      dataId: 'legacy-fb',
      kbId: 'legacy-kb',
      content: 'legacy-q'
    });

    // 已投影但非法的必填外壳字段（obj/value）必须校验失败，由 parseList Warn & Skip 隔离单条脏行
    expect(
      ChatItemProjectedReadSchema.safeParse({
        _id: new Types.ObjectId(id),
        dataId: 'data-bad-role',
        obj: 'UnknownFutureRole',
        value: [{ text: { content: 'hi' } }]
      }).success
    ).toBe(false);
    expect(
      ChatItemProjectedReadSchema.safeParse({
        _id: new Types.ObjectId(id),
        dataId: 'data-bad-value',
        obj: ChatRoleEnum.AI,
        value: 'corrupted-non-array'
      }).success
    ).toBe(false);

    // 3. 历史内联 responseData 三态区分（缺失键 vs [] vs null）
    const inlineAbsent = ChatItemInlineResponseReadSchema.parse({
      _id: new Types.ObjectId(id),
      dataId: 'ai-1',
      obj: ChatRoleEnum.AI
    });
    expect(Object.hasOwn(inlineAbsent, 'responseData')).toBe(false);

    const inlineNull = ChatItemInlineResponseReadSchema.parse({
      _id: new Types.ObjectId(id),
      dataId: 'ai-2',
      obj: ChatRoleEnum.AI,
      responseData: null
    });
    expect(Object.hasOwn(inlineNull, 'responseData')).toBe(true);
    expect(inlineNull.responseData).toBeNull();

    const inlineEmpty = ChatItemInlineResponseReadSchema.parse({
      _id: new Types.ObjectId(id),
      dataId: 'ai-3',
      obj: ChatRoleEnum.AI,
      responseData: []
    });
    expect(Object.hasOwn(inlineEmpty, 'responseData')).toBe(true);
    expect(inlineEmpty.responseData).toEqual([]);

    // 4. 用户反馈 / 日志推送 / 交互续跑 / 尾部旧卡 / 导出统计窄读契约
    const userFbRow = ChatItemUserFeedbackReadSchema.parse({
      _id: new Types.ObjectId(id),
      obj: ChatRoleEnum.AI,
      userGoodFeedback: 'yes',
      userBadFeedback: null
    });
    expect(userFbRow).toEqual({
      _id: id,
      obj: ChatRoleEnum.AI,
      userGoodFeedback: 'yes',
      userBadFeedback: null
    });

    const logPushRow = ChatItemLogPushReadSchema.parse({
      _id: new Types.ObjectId(id),
      obj: ChatRoleEnum.AI,
      value: [{ text: { content: 'ans' } }],
      time: 'bad-time'
    });
    expect(logPushRow.value).toEqual([{ text: { content: 'ans' } }]);
    expect(Object.hasOwn(logPushRow, 'time')).toBe(false);

    const interactiveUpdateRow = ChatItemInteractiveUpdateReadSchema.parse({
      _id: new Types.ObjectId(id),
      obj: ChatRoleEnum.AI,
      version: 0,
      value: [{ text: { content: 'step' } }],
      durationSeconds: 'bad'
    });
    expect(interactiveUpdateRow.version).toBe(0);
    expect(Object.hasOwn(interactiveUpdateRow, 'durationSeconds')).toBe(false);

    const legacyNoVersionUpdateRow = ChatItemInteractiveUpdateReadSchema.parse({
      _id: new Types.ObjectId(id),
      obj: ChatRoleEnum.AI,
      version: null,
      value: [{ text: { content: 'legacy' } }]
    });
    expect(legacyNoVersionUpdateRow.version).toBeNull();

    const tailRow = ChatItemInteractiveTailReadSchema.parse({
      _id: new Types.ObjectId(id),
      obj: ChatRoleEnum.AI,
      value: [{ interactive: { type: 'userSelect' } }, 'corrupted-element']
    });
    expect(tailRow.value).toEqual([{ interactive: { type: 'userSelect' } }, {}]);

    const exportRow = ChatItemAppLogExportStatsRowSchema.parse({
      _id: 'chat-export',
      messageCount: 2,
      totalResponseTime: Number.NaN,
      chatDetails: [{ id: new Types.ObjectId(id), value: [{ text: { content: 'q' } }] }]
    });
    expect(exportRow.chatDetails[0].id).toBe(id);
    expect(Object.hasOwn(exportRow, 'totalResponseTime')).toBe(false);

    // 5. PersistedDateSchema 严格拒绝字符串时间；写契约校验严格且保留三态
    expect(() =>
      ChatItemReadSchema.parse({
        _id: id,
        teamId,
        tmbId,
        sourceId,
        chatId: 'chat-bad-time',
        dataId: 'd1',
        obj: ChatRoleEnum.AI,
        time: '2026-12-01T00:00:00.000Z'
      })
    ).toThrow();

    expect(
      CreateChatItemWriteSchema.safeParse({
        teamId,
        tmbId,
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        chatId: '',
        obj: ChatRoleEnum.Human
      }).success
    ).toBe(false);

    expect(
      CreateChatItemWriteSchema.safeParse({
        teamId,
        tmbId,
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        chatId: 'c1',
        dataId: '',
        obj: ChatRoleEnum.Human
      }).success
    ).toBe(false);

    expect(
      CreateChatItemWriteSchema.safeParse({
        teamId,
        tmbId,
        sourceType: 'invalidSource',
        sourceId,
        chatId: 'c1',
        obj: ChatRoleEnum.Human
      }).success
    ).toBe(false);

    expect(
      FinalizeChatItemWriteSchema.parse({
        dataId: 'd1',
        value: [{ text: { content: 'done' } }],
        errorMsg: undefined
      })
    ).toMatchObject({ dataId: 'd1' });

    expect(
      UpdateUserFeedbackWriteSchema.parse({
        userGoodFeedback: null,
        userBadFeedback: ''
      })
    ).toEqual({
      userGoodFeedback: null,
      userBadFeedback: ''
    });
  });
});

describe('ChatItemRepository legacy upgrade, physical BSON & index explain parity', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('upgrades a legacy MongoDB chatitems collection in place with zero drift and verifies bidirectional BSON compatibility', async () => {
    const harness = await createMongoTestHarness({ collections: [] });
    try {
      const legacyProbe = new Mongoose();
      const legacyModel = legacyProbe.model(ChatItemCollectionName, buildLegacyChatItemSchema());
      expect(legacyModel.collection.name).toBe('chatitems');

      const { report: syncReport, liveIndexes } = await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: chatItemMongoCollection,
        legacyIndexes: [
          { key: { appId: 1, chatId: 1, dataId: 1 } },
          { key: { sourceType: 1, appId: 1, chatId: 1, dataId: 1 } },
          { key: { appId: 1, chatId: 1, deleteTime: 1 } },
          { key: { sourceType: 1, appId: 1, chatId: 1, deleteTime: 1 } },
          { key: { appId: 1, chatId: 1, _id: -1 } },
          { key: { sourceType: 1, appId: 1, chatId: 1, _id: -1 } },
          { key: { appId: 1, chatId: 1, obj: 1, _id: -1 } },
          { key: { sourceType: 1, appId: 1, chatId: 1, obj: 1, _id: -1 } }
        ]
      });
      expect(syncReport.created).toEqual([]);
      expect(liveIndexes.map((idx) => idx.name).sort()).toEqual([
        '_id_',
        'appId_1_chatId_1__id_-1',
        'appId_1_chatId_1_dataId_1',
        'appId_1_chatId_1_deleteTime_1',
        'appId_1_chatId_1_obj_1__id_-1',
        'sourceType_1_appId_1_chatId_1__id_-1',
        'sourceType_1_appId_1_chatId_1_dataId_1',
        'sourceType_1_appId_1_chatId_1_deleteTime_1',
        'sourceType_1_appId_1_chatId_1_obj_1__id_-1'
      ]);

      const fullSyncReport = await syncMongoCollectionIndexes({
        client: harness.client,
        collections: coreMongoCollections
      });
      const inspectReport = await inspectMongoIndexes({
        client: harness.client,
        collections: coreMongoCollections
      });
      expect(
        fullSyncReport.errors.filter((entry) => entry.collection === ChatItemCollectionName)
      ).toEqual([]);
      expect(
        fullSyncReport.created.filter((entry) => entry.collection === ChatItemCollectionName)
      ).toEqual([]);
      expect(
        inspectReport.missingIndexes.filter((entry) => entry.collection === ChatItemCollectionName)
      ).toEqual([]);
      expect(
        inspectReport.optionMismatches.filter(
          (entry) => entry.collection === ChatItemCollectionName
        )
      ).toEqual([]);

      // 旧写新读：app 仅匹配 'app' 与缺失 sourceType（1:1 对齐 buildChatSourceQuery，不命中显式 null 或非 app 来源）
      const teamId = createEntityId();
      const tmbId = createEntityId();
      const appId = createEntityId();
      const colId = createEntityId();
      await harness.insertRawRow({
        collection: ChatItemCollectionName,
        doc: {
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          appId: new Types.ObjectId(appId),
          chatId: 'legacy-chat',
          dataId: 'legacy-1',
          obj: ChatRoleEnum.AI,
          value: [{ text: { content: 'legacy missing sourceType' } }],
          userGoodFeedback: 'legacy-missing',
          citeCollectionIds: [colId],
          durationSeconds: 1,
          responseData: [{ totalPoints: 2 }],
          deleteTime: null,
          time: new Date('2026-10-01T00:00:00.000Z')
        }
      });
      await harness.insertRawRow({
        collection: ChatItemCollectionName,
        doc: {
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          sourceType: null,
          appId: new Types.ObjectId(appId),
          chatId: 'legacy-chat',
          dataId: 'legacy-2',
          obj: ChatRoleEnum.AI,
          value: [{ text: { content: 'legacy null sourceType' } }],
          userGoodFeedback: 'nice',
          durationSeconds: 10,
          responseData: [{ totalPoints: 50 }],
          deleteTime: null,
          time: new Date('2026-10-01T00:01:00.000Z')
        }
      });
      await harness.insertRawRow({
        collection: ChatItemCollectionName,
        doc: {
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          sourceType: ChatSourceTypeEnum.app,
          appId: new Types.ObjectId(appId),
          chatId: 'legacy-chat',
          dataId: 'legacy-3',
          obj: ChatRoleEnum.AI,
          value: [{ text: { content: 'explicit app sourceType' } }],
          durationSeconds: 3,
          responseData: [{ totalPoints: 4 }],
          deleteTime: null,
          time: new Date('2026-10-01T00:02:00.000Z')
        }
      });
      await harness.insertRawRow({
        collection: ChatItemCollectionName,
        doc: {
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          sourceType: ChatSourceTypeEnum.skillEdit,
          appId: new Types.ObjectId(appId),
          chatId: 'legacy-chat',
          dataId: 'skill-1',
          obj: ChatRoleEnum.AI,
          value: [{ text: { content: 'skill item' } }],
          userGoodFeedback: 'skill-good',
          deleteTime: null,
          time: new Date('2026-10-01T00:03:00.000Z')
        }
      });

      const repo = injectRepo(ChatItemRepoToken);
      const appItems = await repo.listByChat({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId: 'legacy-chat',
        fields: ['dataId', 'obj', 'value'],
        sortDirection: 'asc'
      });
      expect(appItems.map((row) => row.dataId)).toEqual(['legacy-1', 'legacy-3']);

      // app 来源下带 $or 的反馈检索与日志统计/导出同样排除显式 null 与非 app 来源
      expect(
        await repo.listFeedbackDataIds({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatId: 'legacy-chat',
          feedbackType: 'has_feedback'
        })
      ).toEqual({ total: 1, dataIds: ['legacy-1'] });

      const legacyPageStats = await repo.aggregateAppLogPageStats({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatIds: ['legacy-chat']
      });
      expect(legacyPageStats.get('legacy-chat')).toMatchObject({
        messageCount: 2,
        totalResponseTime: 4,
        totalPointsFromChatItem: 6,
        goodFeedback: 1
      });

      const legacyExportStats = await repo.aggregateAppLogExportStats({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatIds: ['legacy-chat'],
        needResponseTime: true,
        needPoints: true,
        needFeedback: true,
        needCustomFeedback: true,
        needAnnotated: true
      });
      expect(legacyExportStats.get('legacy-chat')).toMatchObject({
        messageCount: 2,
        totalResponseTime: 4,
        totalPointsFromChatItem: 6
      });

      // 非 app 来源不匹配缺失/null sourceType 的旧文档
      const skillItems = await repo.listByChat({
        sourceType: ChatSourceTypeEnum.skillEdit,
        sourceId: appId,
        chatId: 'legacy-chat',
        fields: ['dataId'],
        sortDirection: 'asc'
      });
      expect(skillItems.map((row) => row.dataId)).toEqual(['skill-1']);

      expect(
        await repo.areCollectionsCitedInLatestAiItems({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatId: 'legacy-chat',
          collectionIds: [colId]
        })
      ).toBe(true);

      // 按 app 来源硬删除不误删显式 sourceType: null 与 skillEdit 记录
      expect(
        await repo.deleteBySource({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatIds: ['legacy-chat']
        })
      ).toBe(2);
      const remainingDocs = await harness.client.connection
        .db!.collection(ChatItemCollectionName)
        .find({ appId: new Types.ObjectId(appId), chatId: 'legacy-chat' })
        .sort({ dataId: 1 })
        .toArray();
      expect(remainingDocs.map((doc) => doc.dataId)).toEqual(['legacy-2', 'skill-1']);

      // 新写旧读：校验物理 BSON 字段与类型完全零漂移（appId 为 ObjectId，__v 为 0，无 sourceId/多余派生列）
      const newId = createEntityId();
      const writtenTime = new Date('2026-12-01T00:00:00.000Z');
      await repo.createMany({
        items: [
          {
            _id: newId,
            teamId,
            tmbId,
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'bson-chat',
            dataId: 'bson-1',
            obj: ChatRoleEnum.AI,
            value: [{ text: { content: 'hello' } }],
            time: writtenTime,
            errorMsg: undefined
          }
        ]
      });
      const rawDoc = await harness.client.connection
        .db!.collection(ChatItemCollectionName)
        .findOne({ _id: new Types.ObjectId(newId) });
      expect(rawDoc).not.toBeNull();
      expect(rawDoc?.appId).toBeInstanceOf(Types.ObjectId);
      expect(rawDoc?.teamId).toBeInstanceOf(Types.ObjectId);
      expect(rawDoc?.tmbId).toBeInstanceOf(Types.ObjectId);
      expect(String(rawDoc?.appId)).toBe(appId);
      expect(rawDoc?.sourceType).toBe(ChatSourceTypeEnum.app);
      expect(rawDoc?.deleteTime).toBeNull();
      expect(rawDoc?.time).toEqual(writtenTime);
      expect(rawDoc?.__v).toBe(0);
      expect(Object.hasOwn(rawDoc!, 'sourceId')).toBe(false);
      expect(Object.hasOwn(rawDoc!, 'errorMsg')).toBe(false);
      expect(Object.hasOwn(rawDoc!, 'responseData')).toBe(false);

      // 滚动升级期双向乐观并发互操作：旧模型 .save() 与新仓储 updateInteractiveAiItem 共享 __v 锁
      const LegacyLiveModel = harness.client.model(
        'chatitems_legacy_live_probe',
        buildLegacyChatItemSchema(),
        ChatItemCollectionName
      );
      const staleLegacyDoc = await LegacyLiveModel.findById(newId);
      expect(staleLegacyDoc).not.toBeNull();
      expect(
        await repo.updateInteractiveAiItem({
          id: newId,
          expectedVersion: 0,
          data: { value: [{ text: { content: 'new-repo-won' } }], durationSeconds: 1.2 }
        })
      ).toBe(true);
      staleLegacyDoc!.value = [{ text: { content: 'stale-legacy-save' } }];
      staleLegacyDoc!.markModified('value');
      await expect(staleLegacyDoc!.save()).rejects.toThrow(
        /No matching document found|VersionError/
      );

      // 反向：旧模型先 create + save 推进 __v 到 1，新仓储用过期 expectedVersion: 0 写入返回 false
      const legacyCreated = await LegacyLiveModel.create({
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        sourceType: ChatSourceTypeEnum.app,
        appId: new Types.ObjectId(appId),
        chatId: 'bson-chat',
        dataId: 'legacy-created-v0',
        obj: ChatRoleEnum.AI,
        value: [{ text: { content: 'v0' } }]
      });
      const preReadByNewRepo = await repo.findActiveAiForInteractiveUpdate({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId: 'bson-chat',
        dataId: 'legacy-created-v0'
      });
      expect(preReadByNewRepo?.version).toBe(0);
      legacyCreated.value = [{ text: { content: 'legacy-won' } }];
      legacyCreated.markModified('value');
      await legacyCreated.save();
      expect(
        await repo.updateInteractiveAiItem({
          id: preReadByNewRepo!._id,
          expectedVersion: preReadByNewRepo!.version,
          data: { value: [{ text: { content: 'stale-new-repo' } }], durationSeconds: 2 }
        })
      ).toBe(false);

      // 缺失 __v 的极老存量文档：读取 version === null，首次 CAS 成功并推进至 __v: 1，二次返回 false
      const legacyNoVerId = createEntityId();
      await harness.insertRawRow({
        collection: ChatItemCollectionName,
        doc: {
          _id: new Types.ObjectId(legacyNoVerId),
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          sourceType: ChatSourceTypeEnum.app,
          appId: new Types.ObjectId(appId),
          chatId: 'bson-chat',
          dataId: 'legacy-no-ver',
          obj: ChatRoleEnum.AI,
          value: [{ text: { content: 'no-ver' } }],
          deleteTime: null
        }
      });
      const noVerSnapshot = await repo.findActiveAiForInteractiveUpdate({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId: 'bson-chat',
        dataId: 'legacy-no-ver'
      });
      expect(noVerSnapshot?.version).toBeNull();
      expect(
        await repo.updateInteractiveAiItem({
          id: legacyNoVerId,
          expectedVersion: null,
          data: { value: [{ text: { content: 'first-no-ver-win' } }], durationSeconds: 1 }
        })
      ).toBe(true);
      expect(
        await repo.updateInteractiveAiItem({
          id: legacyNoVerId,
          expectedVersion: null,
          data: { value: [{ text: { content: 'second-no-ver-stale' } }], durationSeconds: 2 }
        })
      ).toBe(false);
      const noVerRawAfter = await harness.client.connection
        .db!.collection(ChatItemCollectionName)
        .findOne({ _id: new Types.ObjectId(legacyNoVerId) });
      expect(noVerRawAfter?.__v).toBe(1);
    } finally {
      await harness.close();
    }
  });

  it('uses declared compound indexes with zero COLLSCAN across hot find and aggregate queries', async () => {
    const harness = await createMongoTestHarness({ collections: [chatItemMongoCollection] });
    try {
      const repo = injectRepo(ChatItemRepoToken);
      const model = getDbRuntime('mongo').bindMongoModel<ChatItemMongoDoc, any>(
        chatItemMongoCollection
      );
      const teamId = createEntityId();
      const tmbId = createEntityId();
      const appId = createEntityId();
      const wbId = createEntityId();
      const colId = createEntityId();

      await repo.createMany({
        items: [
          {
            teamId,
            tmbId,
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'c1',
            dataId: 'r1',
            obj: ChatRoleEnum.Human,
            value: [{ text: { content: 'q1' } }]
          },
          {
            teamId,
            tmbId,
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'c1',
            dataId: 'r1',
            obj: ChatRoleEnum.AI,
            value: [{ text: { content: 'a1' }, contextCheckpoint: 'cp-1' }],
            userGoodFeedback: 'good',
            citeCollectionIds: [colId]
          },
          {
            teamId,
            tmbId,
            sourceType: ChatSourceTypeEnum.workflowBuilder,
            sourceId: wbId,
            chatId: 'wb1',
            dataId: 'wb-r1',
            obj: ChatRoleEnum.AI,
            value: [{ workflowBuilderVersion: makeWorkflowBuilderVersion(1) }]
          }
        ]
      });

      // 1. findByDataId (app & workflowBuilder)
      const appByDataId = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () =>
          repo.findByDataId({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'c1',
            dataId: 'r1',
            fields: ['dataId', 'obj']
          })
      });
      expect(appByDataId.explain.hasCollscan).toBe(false);

      const wbByDataId = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () =>
          repo.findByDataId({
            sourceType: ChatSourceTypeEnum.workflowBuilder,
            sourceId: wbId,
            chatId: 'wb1',
            dataId: 'wb-r1',
            fields: ['dataId', 'obj']
          })
      });
      expect(wbByDataId.explain.hasCollscan).toBe(false);

      // 2. listByChat (desc & asc)
      const listDesc = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repo.listByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'c1',
            fields: ['dataId', 'obj'],
            sortDirection: 'desc',
            limit: 10
          })
      });
      expect(listDesc.explain.hasCollscan).toBe(false);
      expect(listDesc.explain.hasSort).toBe(false);

      const wbListDesc = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repo.listByChat({
            sourceType: ChatSourceTypeEnum.workflowBuilder,
            sourceId: wbId,
            chatId: 'wb1',
            fields: ['dataId', 'obj'],
            sortDirection: 'desc',
            limit: 10
          })
      });
      expect(wbListDesc.explain.hasCollscan).toBe(false);
      expect(wbListDesc.explain.hasSort).toBe(false);

      // 3. findLatestContextCheckpoint
      const checkpointExplain = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () =>
          repo.findLatestContextCheckpoint({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'c1',
            fields: ['dataId']
          })
      });
      expect(checkpointExplain.explain.hasCollscan).toBe(false);

      // 4. listFeedbackDataIds
      const feedbackExplain = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repo.listFeedbackDataIds({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'c1',
            feedbackType: 'good'
          })
      });
      expect(feedbackExplain.explain.hasCollscan).toBe(false);

      // 5. areCollectionsCitedInLatestAiItems aggregate
      const citeCaptured = await captureAggregatePipeline({
        model,
        run: () =>
          repo.areCollectionsCitedInLatestAiItems({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'c1',
            collectionIds: [colId]
          })
      });
      expect(citeCaptured.result).toBe(true);
      const citeExplain = inspectMongoExplainResult(
        await model.aggregate(citeCaptured.pipeline).explain('executionStats')
      );
      expect(citeExplain.hasCollscan).toBe(false);

      // 6. aggregateFeedbackStats
      const statsCaptured = await captureAggregatePipeline({
        model,
        run: () =>
          repo.aggregateFeedbackStats({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'c1'
          })
      });
      expect(statsCaptured.result.goodFeedbackCount).toBe(1);
      const statsExplain = inspectMongoExplainResult(
        await model.aggregate(statsCaptured.pipeline).explain('executionStats')
      );
      expect(statsExplain.hasCollscan).toBe(false);

      // 7. aggregateAppLogPageStats
      const logPageCaptured = await captureAggregatePipeline({
        model,
        run: () =>
          repo.aggregateAppLogPageStats({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatIds: ['c1']
          })
      });
      expect(logPageCaptured.result.get('c1')?.messageCount).toBe(2);
      const logPageExplain = inspectMongoExplainResult(
        await model.aggregate(logPageCaptured.pipeline).explain('executionStats')
      );
      expect(logPageExplain.hasCollscan).toBe(false);

      // 8. aggregateAppLogExportStats
      const logExportCaptured = await captureAggregatePipeline({
        model,
        run: () =>
          repo.aggregateAppLogExportStats({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatIds: ['c1'],
            needResponseTime: true,
            needPoints: true,
            needFeedback: true,
            needCustomFeedback: true,
            needAnnotated: true
          })
      });
      expect(logExportCaptured.result.get('c1')?.messageCount).toBe(2);
      const logExportExplain = inspectMongoExplainResult(
        await model.aggregate(logExportCaptured.pipeline).explain('executionStats')
      );
      expect(logExportExplain.hasCollscan).toBe(false);
    } finally {
      await harness.close();
    }
  });
});

describe('ChatItemRepository behavioral contract suite', () => {
  const contractBackends = createContractBackends({
    mongoCollections: [chatItemMongoCollection],
    oceanBaseTables: [ChatItemTableName],
    oceanBaseDdls: [CHAT_ITEM_OCEANBASE_DDL]
  });

  for (const backend of contractBackends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;

      beforeAll(async () => {
        ctx = await backend.setup();
      });

      afterEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      it('rejects foreign-dialect transactions even on early-return inputs', async () => {
        const repo = injectRepo(ChatItemRepoToken);
        const scope = { sourceType: ChatSourceTypeEnum.app, sourceId: 'invalid-id' };
        const chatScope = { ...scope, chatId: '' };
        const foreignDialect = backend.dialect === 'oceanbase' ? 'mongo' : 'oceanbase';
        const foreignManaged = createManagedDbSession({
          dialect: foreignDialect,
          datasource: 'main',
          nativeTx: {}
        });
        try {
          await expect(repo.createMany({ items: [], tx: foreignManaged.session })).rejects.toThrow(
            DbConfigurationError
          );
          await expect(
            repo.softDeleteByDataIds({ ...chatScope, dataIds: [], tx: foreignManaged.session })
          ).rejects.toThrow(DbConfigurationError);
          await expect(
            repo.deleteBySource({ ...scope, chatIds: [], tx: foreignManaged.session })
          ).rejects.toThrow(DbConfigurationError);
          await expect(
            repo.listByChat({
              ...chatScope,
              fields: ['dataId'],
              sortDirection: 'asc',
              tx: foreignManaged.session
            })
          ).rejects.toThrow(DbConfigurationError);
          await expect(
            repo.aggregateFeedbackStats({ ...chatScope, tx: foreignManaged.session })
          ).rejects.toThrow(DbConfigurationError);
          await expect(
            repo.aggregateAppLogPageStats({ ...scope, chatIds: [], tx: foreignManaged.session })
          ).rejects.toThrow(DbConfigurationError);
          await expect(
            repo.setAiErrorMsg({
              ...chatScope,
              dataId: 'd-err',
              errorMsg: JSON.parse('123'),
              tx: foreignManaged.session
            })
          ).rejects.toThrow(DbConfigurationError);
          await expect(
            repo.updateAdminFeedback({
              ...chatScope,
              dataId: 'd-err',
              adminFeedback: JSON.parse('{}'),
              tx: foreignManaged.session
            })
          ).rejects.toThrow(DbConfigurationError);
          await expect(
            repo.updateUserFeedback({
              ...chatScope,
              dataId: 'd-err',
              userGoodFeedback: JSON.parse('123'),
              tx: foreignManaged.session
            })
          ).rejects.toThrow(DbConfigurationError);
          await expect(
            repo.updateFeedbackReadStatus({
              ...chatScope,
              dataId: 'd-err',
              isRead: JSON.parse('"yes"'),
              tx: foreignManaged.session
            })
          ).rejects.toThrow(DbConfigurationError);
        } finally {
          await foreignManaged.dispose('aborted');
        }
      });
      it('handles CRUD, chunked writes/deletes/reads (> CHUNK_SIZE), soft delete, and reassignChatId', async () => {
        const repo = injectRepo(ChatItemRepoToken);
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const appId = createEntityId();
        const total = CHAT_ITEM_CHUNK_SIZE + 5;
        const dataIds = Array.from({ length: total }, (_, idx) => `d-${idx}`);

        // 分片有序批量创建
        const created = await repo.createMany({
          items: dataIds.map((dataId) => ({
            teamId,
            tmbId,
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'chunk-chat',
            dataId,
            obj: ChatRoleEnum.Human,
            value: [{ text: { content: dataId } }]
          }))
        });
        expect(created).toHaveLength(total);
        expect(created[0].dataId).toBe('d-0');
        expect(created[total - 1].dataId).toBe(`d-${total - 1}`);

        // 主键重复映射到 DbUniqueConflictError
        await expect(
          repo.createMany({
            items: [
              {
                _id: created[0]._id,
                teamId,
                tmbId,
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatId: 'chunk-chat',
                dataId: 'dup',
                obj: ChatRoleEnum.Human
              }
            ]
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);

        // 分片查重与按 dataIds 批量读
        expect(
          await repo.findExistingDataId({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'chunk-chat',
            dataIds: ['not-found', ...dataIds]
          })
        ).toBeTruthy();

        const loadedByIds = await repo.listByDataIds({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatId: 'chunk-chat',
          dataIds,
          fields: ['dataId']
        });
        expect(loadedByIds).toHaveLength(total);

        // 分片软删除 + includeDeleted 切换
        const softDeleted = await repo.softDeleteByDataIds({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatId: 'chunk-chat',
          dataIds
        });
        expect(softDeleted).toBe(total);
        expect(
          await repo.countByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'chunk-chat',
            includeDeleted: false
          })
        ).toBe(0);
        expect(
          await repo.countByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'chunk-chat',
            includeDeleted: true
          })
        ).toBe(total);
        // 查重包含已软删除记录
        expect(
          await repo.findExistingDataId({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'chunk-chat',
            dataIds: ['d-0']
          })
        ).toBe('d-0');

        // reassignChatId
        const moved = await repo.reassignChatId({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          fromChatId: 'chunk-chat',
          toChatId: 'chunk-chat-moved'
        });
        expect(moved).toBe(total);
        expect(
          await repo.countByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'chunk-chat',
            includeDeleted: true
          })
        ).toBe(0);

        // deleteBySource: chatIds: [] 严格 no-op；分片/整源删除
        expect(
          await repo.deleteBySource({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatIds: []
          })
        ).toBe(0);

        const deleted = await repo.deleteBySource({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatIds: ['chunk-chat-moved']
        });
        expect(deleted).toBe(total);
      });

      it('supports pagination, paired round boundaries, checkpoint/plan recovery, and interactive updates', async () => {
        const repo = injectRepo(ChatItemRepoToken);
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const appId = createEntityId();
        const chatScope = { sourceType: ChatSourceTypeEnum.app, sourceId: appId, chatId: 'chat-p' };

        const [h1, a1, h2, a2] = await repo.createMany({
          items: [
            {
              teamId,
              tmbId,
              ...chatScope,
              dataId: 'r1',
              obj: ChatRoleEnum.Human,
              value: [{ text: { content: 'q1' } }]
            },
            {
              teamId,
              tmbId,
              ...chatScope,
              dataId: 'r1',
              obj: ChatRoleEnum.AI,
              value: [
                { text: { content: 'a1' }, contextCheckpoint: 'cp-real', plan: { planId: 'p1' } },
                { displayOnly: true, contextCheckpoint: 'cp-display', plan: { planId: 'p-disp' } }
              ]
            },
            {
              teamId,
              tmbId,
              ...chatScope,
              dataId: 'r2',
              obj: ChatRoleEnum.Human,
              value: [{ text: { content: 'q2' } }]
            },
            {
              teamId,
              tmbId,
              ...chatScope,
              dataId: 'r2',
              obj: ChatRoleEnum.AI,
              value: [
                {
                  text: { content: 'wait' },
                  interactive: {
                    type: 'userSelect',
                    interruptId: 'int-1',
                    status: 'pending',
                    params: { description: 'pick', userSelectOptions: [] }
                  }
                }
              ]
            }
          ]
        });

        // 未投影 value 时必须缺失，不补默认 []
        const objOnly = await repo.listByChat({
          ...chatScope,
          fields: ['obj'],
          sortDirection: 'asc'
        });
        expect(objOnly).toHaveLength(4);
        expect(Object.hasOwn(objOnly[0], 'value')).toBe(false);

        // 注入一条未知 obj 的脏行后，listByChat 必须 Warn & Skip 仅隔离该脏行；
        // 在带 limit（如 pageSize + 1 探针）的分页读取中，必须沿原始尾文档 _id 补齐剩余有效记录。
        const badRowId = createEntityId();
        if (backend.dialect === 'mongo') {
          await ctx.insertRawRow({
            table: ChatItemCollectionName,
            row: {
              _id: new Types.ObjectId(badRowId),
              teamId: new Types.ObjectId(teamId),
              tmbId: new Types.ObjectId(tmbId),
              appId: new Types.ObjectId(appId),
              chatId: chatScope.chatId,
              dataId: 'bad-role-row',
              obj: 'FutureUnknownRole',
              value: [{ text: { content: 'bad' } }]
            }
          });
        } else {
          await ctx.insertRawRow({
            table: ChatItemTableName,
            row: {
              _id: badRowId,
              team_id: teamId,
              tmb_id: tmbId,
              source_type: ChatSourceTypeEnum.app,
              app_id: appId,
              chat_id: chatScope.chatId,
              data_id: 'bad-role-row',
              obj: 'FutureUnknownRole',
              value: JSON.stringify([{ text: { content: 'bad' } }])
            }
          });
        }
        const filteredRows = await repo.listByChat({
          ...chatScope,
          fields: ['dataId', 'obj', 'value'],
          sortDirection: 'asc'
        });
        expect(filteredRows).toHaveLength(4);
        expect(filteredRows.every((row) => row.obj !== undefined && Array.isArray(row.value))).toBe(
          true
        );

        // 构造脏行紧贴在 limit + 1 探针位（desc 下为第 3 条、asc 下为第 3 条）的边界样本，验证双向分页均补齐 3 条有效记录。
        const descProbeWithBadInPage = await repo.listByChat({
          ...chatScope,
          fields: ['dataId', 'obj'],
          sortDirection: 'desc',
          limit: 3
        });
        expect(descProbeWithBadInPage.map((row) => row._id)).toEqual([a2._id, h2._id, a1._id]);

        const tailValid = await repo.createMany({
          items: [
            {
              teamId,
              tmbId,
              sourceType: ChatSourceTypeEnum.app,
              sourceId: appId,
              chatId: chatScope.chatId,
              dataId: 'r3',
              obj: ChatRoleEnum.Human,
              value: [{ text: { content: 'q3' } }]
            }
          ]
        });
        const tailHuman = tailValid[0];
        // asc 顺序为 [h1, a1, h2, a2, badRow, tailHuman]；从 a1 之后取 limit=3，badRow 恰好落入探针位 [h2, a2, badRow] -> 补齐 tailHuman
        const ascProbeWithBadOnSlot = await repo.listByChat({
          ...chatScope,
          fields: ['dataId', 'obj'],
          sortDirection: 'asc',
          idRange: { gt: a1._id },
          limit: 3
        });
        expect(ascProbeWithBadOnSlot.map((row) => row._id)).toEqual([
          h2._id,
          a2._id,
          tailHuman._id
        ]);
        // desc 顺序从 tailHuman 之前取 limit=3，badRow 落入页首 [badRow, a2, h2] -> 补齐 a1
        const descProbeWithBadAtHead = await repo.listByChat({
          ...chatScope,
          fields: ['dataId', 'obj'],
          sortDirection: 'desc',
          idRange: { lt: tailHuman._id },
          limit: 3
        });
        expect(descProbeWithBadAtHead.map((row) => row._id)).toEqual([a2._id, h2._id, a1._id]);

        // 统一可读过滤：countByChat、offset 分页与 existsInIdDirection 基于同一可读消息集合，连续两页无重复、不漏项
        expect(await repo.countByChat({ ...chatScope })).toBe(5);
        const offsetPage1 = await repo.listByChat({
          ...chatScope,
          fields: ['dataId', 'obj', 'value'],
          sortDirection: 'desc',
          offset: 0,
          limit: 2
        });
        const offsetPage2 = await repo.listByChat({
          ...chatScope,
          fields: ['dataId', 'obj', 'value'],
          sortDirection: 'desc',
          offset: 2,
          limit: 2
        });
        const offsetPage3 = await repo.listByChat({
          ...chatScope,
          fields: ['dataId', 'obj', 'value'],
          sortDirection: 'desc',
          offset: 4,
          limit: 2
        });
        expect([
          ...offsetPage1.map((row) => row._id),
          ...offsetPage2.map((row) => row._id),
          ...offsetPage3.map((row) => row._id)
        ]).toEqual([tailHuman._id, a2._id, h2._id, a1._id, h1._id]);
        expect(
          await repo.existsInIdDirection({
            ...chatScope,
            direction: 'after',
            anchorId: a2._id
          })
        ).toBe(true);

        if (backend.dialect === 'mongo') {
          await getDbRuntime()
            .bindMongoModel<ChatItemMongoDoc, Model<ChatItemMongoDoc>>(chatItemMongoCollection)
            .deleteMany({ _id: { $in: [badRowId, new Types.ObjectId(tailHuman._id)] } });
        } else {
          const obDb = getDbRuntime().getOceanBaseExecutorResolver()({
            datasource: 'main',
            useReadReplica: false
          }) as import('kysely').Kysely<ChatItemDatabase>;
          await obDb
            .deleteFrom(ChatItemTableName)
            .where('_id', 'in', [String(badRowId), tailHuman._id])
            .execute();
        }

        // 配对锚点与方向存在性
        expect(
          await repo.findPairedIdByDataIdAndRole({
            ...chatScope,
            dataId: 'r1',
            obj: ChatRoleEnum.AI,
            direction: 'after',
            anchorId: h1._id
          })
        ).toBe(a1._id);
        expect(
          await repo.existsInIdDirection({
            ...chatScope,
            direction: 'before',
            anchorId: h1._id
          })
        ).toBe(false);
        expect(
          await repo.existsInIdDirection({
            ...chatScope,
            direction: 'after',
            anchorId: h2._id
          })
        ).toBe(true);

        // Checkpoint & Plan 恢复跳过 displayOnly
        const latestCp = await repo.findLatestContextCheckpoint({
          ...chatScope,
          fields: ['dataId', 'value']
        });
        expect(latestCp?._id).toBe(a1._id);
        const latestPlan = await repo.findLatestPlan({
          ...chatScope,
          fields: ['dataId', 'value']
        });
        expect(latestPlan?._id).toBe(a1._id);

        // finalizePreparedItem & setAiErrorMsg
        const finalizedId = await repo.finalizePreparedItem({
          ...chatScope,
          dataId: 'r2',
          obj: ChatRoleEnum.Human,
          data: { value: [{ text: { content: 'q2-final' } }] }
        });
        expect(finalizedId).toBe(h2._id);
        expect(
          await repo.setAiErrorMsg({
            ...chatScope,
            dataId: 'r2',
            errorMsg: 'minor error'
          })
        ).toBe(true);

        // updateInteractiveCardStatus & patchValueInteractiveEntries & updateInteractiveAiItem
        expect(
          await repo.updateInteractiveCardStatus({
            ...chatScope,
            aiChatItemDataId: 'r2',
            interruptIds: ['int-1'],
            fromStatus: 'pending',
            toStatus: 'submitted'
          })
        ).toBe(true);

        // 非法 sourceId 与空 interruptIds 跨方言返回 false
        for (const override of [
          { sourceId: 'not-a-valid-oid' },
          { interruptIds: [] as string[] }
        ]) {
          expect(
            await repo.updateInteractiveCardStatus({
              ...chatScope,
              aiChatItemDataId: 'r2',
              interruptIds: ['int-1'],
              fromStatus: 'pending',
              toStatus: 'submitted',
              ...override
            })
          ).toBe(false);
        }

        if (backend.dialect === 'mongo') {
          // Mongo 原子条件写：重复触发返回 false 且不误增乐观并发版本
          expect(
            await repo.updateInteractiveCardStatus({
              ...chatScope,
              aiChatItemDataId: 'r2',
              interruptIds: ['int-1'],
              fromStatus: 'pending',
              toStatus: 'submitted'
            })
          ).toBe(false);

          // 独立原始样本直测历史 __v 为 null / 缺失 / 0：提交与取消均原子更新目标卡、保留兄弟卡并递增 __v 至 1，重复写返回 false 不增版
          const legacyCardScope = {
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'chat-legacy-card-v'
          };
          const makeLegacyCard = (interruptId: string) => ({
            interactive: {
              type: 'userSelect',
              interruptId,
              status: 'pending',
              params: { description: interruptId, userSelectOptions: [{ key: 'a', value: 'A' }] }
            }
          });
          for (const [label, versionField] of [
            ['null', { __v: null }],
            ['missing', {}],
            ['zero', { __v: 0 }]
          ] as const) {
            for (const toStatus of ['submitted', 'expired'] as const) {
              const dataId = `legacy-${label}-${toStatus}`;
              await ctx.insertRawRow({
                table: ChatItemCollectionName,
                row: {
                  _id: new Types.ObjectId(),
                  teamId: new Types.ObjectId(teamId),
                  tmbId: new Types.ObjectId(tmbId),
                  appId: new Types.ObjectId(appId),
                  sourceType: ChatSourceTypeEnum.app,
                  chatId: legacyCardScope.chatId,
                  dataId,
                  obj: ChatRoleEnum.AI,
                  value: [
                    { text: { content: 'keep' } },
                    makeLegacyCard('int-target'),
                    makeLegacyCard('int-other')
                  ],
                  ...versionField
                }
              });
              const req = {
                ...legacyCardScope,
                aiChatItemDataId: dataId,
                interruptIds: ['int-target'],
                fromStatus: 'pending' as const,
                toStatus
              };
              expect(
                await runInTransaction((tx) => repo.updateInteractiveCardStatus({ ...req, tx }), {
                  repos: [ChatItemRepoToken]
                })
              ).toBe(true);
              expect(await repo.updateInteractiveCardStatus(req)).toBe(false);
              const afterLegacy = await repo.findActiveAiForInteractiveUpdate({
                ...legacyCardScope,
                dataId
              });
              expect(afterLegacy?.version).toBe(1);
              expect(afterLegacy?.value).toMatchObject([
                { text: { content: 'keep' } },
                { interactive: { interruptId: 'int-target', status: toStatus } },
                { interactive: { interruptId: 'int-other', status: 'pending' } }
              ]);
            }
          }
        }

        const afterStatus = await repo.findLatestActiveInteractiveTail(chatScope);
        expect(afterStatus?._id).toBe(a2._id);
        expect(afterStatus?.value?.[0]).toMatchObject({
          interactive: {
            interruptId: 'int-1',
            status: 'submitted'
          }
        });

        // patchValueInteractiveEntries 写路径严格校验卡片 status，拒绝未知状态静默降级落盘
        const invalidInteractiveErr = await repo
          .patchValueInteractiveEntries({
            id: a2._id,
            updates: [
              {
                index: 0,
                interactive: {
                  type: 'userSelect',
                  params: { description: 'Pick', userSelectOptions: [{ key: 'a', value: 'A' }] },
                  interruptId: 'int-1',
                  status: 'cancelled' as 'pending'
                }
              }
            ]
          })
          .catch((error: unknown) => error);
        expect(invalidInteractiveErr).toBeInstanceOf(ZodError);
        expect((invalidInteractiveErr as ZodError).issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              code: 'invalid_value',
              path: ['interactive', 'status']
            })
          ])
        );

        // patchValueInteractiveEntries 按下标移除 interactive 同时保留兄弟 text 字段
        expect(
          await repo.patchValueInteractiveEntries({
            id: a2._id,
            updates: [{ index: 0, interactive: null }]
          })
        ).toBe(true);
        const afterPatch = await repo.findActiveAiForInteractiveUpdate({
          ...chatScope,
          dataId: 'r2'
        });
        const versionAfterCardStatus = backend.dialect === 'mongo' ? 1 : 0;
        expect(afterPatch?.value).toEqual([{ text: { content: 'wait' } }]);
        // Mongo updateInteractiveCardStatus(pending -> submitted) 原子递增 __v 至 1，OceanBase 保持 0
        expect(afterPatch?.version).toBe(versionAfterCardStatus);

        // interactive: null 对越界下标必须是 no-op（不得填充 null 或追加 {}）
        expect(
          await repo.patchValueInteractiveEntries({
            id: a2._id,
            updates: [{ index: 5, interactive: null }]
          })
        ).toBe(true);
        const afterOobPatch = await repo.findActiveAiForInteractiveUpdate({
          ...chatScope,
          dataId: 'r2'
        });
        expect(afterOobPatch?.value).toEqual([{ text: { content: 'wait' } }]);

        // updateInteractiveAiItem 仅写入传入字段，并严格校验乐观并发版本
        expect(
          await repo.updateInteractiveAiItem({
            id: a2._id,
            expectedVersion: afterPatch!.version,
            data: {
              value: [{ text: { content: 'resumed' } }],
              durationSeconds: 3.5,
              citeCollectionIds: ['col-a']
            }
          })
        ).toBe(true);
        const afterInteractive = await repo.findActiveAiForInteractiveUpdate({
          ...chatScope,
          dataId: 'r2'
        });
        expect(afterInteractive?.durationSeconds).toBe(3.5);
        expect(afterInteractive?.citeCollectionIds).toEqual(['col-a']);
        expect(afterInteractive?.version).toBe(versionAfterCardStatus + 1);

        // 过期版本写入返回 false 且不覆盖已提交值
        expect(
          await repo.updateInteractiveAiItem({
            id: a2._id,
            expectedVersion: versionAfterCardStatus,
            data: {
              value: [{ text: { content: 'stale-overwrite' } }],
              durationSeconds: 99
            }
          })
        ).toBe(false);
        const preservedAfterStale = await repo.findActiveAiForInteractiveUpdate({
          ...chatScope,
          dataId: 'r2'
        });
        expect(preservedAfterStale?.value).toEqual([{ text: { content: 'resumed' } }]);
        expect(preservedAfterStale?.durationSeconds).toBe(3.5);

        // 硬删后更新返回 false
        await repo.deleteBySource({ ...chatScope, chatIds: [chatScope.chatId] });
        expect(
          await repo.updateInteractiveAiItem({
            id: a2._id,
            expectedVersion: versionAfterCardStatus + 1,
            data: {
              value: [{ text: { content: 'after-delete' } }],
              durationSeconds: 5
            }
          })
        ).toBe(false);
      });

      it('preserves 3-state user feedback, atomic removeCustomFeedbackAtIndex, feedback stats, citations, and app log aggregations', async () => {
        const repo = injectRepo(ChatItemRepoToken);
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const appId = createEntityId();
        const chatScope = { sourceType: ChatSourceTypeEnum.app, sourceId: appId, chatId: 'chat-f' };

        const [h1, a1, a2] = await repo.createMany({
          items: [
            {
              teamId,
              tmbId,
              ...chatScope,
              dataId: 'r1',
              obj: ChatRoleEnum.Human,
              value: [{ text: { content: 'question' } }]
            },
            {
              teamId,
              tmbId,
              ...chatScope,
              dataId: 'r1',
              obj: ChatRoleEnum.AI,
              value: [{ text: { content: 'answer' } }],
              durationSeconds: 2.5,
              customFeedbacks: ['cf0', 'cf1', 'cf2'],
              citeCollectionIds: ['col-1', 'col-2']
            },
            {
              teamId,
              tmbId,
              ...chatScope,
              dataId: 'r2',
              obj: ChatRoleEnum.AI,
              value: [{ text: { content: 'answer2' } }],
              durationSeconds: 1.5,
              userBadFeedback: 'bad-reason',
              isFeedbackRead: true
            }
          ]
        });

        // 1. updateUserFeedback：Mongo 保留 string / 显式 null / undefined 三态；OceanBase 方案 A 将 SQL NULL 统一输出 undefined
        await repo.updateUserFeedback({
          ...chatScope,
          dataId: 'r1',
          userGoodFeedback: 'great',
          userBadFeedback: null
        });
        const fb1 = await repo.findAiUserFeedbackByDataId({ ...chatScope, dataId: 'r1' });
        expect(fb1?.userGoodFeedback).toBe('great');
        const pushFb1 = await repo.findLogPushItemById({ id: a1._id });
        expect(pushFb1?.userGoodFeedback).toBe('great');
        if (backend.dialect === 'mongo') {
          expect(Object.hasOwn(fb1!, 'userBadFeedback')).toBe(true);
          expect(fb1?.userBadFeedback).toBeNull();
          expect(Object.hasOwn(pushFb1!, 'userBadFeedback')).toBe(true);
          expect(pushFb1?.userBadFeedback).toBeNull();
        } else {
          expect(Object.hasOwn(fb1!, 'userBadFeedback')).toBe(false);
          expect(Object.hasOwn(pushFb1!, 'userBadFeedback')).toBe(false);
        }

        await repo.updateUserFeedback({
          ...chatScope,
          dataId: 'r1',
          userGoodFeedback: undefined,
          userBadFeedback: ''
        });
        const fb2 = await repo.findAiUserFeedbackByDataId({ ...chatScope, dataId: 'r1' });
        expect(Object.hasOwn(fb2!, 'userGoodFeedback')).toBe(false);
        expect(fb2?.userBadFeedback).toBe('');

        await repo.updateUserFeedback({
          ...chatScope,
          dataId: 'r1',
          userGoodFeedback: 'great-again',
          userBadFeedback: undefined
        });

        // 1b. finalizePreparedItem 反馈字段部分更新：未传/undefined 保留，'' 原样写入，null 清空（Mongo 保留 null，OB 省略键）
        expect(
          await repo.finalizePreparedItem({
            ...chatScope,
            dataId: 'r1',
            obj: ChatRoleEnum.AI,
            data: { userGoodFeedback: undefined, durationSeconds: 2.5 }
          })
        ).toBe(a1._id);
        const finOmitR1 = await repo.findAiUserFeedbackByDataId({ ...chatScope, dataId: 'r1' });
        expect(finOmitR1?.userGoodFeedback).toBe('great-again');
        expect(Object.hasOwn(finOmitR1!, 'userBadFeedback')).toBe(false);

        expect(
          await repo.finalizePreparedItem({
            ...chatScope,
            dataId: 'r2',
            obj: ChatRoleEnum.AI,
            data: { durationSeconds: 1.5 }
          })
        ).toBe(a2._id);
        const finOmitR2 = await repo.findAiUserFeedbackByDataId({ ...chatScope, dataId: 'r2' });
        expect(Object.hasOwn(finOmitR2!, 'userGoodFeedback')).toBe(false);
        expect(finOmitR2?.userBadFeedback).toBe('bad-reason');

        expect(
          await repo.finalizePreparedItem({
            ...chatScope,
            dataId: 'r1',
            obj: ChatRoleEnum.AI,
            data: { userBadFeedback: '' }
          })
        ).toBe(a1._id);
        const finEmptyBadR1 = await repo.findAiUserFeedbackByDataId({ ...chatScope, dataId: 'r1' });
        expect(finEmptyBadR1?.userGoodFeedback).toBe('great-again');
        expect(finEmptyBadR1?.userBadFeedback).toBe('');

        expect(
          await repo.finalizePreparedItem({
            ...chatScope,
            dataId: 'r1',
            obj: ChatRoleEnum.AI,
            data: { userGoodFeedback: '' }
          })
        ).toBe(a1._id);
        const finEmptyGoodR1 = await repo.findAiUserFeedbackByDataId({
          ...chatScope,
          dataId: 'r1'
        });
        expect(finEmptyGoodR1?.userGoodFeedback).toBe('');
        expect(finEmptyGoodR1?.userBadFeedback).toBe('');

        expect(
          await repo.finalizePreparedItem({
            ...chatScope,
            dataId: 'r1',
            obj: ChatRoleEnum.AI,
            data: { userGoodFeedback: null, userBadFeedback: null }
          })
        ).toBe(a1._id);
        const finNullR1 = await repo.findAiUserFeedbackByDataId({ ...chatScope, dataId: 'r1' });
        const pushFinNullR1 = await repo.findLogPushItemById({ id: a1._id });
        if (backend.dialect === 'mongo') {
          expect(Object.hasOwn(finNullR1!, 'userGoodFeedback')).toBe(true);
          expect(finNullR1?.userGoodFeedback).toBeNull();
          expect(Object.hasOwn(finNullR1!, 'userBadFeedback')).toBe(true);
          expect(finNullR1?.userBadFeedback).toBeNull();
          expect(Object.hasOwn(pushFinNullR1!, 'userGoodFeedback')).toBe(true);
          expect(pushFinNullR1?.userGoodFeedback).toBeNull();
          expect(Object.hasOwn(pushFinNullR1!, 'userBadFeedback')).toBe(true);
          expect(pushFinNullR1?.userBadFeedback).toBeNull();
        } else {
          expect(Object.hasOwn(finNullR1!, 'userGoodFeedback')).toBe(false);
          expect(Object.hasOwn(finNullR1!, 'userBadFeedback')).toBe(false);
          expect(Object.hasOwn(pushFinNullR1!, 'userGoodFeedback')).toBe(false);
          expect(Object.hasOwn(pushFinNullR1!, 'userBadFeedback')).toBe(false);
        }

        // 恢复 r1 为后续聚合与推送断言预期状态
        await repo.updateUserFeedback({
          ...chatScope,
          dataId: 'r1',
          userGoodFeedback: 'great-again',
          userBadFeedback: undefined
        });

        // 2. updateAdminFeedback & updateFeedbackReadStatus
        await repo.updateAdminFeedback({
          ...chatScope,
          dataId: 'r1',
          adminFeedback: {
            datasetId: 'ds-1',
            collectionId: 'col-1',
            feedbackDataId: 'fb-1',
            q: 'Q',
            a: 'A'
          }
        });
        await repo.updateFeedbackReadStatus({
          ...chatScope,
          dataId: 'r1',
          isRead: false
        });

        // 3. listFeedbackDataIds & aggregateFeedbackStats
        const allFeedbacks = await repo.listFeedbackDataIds({
          ...chatScope,
          feedbackType: 'has_feedback'
        });
        expect(allFeedbacks).toEqual({ total: 2, dataIds: ['r1', 'r2'] });
        const unreadGood = await repo.listFeedbackDataIds({
          ...chatScope,
          feedbackType: 'good',
          unreadOnly: true
        });
        expect(unreadGood).toEqual({ total: 1, dataIds: ['r1'] });

        const stats = await repo.aggregateFeedbackStats(chatScope);
        expect(stats).toEqual({
          goodFeedbackCount: 1,
          badFeedbackCount: 1,
          unreadGoodFeedbackCount: 1,
          unreadBadFeedbackCount: 0
        });

        // 4. removeCustomFeedbackAtIndex：0 / 尾 / 越界 / 历史 null 元素安全清理
        expect(
          await repo.removeCustomFeedbackAtIndex({ ...chatScope, dataId: 'r1', index: 0 })
        ).toBe(true);
        const afterRemove0 = await repo.findByDataId({
          ...chatScope,
          dataId: 'r1',
          obj: ChatRoleEnum.AI,
          fields: ['customFeedbacks']
        });
        expect(afterRemove0?.customFeedbacks).toEqual(['cf1', 'cf2']);

        // 越界下标安全保持原数组
        await repo.removeCustomFeedbackAtIndex({ ...chatScope, dataId: 'r1', index: 99 });
        const afterOob = await repo.findByDataId({
          ...chatScope,
          dataId: 'r1',
          obj: ChatRoleEnum.AI,
          fields: ['customFeedbacks']
        });
        expect(afterOob?.customFeedbacks).toEqual(['cf1', 'cf2']);

        // 5. areCollectionsCitedInLatestAiItems
        expect(
          await repo.areCollectionsCitedInLatestAiItems({
            ...chatScope,
            collectionIds: ['col-1']
          })
        ).toBe(true);
        expect(
          await repo.areCollectionsCitedInLatestAiItems({
            ...chatScope,
            collectionIds: ['col-1', 'col-missing']
          })
        ).toBe(false);

        // 6. findLogPushItemById & findTimeByDataId
        const pushHuman = await repo.findLogPushItemById({ id: h1._id });
        const pushAi = await repo.findLogPushItemById({ id: a1._id });
        expect(pushHuman?.obj).toBe(ChatRoleEnum.Human);
        expect(pushAi?.userGoodFeedback).toBe('great-again');
        if (backend.dialect === 'mongo') {
          expect(pushAi?.durationSeconds).toBe(2.5);
        }
        expect((await repo.findTimeByDataId({ ...chatScope, dataId: 'r1' }))?.time).toBeInstanceOf(
          Date
        );

        // 7. aggregateAppLogPageStats & aggregateAppLogExportStats
        const pageStats = await repo.aggregateAppLogPageStats({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatIds: ['chat-f']
        });
        expect(pageStats.get('chat-f')).toEqual({
          _id: 'chat-f',
          messageCount: 3,
          totalResponseTime: 4,
          aiMessageCount: 2,
          adminMark: 1,
          goodFeedback: 1,
          badFeedback: 1,
          customFeedback: 2,
          totalPointsFromChatItem: 0
        });

        const exportStats = await repo.aggregateAppLogExportStats({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatIds: ['chat-f'],
          needResponseTime: true,
          needPoints: true,
          needFeedback: true,
          needCustomFeedback: true,
          needAnnotated: true
        });
        const exportEntry = exportStats.get('chat-f');
        expect(exportEntry?.messageCount).toBe(3);
        expect(exportEntry?.chatDetails).toHaveLength(3);
        expect(exportEntry?.userGoodFeedbackItems).toHaveLength(1);
        expect(exportEntry?.userBadFeedbackItems).toHaveLength(1);
        expect(exportEntry?.customFeedbackItems).toHaveLength(1);
        expect(exportEntry?.markItems).toHaveLength(1);
        expect(a2._id).toBeTruthy();

        // 7b. 空字符串反馈 1:1 对齐：MongoDB `$cond`/`$filter` 仅视 false/null/0/undefined 为 falsy，'' 为 truthy
        const emptyFbScope = {
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatId: 'chat-empty-fb'
        };
        await repo.createMany({
          items: [
            {
              teamId,
              tmbId,
              ...emptyFbScope,
              dataId: 'ef-1',
              obj: ChatRoleEnum.AI,
              value: [],
              userGoodFeedback: '',
              userBadFeedback: ''
            }
          ]
        });
        expect(await repo.aggregateFeedbackStats(emptyFbScope)).toEqual({
          goodFeedbackCount: 1,
          badFeedbackCount: 1,
          unreadGoodFeedbackCount: 1,
          unreadBadFeedbackCount: 1
        });
        const emptyFbPageStats = await repo.aggregateAppLogPageStats({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatIds: ['chat-empty-fb']
        });
        expect(emptyFbPageStats.get('chat-empty-fb')).toMatchObject({
          goodFeedback: 1,
          badFeedback: 1
        });
        const emptyFbExportStats = await repo.aggregateAppLogExportStats({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatIds: ['chat-empty-fb'],
          needResponseTime: false,
          needPoints: false,
          needFeedback: true,
          needCustomFeedback: false,
          needAnnotated: false
        });
        const emptyFbExport = emptyFbExportStats.get('chat-empty-fb');
        expect(emptyFbExport?.userGoodFeedbackItems).toHaveLength(1);
        expect(emptyFbExport?.userBadFeedbackItems).toHaveLength(1);

        // 8. 历史聚合口径 1:1 对齐：正常内联积分累加，字符串脏值沿基线 $add 抛错（不静默归零）
        if (backend.dialect === 'mongo') {
          await ctx.insertRawRow({
            table: ChatItemCollectionName,
            row: {
              teamId: new Types.ObjectId(teamId),
              tmbId: new Types.ObjectId(tmbId),
              sourceType: ChatSourceTypeEnum.app,
              appId: new Types.ObjectId(appId),
              chatId: 'chat-points-ok',
              dataId: 'pts-1',
              obj: ChatRoleEnum.AI,
              value: [],
              responseData: [{ totalPoints: 2.5 }, { totalPoints: null }],
              deleteTime: null
            }
          });
        } else {
          await ctx.insertRawRow({
            table: ChatItemTableName,
            row: {
              _id: createEntityId(),
              team_id: teamId,
              tmb_id: tmbId,
              source_type: ChatSourceTypeEnum.app,
              app_id: appId,
              chat_id: 'chat-points-ok',
              data_id: 'pts-1',
              obj: ChatRoleEnum.AI,
              value: '[]',
              response_data: JSON.stringify([{ totalPoints: 2.5 }, { totalPoints: null }]),
              delete_time: null
            }
          });
        }
        const okPointsStats = await repo.aggregateAppLogPageStats({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatIds: ['chat-points-ok']
        });
        expect(okPointsStats.get('chat-points-ok')?.totalPointsFromChatItem).toBe(2.5);

        if (backend.dialect === 'mongo') {
          await ctx.insertRawRow({
            table: ChatItemCollectionName,
            row: {
              teamId: new Types.ObjectId(teamId),
              tmbId: new Types.ObjectId(tmbId),
              sourceType: ChatSourceTypeEnum.app,
              appId: new Types.ObjectId(appId),
              chatId: 'chat-points-bad',
              dataId: 'pts-bad',
              obj: ChatRoleEnum.AI,
              value: [],
              responseData: [{ totalPoints: 'not-a-number' }],
              deleteTime: null
            }
          });
        } else {
          await ctx.insertRawRow({
            table: ChatItemTableName,
            row: {
              _id: createEntityId(),
              team_id: teamId,
              tmb_id: tmbId,
              source_type: ChatSourceTypeEnum.app,
              app_id: appId,
              chat_id: 'chat-points-bad',
              data_id: 'pts-bad',
              obj: ChatRoleEnum.AI,
              value: '[]',
              response_data: JSON.stringify([{ totalPoints: 'not-a-number' }]),
              delete_time: null
            }
          });
        }
        const expectLegacyPointsRejected = async (
          promise: Promise<unknown>,
          expected: { mongoCode: number; mongoMessage: RegExp; oceanBaseMessage: RegExp }
        ) => {
          const error = await promise.catch((err: unknown) => err);
          if (backend.dialect === 'mongo') {
            expect(error).toBeInstanceOf(mongo.MongoServerError);
            expect((error as mongo.MongoServerError).code).toBe(expected.mongoCode);
            expect((error as mongo.MongoServerError).message).toMatch(expected.mongoMessage);
          } else {
            expect(error).toBeInstanceOf(TypeError);
            expect((error as TypeError).message).toMatch(expected.oceanBaseMessage);
          }
        };
        const badTotalPointsExpected = {
          mongoCode: 14,
          mongoMessage: /\$add only supports numeric or date types, not string/,
          oceanBaseMessage:
            /Invalid legacy inline responseData\.totalPoints: expected number, got string/
        };
        await expectLegacyPointsRejected(
          repo.aggregateAppLogPageStats({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatIds: ['chat-points-bad']
          }),
          badTotalPointsExpected
        );
        await expectLegacyPointsRejected(
          repo.aggregateAppLogExportStats({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatIds: ['chat-points-bad'],
            needResponseTime: false,
            needPoints: true,
            needFeedback: false,
            needCustomFeedback: false,
            needAnnotated: false
          }),
          badTotalPointsExpected
        );

        // Must-Fix 2: 非数组历史内联 responseData（例如字符串 '[]'）在两类积分聚合中均与 Mongo `$reduce` 一致拒绝。
        if (backend.dialect === 'mongo') {
          await ctx.insertRawRow({
            table: ChatItemCollectionName,
            row: {
              teamId: new Types.ObjectId(teamId),
              tmbId: new Types.ObjectId(tmbId),
              sourceType: ChatSourceTypeEnum.app,
              appId: new Types.ObjectId(appId),
              chatId: 'chat-points-bad-str',
              dataId: 'pts-bad-str',
              obj: ChatRoleEnum.AI,
              value: [],
              responseData: '[]',
              deleteTime: null
            }
          });
        } else {
          await ctx.insertRawRow({
            table: ChatItemTableName,
            row: {
              _id: createEntityId(),
              team_id: teamId,
              tmb_id: tmbId,
              source_type: ChatSourceTypeEnum.app,
              app_id: appId,
              chat_id: 'chat-points-bad-str',
              data_id: 'pts-bad-str',
              obj: ChatRoleEnum.AI,
              value: '[]',
              response_data: JSON.stringify('[]'),
              delete_time: null
            }
          });
        }
        const badResponseDataTypeExpected = {
          mongoCode: 40080,
          mongoMessage: /\$reduce requires that 'input' be an array/,
          oceanBaseMessage: /Invalid legacy inline responseData: expected array, got string/
        };
        await expectLegacyPointsRejected(
          repo.aggregateAppLogPageStats({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatIds: ['chat-points-bad-str']
          }),
          badResponseDataTypeExpected
        );
        await expectLegacyPointsRejected(
          repo.aggregateAppLogExportStats({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatIds: ['chat-points-bad-str'],
            needResponseTime: false,
            needPoints: true,
            needFeedback: false,
            needCustomFeedback: false,
            needAnnotated: false
          }),
          badResponseDataTypeExpected
        );
      });

      it('enforces atomic Workflow Builder version CAS and task reference queries', async () => {
        const repo = injectRepo(ChatItemRepoToken);
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const appId = createEntityId();
        const chatScope = {
          sourceType: ChatSourceTypeEnum.workflowBuilder,
          sourceId: appId,
          chatId: 'wb-chat'
        };

        const [reqItem, previewItem, receiptItem] = await repo.createMany({
          items: [
            {
              teamId,
              tmbId,
              ...chatScope,
              dataId: 'req-1',
              obj: ChatRoleEnum.Human,
              value: [{ text: { content: 'build workflow' } }]
            },
            {
              teamId,
              tmbId,
              ...chatScope,
              dataId: 'prev-1',
              obj: ChatRoleEnum.AI,
              value: [{ text: { content: 'preview' } }]
            },
            {
              teamId,
              tmbId,
              ...chatScope,
              dataId: 'receipt-1',
              obj: ChatRoleEnum.AI,
              value: [
                {
                  tools: [
                    {
                      id: 't1',
                      functionName: 'workflow_cli_commit',
                      response: JSON.stringify({
                        ok: true,
                        taskId: 'task.special+id',
                        state: 'candidate_ready'
                      })
                    }
                  ]
                }
              ]
            }
          ]
        });

        // 1. prependWorkflowBuilderVersionIfAbsent CAS：首次成功，重复失败
        const v1 = makeWorkflowBuilderVersion(1);
        expect(
          await repo.prependWorkflowBuilderVersionIfAbsent({
            ...chatScope,
            tmbId,
            dataId: 'prev-1',
            version: v1
          })
        ).toBe(true);
        expect(
          await repo.prependWorkflowBuilderVersionIfAbsent({
            ...chatScope,
            tmbId,
            dataId: 'prev-1',
            version: makeWorkflowBuilderVersion(2)
          })
        ).toBe(false);

        const versions = await repo.listActiveWorkflowBuilderVersionItems({
          ...chatScope,
          teamId,
          tmbId
        });
        expect(versions).toHaveLength(1);
        expect(versions[0].dataId).toBe('prev-1');
        expect(versions[0].value[0]).toEqual({ workflowBuilderVersion: v1 });
        expect(versions[0].value[1]).toEqual({ text: { content: 'preview' } });

        // 2. commitWorkflowBuilderVersionApplied 原子 CAS：仅首次胜出
        const appliedV1 = { ...v1, appliedAt: '2026-12-01T00:05:00.000Z' };
        const [firstWin, secondWin] = await Promise.all([
          repo.commitWorkflowBuilderVersionApplied({
            id: previewItem._id,
            checksum: v1.checksum,
            appliedVersion: appliedV1
          }),
          repo.commitWorkflowBuilderVersionApplied({
            id: previewItem._id,
            checksum: v1.checksum,
            appliedVersion: { ...v1, appliedAt: '2026-12-01T00:06:00.000Z' }
          })
        ]);
        expect([firstWin, secondWin].filter(Boolean)).toHaveLength(1);

        const committedValue = await repo.findActiveValueByScope({
          ...chatScope,
          teamId,
          tmbId,
          dataId: 'prev-1',
          obj: ChatRoleEnum.AI
        });
        expect(committedValue?.value).toHaveLength(2);
        expect(committedValue?.value[1]).toEqual({ text: { content: 'preview' } });

        // 3. listWorkflowBuilderTaskReferenceItems（含正则元字符 taskId 转义）
        const refs = await repo.listWorkflowBuilderTaskReferenceItems({
          ...chatScope,
          teamId,
          tmbId,
          referenceDataIds: ['req-1', 'prev-1'],
          toolFunctionNames: ['workflow_cli_commit'],
          taskId: 'task.special+id',
          fields: ['dataId', 'obj', 'value']
        });
        expect(refs.map((row) => row._id)).toEqual([reqItem._id, previewItem._id, receiptItem._id]);
      });

      it('projects legacy inline responseData with quoteAuth mode while stripping heavy fields', async () => {
        const repo = injectRepo(ChatItemRepoToken);
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const appId = createEntityId();
        const chatScope = {
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatId: 'chat-inline-quote'
        };

        const inlineResponseData = [
          null,
          'corrupt-entry',
          {
            id: 'chat-1',
            moduleType: 'chatNode',
            historyPreview: [{ obj: 'Human', value: 'very heavy history' }]
          },
          {
            id: 'search-1',
            moduleType: 'datasetSearchNode',
            toolRes: { raw: 'heavy tool output' },
            quoteList: [{ id: 'q1', collectionId: 'col1', q: 'heavy quote text' }],
            retrievalResults: [{ id: 'r1', collectionId: 'col1', q: 'heavy retrieval' }],
            pluginDetail: [
              {
                id: 'nested-1',
                moduleType: 'datasetSearchNode',
                quoteList: [{ id: 'q2', collectionId: 'col1' }]
              }
            ]
          }
        ];
        if (backend.dialect === 'mongo') {
          await ctx.insertRawRow({
            table: ChatItemCollectionName,
            row: {
              _id: new Types.ObjectId(createEntityId()),
              teamId: new Types.ObjectId(teamId),
              tmbId: new Types.ObjectId(tmbId),
              sourceType: ChatSourceTypeEnum.app,
              appId: new Types.ObjectId(appId),
              chatId: chatScope.chatId,
              dataId: 'ai-inline-1',
              obj: ChatRoleEnum.AI,
              value: [],
              responseData: inlineResponseData,
              time: new Date()
            }
          });
        } else {
          await ctx.insertRawRow({
            table: ChatItemTableName,
            row: {
              _id: createEntityId(),
              team_id: teamId,
              tmb_id: tmbId,
              source_type: ChatSourceTypeEnum.app,
              app_id: appId,
              chat_id: chatScope.chatId,
              data_id: 'ai-inline-1',
              obj: ChatRoleEnum.AI,
              value: '[]',
              response_data: JSON.stringify(inlineResponseData),
              time: new Date()
            }
          });
        }

        const fullDoc = await repo.findAiInlineResponseByDataId({
          ...chatScope,
          dataId: 'ai-inline-1'
        });
        const fullChatNode = fullDoc?.responseData?.[2];
        expect(isPlainRecord(fullChatNode) ? fullChatNode.historyPreview : undefined).toBeDefined();

        const quoteAuthDoc = await repo.findAiInlineResponseByDataId({
          ...chatScope,
          dataId: 'ai-inline-1',
          mode: 'quoteAuth'
        });
        const recordNodes = (quoteAuthDoc?.responseData ?? []).filter(isPlainRecord);
        const chatNode = recordNodes.find((node) => node.id === 'chat-1');
        const searchNode = recordNodes.find((node) => node.id === 'search-1');
        expect(chatNode).toBeDefined();
        expect(chatNode).not.toHaveProperty('historyPreview');
        expect(searchNode).toEqual({
          id: 'search-1',
          moduleType: 'datasetSearchNode',
          quoteList: [{ id: 'q1', collectionId: 'col1' }],
          pluginDetail: [
            {
              id: 'nested-1',
              moduleType: 'datasetSearchNode',
              quoteList: [{ id: 'q2', collectionId: 'col1' }]
            }
          ]
        });

        const shapeCases = [
          {
            dataId: 'ai-inline-missing',
            hasResponseData: false,
            expectedFullHasKey: false,
            expectedQuoteAuthHasKey: false
          },
          {
            dataId: 'ai-inline-null',
            hasResponseData: true,
            rawResponseData: null as unknown,
            expectedFullHasKey: true,
            expectedFullValue: null as unknown,
            expectedQuoteAuthHasKey: false
          },
          {
            dataId: 'ai-inline-empty-arr',
            hasResponseData: true,
            rawResponseData: [] as unknown,
            expectedFullHasKey: true,
            expectedFullValue: [] as unknown,
            expectedQuoteAuthHasKey: true,
            expectedQuoteAuthValue: [] as unknown
          },
          {
            dataId: 'ai-inline-json-str-arr',
            hasResponseData: true,
            rawResponseData: '[]' as unknown,
            expectedFullHasKey: false,
            expectedQuoteAuthHasKey: false
          }
        ];

        const obDb =
          backend.dialect === 'oceanbase'
            ? (getDbRuntime().getOceanBaseExecutorResolver()({
                datasource: 'main',
                useReadReplica: false
              }) as import('kysely').Kysely<ChatItemDatabase>)
            : undefined;
        for (const item of shapeCases) {
          if (backend.dialect === 'mongo') {
            await ctx.insertRawRow({
              table: ChatItemCollectionName,
              row: {
                _id: new Types.ObjectId(createEntityId()),
                teamId: new Types.ObjectId(teamId),
                tmbId: new Types.ObjectId(tmbId),
                sourceType: ChatSourceTypeEnum.app,
                appId: new Types.ObjectId(appId),
                chatId: chatScope.chatId,
                dataId: item.dataId,
                obj: ChatRoleEnum.AI,
                value: [],
                ...(item.hasResponseData ? { responseData: item.rawResponseData } : {}),
                time: new Date()
              }
            });
          } else {
            await obDb!
              .insertInto(ChatItemTableName)
              .values({
                _id: createEntityId(),
                team_id: teamId,
                tmb_id: tmbId,
                source_type: ChatSourceTypeEnum.app,
                app_id: appId,
                chat_id: Buffer.from(chatScope.chatId, 'utf8'),
                data_id: item.dataId,
                obj: ChatRoleEnum.AI,
                value: sqlOceanBaseJson([]),
                response_data: item.hasResponseData ? sqlOceanBaseJson(item.rawResponseData) : null,
                has_context_checkpoint: 0,
                has_plan: 0,
                has_workflow_builder_version: 0,
                time: new Date()
              })
              .execute();
          }

          const fullShapeDoc = await repo.findAiInlineResponseByDataId({
            ...chatScope,
            dataId: item.dataId,
            mode: 'full'
          });
          expect(fullShapeDoc).not.toBeNull();
          expect(Object.hasOwn(fullShapeDoc!, 'responseData')).toBe(item.expectedFullHasKey);
          if (item.expectedFullHasKey) {
            expect(fullShapeDoc!.responseData).toEqual(item.expectedFullValue);
          }

          const quoteAuthShapeDoc = await repo.findAiInlineResponseByDataId({
            ...chatScope,
            dataId: item.dataId,
            mode: 'quoteAuth'
          });
          expect(quoteAuthShapeDoc).not.toBeNull();
          expect(Object.hasOwn(quoteAuthShapeDoc!, 'responseData')).toBe(
            item.expectedQuoteAuthHasKey
          );
          if (item.expectedQuoteAuthHasKey) {
            expect(quoteAuthShapeDoc!.responseData).toEqual(item.expectedQuoteAuthValue);
          }
        }
      });

      it('supports active transaction commit and rollback', async () => {
        const repo = injectRepo(ChatItemRepoToken);
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const appId = createEntityId();

        await expect(
          runInTransaction(
            async (tx) => {
              await repo.createMany({
                items: [
                  {
                    teamId,
                    tmbId,
                    sourceType: ChatSourceTypeEnum.app,
                    sourceId: appId,
                    chatId: 'tx-rollback',
                    dataId: 'd-rb',
                    obj: ChatRoleEnum.Human
                  }
                ],
                tx
              });
              throw new Error('force rollback');
            },
            { repos: [ChatItemRepoToken] }
          )
        ).rejects.toThrow('force rollback');

        expect(
          await repo.countByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'tx-rollback'
          })
        ).toBe(0);

        await runInTransaction(
          async (tx) => {
            await repo.createMany({
              items: [
                {
                  teamId,
                  tmbId,
                  sourceType: ChatSourceTypeEnum.app,
                  sourceId: appId,
                  chatId: 'tx-commit',
                  dataId: 'd-ok',
                  obj: ChatRoleEnum.Human
                }
              ],
              tx
            });
          },
          { repos: [ChatItemRepoToken] }
        );

        expect(
          await repo.countByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'tx-commit'
          })
        ).toBe(1);

        if (backend.dialect === 'oceanbase') {
          // Case C3: 80KB UTF-8 text in MEDIUMTEXT columns (errorMsg / feedbacks)
          const bigText = '中'.repeat(28_000);
          await repo.createMany({
            items: [
              {
                teamId,
                tmbId,
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatId: 'c3-big',
                dataId: 'big-1',
                obj: ChatRoleEnum.AI,
                errorMsg: bigText,
                userGoodFeedback: bigText,
                userBadFeedback: bigText
              }
            ]
          });
          const bigRow = await repo.findByDataId({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'c3-big',
            dataId: 'big-1',
            fields: ['errorMsg', 'userGoodFeedback', 'userBadFeedback']
          });
          expect(bigRow?.errorMsg).toBe(bigText);
          expect(bigRow?.userGoodFeedback).toBe(bigText);

          // PAD SPACE: aggregateAppLogPageStats must keep 'pad-chat' and 'pad-chat ' distinct under GROUP BY.
          const padItemA = createEntityId();
          const padItemB = createEntityId();
          await ctx.insertRawRow({
            table: ChatItemTableName,
            row: {
              _id: padItemA,
              team_id: teamId,
              tmb_id: tmbId,
              source_type: ChatSourceTypeEnum.app,
              app_id: appId,
              chat_id: 'pad-chat',
              data_id: 'pad-d1',
              obj: ChatRoleEnum.AI,
              value: JSON.stringify([{ text: { content: 'a' } }]),
              hide_in_ui: 0,
              cite_collection_ids: JSON.stringify([]),
              custom_feedbacks: JSON.stringify([]),
              has_context_checkpoint: 0,
              has_plan: 0,
              has_workflow_builder_version: 0,
              response_data: JSON.stringify([{ totalPoints: 2 }])
            }
          });
          await ctx.insertRawRow({
            table: ChatItemTableName,
            row: {
              _id: padItemB,
              team_id: teamId,
              tmb_id: tmbId,
              source_type: ChatSourceTypeEnum.app,
              app_id: appId,
              chat_id: 'pad-chat ',
              data_id: 'pad-d2',
              obj: ChatRoleEnum.AI,
              value: JSON.stringify([{ text: { content: 'b' } }]),
              hide_in_ui: 0,
              cite_collection_ids: JSON.stringify([]),
              custom_feedbacks: JSON.stringify([]),
              has_context_checkpoint: 0,
              has_plan: 0,
              has_workflow_builder_version: 0,
              response_data: JSON.stringify([{ totalPoints: 9 }])
            }
          });
          const padPageStats = await repo.aggregateAppLogPageStats({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatIds: ['pad-chat', 'pad-chat ']
          });
          expect(padPageStats.get('pad-chat')?.totalPointsFromChatItem).toBe(2);
          expect(padPageStats.get('pad-chat ')?.totalPointsFromChatItem).toBe(9);

          // patchValueInteractiveEntries with interactive: null on non-object element must remain no-op.
          const nonObjId = createEntityId();
          await ctx.insertRawRow({
            table: ChatItemTableName,
            row: {
              _id: nonObjId,
              team_id: teamId,
              tmb_id: tmbId,
              source_type: ChatSourceTypeEnum.app,
              app_id: appId,
              chat_id: 'non-obj-chat',
              data_id: 'non-obj-d1',
              obj: ChatRoleEnum.AI,
              value: JSON.stringify(['not-an-object']),
              hide_in_ui: 0,
              cite_collection_ids: JSON.stringify([]),
              custom_feedbacks: JSON.stringify([]),
              has_context_checkpoint: 0,
              has_plan: 0,
              has_workflow_builder_version: 0
            }
          });
          expect(
            await repo.patchValueInteractiveEntries({
              id: nonObjId,
              updates: [{ index: 0, interactive: null }]
            })
          ).toBe(true);
          expect(
            (
              await repo.findByDataId({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatId: 'non-obj-chat',
                dataId: 'non-obj-d1',
                fields: ['value']
              })
            )?.value
          ).toEqual(['not-an-object']);

          // Case E/F: SeekDB EXPLAIN with noise rows & ANALYZE TABLE
          const obDb = getDbRuntime().getOceanBaseExecutorResolver()({
            datasource: 'main',
            useReadReplica: false
          }) as import('kysely').Kysely<ChatItemDatabase>;
          // Case A1: write/update JSON + backslash + trailing-space chatId/dataId/text under NO_BACKSLASH_ESCAPES, read back across modes.
          const strictChatId = 'ci\\chat_%_! ';
          const strictDataId = 'ci\\data_%_! ';
          const strictScope = {
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: strictChatId
          };
          const strictCreated = await obDb.connection().execute(async (conn) => {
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
              const refs = await repo.createMany({
                items: [
                  {
                    teamId,
                    tmbId,
                    ...strictScope,
                    dataId: strictDataId,
                    obj: ChatRoleEnum.AI,
                    value: [{ text: { content: 'a\\"b\\c' } }],
                    memories: { k: 'v\\"x\\y' },
                    errorMsg: 'err\\_%_! ',
                    userGoodFeedback: 'good\\_%_! ',
                    customFeedbacks: ['fb\\"1\\2'],
                    adminFeedback: {
                      feedbackDataId: createEntityId(),
                      datasetId: appId,
                      collectionId: appId,
                      q: 'q\\"1\\2',
                      a: 'a\\3'
                    }
                  }
                ],
                tx: managed.session
              });
              expect(
                await repo.finalizePreparedItem({
                  ...strictScope,
                  dataId: strictDataId,
                  obj: ChatRoleEnum.AI,
                  data: {
                    value: [
                      {
                        text: { content: 'fin\\"b\\c' },
                        interactive: {
                          type: 'userSelect',
                          interruptId: 'int\\1',
                          status: 'pending',
                          params: { description: 'd\\1', userSelectOptions: [] }
                        }
                      }
                    ],
                    errorMsg: 'fin-err\\_%_! '
                  },
                  tx: managed.session
                })
              ).toBe(refs[0]!._id);
              expect(
                await repo.updateInteractiveAiItem({
                  id: refs[0]!._id,
                  expectedVersion: 0,
                  data: {
                    value: [
                      {
                        text: { content: 'int\\"b\\c' },
                        interactive: {
                          type: 'userSelect',
                          interruptId: 'int\\1',
                          status: 'pending',
                          params: { description: 'd\\2', userSelectOptions: [] }
                        }
                      }
                    ],
                    durationSeconds: 1.5
                  },
                  tx: managed.session
                })
              ).toBe(true);
              expect(
                await repo.updateInteractiveCardStatus({
                  ...strictScope,
                  aiChatItemDataId: strictDataId,
                  interruptIds: ['int\\1'],
                  fromStatus: 'pending',
                  toStatus: 'submitted',
                  tx: managed.session
                })
              ).toBe(true);
              expect(
                await repo.updateAdminFeedback({
                  ...strictScope,
                  dataId: strictDataId,
                  adminFeedback: {
                    feedbackDataId: createEntityId(),
                    datasetId: appId,
                    collectionId: appId,
                    q: 'aq\\"1\\2',
                    a: 'aa\\3'
                  },
                  tx: managed.session
                })
              ).toBe(true);
              expect(
                await repo.updateUserFeedback({
                  ...strictScope,
                  dataId: strictDataId,
                  userGoodFeedback: 'ug\\_%_! ',
                  userBadFeedback: null,
                  tx: managed.session
                })
              ).toBe(true);
              expect(
                await repo.setAiErrorMsg({
                  ...strictScope,
                  dataId: strictDataId,
                  errorMsg: 'se\\_%_! ',
                  tx: managed.session
                })
              ).toBe(true);
              const strictWbv = {
                ...makeWorkflowBuilderVersion(1),
                name: 'v1\\"\\2'
              };
              expect(
                await repo.prependWorkflowBuilderVersionIfAbsent({
                  ...strictScope,
                  tmbId,
                  dataId: strictDataId,
                  version: strictWbv,
                  tx: managed.session
                })
              ).toBe(true);
              expect(
                await repo.commitWorkflowBuilderVersionApplied({
                  id: refs[0]!._id,
                  checksum: strictWbv.checksum,
                  appliedVersion: {
                    ...strictWbv,
                    appliedAt: '2026-12-01T01:00:00.000Z'
                  },
                  tx: managed.session
                })
              ).toBe(true);
              return refs[0]!;
            } finally {
              await managed.dispose('committed');
              await sql`SET SESSION sql_mode = ${origMode}`.execute(conn);
            }
          });
          const readStrict = await repo.findByDataId({
            ...strictScope,
            dataId: strictDataId,
            fields: [
              'dataId',
              'value',
              'memories',
              'errorMsg',
              'userGoodFeedback',
              'userBadFeedback',
              'customFeedbacks',
              'adminFeedback'
            ]
          });
          expect(readStrict?._id).toBe(strictCreated._id);
          expect(readStrict?.dataId).toBe(strictDataId);
          expect(readStrict?.errorMsg).toBe('se\\_%_! ');
          expect(readStrict?.userGoodFeedback).toBe('ug\\_%_! ');
          expect(Object.hasOwn(readStrict!, 'userBadFeedback')).toBe(false);
          expect(readStrict?.memories).toEqual({ k: 'v\\"x\\y' });
          expect(readStrict?.customFeedbacks).toEqual(['fb\\"1\\2']);
          expect(readStrict?.adminFeedback).toMatchObject({ q: 'aq\\"1\\2', a: 'aa\\3' });
          expect(
            await repo.findByDataId({
              ...strictScope,
              dataId: strictDataId.trimEnd(),
              fields: ['dataId']
            })
          ).toBeNull();

          await repo.createMany({
            items: [
              ...Array.from({ length: 80 }, (_, i) => ({
                teamId: createEntityId(),
                tmbId: createEntityId(),
                sourceType: ChatSourceTypeEnum.app,
                sourceId: createEntityId(),
                chatId: `noise-${i}`,
                dataId: `d-${i}`,
                obj: ChatRoleEnum.AI
              })),
              {
                teamId,
                tmbId,
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatId: 'explain-ci-del',
                dataId: 'ci-del-1',
                obj: ChatRoleEnum.AI
              },
              {
                teamId,
                tmbId,
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatId: 'explain-ci-multi',
                dataId: 'ci-m1',
                obj: ChatRoleEnum.Human
              },
              {
                teamId,
                tmbId,
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatId: 'explain-ci-multi',
                dataId: 'ci-m2',
                obj: ChatRoleEnum.AI
              }
            ]
          });
          // 按严格递增 _id 顺序插入 ci-e0 < ci-e1 < ci-e2，确保 existsInIdDirection / findPairedIdByDataIdAndRole / interactive 真实命中。
          const [ciE0] = await repo.createMany({
            items: [
              {
                teamId,
                tmbId,
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatId: 'explain-ci',
                dataId: 'ci-e0',
                obj: ChatRoleEnum.Human,
                value: [{ text: { content: 'q0' } }]
              }
            ]
          });
          const [ciE1] = await repo.createMany({
            items: [
              {
                teamId,
                tmbId,
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatId: 'explain-ci',
                dataId: 'ci-e1',
                obj: ChatRoleEnum.AI,
                value: [
                  {
                    text: { content: 'ok' },
                    contextCheckpoint: 'ckpt-1',
                    plan: { steps: [] },
                    workflowBuilderVersion: makeWorkflowBuilderVersion(2)
                  }
                ],
                citeCollectionIds: ['col-1'],
                userGoodFeedback: 'nice',
                customFeedbacks: ['cf-1']
              }
            ]
          });
          const [ciE2] = await repo.createMany({
            items: [
              {
                teamId,
                tmbId,
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatId: 'explain-ci',
                dataId: 'ci-e2',
                obj: ChatRoleEnum.AI,
                value: [
                  {
                    text: { content: 'wait' },
                    interactive: {
                      type: 'userSelect',
                      params: {
                        description: 'Pick',
                        userSelectOptions: [{ key: 'a', value: 'A' }]
                      },
                      interruptId: 'int-explain',
                      status: 'pending'
                    }
                  }
                ]
              }
            ]
          });
          const explainWbVersion = makeWorkflowBuilderVersion(3);
          await obDb
            .updateTable(ChatItemTableName)
            .set({ response_data: sqlOceanBaseJson([{ totalPoints: 2.5 }]) })
            .where('_id', '=', ciE1!._id)
            .execute();
          await sql`ANALYZE TABLE chatitems`.execute(obDb);
          const scope = {
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'explain-ci'
          };
          const multiScope = {
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: 'explain-ci-multi'
          };
          const capture = createOceanBaseExplainCapture({
            executor: obDb,
            repoToken: ChatItemRepoToken
          });
          const nonTxCaptured = await capture.captureNonTx(async () => {
            expect(
              await repo.findByDataId({ ...scope, dataId: 'ci-e1', fields: ['dataId'] })
            ).not.toBeNull();
            expect(
              await repo.findActiveRefByDataId({
                ...scope,
                dataId: 'ci-e1',
                obj: ChatRoleEnum.AI
              })
            ).toMatchObject({ _id: ciE1!._id, dataId: 'ci-e1' });
            expect(await repo.findTimeByDataId({ ...scope, dataId: 'ci-e1' })).not.toBeNull();
            expect(
              await repo.findAiInlineResponseByDataId({ ...scope, dataId: 'ci-e1' })
            ).not.toBeNull();
            expect(
              await repo.findAiUserFeedbackByDataId({ ...scope, dataId: 'ci-e1' })
            ).not.toBeNull();
            expect(await repo.findLogPushItemById({ id: ciE1!._id })).toMatchObject({
              _id: ciE1!._id,
              dataId: 'ci-e1'
            });
            expect(
              await repo.findActiveAiForInteractiveUpdate({ ...scope, dataId: 'ci-e2' })
            ).toMatchObject({ _id: ciE2!._id });
            expect(await repo.findLatestActiveInteractiveTail(scope)).toMatchObject({
              _id: ciE2!._id
            });
            expect(
              await repo.findActiveValueByScope({
                ...scope,
                teamId,
                tmbId,
                dataId: 'ci-e1',
                obj: ChatRoleEnum.AI
              })
            ).not.toBeNull();
            expect(await repo.countByChat(scope)).toBe(3);
            expect(
              await repo.findPairedIdByDataIdAndRole({
                ...scope,
                dataId: 'ci-e0',
                obj: ChatRoleEnum.Human,
                direction: 'before',
                anchorId: ciE1!._id
              })
            ).toBe(ciE0!._id);
            expect(
              await repo.existsInIdDirection({
                ...scope,
                direction: 'before',
                anchorId: ciE1!._id
              })
            ).toBe(true);
            expect(
              await repo.existsInIdDirection({
                ...scope,
                obj: ChatRoleEnum.AI,
                direction: 'after',
                anchorId: ciE1!._id
              })
            ).toBe(true);
            expect(
              await repo.findExistingDataId({
                ...scope,
                dataIds: ['ci-e1'],
                obj: ChatRoleEnum.AI
              })
            ).toBe('ci-e1');
            expect(
              await repo.listByChat({
                ...scope,
                fields: ['dataId'],
                sortDirection: 'desc',
                limit: 20
              })
            ).toHaveLength(3);
            expect(
              await repo.findLatestContextCheckpoint({ ...scope, fields: ['dataId'] })
            ).not.toBeNull();
            expect(await repo.findLatestPlan({ ...scope, fields: ['dataId'] })).not.toBeNull();
            expect(
              await repo.listActiveWorkflowBuilderVersionItems({ ...scope, tmbId })
            ).toHaveLength(1);
            expect((await repo.aggregateFeedbackStats(scope)).goodFeedbackCount).toBe(1);
            expect(
              (
                await repo.aggregateAppLogPageStats({
                  sourceType: ChatSourceTypeEnum.app,
                  sourceId: appId,
                  chatIds: ['explain-ci']
                })
              ).get('explain-ci')
            ).toMatchObject({ messageCount: 3, totalPointsFromChatItem: 2.5 });
            expect(
              (
                await repo.aggregateAppLogExportStats({
                  sourceType: ChatSourceTypeEnum.app,
                  sourceId: appId,
                  chatIds: ['explain-ci'],
                  needResponseTime: true,
                  needPoints: true,
                  needFeedback: true,
                  needCustomFeedback: true,
                  needAnnotated: true
                })
              ).get('explain-ci')
            ).toMatchObject({ messageCount: 3, totalPointsFromChatItem: 2.5 });
            expect(
              await repo.listWorkflowBuilderTaskReferenceItems({
                ...scope,
                teamId,
                tmbId,
                referenceDataIds: ['ci-e1'],
                toolFunctionNames: [],
                taskId: '',
                fields: ['dataId']
              })
            ).toHaveLength(1);
            expect(
              await repo.areCollectionsCitedInLatestAiItems({
                ...scope,
                collectionIds: ['col-1']
              })
            ).toBe(true);
            expect(
              await repo.listFeedbackDataIds({
                ...scope,
                feedbackType: 'good'
              })
            ).toMatchObject({ total: 1 });
            expect(
              await repo.listByDataIds({
                ...multiScope,
                dataIds: ['ci-m1', 'ci-m2'],
                fields: ['dataId']
              })
            ).toHaveLength(2);
          });
          const txCaptured = await capture.captureRolledBackTx(async (tx) => {
            expect(
              await repo.updateUserFeedback({
                ...scope,
                dataId: 'ci-e1',
                userGoodFeedback: 'updated',
                tx
              })
            ).toBe(true);
            expect(
              await repo.updateAdminFeedback({
                ...scope,
                dataId: 'ci-e1',
                adminFeedback: {
                  q: 'q-ex',
                  a: 'a-ex',
                  feedbackDataId: 'fb-ex',
                  datasetId: createEntityId(),
                  collectionId: createEntityId()
                },
                tx
              })
            ).toBe(true);
            expect(
              await repo.updateFeedbackReadStatus({
                ...scope,
                dataId: 'ci-e1',
                isRead: true,
                tx
              })
            ).toBe(true);
            expect(
              await repo.removeCustomFeedbackAtIndex({
                ...scope,
                dataId: 'ci-e1',
                index: 0,
                tx
              })
            ).toBe(true);
            expect(
              await repo.setAiErrorMsg({
                ...scope,
                dataId: 'ci-e1',
                errorMsg: 'explain error',
                tx
              })
            ).toBe(true);
            expect(
              await repo.updateInteractiveCardStatus({
                ...scope,
                aiChatItemDataId: 'ci-e2',
                interruptIds: ['int-explain'],
                fromStatus: 'pending',
                toStatus: 'submitted',
                tx
              })
            ).toBe(true);
            expect(
              await repo.patchValueInteractiveEntries({
                id: ciE2!._id,
                updates: [{ index: 0, interactive: null }],
                tx
              })
            ).toBe(true);
            expect(
              await repo.updateInteractiveAiItem({
                id: ciE2!._id,
                expectedVersion: 0,
                data: { value: [{ text: { content: 'wait-updated' } }], durationSeconds: 1 },
                tx
              })
            ).toBe(true);
            expect(
              await repo.finalizePreparedItem({
                ...scope,
                dataId: 'ci-e0',
                obj: ChatRoleEnum.Human,
                data: { value: [{ text: { content: 'q0-final' } }] },
                tx
              })
            ).toBe(ciE0!._id);
            expect(
              await repo.prependWorkflowBuilderVersionIfAbsent({
                ...scope,
                tmbId,
                dataId: 'ci-e2',
                version: explainWbVersion,
                tx
              })
            ).toBe(true);
            expect(
              await repo.commitWorkflowBuilderVersionApplied({
                id: ciE2!._id,
                checksum: explainWbVersion.checksum,
                appliedVersion: { ...explainWbVersion, appliedAt: '2026-12-01T00:05:00.000Z' },
                tx
              })
            ).toBe(true);
            expect(
              await repo.softDeleteByDataIds({
                ...multiScope,
                dataIds: ['ci-m1', 'ci-m2'],
                tx
              })
            ).toBe(2);
            expect(
              await repo.reassignChatId({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                fromChatId: 'explain-ci',
                toChatId: 'explain-ci-rebound',
                tx
              })
            ).toBe(3);
            expect(
              await repo.deleteBySource({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: appId,
                chatIds: ['explain-ci-del'],
                limit: 1,
                tx
              })
            ).toBe(1);
          });
          const plans = await capture.explainQueries([...nonTxCaptured, ...txCaptured]);
          expect(plans.length).toBeGreaterThanOrEqual(45);
          for (const { sql: qSql, plan } of plans) {
            expect(plan, qSql).not.toMatch(/TABLE FULL SCAN/i);
            const whereIdx = qSql.search(/\bwhere\b/i);
            const whereClause = whereIdx >= 0 ? qSql.slice(whereIdx) : '';
            const expectedIndex = (() => {
              if (
                /^\s*(?:select\b[\s\S]*\bfrom|update)\s+`?chatitems`?\b.*\bwhere\s+`_id`\s*=/i.test(
                  qSql
                )
              ) {
                return /PRIMARY|range_key\(\[chatitems\._id\]\)/i;
              }
              if (/has_context_checkpoint/i.test(whereClause)) return /fg_ci_src_chat_ckpt_id/i;
              if (/has_plan/i.test(whereClause)) return /fg_ci_src_chat_plan_id/i;
              if (/has_workflow_builder_version/i.test(whereClause)) {
                return /fg_ci_src_chat_wbv_id|fg_ci_src_chat_del_id/i;
              }
              if (/data_id_hash/i.test(whereClause)) {
                return /delete_time.*is\s+null/i.test(whereClause)
                  ? /fg_ci_src_chat_data|fg_ci_src_chat_del_id/i
                  : /fg_ci_src_chat_data/i;
              }
              if (/^\s*delete\s+from\s+`?chatitems`?/i.test(qSql)) {
                return /PRIMARY|range_key\(\[chatitems\._id\]\)|fg_ci_src_chat_data|fg_ci_src_chat_del_id/i;
              }
              if (/delete_time.*is\s+null/i.test(whereClause)) {
                return /fg_ci_src_chat_del_id|fg_ci_src_chat_obj_id|fg_ci_src_chat_data/i;
              }
              return /fg_chatitem_src_app_chat_id|fg_ci_src_chat_obj_id|fg_ci_src_chat_del_id|fg_ci_src_chat_data/i;
            })();
            expect(plan, qSql).toMatch(expectedIndex);
          }
          const legacyPointsPlans = plans.filter(({ sql: qSql }) =>
            /^\s*select\b[\s\S]*`?response_data`?\s+is\s+not\s+null\b/i.test(qSql)
          );
          expect(legacyPointsPlans.length).toBeGreaterThanOrEqual(1);
          for (const { sql: qSql, plan } of legacyPointsPlans) {
            expect(plan, qSql).toMatch(/fg_ci_src_chat_data/i);
          }
        }
      }, 90_000);

      it('returns remaining rows for offset > 0 when limit is omitted', async () => {
        const repo = injectRepo(ChatItemRepoToken);
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const appId = createEntityId();
        const scope = {
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatId: 'offset-omitted-limit-chat'
        };

        await repo.createMany({
          items: [
            { teamId, tmbId, ...scope, dataId: 'm-1', obj: ChatRoleEnum.Human },
            { teamId, tmbId, ...scope, dataId: 'm-2', obj: ChatRoleEnum.AI }
          ]
        });

        const omittedLimit = await repo.listByChat({
          ...scope,
          fields: ['dataId'],
          sortDirection: 'asc',
          offset: 1
        });
        expect(omittedLimit.map((item) => item.dataId)).toEqual(['m-2']);
      });

      it('returns remaining rows for offset > 0 when limit is 0', async () => {
        const repo = injectRepo(ChatItemRepoToken);
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const appId = createEntityId();
        const scope = {
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatId: 'offset-zero-limit-chat'
        };

        await repo.createMany({
          items: [
            { teamId, tmbId, ...scope, dataId: 'm-1', obj: ChatRoleEnum.Human },
            { teamId, tmbId, ...scope, dataId: 'm-2', obj: ChatRoleEnum.AI }
          ]
        });

        const zeroLimit = await repo.listByChat({
          ...scope,
          fields: ['dataId'],
          sortDirection: 'asc',
          offset: 1,
          limit: 0
        });
        expect(zeroLimit.map((item) => item.dataId)).toEqual(['m-2']);

        const fractionalZeroLimitWithOffset = await repo.listByChat({
          ...scope,
          fields: ['dataId'],
          sortDirection: 'asc',
          offset: 1,
          limit: 0.5
        });
        expect(fractionalZeroLimitWithOffset.map((item) => item.dataId)).toEqual(['m-2']);

        const fractionalZeroOffsetAndLimit = await repo.listByChat({
          ...scope,
          fields: ['dataId'],
          sortDirection: 'asc',
          offset: 0.5,
          limit: 0.5
        });
        expect(fractionalZeroOffsetAndLimit.map((item) => item.dataId)).toEqual(['m-1', 'm-2']);

        const overflowOffsetFractionalLimit = await repo.listByChat({
          ...scope,
          fields: ['dataId'],
          sortDirection: 'asc',
          offset: 1e20,
          limit: 0.5
        });
        expect(overflowOffsetFractionalLimit).toEqual([]);
      });

      it('treats 0 < limit < 1 as unlimited in listActiveWorkflowBuilderVersionItems', async () => {
        const repo = injectRepo(ChatItemRepoToken);
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const appId = createEntityId();
        const scope = {
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatId: 'wf-builder-fractional-limit-chat'
        };

        await repo.createMany({
          items: [
            {
              teamId,
              tmbId,
              ...scope,
              dataId: 'prev-a',
              obj: ChatRoleEnum.AI,
              value: [{ text: { content: 'a' } }]
            },
            {
              teamId,
              tmbId,
              ...scope,
              dataId: 'prev-b',
              obj: ChatRoleEnum.AI,
              value: [{ text: { content: 'b' } }]
            }
          ]
        });
        expect(
          await repo.prependWorkflowBuilderVersionIfAbsent({
            ...scope,
            tmbId,
            dataId: 'prev-a',
            version: makeWorkflowBuilderVersion(1)
          })
        ).toBe(true);
        expect(
          await repo.prependWorkflowBuilderVersionIfAbsent({
            ...scope,
            tmbId,
            dataId: 'prev-b',
            version: makeWorkflowBuilderVersion(2)
          })
        ).toBe(true);

        const fractionalZero = await repo.listActiveWorkflowBuilderVersionItems({
          ...scope,
          teamId,
          tmbId,
          limit: 0.5
        });
        expect(fractionalZero.map((item) => item.dataId)).toEqual(['prev-b', 'prev-a']);

        const fractionalOne = await repo.listActiveWorkflowBuilderVersionItems({
          ...scope,
          teamId,
          tmbId,
          limit: 1.9
        });
        expect(fractionalOne.map((item) => item.dataId)).toEqual(['prev-b']);
      });

      it('guards INT64 LIMIT/OFFSET overflow and uses fg_chatitem_src_app_chat_id for includeDeleted desc', async () => {
        const repo = injectRepo(ChatItemRepoToken);
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const appId = createEntityId();
        const scope = {
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatId: 'int64-and-idx-chat'
        };
        await repo.createMany({
          items: [
            { teamId, tmbId, ...scope, dataId: 'i-1', obj: ChatRoleEnum.Human },
            { teamId, tmbId, ...scope, dataId: 'i-2', obj: ChatRoleEnum.AI },
            { teamId, tmbId, ...scope, dataId: 'i-3', obj: ChatRoleEnum.Human }
          ]
        });

        expect(
          await repo.listByChat({
            ...scope,
            fields: ['dataId'],
            sortDirection: 'asc',
            offset: 1,
            limit: Number.MAX_SAFE_INTEGER
          })
        ).toHaveLength(2);
        expect(
          await repo.listByChat({
            ...scope,
            fields: ['dataId'],
            sortDirection: 'asc',
            offset: 1e20,
            limit: 10
          })
        ).toEqual([]);
        expect(
          await repo.areCollectionsCitedInLatestAiItems({
            ...scope,
            collectionIds: ['col-none'],
            limit: Number.MAX_SAFE_INTEGER
          })
        ).toBe(false);

        if (backend.dialect === 'oceanbase') {
          expect(
            await repo.areCollectionsCitedInLatestAiItems({
              ...scope,
              collectionIds: ['col-none'],
              limit: 1e20
            })
          ).toBe(false);
          const obDb = getDbRuntime().getOceanBaseExecutorResolver()({
            datasource: 'main',
            useReadReplica: false
          }) as Kysely<ChatItemDatabase>;
          const noiseRows = Array.from({ length: 120 }, (_, idx) => ({
            _id: createEntityId(),
            team_id: createEntityId(),
            tmb_id: createEntityId(),
            source_type: ChatSourceTypeEnum.app,
            app_id: createEntityId(),
            chat_id: Buffer.from(`noise-inc-del-${idx}`, 'utf8'),
            data_id: `nd-${idx}`,
            obj: ChatRoleEnum.Human,
            value: sqlOceanBaseJson([{ text: { content: 'n' } }]),
            delete_time: idx % 2 === 0 ? new Date() : null,
            has_context_checkpoint: 0,
            has_plan: 0,
            has_workflow_builder_version: 0
          }));
          await obDb.insertInto(ChatItemTableName).values(noiseRows).execute();
          await sql`ANALYZE TABLE chatitems`.execute(obDb);

          const capture = createOceanBaseExplainCapture({
            executor: obDb,
            repoToken: ChatItemRepoToken
          });
          const captured = await capture.captureNonTx(async () => {
            expect(
              await repo.listByChat({
                ...scope,
                includeDeleted: true,
                fields: ['dataId'],
                sortDirection: 'desc',
                limit: 2
              })
            ).toHaveLength(2);
          });
          const plans = await capture.explainQueries(captured);
          expect(plans).toHaveLength(1);
          expect(plans[0]!.plan, plans[0]!.sql).not.toMatch(/TABLE FULL SCAN/i);
          expect(plans[0]!.plan, plans[0]!.sql).toMatch(/fg_chatitem_src_app_chat_id/i);
          expect(plans[0]!.plan, plans[0]!.sql).not.toMatch(/TOP-N SORT|\bSORT\b/i);
        }
      });

      it('supports 1024-char dataId with __cancelled_ archive rename and retry without 1406', async () => {
        const repo = injectRepo(ChatItemRepoToken);
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const appId = createEntityId();
        const scope = {
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatId: 'long-data-id-retry-chat'
        };

        const origDataId = 'r'.repeat(1024);
        const archivedDataId = `__cancelled_${origDataId}_abcd1234`;
        await repo.createMany({
          items: [{ teamId, tmbId, ...scope, dataId: origDataId, obj: ChatRoleEnum.AI }]
        });
        await repo.finalizePreparedItem({
          ...scope,
          dataId: origDataId,
          obj: ChatRoleEnum.AI,
          data: { dataId: archivedDataId }
        });
        expect(await repo.softDeleteByDataIds({ ...scope, dataIds: [archivedDataId] })).toBe(1);
        expect(
          await repo.findExistingDataId({ ...scope, dataIds: [origDataId], obj: ChatRoleEnum.AI })
        ).toBeNull();
        expect(
          await repo.findExistingDataId({
            ...scope,
            dataIds: [archivedDataId],
            obj: ChatRoleEnum.AI
          })
        ).toBe(archivedDataId);
        await repo.createMany({
          items: [{ teamId, tmbId, ...scope, dataId: origDataId, obj: ChatRoleEnum.AI }]
        });
        expect(
          (await repo.findByDataId({ ...scope, dataId: origDataId, fields: ['dataId'] }))?.dataId
        ).toBe(origDataId);
      });

      it('preserves 4-state adminFeedback own-key parity across findByDataId, listByChat, listByDataIds, and task refs', async () => {
        const repo = injectRepo(ChatItemRepoToken);
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const appId = createEntityId();
        const chatId = 'admin-fb-4state-chat';
        const scope = {
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatId
        };
        const taskId = 'task-4state-1';
        const validFeedback = {
          datasetId: 'ds-4state',
          collectionId: 'col-4state',
          feedbackDataId: 'fb-4state',
          q: 'question',
          a: 'answer'
        };
        const cases: ReadonlyArray<{
          key: string;
          dataId: string;
          value: readonly Record<string, unknown>[];
          adminFeedback?: unknown;
          expectInMarkItems: boolean;
        }> = [
          {
            key: 'missing',
            dataId: 'fb-missing',
            value: [{ text: { content: 'missing' } }],
            expectInMarkItems: false
          },
          {
            key: 'null',
            dataId: 'fb-null',
            value: [{ text: { content: 'null' } }],
            adminFeedback: null,
            expectInMarkItems: false
          },
          {
            key: 'bool-false',
            dataId: 'fb-bool-false',
            value: [{ text: { content: 'bool-false' } }],
            adminFeedback: false,
            expectInMarkItems: false
          },
          {
            key: 'num-zero',
            dataId: 'fb-num-zero',
            value: [{ text: { content: 'num-zero' } }],
            adminFeedback: 0,
            expectInMarkItems: false
          },
          {
            key: 'str-null',
            dataId: 'fb-str-null',
            value: [{ text: { content: 'str-null' } }],
            adminFeedback: 'null',
            expectInMarkItems: true
          },
          {
            key: 'str-false',
            dataId: 'fb-str-false',
            value: [{ text: { content: 'str-false' } }],
            adminFeedback: 'false',
            expectInMarkItems: true
          },
          {
            key: 'str-123',
            dataId: 'fb-str-123',
            value: [{ text: { content: 'str-123' } }],
            adminFeedback: '123',
            expectInMarkItems: true
          },
          {
            key: 'str-empty-obj',
            dataId: 'fb-str-empty-obj',
            value: [{ text: { content: 'str-empty-obj' } }],
            adminFeedback: '{}',
            expectInMarkItems: true
          },
          {
            key: 'str-empty-arr',
            dataId: 'fb-str-empty-arr',
            value: [{ text: { content: 'str-empty-arr' } }],
            adminFeedback: '[]',
            expectInMarkItems: true
          },
          {
            key: 'str-obj',
            dataId: 'fb-str-obj',
            value: [{ text: { content: 'str-obj' } }],
            adminFeedback: '{"a":1}',
            expectInMarkItems: true
          },
          {
            key: 'str-quoted',
            dataId: 'fb-str-quoted',
            value: [{ text: { content: 'str-quoted' } }],
            adminFeedback: '"abc"',
            expectInMarkItems: true
          },
          {
            key: 'str-empty',
            dataId: 'fb-str-empty',
            value: [{ text: { content: 'str-empty' } }],
            adminFeedback: '',
            expectInMarkItems: true
          },
          {
            key: 'str-plain',
            dataId: 'fb-str-plain',
            value: [{ text: { content: 'str-plain' } }],
            adminFeedback: 'plain feedback',
            expectInMarkItems: true
          },
          {
            key: 'empty',
            dataId: 'fb-empty',
            value: [{ text: { content: 'empty' } }],
            adminFeedback: {},
            expectInMarkItems: true
          },
          {
            key: 'valid',
            dataId: 'fb-valid',
            value: [
              {
                tools: [
                  {
                    functionName: 'workflow_cli_commit',
                    response: JSON.stringify({ taskId })
                  }
                ]
              }
            ],
            adminFeedback: validFeedback,
            expectInMarkItems: true
          }
        ];

        const insertedIdToDataId = new Map<string, string>();
        if (backend.dialect === 'mongo') {
          for (const item of cases) {
            const id = createEntityId();
            insertedIdToDataId.set(id, item.dataId);
            await ctx.insertRawRow({
              table: ChatItemCollectionName,
              row: {
                _id: new Types.ObjectId(id),
                teamId: new Types.ObjectId(teamId),
                tmbId: new Types.ObjectId(tmbId),
                sourceType: ChatSourceTypeEnum.app,
                appId: new Types.ObjectId(appId),
                chatId,
                dataId: item.dataId,
                obj: ChatRoleEnum.AI,
                value: item.value,
                deleteTime: null,
                ...('adminFeedback' in item ? { adminFeedback: item.adminFeedback } : {})
              }
            });
          }
        } else {
          const obDb = getDbRuntime().getOceanBaseExecutorResolver()({
            datasource: 'main',
            useReadReplica: false
          }) as import('kysely').Kysely<ChatItemDatabase>;
          for (const item of cases) {
            const id = createEntityId();
            insertedIdToDataId.set(id, item.dataId);
            await obDb
              .insertInto(ChatItemTableName)
              .values({
                _id: id,
                team_id: teamId,
                tmb_id: tmbId,
                source_type: ChatSourceTypeEnum.app,
                app_id: appId,
                chat_id: Buffer.from(chatId, 'utf8'),
                data_id: item.dataId,
                obj: ChatRoleEnum.AI,
                value: sqlOceanBaseJson(item.value),
                admin_feedback:
                  'adminFeedback' in item ? sqlOceanBaseJson(item.adminFeedback) : null,
                has_context_checkpoint: 0,
                has_plan: 0,
                has_workflow_builder_version: 0,
                delete_time: null
              })
              .execute();
          }
          const nullProbe = await sql<{ is_sql_null: number; json_type: string | null }>`
            SELECT (admin_feedback IS NULL) AS is_sql_null, JSON_TYPE(admin_feedback) AS json_type
            FROM chatitems
            WHERE app_id = ${appId} AND data_id = 'fb-null'
          `.execute(obDb);
          expect(Number(nullProbe.rows[0]?.is_sql_null)).toBe(0);
          expect(nullProbe.rows[0]?.json_type).toBe('NULL');
        }

        const assertFourState = (rows: readonly Record<string, unknown>[], requested: boolean) => {
          const byDataId = new Map(rows.map((row) => [String(row.dataId), row]));
          expect(byDataId.size).toBe(cases.length);
          for (const item of cases) {
            const row = byDataId.get(item.dataId)!;
            if (!requested) {
              expect(Object.prototype.hasOwnProperty.call(row, 'adminFeedback')).toBe(false);
            } else if (!('adminFeedback' in item)) {
              expect(Object.prototype.hasOwnProperty.call(row, 'adminFeedback')).toBe(false);
            } else {
              expect(Object.prototype.hasOwnProperty.call(row, 'adminFeedback')).toBe(true);
              expect(row.adminFeedback).toStrictEqual(item.adminFeedback);
            }
          }
        };

        // 1. findByDataId
        const foundWithField = await Promise.all(
          cases.map((item) =>
            repo.findByDataId({
              ...scope,
              dataId: item.dataId,
              fields: ['dataId', 'adminFeedback']
            })
          )
        );
        assertFourState(
          foundWithField.filter((row) => row !== null),
          true
        );
        const foundWithoutField = await Promise.all(
          cases.map((item) =>
            repo.findByDataId({ ...scope, dataId: item.dataId, fields: ['dataId', 'obj'] })
          )
        );
        assertFourState(
          foundWithoutField.filter((row) => row !== null),
          false
        );

        // 2. listByChat
        assertFourState(
          await repo.listByChat({
            ...scope,
            fields: ['dataId', 'adminFeedback'],
            sortDirection: 'asc'
          }),
          true
        );
        assertFourState(
          await repo.listByChat({ ...scope, fields: ['dataId', 'obj'], sortDirection: 'asc' }),
          false
        );

        // 3. listByDataIds
        const allDataIds = cases.map((item) => item.dataId);
        assertFourState(
          await repo.listByDataIds({
            ...scope,
            dataIds: allDataIds,
            fields: ['dataId', 'adminFeedback']
          }),
          true
        );
        assertFourState(
          await repo.listByDataIds({ ...scope, dataIds: allDataIds, fields: ['dataId', 'obj'] }),
          false
        );

        // 4. listWorkflowBuilderTaskReferenceItems (referenceDataIds + toolFunctionNames/taskId hits)
        const referenceDataIds = cases
          .filter((item) => item.dataId !== 'fb-valid')
          .map((item) => item.dataId);
        assertFourState(
          await repo.listWorkflowBuilderTaskReferenceItems({
            ...scope,
            teamId,
            tmbId,
            referenceDataIds,
            toolFunctionNames: ['workflow_cli_commit'],
            taskId,
            fields: ['dataId', 'adminFeedback']
          }),
          true
        );
        assertFourState(
          await repo.listWorkflowBuilderTaskReferenceItems({
            ...scope,
            teamId,
            tmbId,
            referenceDataIds,
            toolFunctionNames: ['workflow_cli_commit'],
            taskId,
            fields: ['dataId', 'obj']
          }),
          false
        );

        // 5. aggregateAppLogExportStats markItems preserves raw JSON types without double parsing
        const exportStats = await repo.aggregateAppLogExportStats({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatIds: [chatId],
          needResponseTime: false,
          needPoints: false,
          needFeedback: false,
          needCustomFeedback: false,
          needAnnotated: true
        });
        const actualMarkItems = new Map(
          (exportStats.get(chatId)?.markItems ?? []).map((entry) => [
            insertedIdToDataId.get(entry._id) ?? entry._id,
            entry.adminFeedback
          ])
        );
        const expectedMarkItems = new Map(
          cases
            .filter((item) => item.expectInMarkItems)
            .map((item) => [item.dataId, item.adminFeedback])
        );
        expect(actualMarkItems).toStrictEqual(expectedMarkItems);
        expect(actualMarkItems.size).toBe(11);

        // Must-Fix 1: 同一 15 样本会话的列表 adminMark 与导出 markItems 计数必须 1:1 一致（均为 11）。
        const pageStats = await repo.aggregateAppLogPageStats({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatIds: [chatId]
        });
        expect(pageStats.get(chatId)?.adminMark).toBe(11);

        // 单独核验原生 JSON false / 0 / 0.0 在列表和导出两端均为 0。
        const falsyCases: ReadonlyArray<{ suffix: string; value: unknown }> = [
          { suffix: 'bool-false', value: false },
          { suffix: 'int-zero', value: 0 },
          { suffix: 'double-zero', value: 0.0 }
        ];
        const falsyChatIds: string[] = [];
        for (const fc of falsyCases) {
          const fcChatId = `${chatId}-${fc.suffix}`;
          falsyChatIds.push(fcChatId);
          if (backend.dialect === 'mongo') {
            await ctx.insertRawRow({
              table: ChatItemCollectionName,
              row: {
                _id: new Types.ObjectId(createEntityId()),
                teamId: new Types.ObjectId(teamId),
                tmbId: new Types.ObjectId(tmbId),
                sourceType: ChatSourceTypeEnum.app,
                appId: new Types.ObjectId(appId),
                chatId: fcChatId,
                dataId: `fb-solo-${fc.suffix}`,
                obj: ChatRoleEnum.AI,
                value: [],
                deleteTime: null,
                adminFeedback: fc.value
              }
            });
          } else {
            const obDb = getDbRuntime().getOceanBaseExecutorResolver()({
              datasource: 'main',
              useReadReplica: false
            }) as import('kysely').Kysely<ChatItemDatabase>;
            await obDb
              .insertInto(ChatItemTableName)
              .values({
                _id: createEntityId(),
                team_id: teamId,
                tmb_id: tmbId,
                source_type: ChatSourceTypeEnum.app,
                app_id: appId,
                chat_id: Buffer.from(fcChatId, 'utf8'),
                data_id: `fb-solo-${fc.suffix}`,
                obj: ChatRoleEnum.AI,
                value: sqlOceanBaseJson([]),
                admin_feedback:
                  fc.suffix === 'double-zero'
                    ? sql<string>`CAST('0.0' AS JSON)`
                    : sqlOceanBaseJson(fc.value),
                has_context_checkpoint: 0,
                has_plan: 0,
                has_workflow_builder_version: 0,
                delete_time: null
              })
              .execute();
          }
        }
        const falsyPageStats = await repo.aggregateAppLogPageStats({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatIds: falsyChatIds
        });
        const falsyExportStats = await repo.aggregateAppLogExportStats({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatIds: falsyChatIds,
          needResponseTime: false,
          needPoints: false,
          needFeedback: false,
          needCustomFeedback: false,
          needAnnotated: true
        });
        for (const fcChatId of falsyChatIds) {
          expect(falsyPageStats.get(fcChatId)?.adminMark, fcChatId).toBe(0);
          expect(falsyExportStats.get(fcChatId)?.markItems ?? [], fcChatId).toHaveLength(0);
        }
      });

      if (backend.dialect === 'oceanbase') {
        it('uses fg_ci_src_chat_del_id without sort or full scan on interleaved whole-source paged deletes', async () => {
          const repo = injectRepo(ChatItemRepoToken);
          const obDb = getDbRuntime().getOceanBaseExecutorResolver()({
            datasource: 'main',
            useReadReplica: false
          }) as import('kysely').Kysely<ChatItemDatabase>;
          const targetTeamId = createEntityId();
          const tmbId = createEntityId();
          const targetAppId = createEntityId();
          const sameTenantOtherAppId = createEntityId();
          const otherTeamId = createEntityId();
          const otherTeamAppId = createEntityId();

          const makeRow = (teamId: string, appId: string, chatId: string, idx: number) => ({
            _id: createEntityId(),
            team_id: teamId,
            tmb_id: tmbId,
            source_type: ChatSourceTypeEnum.app,
            app_id: appId,
            chat_id: Buffer.from(chatId, 'utf8'),
            data_id: `del-d-${idx}`,
            obj: ChatRoleEnum.AI,
            value: sqlOceanBaseJson([]),
            has_context_checkpoint: 0,
            has_plan: 0,
            has_workflow_builder_version: 0,
            delete_time: null
          });

          const rows: Array<ReturnType<typeof makeRow>> = [];
          const totalTarget = 4001;
          const totalSameTenantOther = 600;
          const totalOtherTenant = 4005;
          for (let i = 0; i < Math.max(totalTarget, totalOtherTenant); i++) {
            if (i < totalTarget) {
              rows.push(makeRow(targetTeamId, targetAppId, `target-chat-${i % 13}`, i));
            }
            if (i < totalSameTenantOther) {
              rows.push(makeRow(targetTeamId, sameTenantOtherAppId, `other-src-${i % 7}`, i));
            }
            if (i < totalOtherTenant) {
              rows.push(makeRow(otherTeamId, otherTeamAppId, `other-tenant-${i % 11}`, i));
            }
          }
          for (let i = 0; i < rows.length; i += 400) {
            await obDb
              .insertInto(ChatItemTableName)
              .values(rows.slice(i, i + 400))
              .execute();
          }
          await sql`ANALYZE TABLE chatitems`.execute(obDb);

          const capture = createOceanBaseExplainCapture({
            executor: obDb,
            repoToken: ChatItemRepoToken
          });
          const page1 = await capture.captureNonTx(async () => {
            expect(
              await repo.deleteBySource({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: targetAppId,
                limit: 2000
              })
            ).toBe(2000);
          });
          const page2 = await capture.captureNonTx(async () => {
            expect(
              await repo.deleteBySource({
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
            expect(plan, qSql).toMatch(/fg_ci_src_chat_del_id/i);
            expect(plan, qSql).not.toMatch(/TOP-N SORT|\bSORT\b/i);
          }

          const remainingTarget = await obDb
            .selectFrom(ChatItemTableName)
            .select((eb) => eb.fn.countAll<string>().as('cnt'))
            .where('app_id', '=', targetAppId)
            .executeTakeFirstOrThrow();
          const remainingSameOther = await obDb
            .selectFrom(ChatItemTableName)
            .select((eb) => eb.fn.countAll<string>().as('cnt'))
            .where('app_id', '=', sameTenantOtherAppId)
            .executeTakeFirstOrThrow();
          const remainingOtherTenant = await obDb
            .selectFrom(ChatItemTableName)
            .select((eb) => eb.fn.countAll<string>().as('cnt'))
            .where('app_id', '=', otherTeamAppId)
            .executeTakeFirstOrThrow();
          expect(Number(remainingTarget.cnt)).toBe(1);
          expect(Number(remainingSameOther.cnt)).toBe(totalSameTenantOther);
          expect(Number(remainingOtherTenant.cnt)).toBe(totalOtherTenant);

          // Single & multi chatIds deleteBySource EXPLAIN must not regress.
          const chatIdAppId = createEntityId();
          await obDb
            .insertInto(ChatItemTableName)
            .values([
              makeRow(targetTeamId, chatIdAppId, 'cid-1', 1),
              makeRow(targetTeamId, chatIdAppId, 'cid-2', 2),
              makeRow(targetTeamId, chatIdAppId, 'cid-3', 3)
            ])
            .execute();
          const cidCaptured = await capture.captureNonTx(async () => {
            expect(
              await repo.deleteBySource({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: chatIdAppId,
                chatIds: ['cid-1'],
                limit: 10
              })
            ).toBe(1);
            expect(
              await repo.deleteBySource({
                sourceType: ChatSourceTypeEnum.app,
                sourceId: chatIdAppId,
                chatIds: ['cid-2', 'cid-3'],
                limit: 10
              })
            ).toBe(2);
          });
          const cidPlans = await capture.explainQueries(cidCaptured);
          expect(cidPlans.length).toBeGreaterThanOrEqual(4);
          for (const { sql: qSql, plan } of cidPlans) {
            expect(plan, qSql).not.toMatch(/TABLE FULL SCAN/i);
            expect(plan, qSql).toMatch(/fg_ci_src_chat_del_id|PRIMARY|range_key/i);
          }
        }, 120_000);
      }
    });
  }
});
