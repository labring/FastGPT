import { Mongoose, Schema, Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { AppLogTimespanEnum } from '@fastgpt/global/core/app/logs/constants';
import { ChatSourceEnum } from '@fastgpt/global/core/chat/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbUniqueConflictError,
  isDbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { closeDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  assertPhase1APureOceanBaseFailClosed,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMongoTestHarness,
  getCurrentMongoServerTime,
  getMongoServerTime,
  inspectMongoExplainResult,
  runPhase1AHybridVerification,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { AppChatLogRepoToken } from '@fastgpt/dal/db/repos/appChatLog/repo';
import {
  APP_CHAT_LOG_MERGE_WINDOW_MS,
  AppChatLogReadSchema
} from '@fastgpt/dal/db/repos/appChatLog/repo.type';
import {
  AppChatLogCollectionName,
  appChatLogMongoCollection,
  type AppChatLogMongoDoc
} from '../../../../db/repos/appChatLog/mongo/schema';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const buildLegacyAppChatLogSchema = () =>
  new Schema(
    {
      teamId: { type: Schema.Types.ObjectId, required: true },
      appId: { type: Schema.Types.ObjectId, ref: 'apps', required: true },
      chatId: { type: String, required: true },
      userId: { type: String, required: true },
      publishSource: { type: { type: String, id: Schema.Types.ObjectId } },
      source: { type: String, required: true },
      sourceName: { type: String },
      createTime: { type: Date, required: true },
      updateTime: { type: Date, required: true },
      chatItemCount: { type: Number, default: 0 },
      errorCount: { type: Number, default: 0 },
      totalPoints: { type: Number, default: 0 },
      goodFeedbackCount: { type: Number, default: 0 },
      badFeedbackCount: { type: Number, default: 0 },
      totalResponseTime: { type: Number, default: 0 },
      isFirstChat: { type: Boolean, default: false }
    },
    { versionKey: false }
  );

describe('AppChatLogRepository Phase 1A dialect, schema purity & contract backend guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('preserves frozen collection name, log datasource, schema options, 4 legacy indexes, and 1 managed index', () => {
    expect(AppChatLogCollectionName).toBe('app_chat_logs');
    expect(appChatLogMongoCollection.datasource).toBe('log');
    expect(appChatLogMongoCollection.schema.get('timestamps')).toBe(false);
    expect(appChatLogMongoCollection.schema.get('versionKey')).toBe(false);
    expect(
      appChatLogMongoCollection.indexes.map(({ key, options }) => ({
        key,
        name: options?.name,
        unique: options?.unique
      }))
    ).toEqual([
      {
        key: { teamId: 1, appId: 1, updateTime: -1, userId: 1 },
        name: undefined,
        unique: undefined
      },
      {
        key: { isFirstChat: 1, teamId: 1, appId: 1, source: 1, createTime: -1 },
        name: undefined,
        unique: undefined
      },
      {
        key: { teamId: 1, appId: 1, userId: 1, createTime: 1 },
        name: undefined,
        unique: undefined
      },
      {
        key: { teamId: 1, appId: 1, chatId: 1 },
        name: undefined,
        unique: undefined
      },
      {
        key: { createTime: 1 },
        name: 'fg_app_chat_logs_create_time',
        unique: undefined
      }
    ]);
  });

  it('normalizes legacy documents in AppChatLogReadSchema (missing token counters, null fields, legacy unknown source)', () => {
    const id = createEntityId();
    const teamId = createEntityId();
    const appId = createEntityId();
    const createTime = new Date('2026-01-10T08:00:00.000Z');
    const updateTime = new Date('2026-01-10T08:05:00.000Z');

    const parsed = AppChatLogReadSchema.parse({
      _id: new Types.ObjectId(id),
      teamId: new Types.ObjectId(teamId),
      appId: new Types.ObjectId(appId),
      chatId: 'chat-legacy',
      userId: 'user-legacy',
      source: '网页读取',
      sourceName: null,
      publishSource: { type: 'share', id: null },
      createTime,
      updateTime,
      chatItemCount: null,
      errorCount: null,
      totalPoints: null,
      goodFeedbackCount: null,
      badFeedbackCount: null,
      totalResponseTime: null,
      isFirstChat: null
    });

    expect(parsed).toEqual({
      _id: id,
      teamId,
      appId,
      chatId: 'chat-legacy',
      userId: 'user-legacy',
      source: ChatSourceEnum.unknown,
      publishSource: { type: ChatSourceEnum.share },
      createTime,
      updateTime,
      chatItemCount: 0,
      errorCount: 0,
      totalPoints: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      goodFeedbackCount: 0,
      badFeedbackCount: 0,
      totalResponseTime: 0,
      isFirstChat: false
    });
  });

  it('fails closed with DbConfigurationError under pure oceanbase dialect without fallbackMongo', async () => {
    const repo = injectRepo(AppChatLogRepoToken);
    const teamId = createEntityId();
    const appId = createEntityId();
    const now = new Date('2026-11-01T10:00:00.000Z');

    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () =>
          repo.recordChatRound({
            data: {
              teamId,
              appId,
              chatId: 'chat-1',
              userId: 'user-1',
              source: ChatSourceEnum.online,
              now
            }
          }),
        () =>
          repo.incrementActiveBucketMetrics({
            data: { teamId, appId, chatId: 'chat-1', now }
          }),
        () =>
          repo.incrementLatestFeedback({
            data: {
              teamId,
              appId,
              chatId: 'chat-1',
              goodFeedbackDelta: 1,
              badFeedbackDelta: 0
            }
          }),
        () => repo.deleteByApp({ teamId, appId }),
        () =>
          repo.aggregateUsers({
            teamId,
            appId,
            dateStart: now,
            dateEnd: now
          }),
        () => repo.getTotalStats({ teamId, appId }),
        () =>
          repo.getChartAggregates({
            teamId,
            appId,
            dateStart: now,
            dateEnd: now,
            offsetMilliseconds: 0,
            retentionOffsetMilliseconds: DAY_MS,
            userTimespan: AppLogTimespanEnum.day,
            sourceTimespan: AppLogTimespanEnum.day
          }),
        () =>
          repo.getDashboardChatFormStats({
            startTime: now,
            timezone: '+08:00',
            granularity: 'day'
          })
      ],
      expectedMessagePattern: /AppChatLogRepository/
    });
  });

  it('registers only mongo backend in Phase 1A even when FASTGPT_TEST_REQUIRED_OCEANBASE=1', () => {
    const backends = createContractBackends({
      mongoCollections: [appChatLogMongoCollection],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(backends.map((entry) => entry.name)).toEqual(['mongo']);
  });
});

describe('AppChatLogRepository live contract (Phase 1A MongoDB shared mode)', () => {
  const backends = createContractBackends({
    mongoCollections: [appChatLogMongoCollection]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(AppChatLogRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      });

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      it('records rounds into 15-minute sliding buckets, tracks isFirstChat, rolls over after expiration, and persists BSON ObjectIds', async () => {
        const dbNow = await getCurrentMongoServerTime(appChatLogMongoCollection);
        const t0 = new Date(dbNow.getTime() - 2 * HOUR_MS);
        const teamId = createEntityId();
        const appId = createEntityId();
        const linkId = createEntityId();
        const secondLinkId = createEntityId();

        // 1. 首轮写入新建桶且 isFirstChat = true；兼容大写 ID 并在库内以 BSON ObjectId 存储
        await repo.recordChatRound({
          data: {
            teamId: teamId.toUpperCase(),
            appId: appId.toUpperCase(),
            chatId: 'chat-a',
            userId: 'user-a',
            source: ChatSourceEnum.share,
            publishSource: { type: ChatSourceEnum.share, id: linkId.toUpperCase() },
            sourceName: '官网分享',
            now: t0,
            totalPointsDelta: 1.5,
            totalInputTokensDelta: 100,
            totalOutputTokensDelta: 200,
            totalResponseTimeDelta: 1.2
          }
        });

        // 2. 14 分钟内同会话续写就地合并，保留首轮 createTime / publishSource / sourceName / isFirstChat
        const t1 = new Date(t0.getTime() + 14 * 60 * 1000);
        await repo.recordChatRound({
          data: {
            teamId,
            appId,
            chatId: 'chat-a',
            userId: 'user-a',
            source: ChatSourceEnum.api,
            publishSource: { type: ChatSourceEnum.api, id: secondLinkId },
            sourceName: '覆盖渠道名',
            now: t1,
            errorCountDelta: 1,
            totalPointsDelta: 2.5,
            totalInputTokensDelta: 50,
            totalOutputTokensDelta: 80,
            totalResponseTimeDelta: 0.8
          }
        });

        // 3. 活跃窗内交互续跑仅累加指标不新建桶；超过窗口则返回 false
        expect(
          await repo.incrementActiveBucketMetrics({
            data: {
              teamId,
              appId,
              chatId: 'chat-a',
              now: new Date(t1.getTime() + 60_000),
              totalPointsDelta: 1
            }
          })
        ).toBe(true);

        const t2 = new Date(t1.getTime() + 60_000);
        const expiredNow = new Date(t2.getTime() + APP_CHAT_LOG_MERGE_WINDOW_MS + 1000);
        expect(
          await repo.incrementActiveBucketMetrics({
            data: { teamId, appId, chatId: 'chat-a', now: expiredNow }
          })
        ).toBe(false);

        // 4. 超过 15 分钟窗口后 recordChatRound 新建桶，因存在更早记录 isFirstChat = false；省略 publishSource 时默认回填 source
        await repo.recordChatRound({
          data: {
            teamId,
            appId,
            chatId: 'chat-a',
            userId: 'user-a',
            source: ChatSourceEnum.api,
            now: expiredNow,
            totalPointsDelta: 3
          }
        });

        const model = getDbRuntime().bindMongoModel<AppChatLogMongoDoc, Model<AppChatLogMongoDoc>>(
          appChatLogMongoCollection
        );
        const rawDocs = await model.find({}).sort({ createTime: 1, _id: 1 }).lean();
        expect(rawDocs).toHaveLength(2);

        const [firstRaw, secondRaw] = rawDocs;
        expect(firstRaw?.teamId).toBeInstanceOf(Types.ObjectId);
        expect(firstRaw?.appId).toBeInstanceOf(Types.ObjectId);
        expect(firstRaw?.publishSource?.id).toBeInstanceOf(Types.ObjectId);
        expect(firstRaw).not.toHaveProperty('__v');

        expect(AppChatLogReadSchema.parse(firstRaw)).toMatchObject({
          teamId,
          appId,
          chatId: 'chat-a',
          userId: 'user-a',
          source: ChatSourceEnum.share,
          publishSource: { type: ChatSourceEnum.share, id: linkId },
          sourceName: '官网分享',
          createTime: t0,
          updateTime: t2,
          chatItemCount: 3,
          errorCount: 1,
          totalPoints: 5,
          totalInputTokens: 150,
          totalOutputTokens: 280,
          totalResponseTime: 2,
          isFirstChat: true
        });
        expect(AppChatLogReadSchema.parse(secondRaw)).toMatchObject({
          teamId,
          appId,
          chatId: 'chat-a',
          userId: 'user-a',
          source: ChatSourceEnum.api,
          publishSource: { type: ChatSourceEnum.api },
          createTime: expiredNow,
          updateTime: expiredNow,
          chatItemCount: 1,
          totalPoints: 3,
          isFirstChat: false
        });
      });

      it('increments latest bucket feedback by createTime/_id order, skips zero delta, and deletes scoped by app', async () => {
        const teamId = createEntityId();
        const otherTeamId = createEntityId();
        const appId = createEntityId();
        const otherAppId = createEntityId();
        const tSame = new Date('2026-11-01T10:00:00.000Z');
        const olderOid = new Types.ObjectId('6724a0000000000000000001');
        const newerOid = new Types.ObjectId('6724a0000000000000000002');

        await ctx.insertRawRow({
          table: AppChatLogCollectionName,
          row: {
            _id: olderOid,
            teamId: new Types.ObjectId(teamId),
            appId: new Types.ObjectId(appId),
            chatId: 'chat-fb',
            userId: 'u1',
            source: ChatSourceEnum.online,
            createTime: tSame,
            updateTime: tSame,
            goodFeedbackCount: 0,
            badFeedbackCount: 0
          }
        });
        await ctx.insertRawRow({
          table: AppChatLogCollectionName,
          row: {
            _id: newerOid,
            teamId: new Types.ObjectId(teamId),
            appId: new Types.ObjectId(appId),
            chatId: 'chat-fb',
            userId: 'u1',
            source: ChatSourceEnum.online,
            createTime: tSame,
            updateTime: tSame,
            goodFeedbackCount: 1,
            badFeedbackCount: 1
          }
        });
        await repo.recordChatRound({
          data: {
            teamId,
            appId: otherAppId,
            chatId: 'chat-other-app',
            userId: 'u2',
            source: ChatSourceEnum.api,
            now: tSame
          }
        });
        await repo.recordChatRound({
          data: {
            teamId: otherTeamId,
            appId,
            chatId: 'chat-other-team',
            userId: 'u3',
            source: ChatSourceEnum.api,
            now: tSame
          }
        });

        // 零增量短路返回 false
        expect(
          await repo.incrementLatestFeedback({
            data: { teamId, appId, chatId: 'chat-fb', goodFeedbackDelta: 0, badFeedbackDelta: 0 }
          })
        ).toBe(false);
        expect(
          await repo.incrementLatestFeedback({
            data: {
              teamId,
              appId,
              chatId: 'missing-chat',
              goodFeedbackDelta: 1,
              badFeedbackDelta: 0
            }
          })
        ).toBe(false);

        // 同 createTime 按 _id 倒序命中较新桶
        expect(
          await repo.incrementLatestFeedback({
            data: { teamId, appId, chatId: 'chat-fb', goodFeedbackDelta: 1, badFeedbackDelta: -1 }
          })
        ).toBe(true);

        const model = getDbRuntime().bindMongoModel<AppChatLogMongoDoc, Model<AppChatLogMongoDoc>>(
          appChatLogMongoCollection
        );
        const [olderDoc, newerDoc] = await Promise.all([
          model.findById(olderOid).lean(),
          model.findById(newerOid).lean()
        ]);
        expect(olderDoc?.goodFeedbackCount).toBe(0);
        expect(olderDoc?.badFeedbackCount).toBe(0);
        expect(newerDoc?.goodFeedbackCount).toBe(2);
        expect(newerDoc?.badFeedbackCount).toBe(0);

        // 删除仅限目标 (teamId, appId)
        expect(await repo.deleteByApp({ teamId: 'invalid-id', appId })).toBe(0);
        expect(await repo.deleteByApp({ teamId, appId })).toBe(2);
        expect(await model.countDocuments({})).toBe(2);
      });

      it('aggregates users with publishSource fallback, search + matchedUserIds union, empty guards, and pagination', async () => {
        const teamId = createEntityId();
        const appId = createEntityId();
        const start = new Date('2026-11-01T00:00:00.000Z');
        const end = new Date('2026-11-03T00:00:00.000Z');

        await ctx.insertRawRow({
          table: AppChatLogCollectionName,
          row: {
            _id: new Types.ObjectId(),
            teamId: new Types.ObjectId(teamId),
            appId: new Types.ObjectId(appId),
            chatId: 'c1',
            userId: 'alice.ops',
            source: ChatSourceEnum.api,
            publishSource: { type: ChatSourceEnum.share },
            createTime: new Date('2026-11-01T10:00:00.000Z'),
            updateTime: new Date('2026-11-01T10:00:00.000Z')
          }
        });
        await ctx.insertRawRow({
          table: AppChatLogCollectionName,
          row: {
            _id: new Types.ObjectId(),
            teamId: new Types.ObjectId(teamId),
            appId: new Types.ObjectId(appId),
            chatId: 'c2',
            userId: 'alice.ops',
            source: ChatSourceEnum.api,
            publishSource: { type: ChatSourceEnum.share },
            createTime: new Date('2026-11-01T12:00:00.000Z'),
            updateTime: new Date('2026-11-01T12:00:00.000Z')
          }
        });
        await ctx.insertRawRow({
          table: AppChatLogCollectionName,
          row: {
            _id: new Types.ObjectId(),
            teamId: new Types.ObjectId(teamId),
            appId: new Types.ObjectId(appId),
            chatId: 'c3',
            userId: 'bob',
            source: 'legacy-unknown-channel',
            createTime: new Date('2026-11-02T08:00:00.000Z'),
            updateTime: new Date('2026-11-02T08:00:00.000Z')
          }
        });
        await ctx.insertRawRow({
          table: AppChatLogCollectionName,
          row: {
            _id: new Types.ObjectId(),
            teamId: new Types.ObjectId(teamId),
            appId: new Types.ObjectId(appId),
            chatId: 'c4',
            userId: 'tmb-001',
            source: ChatSourceEnum.online,
            createTime: new Date('2026-11-02T09:00:00.000Z'),
            updateTime: new Date('2026-11-02T09:00:00.000Z')
          }
        });
        // 空 userId 与超窗文档不计入结果
        await ctx.insertRawRow({
          table: AppChatLogCollectionName,
          row: {
            _id: new Types.ObjectId(),
            teamId: new Types.ObjectId(teamId),
            appId: new Types.ObjectId(appId),
            chatId: 'c-empty-uid',
            userId: '',
            source: ChatSourceEnum.online,
            createTime: new Date('2026-11-02T09:30:00.000Z'),
            updateTime: new Date('2026-11-02T09:30:00.000Z')
          }
        });
        await ctx.insertRawRow({
          table: AppChatLogCollectionName,
          row: {
            _id: new Types.ObjectId(),
            teamId: new Types.ObjectId(teamId),
            appId: new Types.ObjectId(appId),
            chatId: 'c-out-of-range',
            userId: 'out-user',
            source: ChatSourceEnum.online,
            createTime: new Date('2026-11-04T00:00:00.000Z'),
            updateTime: new Date('2026-11-04T00:00:00.000Z')
          }
        });

        expect(
          await repo.aggregateUsers({ teamId, appId, dateStart: end, dateEnd: start })
        ).toEqual({ list: [], total: 0 });
        expect(
          await repo.aggregateUsers({ teamId, appId, dateStart: start, dateEnd: end, sources: [] })
        ).toEqual({ list: [], total: 0 });
        expect(
          await repo.aggregateUsers({
            teamId,
            appId,
            dateStart: start,
            dateEnd: end,
            matchedUserIds: []
          })
        ).toEqual({ list: [], total: 0 });

        const page1 = await repo.aggregateUsers({
          teamId,
          appId,
          dateStart: start,
          dateEnd: end,
          offset: 0,
          limit: 2
        });
        expect(page1).toEqual({
          list: [
            { userId: 'alice.ops', source: ChatSourceEnum.share, count: 2 },
            { userId: 'bob', source: 'legacy-unknown-channel', count: 1 }
          ],
          total: 3
        });

        const unknownFiltered = await repo.aggregateUsers({
          teamId,
          appId,
          dateStart: start,
          dateEnd: end,
          sources: [ChatSourceEnum.unknown]
        });
        expect(unknownFiltered).toEqual({
          list: [{ userId: 'bob', source: 'legacy-unknown-channel', count: 1 }],
          total: 1
        });

        // userIdSearch 转义正则字符并与 matchedUserIds 并集过滤
        const searchedUnion = await repo.aggregateUsers({
          teamId,
          appId,
          dateStart: start,
          dateEnd: end,
          userIdSearch: 'alice.',
          matchedUserIds: ['tmb-001', '']
        });
        expect(searchedUnion).toEqual({
          list: [
            { userId: 'alice.ops', source: ChatSourceEnum.share, count: 2 },
            { userId: 'tmb-001', source: ChatSourceEnum.online, count: 1 }
          ],
          total: 2
        });

        // 畸形 publishSource.type（如数组）统一归为 unknown（不崩溃 Zod）；缺失/null 时回退旧 source
        const malformedAppId = createEntityId();
        await ctx.insertRawRow({
          table: AppChatLogCollectionName,
          row: {
            _id: new Types.ObjectId(),
            teamId: new Types.ObjectId(teamId),
            appId: new Types.ObjectId(malformedAppId),
            chatId: 'c-bad-publish-array',
            userId: 'bad-publish-array-user',
            publishSource: { type: ['api'] },
            source: ChatSourceEnum.api,
            createTime: new Date('2026-11-02T08:00:00.000Z'),
            updateTime: new Date('2026-11-02T08:00:00.000Z')
          }
        });
        await ctx.insertRawRow({
          table: AppChatLogCollectionName,
          row: {
            _id: new Types.ObjectId(),
            teamId: new Types.ObjectId(teamId),
            appId: new Types.ObjectId(malformedAppId),
            chatId: 'c-null-publish-fallback',
            userId: 'null-publish-fallback-user',
            publishSource: { type: null },
            source: ChatSourceEnum.api,
            createTime: new Date('2026-11-02T09:00:00.000Z'),
            updateTime: new Date('2026-11-02T09:00:00.000Z')
          }
        });

        expect(
          await repo.aggregateUsers({
            teamId,
            appId: malformedAppId,
            dateStart: start,
            dateEnd: end,
            sources: [ChatSourceEnum.unknown]
          })
        ).toEqual({
          list: [{ userId: 'bad-publish-array-user', source: ChatSourceEnum.unknown, count: 1 }],
          total: 1
        });
        expect(
          await repo.aggregateUsers({
            teamId,
            appId: malformedAppId,
            dateStart: start,
            dateEnd: end,
            sources: [ChatSourceEnum.api]
          })
        ).toEqual({
          list: [{ userId: 'null-publish-fallback-user', source: ChatSourceEnum.api, count: 1 }],
          total: 1
        });
      });

      it('computes total stats, chart aggregates across timespans/retention/$unionWith, and deduplicated global dashboard stats', async () => {
        const teamId = createEntityId();
        const appA = createEntityId();
        const appB = createEntityId();

        expect(await repo.getTotalStats({ teamId, appId: appA })).toEqual({
          totalUsers: 0,
          totalChats: 0,
          totalPoints: 0,
          totalInputTokens: 0,
          totalOutputTokens: 0
        });

        // Day1 (+08:00 2026-11-02): u1 首聊在 dateEnd 前建桶且 updateTime 跨至 dateEnd 后 1 分钟（验证 $unionWith 留存不丢失）
        const day1Create = new Date('2026-11-02T10:00:00.000+08:00');
        const dateStart = new Date('2026-11-02T00:00:00.000+08:00');
        const dateEnd = new Date('2026-11-03T23:59:59.999+08:00');
        const day2Time = new Date('2026-11-03T10:00:00.000+08:00');
        // UTC 2026-11-01T18:00:00Z = +08:00 2026-11-02T02:00:00（验证看板按 +08:00 日历分桶与同 (appId, chatId) 跨桶去重）
        const crossMidnightTime = new Date('2026-11-01T18:00:00.000Z');

        await ctx.insertRawRow({
          table: AppChatLogCollectionName,
          row: {
            _id: new Types.ObjectId(),
            teamId: new Types.ObjectId(teamId),
            appId: new Types.ObjectId(appA),
            chatId: 'shared-chat',
            userId: 'u1',
            source: 'legacy-unknown',
            createTime: crossMidnightTime,
            updateTime: new Date('2026-11-04T00:05:00.000+08:00'),
            chatItemCount: 2,
            errorCount: 1,
            totalPoints: 5,
            totalInputTokens: null,
            totalOutputTokens: null,
            goodFeedbackCount: 1,
            badFeedbackCount: null,
            totalResponseTime: 1.5,
            isFirstChat: true
          }
        });
        await ctx.insertRawRow({
          table: AppChatLogCollectionName,
          row: {
            _id: new Types.ObjectId(),
            teamId: new Types.ObjectId(teamId),
            appId: new Types.ObjectId(appA),
            chatId: 'shared-chat',
            userId: 'u1',
            source: ChatSourceEnum.share,
            createTime: day1Create,
            updateTime: day2Time,
            chatItemCount: 3,
            totalPoints: 4,
            totalInputTokens: 30,
            totalOutputTokens: 40,
            isFirstChat: false
          }
        });
        await ctx.insertRawRow({
          table: AppChatLogCollectionName,
          row: {
            _id: new Types.ObjectId(),
            teamId: new Types.ObjectId(teamId),
            appId: new Types.ObjectId(appB),
            chatId: 'shared-chat',
            userId: 'u2',
            source: ChatSourceEnum.api,
            createTime: day2Time,
            updateTime: day2Time,
            chatItemCount: null,
            totalPoints: 2,
            isFirstChat: true
          }
        });

        const totalStats = await repo.getTotalStats({ teamId, appId: appA, useReadReplica: true });
        expect(totalStats).toEqual({
          totalUsers: 1,
          totalChats: 5,
          totalPoints: 9,
          totalInputTokens: 30,
          totalOutputTokens: 40
        });

        const chart = await repo.getChartAggregates({
          teamId,
          appId: appA,
          dateStart,
          dateEnd,
          offsetMilliseconds: 8 * HOUR_MS,
          retentionOffsetMilliseconds: DAY_MS,
          userTimespan: AppLogTimespanEnum.week,
          sourceTimespan: AppLogTimespanEnum.quarter,
          useReadReplica: true
        });
        expect(chart.dailyMetrics).toEqual([
          {
            timestamp: new Date('2026-11-03T00:00:00.000+08:00').getTime(),
            chatCount: 1,
            chatItemCount: 3,
            errorCount: 0,
            totalPoints: 4,
            totalInputTokens: 30,
            totalOutputTokens: 40,
            goodFeedbackCount: 0,
            badFeedbackCount: 0,
            totalResponseTime: 0
          }
        ]);
        expect(chart.userCounts).toEqual([
          {
            timestamp: new Date('2026-11-02T00:00:00.000+08:00').getTime(),
            userCount: 1,
            newUserCount: 0
          }
        ]);
        expect(chart.sourceCounts).toEqual([
          {
            timestamp: new Date('2026-10-01T00:00:00.000+08:00').getTime(),
            source: ChatSourceEnum.share,
            count: 1
          }
        ]);
        // $unionWith 命中 createTime 在 +08:00 11-02 且 updateTime 在 11-04 的首聊记录，次日 11-03 活跃计为 1 名留存
        expect(chart.retentionCounts).toEqual([
          {
            timestamp: new Date('2026-11-02T00:00:00.000+08:00').getTime(),
            retainedCount: 1
          }
        ]);

        expect(
          await repo.getDashboardChatFormStats({
            startTime: dateStart,
            timezone: '+08:00',
            granularity: 'day'
          })
        ).toEqual([
          {
            date: new Date('2026-11-02T00:00:00.000Z'),
            totalChatItemCount: 5,
            chatCount: 1
          },
          {
            date: new Date('2026-11-03T00:00:00.000Z'),
            totalChatItemCount: 0,
            chatCount: 1
          }
        ]);

        // (appA, 'shared-chat') 与 (appB, 'shared-chat') 为不同应用同 chatId，按 (appId, chatId) 去重计 2 个会话
        expect(
          await repo.getDashboardChatFormStats({
            startTime: dateStart,
            timezone: '+08:00',
            granularity: 'month'
          })
        ).toEqual([
          {
            date: new Date('2026-11-01T00:00:00.000Z'),
            totalChatItemCount: 5,
            chatCount: 2
          }
        ]);
        expect(
          await repo.getDashboardChatFormStats({
            startTime: dateStart,
            timezone: '+08:00',
            granularity: 'quarter'
          })
        ).toEqual([
          {
            date: new Date('2026-10-01T00:00:00.000Z'),
            totalChatItemCount: 5,
            chatCount: 2
          }
        ]);
      });

      it('computes retention without row buffering and handles cross-boundary isFirstChat inside active log tx', async () => {
        const model = getDbRuntime().bindMongoModel<AppChatLogMongoDoc, Model<AppChatLogMongoDoc>>(
          appChatLogMongoCollection
        );
        const bulkTeamId = createEntityId();
        const bulkAppId = createEntityId();
        const rangeStart = new Date('2026-10-01T00:00:00.000Z');
        const rangeEnd = new Date('2026-10-07T23:59:59.999Z');

        // 1. 200 名用户 x 7 天（均无匹配留存），通过服务端聚合直接返回 []，不在 Node 堆滞留明细
        const teamOid = new Types.ObjectId(bulkTeamId);
        const appOid = new Types.ObjectId(bulkAppId);
        const bulkRows: Array<{
          _id: Types.ObjectId;
          teamId: Types.ObjectId;
          appId: Types.ObjectId;
          chatId: string;
          userId: string;
          source: string;
          publishSource: { type: string };
          isFirstChat: boolean;
          createTime: Date;
          updateTime: Date;
        }> = [];
        for (let userIndex = 0; userIndex < 200; userIndex++) {
          for (let dayOffset = 0; dayOffset < 7; dayOffset++) {
            const ts = new Date(rangeStart.getTime() + dayOffset * DAY_MS + 3600_000);
            bulkRows.push({
              _id: new Types.ObjectId(),
              teamId: teamOid,
              appId: appOid,
              chatId: `bulk-c-${userIndex}-${dayOffset}`,
              userId: `bulk-u-${userIndex}`,
              source: ChatSourceEnum.online,
              publishSource: { type: ChatSourceEnum.online },
              isFirstChat: false,
              createTime: ts,
              updateTime: ts
            });
          }
        }
        await model.collection.insertMany(bulkRows);

        const bulkChart = await repo.getChartAggregates({
          teamId: bulkTeamId,
          appId: bulkAppId,
          dateStart: rangeStart,
          dateEnd: rangeEnd,
          offsetMilliseconds: 0,
          retentionOffsetMilliseconds: DAY_MS,
          userTimespan: AppLogTimespanEnum.day,
          sourceTimespan: AppLogTimespanEnum.day
        });
        expect(bulkChart.retentionCounts).toEqual([]);

        // 2. 活跃 log 事务内写入跨日首聊桶（createTime 在首日、updateTime 在次日）并屏蔽 createTime < dateStart 的首聊，验证单管道留存正确
        const txTeamId = createEntityId();
        const txAppId = createEntityId();
        const preRangeFirstAt = new Date('2026-09-30T10:00:00.000Z');
        const txDay0End = new Date('2026-10-01T23:55:00.000Z');
        const txDay1Start = new Date('2026-10-02T00:05:00.000Z');

        const txRetention = await runInTransaction(
          async (tx) => {
            // 仅 createTime < dateStart 的首聊，次日活跃不应泄露进窗口留存
            await repo.recordChatRound({
              data: {
                teamId: txTeamId,
                appId: txAppId,
                chatId: 'pre-range-c1',
                userId: 'pre-range-user',
                source: ChatSourceEnum.online,
                now: preRangeFirstAt
              },
              tx
            });
            await repo.recordChatRound({
              data: {
                teamId: txTeamId,
                appId: txAppId,
                chatId: 'pre-range-c2',
                userId: 'pre-range-user',
                source: ChatSourceEnum.online,
                now: new Date('2026-10-01T10:00:00.000Z')
              },
              tx
            });

            // 单桶跨日：首轮 23:55 建立 isFirstChat=true，10 分钟后 00:05 续写把 updateTime 推入次日
            await repo.recordChatRound({
              data: {
                teamId: txTeamId,
                appId: txAppId,
                chatId: 'cross-midnight-chat',
                userId: 'cross-midnight-user',
                source: ChatSourceEnum.share,
                now: txDay0End
              },
              tx
            });
            await repo.recordChatRound({
              data: {
                teamId: txTeamId,
                appId: txAppId,
                chatId: 'cross-midnight-chat',
                userId: 'cross-midnight-user',
                source: ChatSourceEnum.share,
                now: txDay1Start
              },
              tx
            });

            return repo.getChartAggregates({
              teamId: txTeamId,
              appId: txAppId,
              dateStart: rangeStart,
              dateEnd: new Date('2026-10-02T23:59:59.999Z'),
              offsetMilliseconds: 0,
              retentionOffsetMilliseconds: DAY_MS,
              userTimespan: AppLogTimespanEnum.day,
              sourceTimespan: AppLogTimespanEnum.day,
              tx
            });
          },
          { datasource: 'log' }
        );
        expect(txRetention.retentionCounts).toEqual([
          { timestamp: new Date('2026-10-01T00:00:00.000Z').getTime(), retainedCount: 1 }
        ]);
      });

      it('maps new-bucket upsert _id E11000 (non-tx and active-tx) to DbUniqueConflictError without reusing aborted tx', async () => {
        const model = getDbRuntime().bindMongoModel<AppChatLogMongoDoc, Model<AppChatLogMongoDoc>>(
          appChatLogMongoCollection
        );
        const now = await getCurrentMongoServerTime(appChatLogMongoCollection);
        const seedTeamId = createEntityId();
        const seedAppId = createEntityId();

        await repo.recordChatRound({
          data: {
            teamId: seedTeamId,
            appId: seedAppId,
            chatId: 'seed-chat',
            userId: 'seed-user',
            source: ChatSourceEnum.online,
            now
          }
        });
        const seededRaw = await model.collection.findOne({
          teamId: new Types.ObjectId(seedTeamId),
          appId: new Types.ObjectId(seedAppId),
          chatId: 'seed-chat'
        });
        expect(seededRaw?._id).toBeInstanceOf(Types.ObjectId);

        let realIdDuplicateError: unknown;
        try {
          await ctx.insertRawRow({
            table: AppChatLogCollectionName,
            row: {
              _id: seededRaw!._id,
              teamId: new Types.ObjectId(seedTeamId),
              appId: new Types.ObjectId(seedAppId),
              chatId: 'seed-dup-probe',
              userId: 'seed-user',
              source: ChatSourceEnum.online,
              createTime: now,
              updateTime: now
            }
          });
        } catch (error) {
          realIdDuplicateError = error;
        }
        expect(isDbUniqueConflictError(realIdDuplicateError)).toBe(true);

        const origUpdateOne = model.collection.updateOne.bind(model.collection);
        const origInsertOne = model.collection.insertOne.bind(model.collection);

        // 1. 非事务新桶 upsert 命中 E11000 -> 映射 DbUniqueConflictError
        let nonTxUpsertCalls = 0;
        const nonTxSpy = vi
          .spyOn(model.collection, 'updateOne')
          .mockImplementation(async (filter, update, options) => {
            if (!options?.upsert) {
              return origUpdateOne(filter, update, options);
            }
            nonTxUpsertCalls += 1;
            throw realIdDuplicateError;
          });
        try {
          await expect(
            repo.recordChatRound({
              data: {
                teamId: createEntityId(),
                appId: createEntityId(),
                chatId: 'non-tx-dup-chat',
                userId: 'non-tx-dup-user',
                source: ChatSourceEnum.online,
                now
              }
            })
          ).rejects.toBeInstanceOf(DbUniqueConflictError);
          expect(nonTxUpsertCalls).toBe(1);
        } finally {
          nonTxSpy.mockRestore();
        }

        // 2. 活跃 log 事务内新桶 upsert 真实触发服务端 _id E11000（中止事务）：不复用已中止会话重试，直接映射 DbUniqueConflictError
        const txTeamId = createEntityId();
        const txAppId = createEntityId();
        let txUpsertCalls = 0;
        const txSpy = vi
          .spyOn(model.collection, 'updateOne')
          .mockImplementation(async (filter, update, options) => {
            if (!options?.upsert) {
              return origUpdateOne(filter, update, options);
            }
            txUpsertCalls += 1;
            await origInsertOne(
              {
                _id: seededRaw!._id,
                teamId: new Types.ObjectId(txTeamId),
                appId: new Types.ObjectId(txAppId),
                chatId: 'tx-dup-chat',
                userId: 'tx-dup-user',
                source: ChatSourceEnum.online,
                createTime: now,
                updateTime: now
              },
              { session: options.session }
            );
            return {
              acknowledged: true,
              matchedCount: 0,
              modifiedCount: 0,
              upsertedCount: 0,
              upsertedId: null
            };
          });
        try {
          let txCaught: unknown;
          try {
            await runInTransaction(
              async (tx) => {
                await repo.recordChatRound({
                  data: {
                    teamId: txTeamId,
                    appId: txAppId,
                    chatId: 'tx-dup-chat',
                    userId: 'tx-dup-user',
                    source: ChatSourceEnum.online,
                    now
                  },
                  tx
                });
              },
              { datasource: 'log' }
            );
          } catch (error) {
            txCaught = error;
          }
          expect(txCaught).toBeInstanceOf(DbUniqueConflictError);
          expect(txUpsertCalls).toBe(1);
          expect(
            await model.collection.findOne({
              teamId: new Types.ObjectId(txTeamId),
              appId: new Types.ObjectId(txAppId),
              chatId: 'tx-dup-chat'
            })
          ).toBeNull();
        } finally {
          txSpy.mockRestore();
        }
      });

      it('commits/rolls back log tx, serializes multi-read calls inside tx, and rejects foreign/invalid DbSessions', async () => {
        const teamId = createEntityId();
        const appId = createEntityId();
        const now = await getCurrentMongoServerTime(appChatLogMongoCollection);

        const model = getDbRuntime().bindMongoModel<AppChatLogMongoDoc, Model<AppChatLogMongoDoc>>(
          appChatLogMongoCollection
        );
        const updateSpy = vi.spyOn(model, 'updateOne');
        try {
          await runInTransaction(
            async (tx) => {
              await repo.recordChatRound({
                data: {
                  teamId,
                  appId,
                  chatId: 'tx-chat',
                  userId: 'tx-user',
                  source: ChatSourceEnum.online,
                  now
                },
                tx
              });
              await repo.incrementLatestFeedback({
                data: {
                  teamId,
                  appId,
                  chatId: 'tx-chat',
                  goodFeedbackDelta: 1,
                  badFeedbackDelta: 0
                },
                tx
              });
              // 在活跃事务内串行执行多路聚合（验证 runReadPair 不并发触发会话冲突）
              const inTxTotal = await repo.getTotalStats({ teamId, appId, tx });
              expect(inTxTotal.totalUsers).toBe(1);
              const inTxChart = await repo.getChartAggregates({
                teamId,
                appId,
                dateStart: new Date(now.getTime() - DAY_MS),
                dateEnd: new Date(now.getTime() + DAY_MS),
                offsetMilliseconds: 0,
                retentionOffsetMilliseconds: DAY_MS,
                userTimespan: AppLogTimespanEnum.day,
                sourceTimespan: AppLogTimespanEnum.day,
                tx
              });
              expect(inTxChart.dailyMetrics).toHaveLength(1);
            },
            { datasource: 'log' }
          );

          expect(updateSpy).toHaveBeenCalled();
          const txWriteOptions = updateSpy.mock.calls[0]?.[2];
          expect(txWriteOptions?.session).toBeDefined();
          expect(txWriteOptions).not.toHaveProperty('writeConcern');
        } finally {
          updateSpy.mockRestore();
        }

        await expect(
          runInTransaction(
            async (tx) => {
              await repo.recordChatRound({
                data: {
                  teamId,
                  appId,
                  chatId: 'rolled-back-chat',
                  userId: 'rolled-back-user',
                  source: ChatSourceEnum.api,
                  now
                },
                tx
              });
              throw new Error('force log tx rollback');
            },
            { datasource: 'log' }
          )
        ).rejects.toThrow('force log tx rollback');

        expect((await repo.getTotalStats({ teamId, appId })).totalUsers).toBe(1);

        // 拒绝 main datasource / oceanbase dialect / 已释放 DbSession（含短路入口），并支持桥接非事务 ClientSession
        await runInTransaction(
          async (mainTx) => {
            await expect(repo.deleteByApp({ teamId, appId, tx: mainTx })).rejects.toThrow(
              DbConfigurationError
            );
            await expect(repo.getTotalStats({ teamId, appId, tx: mainTx })).rejects.toThrow(
              DbConfigurationError
            );
          },
          { datasource: 'main' }
        );

        const { session: oceanBaseSession } = createManagedDbSession({
          dialect: 'oceanbase',
          datasource: 'log',
          nativeTx: {}
        });
        await expect(repo.deleteByApp({ teamId, appId, tx: oceanBaseSession })).rejects.toThrow(
          DbConfigurationError
        );

        const rawSession = await model.db.startSession();
        try {
          const nonTxManaged = createManagedDbSession({
            dialect: 'mongo',
            datasource: 'log',
            nativeTx: rawSession
          });
          await repo.recordChatRound({
            data: {
              teamId,
              appId,
              chatId: 'non-tx-bridged',
              userId: 'non-tx-user',
              source: ChatSourceEnum.api,
              now
            },
            tx: nonTxManaged.session
          });
          expect((await repo.getTotalStats({ teamId, appId })).totalUsers).toBe(2);

          nonTxManaged.dispose('aborted');
          await expect(
            repo.deleteByApp({ teamId, appId, tx: nonTxManaged.session })
          ).rejects.toThrow(DbConfigurationError);
        } finally {
          await rawSession.endSession();
        }
      });
    });
  }
});

describe('AppChatLogRepository separate logClient upgrade, real explain plans & hybrid verification', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('upgrades legacy indexes in place on logClient (logMode=separate), reads legacy docs, and avoids COLLSCAN on all hot paths', async () => {
    const harness = await createMongoTestHarness({
      collections: [],
      logCollections: [],
      logMode: 'separate'
    });

    try {
      const logClient = harness.logClient!;
      const mainDb = harness.client.connection.db!;
      const logDb = logClient.connection.db!;

      const legacyProbe = new Mongoose();
      const legacyModel = legacyProbe.model('app_chat_logs', buildLegacyAppChatLogSchema());
      expect(legacyModel.collection.name).toBe(AppChatLogCollectionName);

      const { report: syncReport, liveIndexes } = await assertLegacyMongoIndexUpgradeInPlace({
        client: logClient,
        collection: appChatLogMongoCollection,
        legacyIndexes: [
          { key: { teamId: 1, appId: 1, updateTime: -1, userId: 1 } },
          { key: { isFirstChat: 1, teamId: 1, appId: 1, source: 1, createTime: -1 } },
          { key: { teamId: 1, appId: 1, userId: 1, createTime: 1 } },
          { key: { teamId: 1, appId: 1, chatId: 1 } }
        ],
        expectedCreatedIndexNames: ['fg_app_chat_logs_create_time']
      });
      expect(syncReport.created).toEqual([
        { collection: AppChatLogCollectionName, indexName: 'fg_app_chat_logs_create_time' }
      ]);
      expect(liveIndexes.map((idx) => idx.name).sort()).toEqual([
        '_id_',
        'fg_app_chat_logs_create_time',
        'isFirstChat_1_teamId_1_appId_1_source_1_createTime_-1',
        'teamId_1_appId_1_chatId_1',
        'teamId_1_appId_1_updateTime_-1_userId_1',
        'teamId_1_appId_1_userId_1_createTime_1'
      ]);

      const inspect = await inspectMongoIndexes({
        client: logClient,
        collections: [appChatLogMongoCollection],
        datasource: 'log'
      });
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);
      expect(inspect.extraManagedIndexes).toEqual([]);

      const repo = injectRepo(AppChatLogRepoToken);
      const dbNow = await getMongoServerTime(logClient);
      const teamId = createEntityId();
      const appId = createEntityId();
      for (let i = 0; i < 12; i++) {
        await repo.recordChatRound({
          data: {
            teamId,
            appId,
            chatId: `explain-chat-${i}`,
            userId: `explain-user-${i % 4}`,
            source: ChatSourceEnum.share,
            now: new Date(dbNow.getTime() - i * HOUR_MS),
            totalPointsDelta: 2
          }
        });
      }

      expect(await mainDb.listCollections({ name: AppChatLogCollectionName }).toArray()).toEqual(
        []
      );
      expect(await logDb.collection(AppChatLogCollectionName).countDocuments()).toBe(12);

      const boundModel = harness.getModel(appChatLogMongoCollection);

      // 捕获真实聚合管线并脱钩 spy 后逐条 explain('executionStats')
      const aggSpy = vi.spyOn(boundModel, 'aggregate');
      let capturedPipelines: Parameters<typeof boundModel.aggregate>[0][] = [];
      try {
        await repo.getTotalStats({ teamId, appId });
        await repo.aggregateUsers({
          teamId,
          appId,
          dateStart: new Date(dbNow.getTime() - 24 * HOUR_MS),
          dateEnd: dbNow
        });
        await repo.getChartAggregates({
          teamId,
          appId,
          dateStart: new Date(dbNow.getTime() - 24 * HOUR_MS),
          dateEnd: dbNow,
          offsetMilliseconds: 0,
          retentionOffsetMilliseconds: DAY_MS,
          userTimespan: AppLogTimespanEnum.day,
          sourceTimespan: AppLogTimespanEnum.day
        });
        await repo.getDashboardChatFormStats({
          startTime: new Date(dbNow.getTime() - 24 * HOUR_MS),
          timezone: 'UTC',
          granularity: 'day'
        });
        capturedPipelines = aggSpy.mock.calls.map((call) => call[0]);
      } finally {
        aggSpy.mockRestore();
      }

      expect(capturedPipelines.length).toBe(8);
      for (let index = 0; index < capturedPipelines.length; index++) {
        const rawExplain = await boundModel
          .aggregate(capturedPipelines[index]!)
          .explain('executionStats');
        const explain = inspectMongoExplainResult(rawExplain);
        expect(explain.hasCollscan).toBe(false);
        if (index === 0) {
          // getTotalStats 的 userId 去重管道走 DISTINCT_SCAN
          expect(JSON.stringify(rawExplain)).toContain('DISTINCT_SCAN');
        }
        if (index === capturedPipelines.length - 1) {
          expect(explain.usesIndex('fg_app_chat_logs_create_time')).toBe(true);
        }
      }

      const deletePlan = await captureAndExplainMongoQuery({
        model: boundModel,
        method: 'deleteMany',
        run: () => repo.deleteByApp({ teamId, appId })
      });
      expect(deletePlan.explain.hasCollscan).toBe(false);
    } finally {
      await harness.close();
    }
  });

  it.each(['shared', 'separate'] as const)(
    'routes to fallbackMongo in OceanBase hybrid mode (%s), runs { dialect: "mongo", datasource: "log" } tx, and rejects OceanBase DbSession',
    async (logMode) => {
      await runPhase1AHybridVerification({
        collections: logMode === 'shared' ? [appChatLogMongoCollection] : [],
        logCollections: logMode === 'separate' ? [appChatLogMongoCollection] : [],
        logMode,
        datasource: 'log',
        verify: async ({ getOceanBaseTxCalls, assertRejectsOceanBaseTx }) => {
          const repo = injectRepo(AppChatLogRepoToken);
          const now = await getCurrentMongoServerTime(appChatLogMongoCollection);
          const teamId = createEntityId();
          const appId = createEntityId();

          await runInTransaction(
            async (mongoLogTx) =>
              repo.recordChatRound({
                data: {
                  teamId,
                  appId,
                  chatId: `hybrid-${logMode}`,
                  userId: `user-${logMode}`,
                  source: ChatSourceEnum.online,
                  now
                },
                tx: mongoLogTx
              }),
            { dialect: 'mongo', datasource: 'log' }
          );
          expect(getOceanBaseTxCalls()).toBe(0);
          expect((await repo.getTotalStats({ teamId, appId })).totalUsers).toBe(1);

          await expect(
            runInTransaction(
              async (mongoLogTx) => {
                await repo.recordChatRound({
                  data: {
                    teamId,
                    appId,
                    chatId: `hybrid-rb-${logMode}`,
                    userId: 'rb-user',
                    source: ChatSourceEnum.api,
                    now
                  },
                  tx: mongoLogTx
                });
                throw new Error('simulated hybrid chat log rollback');
              },
              { dialect: 'mongo', datasource: 'log' }
            )
          ).rejects.toThrow('simulated hybrid chat log rollback');
          expect((await repo.getTotalStats({ teamId, appId })).totalUsers).toBe(1);

          await assertRejectsOceanBaseTx((obTx) =>
            repo.recordChatRound({
              data: {
                teamId,
                appId,
                chatId: 'ob-rejected',
                userId: 'ob-user',
                source: ChatSourceEnum.online,
                now
              },
              tx: obTx
            })
          );
          await assertRejectsOceanBaseTx((obTx) => repo.getTotalStats({ teamId, appId, tx: obTx }));
        }
      });
    }
  );
});
