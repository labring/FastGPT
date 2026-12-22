import { sql } from 'kysely';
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
import { getOceanBaseExecutor } from '@fastgpt/dal/db/oceanbase/base';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  createOceanBaseExplainCapture,
  createOceanBaseTestHarness,
  getCurrentMongoServerTime,
  getMongoServerTime,
  inspectMongoExplainResult,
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
import {
  APP_CHAT_LOG_OCEANBASE_DDL,
  AppChatLogTableName,
  type AppChatLogsDatabase
} from '../../../../db/repos/appChatLog/oceanbase/table';
import { getDbServerNow as getSharedDbServerNow } from '../contractHelpers';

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

  it('routes to OceanBase under oceanbase dialect and rejects foreign mongo DbSessions', async () => {
    const { db, queries } = createMockOceanBaseKysely(async () => ({
      rows: [],
      numAffectedRows: BigInt(1)
    }));
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });

    const repo = injectRepo(AppChatLogRepoToken);
    const teamId = createEntityId();
    const appId = createEntityId();
    const now = new Date('2026-11-01T10:00:00.000Z');

    const totalStats = await repo.getTotalStats({ teamId, appId });
    expect(totalStats.totalUsers).toBe(0);
    expect(queries.some((query) => query.sql.includes('`app_chat_logs`'))).toBe(true);

    const foreignMongoSession = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'log',
      nativeTx: { engine: 'mongo-mock' }
    }).session;
    await expect(repo.deleteByApp({ teamId, appId, tx: foreignMongoSession })).rejects.toThrow(
      /dialect mismatch/i
    );
    await expect(
      repo.aggregateUsers({ teamId, appId, dateStart: now, dateEnd: now, tx: foreignMongoSession })
    ).rejects.toThrow(/dialect mismatch/i);

    // 确认 SQL 不含引发 SeekDB 1690 溢出的大微秒 INTERVAL，且不依赖 mysql.time_zone_name (CONVERT_TZ)
    const preQueryCount = queries.length;
    await repo.getChartAggregates({
      teamId,
      appId,
      dateStart: new Date('2026-11-01T00:00:00.000Z'),
      dateEnd: new Date('2026-11-02T00:00:00.000Z'),
      offsetMilliseconds: 8 * HOUR_MS,
      retentionOffsetMilliseconds: DAY_MS,
      userTimespan: AppLogTimespanEnum.day,
      sourceTimespan: AppLogTimespanEnum.month
    });
    const chartQueries = queries.slice(preQueryCount);
    expect(chartQueries.length).toBe(4);
    for (const q of chartQueries) {
      expect(q.sql.toUpperCase()).not.toContain('MICROSECOND');
      expect(q.sql.toUpperCase()).toContain('TIMESTAMPDIFF(SECOND');
    }

    const preDashCount = queries.length;
    await expect(
      repo.getDashboardChatFormStats({
        startTime: now,
        timezone: 'Invalid/Timezone_Name',
        granularity: 'day'
      })
    ).rejects.toBeInstanceOf(RangeError);
    expect(
      await repo.getDashboardChatFormStats({
        startTime: now,
        timezone: 'Z',
        granularity: 'day'
      })
    ).toEqual([]);
    expect(
      await repo.getDashboardChatFormStats({
        startTime: now,
        timezone: 'America/New_York',
        granularity: 'day'
      })
    ).toEqual([]);
    const dashQueries = queries.slice(preDashCount);
    for (const q of dashQueries) {
      expect(q.sql.toUpperCase()).not.toContain('CONVERT_TZ');
    }

    const preSearchCount = queries.length;
    await repo.aggregateUsers({
      teamId,
      appId,
      dateStart: now,
      dateEnd: now,
      userIdSearch: 'u!100%_a\\b'
    });
    const searchQuery = queries.slice(preSearchCount)[0]!;
    expect(searchQuery.sql).toContain(
      "REGEXP_LIKE(`user_id`, CONVERT(? USING utf8mb4) COLLATE utf8mb4_bin, 'c')"
    );
    expect(searchQuery.sql).not.toContain('LOWER(');
    expect(searchQuery.sql).not.toContain('LIKE ');
    expect(
      searchQuery.parameters.some(
        (param) => Buffer.isBuffer(param) && param.toString('utf8') === '[Uu]!100%_[Aa]\\\\[Bb]'
      )
    ).toBe(true);
  });

  it('registers both mongo and oceanbase backends when OceanBase DDL config is supplied', () => {
    const backends = createContractBackends({
      mongoCollections: [appChatLogMongoCollection],
      oceanBaseTables: [AppChatLogTableName],
      oceanBaseDdls: [APP_CHAT_LOG_OCEANBASE_DDL],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(backends.map((entry) => entry.name)).toEqual(['mongo', 'oceanbase']);
  });

  it('scans only active UTC years for IANA DST, covers concurrent write windows, and chunks wide year sets', async () => {
    let mockNowMs = Date.parse('2026-03-07T18:00:00.000Z');
    let yearsToReturn: number[] = [1970, 2470];

    const { db, queries } = createMockOceanBaseKysely(async (compiled) => {
      if (compiled.sql.includes('UTC_TIMESTAMP(3)')) {
        return { rows: [{ now_utc: new Date(mockNowMs) }] };
      }
      if (compiled.sql.includes('DISTINCT YEAR(`create_time`)')) {
        return { rows: yearsToReturn.map((utcYear) => ({ utcYear })) };
      }
      return { rows: [] };
    });

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });

    const repo = injectRepo(AppChatLogRepoToken);

    // 1. 跨 500 年稀疏年份只扫描活跃年份与当前写入窗口，避免空白世纪扫描与错桶外推。
    const startedAt = performance.now();
    expect(
      await repo.getDashboardChatFormStats({
        startTime: new Date('1970-01-01T00:00:00.000Z'),
        timezone: 'America/New_York',
        granularity: 'day'
      })
    ).toEqual([]);
    const elapsedMs = performance.now() - startedAt;
    expect(elapsedMs).toBeLessThan(200);

    const wideAggQuery = queries.at(-1)!;
    const whenCount = (wideAggQuery.sql.match(/\bWHEN\b/g) ?? []).length;
    expect(whenCount).toBe(6);
    expect(
      wideAggQuery.parameters.some(
        (param) => param instanceof Date && param.toISOString() === '1970-04-26T07:00:00.000Z'
      )
    ).toBe(true);
    expect(
      wideAggQuery.parameters.some(
        (param) => param instanceof Date && param.toISOString() === '2026-03-08T07:00:00.000Z'
      )
    ).toBe(true);
    expect(
      wideAggQuery.parameters.some(
        (param) => param instanceof Date && param.toISOString() === '2470-03-09T07:00:00.000Z'
      )
    ).toBe(true);

    // 2. 空表直接短路返回，不再下发聚合 SQL。
    const preEmptyCount = queries.length;
    yearsToReturn = [];
    expect(
      await repo.getDashboardChatFormStats({
        startTime: new Date('1970-01-01T00:00:00.000Z'),
        timezone: 'America/New_York',
        granularity: 'day'
      })
    ).toEqual([]);
    expect(queries.length - preEmptyCount).toBe(1);

    // 3. 仅包含单条历史年份 1970 时仍精确覆盖 1970 与当前 DST 切换点，且末块保持开上界。
    yearsToReturn = [1970];
    expect(
      await repo.getDashboardChatFormStats({
        startTime: new Date('1970-01-01T00:00:00.000Z'),
        timezone: 'America/New_York',
        granularity: 'day'
      })
    ).toEqual([]);
    const singleHistQuery = queries.at(-1)!;
    expect(singleHistQuery.sql).not.toContain('AND `create_time` < ?');
    expect(
      singleHistQuery.parameters.some(
        (param) => param instanceof Date && param.toISOString() === '1970-04-26T07:00:00.000Z'
      )
    ).toBe(true);
    expect(
      singleHistQuery.parameters.some(
        (param) => param instanceof Date && param.toISOString() === '2026-03-08T07:00:00.000Z'
      )
    ).toBe(true);

    // 4. 当前年份在 DST 切换前但 now + 1d 跨越切换边界时，偏移表须覆盖切换点。
    yearsToReturn = [2026];
    expect(
      await repo.getDashboardChatFormStats({
        startTime: new Date('2026-03-07T00:00:00.000Z'),
        timezone: 'America/New_York',
        granularity: 'day'
      })
    ).toEqual([]);
    const dstAggQuery = queries.at(-1)!;
    expect(dstAggQuery.sql).not.toContain('AND `create_time` < ?');
    expect(
      dstAggQuery.parameters.some(
        (param) => param instanceof Date && param.toISOString() === '2026-03-08T07:00:00.000Z'
      )
    ).toBe(true);
    expect(dstAggQuery.parameters).toContain(-300);
    expect(dstAggQuery.parameters).toContain(-240);

    // 5. 跨年写入窗口（12-31 23:00Z -> 次日 01-01 23:00Z）由 buildOceanBaseTimezoneChunks 交集覆盖下一年边界。
    mockNowMs = Date.parse('2026-12-31T23:00:00.000Z');
    yearsToReturn = [2026];
    expect(
      await repo.getDashboardChatFormStats({
        startTime: new Date('2026-12-31T00:00:00.000Z'),
        timezone: 'America/New_York',
        granularity: 'day'
      })
    ).toEqual([]);
    const rolloverQuery = queries.at(-1)!;
    expect(rolloverQuery.parameters).toContain(-300);
    expect(rolloverQuery.sql).not.toContain('AND `create_time` < ?');

    // 6. 离散区间发生基准偏移变化（Europe/London 1970 全年 BST +01:00 -> 2026 冬令时 GMT 0）时补发合成切换点（60 分钟偏移）。
    mockNowMs = Date.parse('2026-03-07T18:00:00.000Z');
    yearsToReturn = [1970];
    expect(
      await repo.getDashboardChatFormStats({
        startTime: new Date('1970-01-01T00:00:00.000Z'),
        timezone: 'Europe/London',
        granularity: 'day'
      })
    ).toEqual([]);
    const londonQuery = queries.at(-1)!;
    expect(
      londonQuery.parameters.some(
        (param) => param instanceof Date && param.toISOString() === '2026-03-06T18:00:00.000Z'
      )
    ).toBe(true);
    expect(londonQuery.parameters).toContain(60);

    // 7. 超过 25 个活跃 UTC 年份时按当地 1 月 1 日 00:00 零重叠切分（51 年 -> 25 + 25 + 1），末块保持开上界。
    const preChunkCount = queries.length;
    yearsToReturn = Array.from({ length: 51 }, (_, idx) => 1970 + idx);
    expect(
      await repo.getDashboardChatFormStats({
        startTime: new Date('1970-01-01T00:00:00.000Z'),
        timezone: 'America/New_York',
        granularity: 'day'
      })
    ).toEqual([]);
    const chunkQueries = queries.slice(preChunkCount + 2);
    expect(chunkQueries).toHaveLength(3);
    expect(chunkQueries[0]!.sql).toContain('AND `create_time` < ?');
    expect(
      chunkQueries[0]!.parameters.some(
        (param) => param instanceof Date && param.toISOString() === '1995-01-01T05:00:00.000Z'
      )
    ).toBe(true);
    expect(chunkQueries[1]!.sql).toContain('AND `create_time` < ?');
    expect(
      chunkQueries[1]!.parameters.some(
        (param) => param instanceof Date && param.toISOString() === '2020-01-01T05:00:00.000Z'
      )
    ).toBe(true);
    expect(chunkQueries[2]!.sql).not.toContain('AND `create_time` < ?');
    expect(
      chunkQueries[2]!.parameters.some(
        (param) => param instanceof Date && param.toISOString() === '2020-01-01T05:00:00.000Z'
      )
    ).toBe(true);
  });
});

describe('AppChatLogRepository live contract (MongoDB + OceanBase shared mode)', () => {
  const backends = createContractBackends({
    mongoCollections: [appChatLogMongoCollection],
    oceanBaseTables: [AppChatLogTableName],
    oceanBaseDdls: [APP_CHAT_LOG_OCEANBASE_DDL]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(AppChatLogRepoToken);

      const getObLogDb = () =>
        getOceanBaseExecutor<AppChatLogsDatabase>({
          runtime: getDbRuntime('oceanbase'),
          datasource: 'log'
        });

      const getDbServerNow = () =>
        getSharedDbServerNow({
          dialect: backend.dialect,
          mongoCollection: appChatLogMongoCollection,
          getObDb: getObLogDb
        });

      const insertRawChatLog = async (doc: {
        _id?: string;
        teamId: string;
        appId: string;
        chatId: string;
        userId: string;
        source: string;
        publishSource?: { type?: unknown; id?: string | null };
        publishSourceType?: string | null;
        createTime: Date;
        updateTime: Date;
        chatItemCount?: number | null;
        errorCount?: number;
        totalPoints?: number;
        totalInputTokens?: number | null;
        totalOutputTokens?: number | null;
        goodFeedbackCount?: number;
        badFeedbackCount?: number | null;
        totalResponseTime?: number;
        isFirstChat?: boolean;
      }) => {
        const idHex = doc._id ?? createEntityId();
        await ctx.insertRawRow({
          table: AppChatLogCollectionName,
          row:
            backend.dialect === 'mongo'
              ? {
                  _id: new Types.ObjectId(idHex),
                  teamId: new Types.ObjectId(doc.teamId),
                  appId: new Types.ObjectId(doc.appId),
                  chatId: doc.chatId,
                  userId: doc.userId,
                  source: doc.source,
                  ...(doc.publishSource !== undefined ? { publishSource: doc.publishSource } : {}),
                  createTime: doc.createTime,
                  updateTime: doc.updateTime,
                  ...(doc.chatItemCount !== undefined ? { chatItemCount: doc.chatItemCount } : {}),
                  ...(doc.errorCount !== undefined ? { errorCount: doc.errorCount } : {}),
                  ...(doc.totalPoints !== undefined ? { totalPoints: doc.totalPoints } : {}),
                  ...(doc.totalInputTokens !== undefined
                    ? { totalInputTokens: doc.totalInputTokens }
                    : {}),
                  ...(doc.totalOutputTokens !== undefined
                    ? { totalOutputTokens: doc.totalOutputTokens }
                    : {}),
                  ...(doc.goodFeedbackCount !== undefined
                    ? { goodFeedbackCount: doc.goodFeedbackCount }
                    : {}),
                  ...(doc.badFeedbackCount !== undefined
                    ? { badFeedbackCount: doc.badFeedbackCount }
                    : {}),
                  ...(doc.totalResponseTime !== undefined
                    ? { totalResponseTime: doc.totalResponseTime }
                    : {}),
                  ...(doc.isFirstChat !== undefined ? { isFirstChat: doc.isFirstChat } : {})
                }
              : {
                  _id: idHex,
                  team_id: doc.teamId,
                  app_id: doc.appId,
                  chat_id: doc.chatId,
                  user_id: doc.userId,
                  publish_source_type:
                    doc.publishSourceType !== undefined
                      ? doc.publishSourceType
                      : typeof doc.publishSource?.type === 'string'
                        ? doc.publishSource.type
                        : null,
                  publish_source_id: doc.publishSource?.id ?? null,
                  source: doc.source,
                  create_time: doc.createTime,
                  update_time: doc.updateTime,
                  chat_item_count: doc.chatItemCount === undefined ? 0 : doc.chatItemCount,
                  error_count: doc.errorCount ?? 0,
                  total_points: doc.totalPoints ?? 0,
                  total_input_tokens: doc.totalInputTokens === undefined ? 0 : doc.totalInputTokens,
                  total_output_tokens:
                    doc.totalOutputTokens === undefined ? 0 : doc.totalOutputTokens,
                  good_feedback_count: doc.goodFeedbackCount ?? 0,
                  bad_feedback_count: doc.badFeedbackCount === undefined ? 0 : doc.badFeedbackCount,
                  total_response_time: doc.totalResponseTime ?? 0,
                  is_first_chat: doc.isFirstChat ? 1 : 0
                }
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

      it('records rounds into 15-minute sliding buckets, tracks isFirstChat, rolls over after expiration, and persists BSON ObjectIds', async () => {
        const dbNow = await getDbServerNow();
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

        let rawDocs: unknown[];
        if (backend.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<
            AppChatLogMongoDoc,
            Model<AppChatLogMongoDoc>
          >(appChatLogMongoCollection);
          const docs = await model.find({}).sort({ createTime: 1, _id: 1 }).lean();
          expect(docs).toHaveLength(2);
          const [firstRaw] = docs;
          expect(firstRaw?.teamId).toBeInstanceOf(Types.ObjectId);
          expect(firstRaw?.appId).toBeInstanceOf(Types.ObjectId);
          expect(firstRaw?.publishSource?.id).toBeInstanceOf(Types.ObjectId);
          expect(firstRaw).not.toHaveProperty('__v');
          rawDocs = docs;
        } else {
          const rows = await getObLogDb()
            .selectFrom(AppChatLogTableName)
            .selectAll()
            .orderBy('create_time', 'asc')
            .orderBy('_id', 'asc')
            .execute();
          expect(rows).toHaveLength(2);
          rawDocs = rows.map((row) => ({
            _id: row._id,
            teamId: row.team_id,
            appId: row.app_id,
            chatId: row.chat_id,
            userId: row.user_id,
            publishSource:
              row.publish_source_type !== null
                ? {
                    type: row.publish_source_type,
                    ...(row.publish_source_id !== null ? { id: row.publish_source_id } : {})
                  }
                : undefined,
            source: row.source,
            ...(row.source_name !== null ? { sourceName: row.source_name } : {}),
            createTime: row.create_time,
            updateTime: row.update_time,
            chatItemCount: row.chat_item_count,
            errorCount: row.error_count,
            totalPoints: row.total_points,
            totalInputTokens: row.total_input_tokens,
            totalOutputTokens: row.total_output_tokens,
            goodFeedbackCount: row.good_feedback_count,
            badFeedbackCount: row.bad_feedback_count,
            totalResponseTime: row.total_response_time,
            isFirstChat: row.is_first_chat === null ? null : Boolean(row.is_first_chat)
          }));
        }

        const [firstRaw, secondRaw] = rawDocs;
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

        // 5. OceanBase 下两个独立事务并发首次写入同一 (teamId, appId, chatId) 仅建 1 行且精确累加计数；跨 15 分钟窗口并发滚动亦收敛为 1 个新活跃桶
        const raceTime0 = new Date(expiredNow.getTime() + 60 * 60 * 1000);
        if (backend.dialect === 'oceanbase') {
          const raceAppId = createEntityId();
          await Promise.all([
            runInTransaction(
              (tx) =>
                repo.recordChatRound({
                  data: {
                    teamId,
                    appId: raceAppId,
                    chatId: 'race-chat-1',
                    userId: 'race-user-1',
                    source: ChatSourceEnum.online,
                    now: raceTime0,
                    totalPointsDelta: 2,
                    totalInputTokensDelta: 10
                  },
                  tx
                }),
              { dialect: 'oceanbase', datasource: 'log' }
            ),
            runInTransaction(
              (tx) =>
                repo.recordChatRound({
                  data: {
                    teamId,
                    appId: raceAppId,
                    chatId: 'race-chat-1',
                    userId: 'race-user-1',
                    source: ChatSourceEnum.online,
                    now: raceTime0,
                    totalPointsDelta: 3,
                    totalInputTokensDelta: 20
                  },
                  tx
                }),
              { dialect: 'oceanbase', datasource: 'log' }
            )
          ]);
          const raceRolloverTime = new Date(
            raceTime0.getTime() + APP_CHAT_LOG_MERGE_WINDOW_MS + 5_000
          );
          await Promise.all([
            runInTransaction(
              (tx) =>
                repo.recordChatRound({
                  data: {
                    teamId,
                    appId: raceAppId,
                    chatId: 'race-chat-1',
                    userId: 'race-user-1',
                    source: ChatSourceEnum.online,
                    now: raceRolloverTime,
                    totalPointsDelta: 4
                  },
                  tx
                }),
              { dialect: 'oceanbase', datasource: 'log' }
            ),
            runInTransaction(
              (tx) =>
                repo.recordChatRound({
                  data: {
                    teamId,
                    appId: raceAppId,
                    chatId: 'race-chat-1',
                    userId: 'race-user-1',
                    source: ChatSourceEnum.online,
                    now: raceRolloverTime,
                    totalPointsDelta: 6
                  },
                  tx
                }),
              { dialect: 'oceanbase', datasource: 'log' }
            )
          ]);
          const raceRows = await getObLogDb()
            .selectFrom(AppChatLogTableName)
            .select(['_id', 'chat_item_count', 'is_first_chat', 'total_points'])
            .where('team_id', '=', teamId)
            .where('app_id', '=', raceAppId)
            .orderBy('create_time', 'asc')
            .execute();
          expect(raceRows).toHaveLength(2);
          expect(raceRows[0]?.chat_item_count).toBe(2);
          expect(raceRows[1]?.chat_item_count).toBe(2);
          const raceStats = await repo.getTotalStats({ teamId, appId: raceAppId });
          expect(raceStats.totalUsers).toBe(1);
          expect(raceStats.totalChats).toBe(4);
          expect(raceStats.totalPoints).toBe(15);
        }

        // 6. >255 字符共享前缀的合法 outLinkUid 无损存储、独立分组计数与首聊判定
        const longPrefix = 'outlink-'.padEnd(250, 'x');
        const longUidA = `${longPrefix}-alpha-suffix`;
        const longUidB = `${longPrefix}-beta-suffix`;
        expect(longUidA.length).toBeGreaterThan(255);
        expect(longUidB.length).toBeGreaterThan(255);
        const longAppId = createEntityId();
        await repo.recordChatRound({
          data: {
            teamId,
            appId: longAppId,
            chatId: 'long-uid-chat-a',
            userId: longUidA,
            source: ChatSourceEnum.share,
            now: raceTime0,
            totalPointsDelta: 1
          }
        });
        await repo.recordChatRound({
          data: {
            teamId,
            appId: longAppId,
            chatId: 'long-uid-chat-b',
            userId: longUidB,
            source: ChatSourceEnum.share,
            now: new Date(raceTime0.getTime() + 1_000),
            totalPointsDelta: 2
          }
        });
        const longUsersPage = await repo.aggregateUsers({
          teamId,
          appId: longAppId,
          dateStart: new Date(raceTime0.getTime() - 60_000),
          dateEnd: new Date(raceTime0.getTime() + 60_000)
        });
        expect(longUsersPage.total).toBe(2);
        expect(longUsersPage.list.map((u) => u.userId).sort()).toEqual([longUidA, longUidB].sort());
        expect((await repo.getTotalStats({ teamId, appId: longAppId })).totalUsers).toBe(2);

        // 两位共享 250 字符前缀的超长用户均必须独立判定为首聊（防止误按 191 前缀索引命中历史记录）
        const longUsersChart = await repo.getChartAggregates({
          teamId,
          appId: longAppId,
          dateStart: new Date(raceTime0.getTime() - 60_000),
          dateEnd: new Date(raceTime0.getTime() + 60_000),
          offsetMilliseconds: 0,
          retentionOffsetMilliseconds: DAY_MS,
          userTimespan: AppLogTimespanEnum.day,
          sourceTimespan: AppLogTimespanEnum.day
        });
        expect(longUsersChart.userCounts).toHaveLength(1);
        expect(longUsersChart.userCounts[0]).toMatchObject({
          userCount: 2,
          newUserCount: 2
        });
      });

      it('increments latest bucket feedback by createTime/_id order, skips zero delta, and deletes scoped by app', async () => {
        const teamId = createEntityId();
        const otherTeamId = createEntityId();
        const appId = createEntityId();
        const otherAppId = createEntityId();
        const tSame = new Date('2026-11-01T10:00:00.000Z');
        const olderId = '6724a0000000000000000001';
        const newerId = '6724a0000000000000000002';

        await insertRawChatLog({
          _id: olderId,
          teamId,
          appId,
          chatId: 'chat-fb',
          userId: 'u1',
          source: ChatSourceEnum.online,
          createTime: tSame,
          updateTime: tSame,
          goodFeedbackCount: 0,
          badFeedbackCount: 0
        });
        await insertRawChatLog({
          _id: newerId,
          teamId,
          appId,
          chatId: 'chat-fb',
          userId: 'u1',
          source: ChatSourceEnum.online,
          createTime: tSame,
          updateTime: tSame,
          goodFeedbackCount: 1,
          badFeedbackCount: 1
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

        if (backend.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<
            AppChatLogMongoDoc,
            Model<AppChatLogMongoDoc>
          >(appChatLogMongoCollection);
          const [olderDoc, newerDoc] = await Promise.all([
            model.findById(new Types.ObjectId(olderId)).lean(),
            model.findById(new Types.ObjectId(newerId)).lean()
          ]);
          expect(olderDoc?.goodFeedbackCount).toBe(0);
          expect(olderDoc?.badFeedbackCount).toBe(0);
          expect(newerDoc?.goodFeedbackCount).toBe(2);
          expect(newerDoc?.badFeedbackCount).toBe(0);

          expect(await repo.deleteByApp({ teamId: 'invalid-id', appId })).toBe(0);
          expect(await repo.deleteByApp({ teamId, appId })).toBe(2);
          expect(await model.countDocuments({})).toBe(2);
        } else {
          const [olderRow, newerRow] = await Promise.all([
            getObLogDb()
              .selectFrom(AppChatLogTableName)
              .select(['good_feedback_count', 'bad_feedback_count'])
              .where('_id', '=', olderId)
              .executeTakeFirst(),
            getObLogDb()
              .selectFrom(AppChatLogTableName)
              .select(['good_feedback_count', 'bad_feedback_count'])
              .where('_id', '=', newerId)
              .executeTakeFirst()
          ]);
          expect(olderRow?.good_feedback_count).toBe(0);
          expect(olderRow?.bad_feedback_count).toBe(0);
          expect(newerRow?.good_feedback_count).toBe(2);
          expect(newerRow?.bad_feedback_count).toBe(0);

          expect(await repo.deleteByApp({ teamId: 'invalid-id', appId })).toBe(0);
          expect(await repo.deleteByApp({ teamId, appId })).toBe(2);
          const remainRow = await getObLogDb()
            .selectFrom(AppChatLogTableName)
            .select(sql<string>`COUNT(*)`.as('cnt'))
            .executeTakeFirst();
          expect(Number(remainRow?.cnt ?? 0)).toBe(2);
        }
      });

      it('stores and reads back 255-char, 256-char, and multi-byte UTF-8 >256-char sourceName losslessly on new share sessions', async () => {
        const teamId = createEntityId();
        const appId = createEntityId();
        const linkId = createEntityId();
        const baseNow = new Date('2026-06-01T00:00:00.000Z');
        const cases = [
          { chatId: 'share-sn-255', sourceName: 'a'.repeat(255) },
          { chatId: 'share-sn-256', sourceName: 'b'.repeat(256) },
          {
            chatId: 'share-sn-utf8',
            sourceName: `${'渠道名称🚀'.repeat(60)}-tail`
          }
        ];

        const writeCases = async (tx?: DbSession) => {
          for (let i = 0; i < cases.length; i += 1) {
            const item = cases[i]!;
            await repo.recordChatRound({
              data: {
                teamId,
                appId,
                chatId: item.chatId,
                userId: `share-user-${i}`,
                source: ChatSourceEnum.share,
                publishSource: { type: ChatSourceEnum.share, id: linkId },
                sourceName: item.sourceName,
                now: new Date(baseNow.getTime() + i * 1_000),
                totalPointsDelta: 1
              },
              ...(tx !== undefined ? { tx } : {})
            });
          }
        };

        if (backend.dialect === 'oceanbase') {
          await runInTransaction(
            async (tx) => {
              const txDb = getOceanBaseExecutor<AppChatLogsDatabase>({
                runtime: getDbRuntime('oceanbase'),
                datasource: 'log',
                tx
              });
              const prevModeRes = await sql<{ mode: string }>`
                SELECT @@SESSION.sql_mode AS \`mode\`
              `.execute(txDb);
              const prevMode = prevModeRes.rows[0]?.mode ?? '';
              await sql`
                SET SESSION sql_mode = CONCAT_WS(',', NULLIF(@@SESSION.sql_mode, ''), 'STRICT_ALL_TABLES')
              `.execute(txDb);
              try {
                await writeCases(tx);
              } finally {
                await sql`SET SESSION sql_mode = ${prevMode}`.execute(txDb);
              }
            },
            { dialect: 'oceanbase', datasource: 'log' }
          );

          for (const item of cases) {
            const rows = await getObLogDb()
              .selectFrom(AppChatLogTableName)
              .selectAll()
              .where('team_id', '=', teamId)
              .where('app_id', '=', appId)
              .where('chat_id', '=', item.chatId)
              .execute();
            expect(rows).toHaveLength(1);
            const row = rows[0]!;
            expect(row.source_name).toBe(item.sourceName);
            expect(
              AppChatLogReadSchema.parse({
                _id: row._id,
                teamId: row.team_id,
                appId: row.app_id,
                chatId: row.chat_id,
                userId: row.user_id,
                publishSource:
                  row.publish_source_type !== null
                    ? {
                        type: row.publish_source_type,
                        ...(row.publish_source_id !== null ? { id: row.publish_source_id } : {})
                      }
                    : undefined,
                source: row.source,
                ...(row.source_name !== null ? { sourceName: row.source_name } : {}),
                createTime: row.create_time,
                updateTime: row.update_time,
                chatItemCount: row.chat_item_count,
                errorCount: row.error_count,
                totalPoints: row.total_points,
                totalInputTokens: row.total_input_tokens,
                totalOutputTokens: row.total_output_tokens,
                goodFeedbackCount: row.good_feedback_count,
                badFeedbackCount: row.bad_feedback_count,
                totalResponseTime: row.total_response_time,
                isFirstChat: row.is_first_chat === null ? null : Boolean(row.is_first_chat)
              }).sourceName
            ).toBe(item.sourceName);
          }
        } else {
          await writeCases();
          const model = getDbRuntime().bindMongoModel<
            AppChatLogMongoDoc,
            Model<AppChatLogMongoDoc>
          >(appChatLogMongoCollection);
          for (const item of cases) {
            const docs = await model
              .find({
                teamId: new Types.ObjectId(teamId),
                appId: new Types.ObjectId(appId),
                chatId: item.chatId
              })
              .lean();
            expect(docs).toHaveLength(1);
            expect(docs[0]!.sourceName).toBe(item.sourceName);
            expect(AppChatLogReadSchema.parse(docs[0]).sourceName).toBe(item.sourceName);
          }
        }
      });

      it('batches non-tx deleteByApp across 500-row limits, preserves other tenants/apps, and rolls back external tx', async () => {
        const teamId = createEntityId();
        const appId = createEntityId();
        const otherAppId = createEntityId();
        const otherTeamId = createEntityId();
        const baseNow = new Date('2026-06-02T00:00:00.000Z');
        const targetCount = 505;

        if (backend.dialect === 'oceanbase') {
          const obLogDb = getObLogDb();
          const targetRows = Array.from({ length: targetCount }, (_, idx) => ({
            _id: createEntityId(),
            team_id: teamId,
            app_id: appId,
            chat_id: `bulk-chat-${idx}`,
            user_id: `bulk-user-${idx}`,
            active_chat_key: null,
            publish_source_type: ChatSourceEnum.api,
            publish_source_id: null,
            source: ChatSourceEnum.api,
            source_name: null,
            create_time: new Date(baseNow.getTime() + idx * 10),
            update_time: new Date(baseNow.getTime() + idx * 10),
            chat_item_count: 1,
            error_count: 0,
            total_points: 1,
            total_input_tokens: 0,
            total_output_tokens: 0,
            good_feedback_count: 0,
            bad_feedback_count: 0,
            total_response_time: 0,
            is_first_chat: 1
          }));
          for (let i = 0; i < targetRows.length; i += 500) {
            await obLogDb
              .insertInto(AppChatLogTableName)
              .values(targetRows.slice(i, i + 500))
              .execute();
          }
          await obLogDb
            .insertInto(AppChatLogTableName)
            .values([
              {
                ...targetRows[0]!,
                _id: createEntityId(),
                app_id: otherAppId,
                chat_id: 'other-app-chat'
              },
              {
                ...targetRows[0]!,
                _id: createEntityId(),
                team_id: otherTeamId,
                chat_id: 'other-team-chat'
              }
            ])
            .execute();

          // 外部 tx 删除回滚必须完整保留全部 505 行
          await expect(
            runInTransaction(
              async (tx) => {
                expect(await repo.deleteByApp({ teamId, appId, tx })).toBe(targetCount);
                throw new Error('force rollback');
              },
              { dialect: 'oceanbase', datasource: 'log' }
            )
          ).rejects.toThrow('force rollback');

          const countAfterRollback = await obLogDb
            .selectFrom(AppChatLogTableName)
            .select(sql<string>`COUNT(*)`.as('cnt'))
            .where('team_id', '=', teamId)
            .where('app_id', '=', appId)
            .executeTakeFirst();
          expect(Number(countAfterRollback?.cnt ?? 0)).toBe(targetCount);

          // 注入多租户噪声行并收集统计信息，避免小表或空表影响 DELETE LIMIT 500 的执行计划判断。
          const noiseRows = Array.from({ length: 600 }, (_, idx) => ({
            ...targetRows[0]!,
            _id: createEntityId(),
            team_id: createEntityId(),
            app_id: createEntityId(),
            chat_id: `noise-chat-${idx}`,
            user_id: `noise-user-${idx}`
          }));
          for (let i = 0; i < noiseRows.length; i += 500) {
            await obLogDb
              .insertInto(AppChatLogTableName)
              .values(noiseRows.slice(i, i + 500))
              .execute();
          }
          await sql`ANALYZE TABLE \`app_chat_logs\``.execute(obLogDb);

          // 无外部 tx 时按 LIMIT 500 分两批自动提交删除 505 行，并保留他应用/他团队及噪声记录
          const explainCapture = createOceanBaseExplainCapture<AppChatLogsDatabase>({
            executor: obLogDb,
            repoToken: AppChatLogRepoToken,
            datasource: 'log'
          });
          let deletedCount = 0;
          const capturedQueries = await explainCapture.captureNonTx(async () => {
            deletedCount = await repo.deleteByApp({ teamId, appId });
          });
          expect(deletedCount).toBe(targetCount);
          expect(capturedQueries).toHaveLength(2);
          for (const q of capturedQueries) {
            const hasBoundLimit500 =
              /\blimit\s+\?/i.test(q.sql) && Number(q.parameters.at(-1)) === 500;
            const hasLiteralLimit500 = /\blimit\s+500\b/i.test(q.sql);
            expect(
              hasBoundLimit500 || hasLiteralLimit500,
              `expected explicit LIMIT 500 in SQL: ${q.sql} params=${JSON.stringify(q.parameters)}`
            ).toBe(true);
          }

          // 重灌 505 条目标行后按真实剩余行数逐批 EXPLAIN（505 行首页批 + 执行首批后剩余 5 行尾批），
          // 防止在目标行已被删空后再执行 EXPLAIN 导致索引断言失真。
          for (let i = 0; i < targetRows.length; i += 500) {
            await obLogDb
              .insertInto(AppChatLogTableName)
              .values(targetRows.slice(i, i + 500))
              .execute();
          }
          await sql`ANALYZE TABLE \`app_chat_logs\``.execute(obLogDb);
          const batch1Plans = await explainCapture.explainQueries([capturedQueries[0]!]);
          expect(batch1Plans).toHaveLength(1);
          expect(batch1Plans[0]!.plan).toContain('fg_acl_team_app_ut_usr');
          expect(batch1Plans[0]!.plan).not.toMatch(/TABLE FULL SCAN/i);

          await obLogDb.executeQuery(capturedQueries[0]!);
          const remainingAfterBatch1 = await obLogDb
            .selectFrom(AppChatLogTableName)
            .select(sql<string>`COUNT(*)`.as('cnt'))
            .where('team_id', '=', teamId)
            .where('app_id', '=', appId)
            .executeTakeFirst();
          expect(Number(remainingAfterBatch1?.cnt ?? 0)).toBe(5);
          await sql`ANALYZE TABLE \`app_chat_logs\``.execute(obLogDb);
          const batch2Plans = await explainCapture.explainQueries([capturedQueries[1]!]);
          expect(batch2Plans).toHaveLength(1);
          expect(batch2Plans[0]!.plan).toContain('fg_acl_team_app_ut_usr');
          expect(batch2Plans[0]!.plan).not.toMatch(/TABLE FULL SCAN/i);

          await obLogDb.executeQuery(capturedQueries[1]!);

          const remaining = await obLogDb
            .selectFrom(AppChatLogTableName)
            .select(['team_id', 'app_id'])
            .where((eb) =>
              eb.or([
                eb.and([eb('team_id', '=', teamId), eb('app_id', '=', appId)]),
                eb.and([eb('team_id', '=', teamId), eb('app_id', '=', otherAppId)]),
                eb.and([eb('team_id', '=', otherTeamId), eb('app_id', '=', appId)])
              ])
            )
            .execute();
          expect(remaining).toHaveLength(2);
          expect(remaining.some((row) => row.team_id === teamId && row.app_id === otherAppId)).toBe(
            true
          );
          expect(remaining.some((row) => row.team_id === otherTeamId && row.app_id === appId)).toBe(
            true
          );
          const totalAfterCleanup = await obLogDb
            .selectFrom(AppChatLogTableName)
            .select(sql<string>`COUNT(*)`.as('cnt'))
            .executeTakeFirst();
          expect(Number(totalAfterCleanup?.cnt ?? 0)).toBe(noiseRows.length + 2);
        } else {
          const model = getDbRuntime().bindMongoModel<
            AppChatLogMongoDoc,
            Model<AppChatLogMongoDoc>
          >(appChatLogMongoCollection);
          await model.insertMany([
            ...Array.from({ length: targetCount }, (_, idx) => ({
              teamId: new Types.ObjectId(teamId),
              appId: new Types.ObjectId(appId),
              chatId: `bulk-chat-${idx}`,
              userId: `bulk-user-${idx}`,
              source: ChatSourceEnum.api,
              createTime: new Date(baseNow.getTime() + idx * 10),
              updateTime: new Date(baseNow.getTime() + idx * 10),
              chatItemCount: 1,
              totalPoints: 1,
              isFirstChat: true
            })),
            {
              teamId: new Types.ObjectId(teamId),
              appId: new Types.ObjectId(otherAppId),
              chatId: 'other-app-chat',
              userId: 'other-app-user',
              source: ChatSourceEnum.api,
              createTime: baseNow,
              updateTime: baseNow,
              chatItemCount: 1,
              totalPoints: 1,
              isFirstChat: true
            },
            {
              teamId: new Types.ObjectId(otherTeamId),
              appId: new Types.ObjectId(appId),
              chatId: 'other-team-chat',
              userId: 'other-team-user',
              source: ChatSourceEnum.api,
              createTime: baseNow,
              updateTime: baseNow,
              chatItemCount: 1,
              totalPoints: 1,
              isFirstChat: true
            }
          ]);

          await expect(
            runInTransaction(
              async (tx) => {
                expect(await repo.deleteByApp({ teamId, appId, tx })).toBe(targetCount);
                throw new Error('force rollback');
              },
              { dialect: 'mongo', datasource: 'log' }
            )
          ).rejects.toThrow('force rollback');
          expect(
            await model.countDocuments({
              teamId: new Types.ObjectId(teamId),
              appId: new Types.ObjectId(appId)
            })
          ).toBe(targetCount);

          expect(await repo.deleteByApp({ teamId, appId })).toBe(targetCount);
          expect(await model.countDocuments({})).toBe(2);
        }
      });

      it('aggregates users with publishSource fallback, search + matchedUserIds union, empty guards, and pagination', async () => {
        const teamId = createEntityId();
        const appId = createEntityId();
        const start = new Date('2026-11-01T00:00:00.000Z');
        const end = new Date('2026-11-03T00:00:00.000Z');

        await insertRawChatLog({
          teamId,
          appId,
          chatId: 'c1',
          userId: 'alice.ops',
          source: ChatSourceEnum.api,
          publishSource: { type: ChatSourceEnum.share },
          createTime: new Date('2026-11-01T10:00:00.000Z'),
          updateTime: new Date('2026-11-01T10:00:00.000Z')
        });
        await insertRawChatLog({
          teamId,
          appId,
          chatId: 'c2',
          userId: 'alice.ops',
          source: ChatSourceEnum.api,
          publishSource: { type: ChatSourceEnum.share },
          createTime: new Date('2026-11-01T12:00:00.000Z'),
          updateTime: new Date('2026-11-01T12:00:00.000Z')
        });
        await insertRawChatLog({
          teamId,
          appId,
          chatId: 'c3',
          userId: 'bob',
          source: 'legacy-unknown-channel',
          createTime: new Date('2026-11-02T08:00:00.000Z'),
          updateTime: new Date('2026-11-02T08:00:00.000Z')
        });
        await insertRawChatLog({
          teamId,
          appId,
          chatId: 'c4',
          userId: 'tmb-001',
          source: ChatSourceEnum.online,
          createTime: new Date('2026-11-02T09:00:00.000Z'),
          updateTime: new Date('2026-11-02T09:00:00.000Z')
        });
        await insertRawChatLog({
          teamId,
          appId,
          chatId: 'c-empty-uid',
          userId: '',
          source: ChatSourceEnum.online,
          createTime: new Date('2026-11-02T09:30:00.000Z'),
          updateTime: new Date('2026-11-02T09:30:00.000Z')
        });
        await insertRawChatLog({
          teamId,
          appId,
          chatId: 'c-out-of-range',
          userId: 'out-user',
          source: ChatSourceEnum.online,
          createTime: new Date('2026-11-04T00:00:00.000Z'),
          updateTime: new Date('2026-11-04T00:00:00.000Z')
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

        // Mongo $in 为 NO-PAD 精确匹配，带尾空格的 sources 不得命中无尾空格记录。
        expect(
          await repo.aggregateUsers({
            teamId,
            appId,
            dateStart: start,
            dateEnd: end,
            sources: [`${ChatSourceEnum.share} `]
          })
        ).toEqual({ list: [], total: 0 });

        // 历史行缺少新来源字段且旧 source 仅差尾空格（'share' 5 字节 vs 'share ' 6 字节）：
        // 验证普通与 >500 matchedUserIds 分片路径下均不合组、unknown 命中尾空格行、'share ' 返回空集。
        const legacyPadAppId = createEntityId();
        await insertRawChatLog({
          teamId,
          appId: legacyPadAppId,
          chatId: 'c-legacy-share',
          userId: 'pad-user',
          source: ChatSourceEnum.share,
          createTime: new Date('2026-11-02T07:00:00.000Z'),
          updateTime: new Date('2026-11-02T07:00:00.000Z')
        });
        await insertRawChatLog({
          teamId,
          appId: legacyPadAppId,
          chatId: 'c-legacy-share-space',
          userId: 'pad-user',
          source: `${ChatSourceEnum.share} `,
          createTime: new Date('2026-11-02T07:30:00.000Z'),
          updateTime: new Date('2026-11-02T07:30:00.000Z')
        });
        const chunkedPadMatchedUserIds = [
          'pad-user',
          ...Array.from({ length: 500 }, (_, idx) => `pad-extra-${idx}`)
        ];
        for (const matchedUserIds of [undefined, chunkedPadMatchedUserIds]) {
          expect(
            await repo.aggregateUsers({
              teamId,
              appId: legacyPadAppId,
              dateStart: start,
              dateEnd: end,
              matchedUserIds
            })
          ).toEqual({
            list: [
              { userId: 'pad-user', source: ChatSourceEnum.share, count: 1 },
              { userId: 'pad-user', source: `${ChatSourceEnum.share} `, count: 1 }
            ],
            total: 2
          });
          expect(
            await repo.aggregateUsers({
              teamId,
              appId: legacyPadAppId,
              dateStart: start,
              dateEnd: end,
              matchedUserIds,
              sources: [ChatSourceEnum.unknown]
            })
          ).toEqual({
            list: [{ userId: 'pad-user', source: `${ChatSourceEnum.share} `, count: 1 }],
            total: 1
          });
          expect(
            await repo.aggregateUsers({
              teamId,
              appId: legacyPadAppId,
              dateStart: start,
              dateEnd: end,
              matchedUserIds,
              sources: [`${ChatSourceEnum.share} `]
            })
          ).toEqual({ list: [], total: 0 });
        }
        const legacyPadCharts = await repo.getChartAggregates({
          teamId,
          appId: legacyPadAppId,
          dateStart: start,
          dateEnd: end,
          offsetMilliseconds: 0,
          retentionOffsetMilliseconds: DAY_MS,
          userTimespan: AppLogTimespanEnum.day,
          sourceTimespan: AppLogTimespanEnum.day
        });
        expect(
          [...legacyPadCharts.sourceCounts].sort((a, b) => a.source.localeCompare(b.source))
        ).toEqual([
          {
            timestamp: Date.parse('2026-11-02T00:00:00.000Z'),
            source: ChatSourceEnum.share,
            count: 1
          },
          {
            timestamp: Date.parse('2026-11-02T00:00:00.000Z'),
            source: ChatSourceEnum.unknown,
            count: 1
          }
        ]);

        // 来源筛选参数预算回归：传入 5,001 个含重复 share 与无效来源的取值时，结果与 ['share'] 等价且 OceanBase 单条 SQL 参数 <= 2,000。
        const bloatedSources = [
          ChatSourceEnum.share,
          ...Array.from({ length: 2500 }, () => ChatSourceEnum.share),
          ...Array.from({ length: 2500 }, (_, idx) => `invalid-source-${idx}`)
        ];
        expect(bloatedSources).toHaveLength(5001);
        const expectedShareUsers = await repo.aggregateUsers({
          teamId,
          appId: legacyPadAppId,
          dateStart: start,
          dateEnd: end,
          sources: [ChatSourceEnum.share]
        });
        const expectedShareCharts = await repo.getChartAggregates({
          teamId,
          appId: legacyPadAppId,
          dateStart: start,
          dateEnd: end,
          sources: [ChatSourceEnum.share],
          offsetMilliseconds: 0,
          retentionOffsetMilliseconds: DAY_MS,
          userTimespan: AppLogTimespanEnum.day,
          sourceTimespan: AppLogTimespanEnum.day
        });
        if (backend.dialect === 'oceanbase') {
          const obDb = getOceanBaseExecutor<AppChatLogsDatabase>({
            runtime: getDbRuntime('oceanbase'),
            datasource: 'log'
          });
          const capture = createOceanBaseExplainCapture<AppChatLogsDatabase>({
            executor: obDb,
            repoToken: AppChatLogRepoToken,
            datasource: 'log'
          });
          let actualUsers: Awaited<ReturnType<typeof repo.aggregateUsers>> | undefined;
          const userQueries = await capture.captureNonTx(async () => {
            actualUsers = await repo.aggregateUsers({
              teamId,
              appId: legacyPadAppId,
              dateStart: start,
              dateEnd: end,
              sources: bloatedSources
            });
          });
          expect(actualUsers).toEqual(expectedShareUsers);
          expect(userQueries.length).toBeGreaterThan(0);
          for (const query of userQueries) {
            expect(query.parameters.length).toBeLessThanOrEqual(2_000);
          }

          let actualCharts: Awaited<ReturnType<typeof repo.getChartAggregates>> | undefined;
          const chartQueries = await capture.captureNonTx(async () => {
            actualCharts = await repo.getChartAggregates({
              teamId,
              appId: legacyPadAppId,
              dateStart: start,
              dateEnd: end,
              sources: bloatedSources,
              offsetMilliseconds: 0,
              retentionOffsetMilliseconds: DAY_MS,
              userTimespan: AppLogTimespanEnum.day,
              sourceTimespan: AppLogTimespanEnum.day
            });
          });
          expect(actualCharts).toEqual(expectedShareCharts);
          expect(chartQueries.length).toBeGreaterThan(0);
          for (const query of chartQueries) {
            expect(query.parameters.length).toBeLessThanOrEqual(2_000);
          }
        } else {
          expect(
            await repo.aggregateUsers({
              teamId,
              appId: legacyPadAppId,
              dateStart: start,
              dateEnd: end,
              sources: bloatedSources
            })
          ).toEqual(expectedShareUsers);
          expect(
            await repo.getChartAggregates({
              teamId,
              appId: legacyPadAppId,
              dateStart: start,
              dateEnd: end,
              sources: bloatedSources,
              offsetMilliseconds: 0,
              retentionOffsetMilliseconds: DAY_MS,
              userTimespan: AppLogTimespanEnum.day,
              sourceTimespan: AppLogTimespanEnum.day
            })
          ).toEqual(expectedShareCharts);
        }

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

        const malformedAppId = createEntityId();
        await insertRawChatLog({
          teamId,
          appId: malformedAppId,
          chatId: 'c-bad-publish-array',
          userId: 'bad-publish-array-user',
          publishSource: backend.dialect === 'mongo' ? { type: ['api'] } : undefined,
          publishSourceType: backend.dialect === 'oceanbase' ? ChatSourceEnum.unknown : undefined,
          source: ChatSourceEnum.api,
          createTime: new Date('2026-11-02T08:00:00.000Z'),
          updateTime: new Date('2026-11-02T08:00:00.000Z')
        });
        await insertRawChatLog({
          teamId,
          appId: malformedAppId,
          chatId: 'c-null-publish-fallback',
          userId: 'null-publish-fallback-user',
          publishSource: { type: null },
          publishSourceType: null,
          source: ChatSourceEnum.api,
          createTime: new Date('2026-11-02T09:00:00.000Z'),
          updateTime: new Date('2026-11-02T09:00:00.000Z')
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

        // >CHUNK_SIZE (2500) matchedUserIds 与 userIdSearch 交集去重、跨片排序（cnt DESC, userId ASC, source ASC）及稳定分页
        const chunkAppId = createEntityId();
        const bulkMatchedUserIds = Array.from(
          { length: 2500 },
          (_, i) => `chunk-user-${String(i).padStart(4, '0')}`
        );
        const user0 = bulkMatchedUserIds[0]!;
        const user1001 = bulkMatchedUserIds[1001]!;
        const user2498 = `${bulkMatchedUserIds[2498]!}-kw-hit`;
        bulkMatchedUserIds[2498] = user2498;
        const user2499 = bulkMatchedUserIds[2499]!;
        const searchOnlyTop = 'only-kw-hit-top';
        const tBulk = new Date('2026-11-02T12:00:00.000Z');

        for (const [uid, rounds] of [
          [searchOnlyTop, 3],
          [user2499, 2],
          [user2498, 2],
          [user1001, 2],
          [user0, 2]
        ] as const) {
          for (let r = 0; r < rounds; r += 1) {
            await insertRawChatLog({
              teamId,
              appId: chunkAppId,
              chatId: `${uid}-chat-${r}`,
              userId: uid,
              source: ChatSourceEnum.online,
              createTime: tBulk,
              updateTime: tBulk
            });
          }
        }

        const chunkPage1 = await repo.aggregateUsers({
          teamId,
          appId: chunkAppId,
          dateStart: start,
          dateEnd: end,
          userIdSearch: 'kw-hit',
          matchedUserIds: bulkMatchedUserIds,
          offset: 0,
          limit: 2
        });
        const chunkPage2 = await repo.aggregateUsers({
          teamId,
          appId: chunkAppId,
          dateStart: start,
          dateEnd: end,
          userIdSearch: 'kw-hit',
          matchedUserIds: bulkMatchedUserIds,
          offset: 2,
          limit: 3
        });
        expect(chunkPage1.total).toBe(5);
        expect(chunkPage2.total).toBe(5);
        expect([...chunkPage1.list, ...chunkPage2.list]).toEqual([
          { userId: searchOnlyTop, source: ChatSourceEnum.online, count: 3 },
          { userId: user0, source: ChatSourceEnum.online, count: 2 },
          { userId: user1001, source: ChatSourceEnum.online, count: 2 },
          { userId: user2498, source: ChatSourceEnum.online, count: 2 },
          { userId: user2499, source: ChatSourceEnum.online, count: 2 }
        ]);

        // 默认模式写入含单反斜杠/双反斜杠及 LIKE 通配符的 user_id，
        // 并在 OceanBase 同一连接开启 NO_BACKSLASH_ESCAPES 后核验单反斜杠命中原记录、排除双反斜杠干扰行。
        const slashAppId = createEntityId();
        const singleSlashUser = 'usr_a\\b_bang!_pct%_under_';
        const doubleSlashUser = 'usr_a\\\\b_bang_pctX_underY';
        const decoyUser = 'usr_ab_bang_pctX_underY';
        for (const [uid, rounds] of [
          [singleSlashUser, 2],
          [doubleSlashUser, 1],
          [decoyUser, 1]
        ] as const) {
          for (let r = 0; r < rounds; r += 1) {
            await insertRawChatLog({
              teamId,
              appId: slashAppId,
              chatId: `slash-${uid}-${r}`,
              userId: uid,
              source: ChatSourceEnum.online,
              createTime: tBulk,
              updateTime: tBulk
            });
          }
        }
        const slashSearchCases = [
          {
            userIdSearch: 'a\\b',
            expected: {
              list: [{ userId: singleSlashUser, source: ChatSourceEnum.online, count: 2 }],
              total: 1
            }
          },
          {
            userIdSearch: 'a\\\\b',
            expected: {
              list: [{ userId: doubleSlashUser, source: ChatSourceEnum.online, count: 1 }],
              total: 1
            }
          },
          {
            userIdSearch: 'bang!',
            expected: {
              list: [{ userId: singleSlashUser, source: ChatSourceEnum.online, count: 2 }],
              total: 1
            }
          },
          {
            userIdSearch: 'pct%',
            expected: {
              list: [{ userId: singleSlashUser, source: ChatSourceEnum.online, count: 2 }],
              total: 1
            }
          },
          {
            userIdSearch: 'under_',
            expected: {
              list: [{ userId: singleSlashUser, source: ChatSourceEnum.online, count: 2 }],
              total: 1
            }
          }
        ] as const;
        for (const slashCase of slashSearchCases) {
          expect(
            await repo.aggregateUsers({
              teamId,
              appId: slashAppId,
              dateStart: start,
              dateEnd: end,
              userIdSearch: slashCase.userIdSearch
            }),
            `userIdSearch=${slashCase.userIdSearch}`
          ).toEqual(slashCase.expected);
        }
        if (backend.dialect === 'oceanbase') {
          await runInTransaction(
            async (logTx) => {
              const txDb = getOceanBaseExecutor<AppChatLogsDatabase>({
                runtime: getDbRuntime('oceanbase'),
                datasource: 'log',
                tx: logTx
              });
              const prevModeRes = await sql<{ mode: string }>`
                SELECT @@SESSION.sql_mode AS \`mode\`
              `.execute(txDb);
              const prevMode = prevModeRes.rows[0]?.mode ?? '';
              await sql`
                SET SESSION sql_mode = CONCAT_WS(',', NULLIF(@@SESSION.sql_mode, ''), 'NO_BACKSLASH_ESCAPES')
              `.execute(txDb);
              try {
                for (const slashCase of slashSearchCases) {
                  expect(
                    await repo.aggregateUsers({
                      teamId,
                      appId: slashAppId,
                      dateStart: start,
                      dateEnd: end,
                      userIdSearch: slashCase.userIdSearch,
                      tx: logTx
                    }),
                    `NO_BACKSLASH_ESCAPES userIdSearch=${slashCase.userIdSearch}`
                  ).toEqual(slashCase.expected);
                }
              } finally {
                await sql`SET SESSION sql_mode = ${prevMode}`.execute(txDb);
              }
            },
            { dialect: 'oceanbase', datasource: 'log' }
          );
        }
      });

      it('aligns Unicode 14 case-insensitive userIdSearch (İSTANBUL/istanbul, 300K) and NO_BACKSLASH_ESCAPES negation complement with Mongo', async () => {
        const teamId = createEntityId();
        const appId = createEntityId();
        const start = new Date('2026-11-01T00:00:00.000Z');
        const end = new Date('2026-11-03T00:00:00.000Z');
        const tLog = new Date('2026-11-02T12:00:00.000Z');
        const istanbulUser = 'user_İSTANBUL_300K';
        const specialUser = 'user_a\\b%c_d!e';
        const bulkMatchedUserIds = Array.from(
          { length: 501 },
          (_, i) => `fold-user-${String(i).padStart(4, '0')}`
        );

        for (const [uid, rounds] of [
          [istanbulUser, 2],
          [specialUser, 1],
          [bulkMatchedUserIds[0]!, 1]
        ] as const) {
          for (let r = 0; r < rounds; r += 1) {
            await insertRawChatLog({
              teamId,
              appId,
              chatId: `fold-${uid}-${r}`,
              userId: uid,
              source: ChatSourceEnum.online,
              createTime: tLog,
              updateTime: tLog
            });
          }
        }

        const runAssertions = async (tx?: Parameters<typeof repo.aggregateUsers>[0]['tx']) => {
          expect(
            await repo.aggregateUsers({
              teamId,
              appId,
              dateStart: start,
              dateEnd: end,
              userIdSearch: 'İSTANBUL',
              ...(tx !== undefined ? { tx } : {})
            })
          ).toEqual({
            list: [{ userId: istanbulUser, source: ChatSourceEnum.online, count: 2 }],
            total: 1
          });

          expect(
            await repo.aggregateUsers({
              teamId,
              appId,
              dateStart: start,
              dateEnd: end,
              userIdSearch: 'istanbul',
              ...(tx !== undefined ? { tx } : {})
            })
          ).toEqual({ list: [], total: 0 });

          expect(
            await repo.aggregateUsers({
              teamId,
              appId,
              dateStart: start,
              dateEnd: end,
              userIdSearch: 'a\\b%c_d!e',
              ...(tx !== undefined ? { tx } : {})
            })
          ).toEqual({
            list: [{ userId: specialUser, source: ChatSourceEnum.online, count: 1 }],
            total: 1
          });

          expect(
            await repo.aggregateUsers({
              teamId,
              appId,
              dateStart: start,
              dateEnd: end,
              userIdSearch: 'İSTANBUL',
              matchedUserIds: [...bulkMatchedUserIds, istanbulUser],
              ...(tx !== undefined ? { tx } : {})
            })
          ).toEqual({
            list: [
              { userId: istanbulUser, source: ChatSourceEnum.online, count: 2 },
              { userId: bulkMatchedUserIds[0]!, source: ChatSourceEnum.online, count: 1 }
            ],
            total: 2
          });

          expect(
            await repo.aggregateUsers({
              teamId,
              appId,
              dateStart: start,
              dateEnd: end,
              userIdSearch: 'istanbul',
              matchedUserIds: bulkMatchedUserIds,
              ...(tx !== undefined ? { tx } : {})
            })
          ).toEqual({
            list: [{ userId: bulkMatchedUserIds[0]!, source: ChatSourceEnum.online, count: 1 }],
            total: 1
          });
        };

        await runAssertions();

        if (backend.dialect === 'oceanbase') {
          await runInTransaction(
            async (logTx) => {
              const txDb = getOceanBaseExecutor<AppChatLogsDatabase>({
                runtime: getDbRuntime('oceanbase'),
                datasource: 'log',
                tx: logTx
              });
              const prevModeRes = await sql<{ mode: string }>`
                SELECT @@SESSION.sql_mode AS \`mode\`
              `.execute(txDb);
              const prevMode = prevModeRes.rows[0]?.mode ?? '';
              await sql`
                SET SESSION sql_mode = CONCAT_WS(',', NULLIF(@@SESSION.sql_mode, ''), 'NO_BACKSLASH_ESCAPES')
              `.execute(txDb);
              try {
                await runAssertions(logTx);
              } finally {
                await sql`SET SESSION sql_mode = ${prevMode}`.execute(txDb);
              }
            },
            { dialect: 'oceanbase', datasource: 'log' }
          );
        }
      });

      it('preserves NO-PAD userId semantics for whitespace-only users, trailing-space collisions across chunks, total/chart stats, and OceanBase MEDIUMTEXT column', async () => {
        const teamId = createEntityId();
        const appId = createEntityId();
        const day1 = new Date('2026-11-10T10:00:00.000Z');
        const day2 = new Date('2026-11-11T10:00:00.000Z');

        // 1. 写入 'u1'、'u1 '、纯空格 ' '、制表符 '\t'（经仓储写入）及历史遗留空串 ''（直写底层库）；
        // 'u1 ' 的首聊判定不得被先写入的 'u1' 误命中。
        for (const entry of [
          { chatId: 'np-u1-a', userId: 'u1', now: day1 },
          { chatId: 'np-u1-sp-a', userId: 'u1 ', now: new Date(day1.getTime() + 1000) },
          { chatId: 'np-blank-a', userId: ' ', now: new Date(day1.getTime() + 2000) },
          { chatId: 'np-tab-a', userId: '\t', now: new Date(day1.getTime() + 3000) },
          // 次日仅 'u1 ' 与 ' ' 再次活跃，用于校验留存按 NO-PAD 精确匹配。
          { chatId: 'np-u1-sp-b', userId: 'u1 ', now: day2 },
          { chatId: 'np-blank-b', userId: ' ', now: new Date(day2.getTime() + 1000) }
        ]) {
          await repo.recordChatRound({
            data: {
              teamId,
              appId,
              chatId: entry.chatId,
              userId: entry.userId,
              source: ChatSourceEnum.api,
              now: entry.now
            }
          });
        }
        const emptyUserTs = new Date(day1.getTime() + 4000);
        if (backend.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<
            AppChatLogMongoDoc,
            Model<AppChatLogMongoDoc>
          >(appChatLogMongoCollection);
          await model.collection.insertOne({
            _id: new Types.ObjectId(),
            teamId: new Types.ObjectId(teamId),
            appId: new Types.ObjectId(appId),
            chatId: 'np-empty-a',
            userId: '',
            source: ChatSourceEnum.api,
            publishSource: { type: ChatSourceEnum.api },
            createTime: emptyUserTs,
            updateTime: emptyUserTs,
            chatItemCount: 1,
            errorCount: 0,
            totalPoints: 0,
            totalInputTokens: 0,
            totalOutputTokens: 0,
            goodFeedbackCount: 0,
            badFeedbackCount: 0,
            totalResponseTime: 0,
            isFirstChat: true
          });
        } else {
          await getObLogDb()
            .insertInto(AppChatLogTableName)
            .values({
              _id: createEntityId(),
              team_id: teamId,
              app_id: appId,
              chat_id: 'np-empty-a',
              user_id: '',
              active_chat_key: null,
              publish_source_type: ChatSourceEnum.api,
              publish_source_id: null,
              source: ChatSourceEnum.api,
              source_name: null,
              create_time: emptyUserTs,
              update_time: emptyUserTs,
              chat_item_count: 1,
              error_count: 0,
              total_points: 0,
              total_input_tokens: 0,
              total_output_tokens: 0,
              good_feedback_count: 0,
              bad_feedback_count: 0,
              total_response_time: 0,
              is_first_chat: 1
            })
            .execute();
        }

        const dateStart = new Date('2026-11-10T00:00:00.000Z');
        const dateEnd = new Date('2026-11-12T00:00:00.000Z');

        // 2. aggregateUsers 全量：4 个非空用户（'\t' < ' ' < 'u1' < 'u1 ' 按 count desc、UTF-8 字节序 asc），排除 ''。
        const allUsers = await repo.aggregateUsers({ teamId, appId, dateStart, dateEnd });
        expect(allUsers.total).toBe(4);
        expect(allUsers.list).toEqual([
          { userId: ' ', source: ChatSourceEnum.api, count: 2 },
          { userId: 'u1 ', source: ChatSourceEnum.api, count: 2 },
          { userId: '\t', source: ChatSourceEnum.api, count: 1 },
          { userId: 'u1', source: ChatSourceEnum.api, count: 1 }
        ]);

        // 双端超大 offset 溢出保护（覆盖 INT64 内安全上界与超 INT64 有限值 1e308）：
        // 仅返回准确分组总数与空页，避免 Mongo $skip 报 5107200 或 SeekDB INT64 OFFSET 报错。
        for (const overflowOffset of [Number.MAX_SAFE_INTEGER, 1e308]) {
          const overflowUsers = await repo.aggregateUsers({
            teamId,
            appId,
            dateStart,
            dateEnd,
            offset: overflowOffset,
            limit: 10
          });
          expect(overflowUsers.total, `offset=${overflowOffset}`).toBe(4);
          expect(overflowUsers.list, `offset=${overflowOffset}`).toEqual([]);
        }

        // 3. matchedUserIds 跨 500 分片边界拆分 'u1'（chunk 0）与 'u1 '（chunk 1），不得重复命中或重复计数。
        const matchedUserIds = [
          'u1',
          ' ',
          ...Array.from({ length: 500 }, (_, idx) => `pad-dummy-${idx}`),
          'u1 ',
          '\t'
        ];
        const chunkPage1 = await repo.aggregateUsers({
          teamId,
          appId,
          dateStart,
          dateEnd,
          matchedUserIds,
          offset: 0,
          limit: 2
        });
        const chunkPage2 = await repo.aggregateUsers({
          teamId,
          appId,
          dateStart,
          dateEnd,
          matchedUserIds,
          offset: 2,
          limit: 2
        });
        expect(chunkPage1.total).toBe(4);
        expect(chunkPage2.total).toBe(4);
        expect([...chunkPage1.list, ...chunkPage2.list]).toEqual(allUsers.list);

        // 4. getTotalStats 与 getChartAggregates 同样按 NO-PAD 统计 4 个非空用户及独立首聊/留存。
        const totals = await repo.getTotalStats({ teamId, appId });
        expect(totals.totalUsers).toBe(4);
        expect(totals.totalChats).toBe(7);

        const charts = await repo.getChartAggregates({
          teamId,
          appId,
          dateStart,
          dateEnd,
          offsetMilliseconds: 0,
          retentionOffsetMilliseconds: DAY_MS,
          userTimespan: AppLogTimespanEnum.day,
          sourceTimespan: AppLogTimespanEnum.day
        });
        const sortedUserCounts = [...charts.userCounts].sort((a, b) => a.timestamp - b.timestamp);
        expect(sortedUserCounts).toEqual([
          { timestamp: Date.parse('2026-11-10T00:00:00.000Z'), userCount: 4, newUserCount: 4 },
          { timestamp: Date.parse('2026-11-11T00:00:00.000Z'), userCount: 2, newUserCount: 0 }
        ]);
        const sortedSourceCounts = [...charts.sourceCounts].sort(
          (a, b) => a.timestamp - b.timestamp
        );
        expect(sortedSourceCounts).toEqual([
          {
            timestamp: Date.parse('2026-11-10T00:00:00.000Z'),
            source: ChatSourceEnum.api,
            count: 4
          },
          {
            timestamp: Date.parse('2026-11-11T00:00:00.000Z'),
            source: ChatSourceEnum.api,
            count: 2
          }
        ]);
        expect(charts.retentionCounts).toEqual([
          { timestamp: Date.parse('2026-11-10T00:00:00.000Z'), retainedCount: 2 }
        ]);

        // 5. OceanBase 核验 MEDIUMTEXT 列宽与核心索引 EXPLAIN 无回归。
        if (backend.dialect === 'oceanbase') {
          const obDb = getOceanBaseExecutor<AppChatLogsDatabase>({
            runtime: getDbRuntime('oceanbase'),
            datasource: 'log'
          });
          const colInfo = await sql<{ DATA_TYPE: string }>`
            SELECT \`DATA_TYPE\` FROM \`INFORMATION_SCHEMA\`.\`COLUMNS\`
            WHERE \`TABLE_SCHEMA\` = DATABASE()
              AND \`TABLE_NAME\` = ${AppChatLogTableName}
              AND \`COLUMN_NAME\` = 'user_id'
          `.execute(obDb);
          expect(colInfo.rows[0]?.DATA_TYPE?.toLowerCase()).toBe('mediumtext');

          // 写入足够多其他租户噪声行并 ANALYZE，校验 aggregateUsers / getTotalStats / recordChatRound 先前记录查询走索引。
          const noiseTeamId = createEntityId();
          const noiseAppId = createEntityId();
          const noiseRows = Array.from({ length: 120 }, (_, idx) => ({
            _id: createEntityId(),
            team_id: noiseTeamId,
            app_id: noiseAppId,
            chat_id: `noise-chat-${idx}`,
            user_id: `noise-user-${idx}`,
            active_chat_key: null,
            publish_source_type: ChatSourceEnum.api,
            publish_source_id: null,
            source: ChatSourceEnum.api,
            source_name: null,
            create_time: day1,
            update_time: day1,
            chat_item_count: 1,
            error_count: 0,
            total_points: 0,
            total_input_tokens: 0,
            total_output_tokens: 0,
            good_feedback_count: 0,
            bad_feedback_count: 0,
            total_response_time: 0,
            is_first_chat: 1
          }));
          await obDb.insertInto(AppChatLogTableName).values(noiseRows).execute();
          await sql`ANALYZE TABLE \`app_chat_logs\``.execute(obDb);

          const explainCapture = createOceanBaseExplainCapture<AppChatLogsDatabase>({
            executor: obDb,
            repoToken: AppChatLogRepoToken,
            datasource: 'log'
          });
          let aggRes: Awaited<ReturnType<typeof repo.aggregateUsers>> | undefined;
          const aggQueries = await explainCapture.captureNonTx(async () => {
            aggRes = await repo.aggregateUsers({
              teamId,
              appId,
              dateStart,
              dateEnd,
              matchedUserIds: ['u1', 'u1 ']
            });
          });
          expect(aggRes?.total).toBe(2);
          const aggPlans = await explainCapture.explainQueries(aggQueries);
          expect(aggPlans).toHaveLength(2);
          for (const entry of aggPlans) {
            expect(entry.plan).toContain('fg_acl_team_app_ut_usr');
            expect(entry.plan).not.toMatch(/TABLE FULL SCAN/i);
          }

          // 补齐 userIdSearch（REGEXP_LIKE）三组核心分支 EXPLAIN：纯搜索、单片 OR、跨片 NOT 互补。
          let aggSearchRes: Awaited<ReturnType<typeof repo.aggregateUsers>> | undefined;
          const aggSearchQueries = await explainCapture.captureNonTx(async () => {
            aggSearchRes = await repo.aggregateUsers({
              teamId,
              appId,
              dateStart,
              dateEnd,
              userIdSearch: 'U1'
            });
          });
          expect(aggSearchRes?.total).toBe(2);
          expect(aggSearchRes?.list.map((u) => u.userId)).toEqual(['u1 ', 'u1']);
          const aggSearchPlans = await explainCapture.explainQueries(aggSearchQueries);
          expect(aggSearchPlans).toHaveLength(2);
          for (const entry of aggSearchPlans) {
            expect(entry.sql).toMatch(/REGEXP_LIKE/i);
            expect(entry.plan).toContain('fg_acl_team_app_ut_usr');
            expect(entry.plan).not.toMatch(/TABLE FULL SCAN/i);
          }

          let aggSearchOrRes: Awaited<ReturnType<typeof repo.aggregateUsers>> | undefined;
          const aggSearchOrQueries = await explainCapture.captureNonTx(async () => {
            aggSearchOrRes = await repo.aggregateUsers({
              teamId,
              appId,
              dateStart,
              dateEnd,
              userIdSearch: 'U1',
              matchedUserIds: ['u1', ' ']
            });
          });
          expect(aggSearchOrRes?.total).toBe(3);
          expect(aggSearchOrRes?.list.map((u) => u.userId)).toEqual([' ', 'u1 ', 'u1']);
          const aggSearchOrPlans = await explainCapture.explainQueries(aggSearchOrQueries);
          expect(aggSearchOrPlans).toHaveLength(2);
          for (const entry of aggSearchOrPlans) {
            expect(entry.sql).toMatch(/REGEXP_LIKE/i);
            expect(entry.sql).toMatch(/\bOR\b/i);
            expect(entry.plan).toContain('fg_acl_team_app_ut_usr');
            expect(entry.plan).not.toMatch(/TABLE FULL SCAN/i);
          }

          let aggSearchCrossChunkRes: Awaited<ReturnType<typeof repo.aggregateUsers>> | undefined;
          const aggSearchCrossChunkQueries = await explainCapture.captureNonTx(async () => {
            aggSearchCrossChunkRes = await repo.aggregateUsers({
              teamId,
              appId,
              dateStart,
              dateEnd,
              userIdSearch: 'U1',
              matchedUserIds
            });
          });
          expect(aggSearchCrossChunkRes?.total).toBe(4);
          expect(aggSearchCrossChunkRes?.list.map((u) => u.userId)).toEqual([
            ' ',
            'u1 ',
            '\t',
            'u1'
          ]);
          const aggSearchCrossChunkPlans = await explainCapture.explainQueries(
            aggSearchCrossChunkQueries
          );
          expect(aggSearchCrossChunkPlans).toHaveLength(6);
          expect(
            aggSearchCrossChunkPlans.filter((entry) => /NOT\s*\(\s*REGEXP_LIKE/i.test(entry.sql))
          ).toHaveLength(4);
          for (const entry of aggSearchCrossChunkPlans) {
            expect(entry.sql).toMatch(/REGEXP_LIKE/i);
            expect(entry.plan).toContain('fg_acl_team_app_ut_usr');
            expect(entry.plan).not.toMatch(/TABLE FULL SCAN/i);
          }

          let totalRes: Awaited<ReturnType<typeof repo.getTotalStats>> | undefined;
          const totalQueries = await explainCapture.captureNonTx(async () => {
            totalRes = await repo.getTotalStats({ teamId, appId });
          });
          expect(totalRes?.totalUsers).toBe(4);
          expect(totalRes?.totalChats).toBe(7);
          const totalPlans = await explainCapture.explainQueries(totalQueries);
          expect(totalPlans).toHaveLength(2);
          for (const entry of totalPlans) {
            expect(entry.plan).toContain('fg_acl_team_app_ut_usr');
            expect(entry.plan).not.toMatch(/TABLE FULL SCAN/i);
          }

          // 同应用跨年 is_first_chat=1 噪声（2025 年，窗外）：验证 fg_acl_first_ct (team_id, app_id, is_first_chat, create_time)
          // 在带/不带 sources 两种留存查询下都能按 create_time 范围裁剪（零全表扫），并在 finally 清理以免影响后续统计断言。
          const crossYearNoiseIds = Array.from({ length: 200 }, () => createEntityId());
          const crossYearNoiseRows = crossYearNoiseIds.map((id, idx) => {
            const oldTime = new Date(Date.parse('2025-01-01T00:00:00.000Z') + idx * 86_400_000);
            return {
              _id: id,
              team_id: teamId,
              app_id: appId,
              chat_id: `cross-year-chat-${idx}`,
              user_id: `cross-year-user-${idx}`,
              active_chat_key: null,
              publish_source_type: ChatSourceEnum.api,
              publish_source_id: null,
              source: ChatSourceEnum.api,
              source_name: null,
              create_time: oldTime,
              update_time: oldTime,
              chat_item_count: 1,
              error_count: 0,
              total_points: 0,
              total_input_tokens: 0,
              total_output_tokens: 0,
              good_feedback_count: 0,
              bad_feedback_count: 0,
              total_response_time: 0,
              is_first_chat: 1
            };
          });
          try {
            await obDb.insertInto(AppChatLogTableName).values(crossYearNoiseRows).execute();
            await sql`ANALYZE TABLE \`app_chat_logs\``.execute(obDb);

            let chartRes: Awaited<ReturnType<typeof repo.getChartAggregates>> | undefined;
            const chartQueries = await explainCapture.captureNonTx(async () => {
              chartRes = await repo.getChartAggregates({
                teamId,
                appId,
                dateStart,
                dateEnd,
                sources: [ChatSourceEnum.api],
                offsetMilliseconds: 0,
                retentionOffsetMilliseconds: DAY_MS,
                userTimespan: AppLogTimespanEnum.day,
                sourceTimespan: AppLogTimespanEnum.day
              });
            });
            expect(chartRes?.dailyMetrics.length).toBeGreaterThan(0);
            expect(chartRes?.userCounts.length).toBeGreaterThan(0);
            expect(chartRes?.sourceCounts.length).toBeGreaterThan(0);
            expect(chartRes?.retentionCounts).toEqual([
              { timestamp: Date.parse('2026-11-10T00:00:00.000Z'), retainedCount: 2 }
            ]);
            const chartPlans = await explainCapture.explainQueries(chartQueries);
            expect(chartPlans).toHaveLength(4);
            const retentionPlan = chartPlans.find((item) =>
              item.sql.toLowerCase().includes('inner join')
            );
            expect(retentionPlan, 'missing retention INNER JOIN plan').toBeDefined();
            expect(retentionPlan!.plan).toContain('fg_acl_first_ct');
            expect(retentionPlan!.plan).toMatch(
              /range_key\(\[app_chat_logs\.team_id\],\s*\[app_chat_logs\.app_id\],\s*\[app_chat_logs\.is_first_chat\],\s*\[app_chat_logs\.create_time\]/i
            );
            expect(retentionPlan!.plan).toContain('fg_acl_team_app_ut_usr');
            for (const entry of chartPlans) {
              expect(entry.plan).toContain('fg_acl_team_app_ut_usr');
              expect(entry.plan).not.toMatch(/TABLE FULL SCAN/i);
            }

            const chartNoSourceQueries = await explainCapture.captureNonTx(() =>
              repo.getChartAggregates({
                teamId,
                appId,
                dateStart,
                dateEnd,
                offsetMilliseconds: 0,
                retentionOffsetMilliseconds: DAY_MS,
                userTimespan: AppLogTimespanEnum.day,
                sourceTimespan: AppLogTimespanEnum.day
              })
            );
            const chartNoSourcePlans = await explainCapture.explainQueries(chartNoSourceQueries);
            expect(chartNoSourcePlans).toHaveLength(4);
            const noSourceRetentionPlan = chartNoSourcePlans.find((item) =>
              item.sql.toLowerCase().includes('inner join')
            );
            expect(noSourceRetentionPlan).toBeDefined();
            expect(noSourceRetentionPlan!.plan).toContain('fg_acl_first_ct');
            expect(noSourceRetentionPlan!.plan).toMatch(
              /range_key\(\[app_chat_logs\.team_id\],\s*\[app_chat_logs\.app_id\],\s*\[app_chat_logs\.is_first_chat\],\s*\[app_chat_logs\.create_time\]/i
            );
            expect(noSourceRetentionPlan!.plan).not.toMatch(/TABLE FULL SCAN/i);
          } finally {
            await obDb
              .deleteFrom(AppChatLogTableName)
              .where('_id', 'in', crossYearNoiseIds)
              .execute();
            await sql`ANALYZE TABLE \`app_chat_logs\``.execute(obDb);
          }

          const priorQueries = await explainCapture.captureRolledBackTx((tx) =>
            repo.recordChatRound({
              data: {
                teamId,
                appId,
                chatId: 'explain-new-chat',
                userId: 'u1 ',
                source: ChatSourceEnum.api,
                now: day2,
                totalPointsDelta: 1
              },
              tx
            })
          );
          const priorPlans = await explainCapture.explainQueries(priorQueries);
          const explainSlotLock = priorPlans.find(
            (item) =>
              item.sql.includes('`active_chat_key` =') &&
              item.sql.toLowerCase().includes('for update')
          );
          expect(explainSlotLock).toBeDefined();
          expect(explainSlotLock!.plan).toContain('fg_acl_active_chat_uq');
          const explainPrior = priorPlans.find(
            (item) =>
              item.sql.includes('`create_time` <') && item.sql.toLowerCase().includes('limit')
          );
          expect(explainPrior).toBeDefined();
          expect(explainPrior!.plan).toContain('fg_acl_usr_ct');
          for (const entry of priorPlans) {
            expect(entry.plan).not.toMatch(/TABLE FULL SCAN/i);
          }

          // 窗口过期轮换：预写带活跃槽位的旧桶，在回滚事务内触发槽位锁读 + 置空释放槽位 UPDATE 的 EXPLAIN。
          const rotateChatId = 'explain-rotate-chat';
          const rotateOldTime = new Date(day1.getTime() - 2 * 3_600_000);
          await repo.recordChatRound({
            data: {
              teamId,
              appId,
              chatId: rotateChatId,
              userId: 'u1 ',
              source: ChatSourceEnum.api,
              now: rotateOldTime,
              totalPointsDelta: 1
            }
          });
          const rotateQueries = await explainCapture.captureRolledBackTx((tx) =>
            repo.recordChatRound({
              data: {
                teamId,
                appId,
                chatId: rotateChatId,
                userId: 'u1 ',
                source: ChatSourceEnum.api,
                now: day2,
                totalPointsDelta: 1
              },
              tx
            })
          );
          const rotatePlans = await explainCapture.explainQueries(rotateQueries);
          const rotateLockPlan = rotatePlans.find(
            (item) =>
              item.sql.includes('`active_chat_key` =') &&
              item.sql.toLowerCase().includes('for update')
          );
          const rotateReleasePlan = rotatePlans.find(
            (item) =>
              item.sql.trimStart().toLowerCase().startsWith('update') &&
              item.sql.includes('`active_chat_key` =')
          );
          expect(rotateLockPlan, 'missing active slot lock SELECT plan').toBeDefined();
          expect(rotateReleasePlan, 'missing active slot release UPDATE plan').toBeDefined();
          expect(rotateLockPlan!.plan).toContain('fg_acl_active_chat_uq');
          expect(rotateReleasePlan!.plan).toContain('TABLE GET');
          expect(rotateReleasePlan!.plan).toContain('range_key([app_chat_logs._id])');
          for (const entry of rotatePlans) {
            expect(entry.plan).not.toMatch(/TABLE FULL SCAN/i);
          }

          let deletedAppCount = 0;
          const deleteQueries = await explainCapture.captureRolledBackTx(async (tx) => {
            deletedAppCount = await repo.deleteByApp({ teamId, appId, tx });
          });
          expect(deletedAppCount).toBeGreaterThan(0);
          const deletePlans = await explainCapture.explainQueries(deleteQueries);
          expect(deletePlans).toHaveLength(1);
          expect(deletePlans[0]!.plan).toContain('fg_acl_team_app_ut_usr');
          expect(deletePlans[0]!.plan).not.toMatch(/TABLE FULL SCAN/i);
        }
      }, 90_000);

      it('keeps trailing-space chatId buckets isolated across rounds, legacy fallback, metrics, feedback, and dashboard trend counts', async () => {
        const teamId = createEntityId();
        const appId = createEntityId();
        const t0 = new Date('2026-11-15T10:00:00.000Z');
        const t1 = new Date('2026-11-15T10:00:30.000Z');
        const t2 = new Date('2026-11-15T10:01:00.000Z');

        // 1. 同一团队、应用 1 分钟内先后写入 'c1' 与 'c1 '，并分别追加轮次与指标增量。
        await repo.recordChatRound({
          data: {
            teamId,
            appId,
            chatId: 'c1',
            userId: 'u-c1',
            source: ChatSourceEnum.api,
            now: t0,
            totalPointsDelta: 1
          }
        });
        await repo.recordChatRound({
          data: {
            teamId,
            appId,
            chatId: 'c1 ',
            userId: 'u-c1-sp',
            source: ChatSourceEnum.api,
            now: t1,
            totalPointsDelta: 2
          }
        });
        await repo.recordChatRound({
          data: {
            teamId,
            appId,
            chatId: 'c1',
            userId: 'u-c1',
            source: ChatSourceEnum.api,
            now: t2,
            totalPointsDelta: 3
          }
        });
        await repo.recordChatRound({
          data: {
            teamId,
            appId,
            chatId: 'c1 ',
            userId: 'u-c1-sp',
            source: ChatSourceEnum.api,
            now: t2,
            totalPointsDelta: 4
          }
        });

        expect(
          await repo.incrementActiveBucketMetrics({
            data: { teamId, appId, chatId: 'c1', now: t2, totalPointsDelta: 10 }
          })
        ).toBe(true);
        expect(
          await repo.incrementActiveBucketMetrics({
            data: { teamId, appId, chatId: 'c1 ', now: t2, totalPointsDelta: 20 }
          })
        ).toBe(true);

        // 2. 分别写入 1 赞到 'c1'、3 踩到 'c1 '，断言各归其主无串写。
        expect(
          await repo.incrementLatestFeedback({
            data: { teamId, appId, chatId: 'c1', goodFeedbackDelta: 1, badFeedbackDelta: 0 }
          })
        ).toBe(true);
        expect(
          await repo.incrementLatestFeedback({
            data: { teamId, appId, chatId: 'c1 ', goodFeedbackDelta: 0, badFeedbackDelta: 3 }
          })
        ).toBe(true);

        const loadChatRows = async () => {
          if (backend.dialect === 'mongo') {
            const model = getDbRuntime().bindMongoModel<
              AppChatLogMongoDoc,
              Model<AppChatLogMongoDoc>
            >(appChatLogMongoCollection);
            const docs = await model
              .find({ teamId: new Types.ObjectId(teamId), appId: new Types.ObjectId(appId) })
              .lean();
            return docs
              .map((doc) => ({
                chatId: doc.chatId,
                chatItemCount: doc.chatItemCount ?? 0,
                totalPoints: doc.totalPoints ?? 0,
                goodFeedbackCount: doc.goodFeedbackCount ?? 0,
                badFeedbackCount: doc.badFeedbackCount ?? 0
              }))
              .sort((a, b) => Buffer.compare(Buffer.from(a.chatId), Buffer.from(b.chatId)));
          }
          const rows = await getObLogDb()
            .selectFrom(AppChatLogTableName)
            .select([
              'chat_id',
              'chat_item_count',
              'total_points',
              'good_feedback_count',
              'bad_feedback_count'
            ])
            .where('team_id', '=', teamId)
            .where('app_id', '=', appId)
            .execute();
          return rows
            .map((row) => ({
              chatId: row.chat_id,
              chatItemCount: row.chat_item_count ?? 0,
              totalPoints: row.total_points ?? 0,
              goodFeedbackCount: row.good_feedback_count ?? 0,
              badFeedbackCount: row.bad_feedback_count ?? 0
            }))
            .sort((a, b) => Buffer.compare(Buffer.from(a.chatId), Buffer.from(b.chatId)));
        };

        expect(await loadChatRows()).toEqual([
          {
            chatId: 'c1',
            chatItemCount: 3,
            totalPoints: 14,
            goodFeedbackCount: 1,
            badFeedbackCount: 0
          },
          {
            chatId: 'c1 ',
            chatItemCount: 3,
            totalPoints: 26,
            goodFeedbackCount: 0,
            badFeedbackCount: 3
          }
        ]);

        // 3. 全局趋势统计按二进制 chatId 去重，返回 chatCount === 2。
        const trend = await repo.getDashboardChatFormStats({
          startTime: new Date('2026-11-15T00:00:00.000Z'),
          timezone: 'UTC',
          granularity: 'day'
        });
        expect(trend).toEqual([
          {
            date: new Date('2026-11-15T00:00:00.000Z'),
            totalChatItemCount: 6,
            chatCount: 2
          }
        ]);

        // 4. OceanBase 验证无槽位历史行回查按 NO-PAD 精确匹配，且核心 chat_id SQL 命中 fg_acl_chat_ut。
        if (backend.dialect === 'oceanbase') {
          const obDb = getObLogDb();
          const legacyAppId = createEntityId();
          const legacyIdA = createEntityId();
          const legacyIdB = createEntityId();
          await insertRawChatLog({
            _id: legacyIdA,
            teamId,
            appId: legacyAppId,
            chatId: 'legacy-c',
            userId: 'legacy-u1',
            source: ChatSourceEnum.api,
            createTime: t1,
            updateTime: t1,
            chatItemCount: 1,
            totalPoints: 5
          });
          await insertRawChatLog({
            _id: legacyIdB,
            teamId,
            appId: legacyAppId,
            chatId: 'legacy-c ',
            userId: 'legacy-u2',
            source: ChatSourceEnum.api,
            createTime: t0,
            updateTime: t0,
            chatItemCount: 1,
            totalPoints: 7
          });
          await repo.recordChatRound({
            data: {
              teamId,
              appId: legacyAppId,
              chatId: 'legacy-c ',
              userId: 'legacy-u2',
              source: ChatSourceEnum.api,
              now: t2,
              totalPointsDelta: 3
            }
          });
          const legacyRows = await obDb
            .selectFrom(AppChatLogTableName)
            .select(['_id', 'chat_id', 'chat_item_count', 'total_points'])
            .where('team_id', '=', teamId)
            .where('app_id', '=', legacyAppId)
            .execute();
          expect(
            legacyRows.sort((a, b) =>
              Buffer.compare(Buffer.from(a.chat_id), Buffer.from(b.chat_id))
            )
          ).toEqual([
            { _id: legacyIdA, chat_id: 'legacy-c', chat_item_count: 1, total_points: 5 },
            { _id: legacyIdB, chat_id: 'legacy-c ', chat_item_count: 2, total_points: 10 }
          ]);

          const noiseTeamId = createEntityId();
          const noiseAppId = createEntityId();
          await obDb
            .insertInto(AppChatLogTableName)
            .values([
              // 同 (teamId, appId) 与 (teamId, legacyAppId) 活跃窗口内各补 40 条其他会话噪声行，确保优化器优先选用 fg_acl_chat_ut 而非仅按 update_time 反向扫描。
              ...[appId, legacyAppId].flatMap((targetAppId) =>
                Array.from({ length: 40 }, (_, idx) => ({
                  _id: createEntityId(),
                  team_id: teamId,
                  app_id: targetAppId,
                  chat_id: `same-app-noise-${idx}`,
                  user_id: `same-app-user-${idx}`,
                  active_chat_key: null,
                  publish_source_type: ChatSourceEnum.api,
                  publish_source_id: null,
                  source: ChatSourceEnum.api,
                  source_name: null,
                  create_time: t0,
                  update_time: t1,
                  chat_item_count: 1,
                  error_count: 0,
                  total_points: 0,
                  total_input_tokens: 0,
                  total_output_tokens: 0,
                  good_feedback_count: 0,
                  bad_feedback_count: 0,
                  total_response_time: 0,
                  is_first_chat: 1
                }))
              ),
              ...Array.from({ length: 120 }, (_, idx) => ({
                _id: createEntityId(),
                team_id: noiseTeamId,
                app_id: noiseAppId,
                chat_id: `chat-noise-${idx}`,
                user_id: `user-noise-${idx}`,
                active_chat_key: null,
                publish_source_type: ChatSourceEnum.api,
                publish_source_id: null,
                source: ChatSourceEnum.api,
                source_name: null,
                create_time: t0,
                update_time: t0,
                chat_item_count: 1,
                error_count: 0,
                total_points: 0,
                total_input_tokens: 0,
                total_output_tokens: 0,
                good_feedback_count: 0,
                bad_feedback_count: 0,
                total_response_time: 0,
                is_first_chat: 1
              }))
            ])
            .execute();
          await sql`ANALYZE TABLE \`app_chat_logs\``.execute(obDb);

          const explainCapture = createOceanBaseExplainCapture<AppChatLogsDatabase>({
            executor: obDb,
            repoToken: AppChatLogRepoToken,
            datasource: 'log'
          });
          // 使用真实无槽位历史会话 'legacy-c ' 触发 fallback SELECT 与 UPDATE，避免手写 SQL 漂移。
          const fallbackQueries = await explainCapture.captureRolledBackTx((tx) =>
            repo.recordChatRound({
              data: {
                teamId,
                appId: legacyAppId,
                chatId: 'legacy-c ',
                userId: 'legacy-u2',
                source: ChatSourceEnum.api,
                now: t2,
                totalPointsDelta: 1
              },
              tx
            })
          );
          const fallbackPlans = await explainCapture.explainQueries(fallbackQueries);
          const explainFallback = fallbackPlans.find(
            (item) =>
              item.sql.includes('`active_chat_key` is null') &&
              item.sql.toLowerCase().includes('for update')
          );
          expect(explainFallback).toBeDefined();
          expect(explainFallback!.plan).toContain('fg_acl_chat_ut');
          expect(explainFallback!.plan).not.toContain('TABLE FULL SCAN');

          const feedbackQueries = await explainCapture.captureRolledBackTx((tx) =>
            repo.incrementLatestFeedback({
              data: {
                teamId,
                appId,
                chatId: 'c1 ',
                goodFeedbackDelta: 1,
                badFeedbackDelta: 0
              },
              tx
            })
          );
          const feedbackPlans = await explainCapture.explainQueries(feedbackQueries);
          const explainFeedback = feedbackPlans.find((item) =>
            item.sql.trimStart().toLowerCase().startsWith('update')
          );
          expect(explainFeedback).toBeDefined();
          expect(explainFeedback!.plan).toContain('fg_acl_chat_ut');
          expect(explainFeedback!.plan).not.toContain('TABLE FULL SCAN');

          const metricsQueries = await explainCapture.captureRolledBackTx((tx) =>
            repo.incrementActiveBucketMetrics({
              data: {
                teamId,
                appId,
                chatId: 'c1 ',
                now: t2,
                totalPointsDelta: 1
              },
              tx
            })
          );
          const metricsPlans = await explainCapture.explainQueries(metricsQueries);
          const explainMetrics = metricsPlans.find((item) =>
            item.sql.trimStart().toLowerCase().startsWith('update')
          );
          expect(explainMetrics).toBeDefined();
          expect(explainMetrics!.plan).toContain('fg_acl_chat_ut');
          expect(explainMetrics!.plan).not.toContain('TABLE FULL SCAN');

          // 跨团队看板窄时间窗与窗外噪声对照：1,200 条分布于 2026-12-01 全天，起点收窄至 19:30 UTC 时须命中 fg_acl_create_time（零全表扫、零 FORCE INDEX）。
          const dashDayStartMs = Date.parse('2026-12-01T00:00:00.000Z');
          const dashNarrowStart = new Date('2026-12-01T19:30:00.000Z');
          const dashRows = Array.from({ length: 1200 }, (_, idx) => {
            const ts = new Date(dashDayStartMs + idx * 72_000);
            return {
              _id: createEntityId(),
              team_id: noiseTeamId,
              app_id: noiseAppId,
              chat_id: `dash-chat-${idx}`,
              user_id: `dash-user-${idx}`,
              active_chat_key: null,
              publish_source_type: ChatSourceEnum.api,
              publish_source_id: null,
              source: ChatSourceEnum.api,
              source_name: null,
              create_time: ts,
              update_time: ts,
              chat_item_count: 1,
              error_count: 0,
              total_points: 0,
              total_input_tokens: 0,
              total_output_tokens: 0,
              good_feedback_count: 0,
              bad_feedback_count: 0,
              total_response_time: 0,
              is_first_chat: 1
            };
          });
          for (let i = 0; i < dashRows.length; i += 300) {
            await obDb
              .insertInto(AppChatLogTableName)
              .values(dashRows.slice(i, i + 300))
              .execute();
          }
          await sql`ANALYZE TABLE \`app_chat_logs\``.execute(obDb);
          const dashQueries = await explainCapture.captureNonTx(() =>
            repo.getDashboardChatFormStats({
              startTime: dashNarrowStart,
              timezone: 'UTC',
              granularity: 'day'
            })
          );
          const dashPlans = await explainCapture.explainQueries(dashQueries);
          const dashPlan = dashPlans.find((item) =>
            item.sql.toLowerCase().includes('group by `bucket_date`')
          );
          expect(dashPlan).toBeDefined();
          expect(dashPlan!.plan).toContain('fg_acl_create_time');
          expect(dashPlan!.plan).not.toContain('TABLE FULL SCAN');

          // IANA 时区分支同样走服务端时钟与 fg_acl_create_time 范围裁剪（覆盖 DISTINCT YEAR 与 GROUP BY bucket_date）。
          const ianaDashQueries = await explainCapture.captureNonTx(() =>
            repo.getDashboardChatFormStats({
              startTime: dashNarrowStart,
              timezone: 'America/New_York',
              granularity: 'day'
            })
          );
          expect(ianaDashQueries.some((q) => /UTC_TIMESTAMP\(3\)/i.test(q.sql))).toBe(true);
          const ianaDashPlans = await explainCapture.explainQueries(ianaDashQueries);
          const ianaYearPlan = ianaDashPlans.find((item) =>
            item.sql.toLowerCase().includes('distinct year(`create_time`)')
          );
          expect(ianaYearPlan).toBeDefined();
          expect(ianaYearPlan!.plan).toContain('fg_acl_create_time');
          expect(ianaYearPlan!.plan).not.toMatch(/TABLE FULL SCAN/i);
          const ianaBucketPlan = ianaDashPlans.find((item) =>
            item.sql.toLowerCase().includes('group by `bucket_date`')
          );
          expect(ianaBucketPlan).toBeDefined();
          expect(ianaBucketPlan!.plan).toContain('fg_acl_create_time');
          expect(ianaBucketPlan!.plan).not.toMatch(/TABLE FULL SCAN/i);

          // NO_BACKSLASH_ESCAPES 会话内直接新写含反斜杠与双引号的 chat_id / user_id / source_name，
          // 并验证同会话与恢复模式后的首聊判定、指标与反馈更新均精确命中原值、零双反斜杠 5C5C。
          const slashAppId = createEntityId();
          const legacySlashId = createEntityId();
          await obDb
            .insertInto(AppChatLogTableName)
            .values([
              {
                _id: legacySlashId,
                team_id: teamId,
                app_id: slashAppId,
                chat_id: 'chat\\legacy',
                user_id: 'user\\legacy',
                active_chat_key: null,
                publish_source_type: ChatSourceEnum.api,
                publish_source_id: null,
                source: ChatSourceEnum.api,
                source_name: null,
                create_time: t0,
                update_time: t0,
                chat_item_count: 1,
                error_count: 0,
                total_points: 2,
                total_input_tokens: 0,
                total_output_tokens: 0,
                good_feedback_count: 0,
                bad_feedback_count: 0,
                total_response_time: 0,
                is_first_chat: 1
              },
              {
                _id: createEntityId(),
                team_id: teamId,
                app_id: slashAppId,
                chat_id: 'chat\\\\legacy',
                user_id: 'user\\\\legacy',
                active_chat_key: null,
                publish_source_type: ChatSourceEnum.api,
                publish_source_id: null,
                source: ChatSourceEnum.api,
                source_name: null,
                create_time: t0,
                update_time: t0,
                chat_item_count: 1,
                error_count: 0,
                total_points: 100,
                total_input_tokens: 0,
                total_output_tokens: 0,
                good_feedback_count: 0,
                bad_feedback_count: 0,
                total_response_time: 0,
                is_first_chat: 1
              }
            ])
            .execute();

          await runInTransaction(
            async (tx) => {
              const txDb = getOceanBaseExecutor<AppChatLogsDatabase>({
                runtime: getDbRuntime('oceanbase'),
                datasource: 'log',
                tx
              });
              const prevModeRes = await sql<{ mode: string }>`
                SELECT @@SESSION.sql_mode AS \`mode\`
              `.execute(txDb);
              const prevMode = prevModeRes.rows[0]?.mode ?? '';
              await sql`
                SET SESSION sql_mode = CONCAT_WS(',', NULLIF(@@SESSION.sql_mode, ''), 'NO_BACKSLASH_ESCAPES')
              `.execute(txDb);
              try {
                await repo.recordChatRound({
                  data: {
                    teamId,
                    appId: slashAppId,
                    chatId: 'chat\\a',
                    userId: 'user\\b',
                    source: ChatSourceEnum.api,
                    sourceName: 'src "q" \\ s',
                    now: t0,
                    totalPointsDelta: 1
                  },
                  tx
                });
                await repo.recordChatRound({
                  data: {
                    teamId,
                    appId: slashAppId,
                    chatId: 'chat-other',
                    userId: 'user\\b',
                    source: ChatSourceEnum.api,
                    now: t1,
                    totalPointsDelta: 1
                  },
                  tx
                });
                await repo.recordChatRound({
                  data: {
                    teamId,
                    appId: slashAppId,
                    chatId: 'chat\\legacy',
                    userId: 'user\\legacy',
                    source: ChatSourceEnum.api,
                    now: t1,
                    totalPointsDelta: 7
                  },
                  tx
                });

                expect(
                  await repo.incrementActiveBucketMetrics({
                    data: {
                      teamId,
                      appId: slashAppId,
                      chatId: 'chat\\a',
                      now: t2,
                      totalPointsDelta: 4
                    },
                    tx
                  })
                ).toBe(true);
                expect(
                  await repo.incrementActiveBucketMetrics({
                    data: {
                      teamId,
                      appId: slashAppId,
                      chatId: 'chat\\\\a',
                      now: t2,
                      totalPointsDelta: 4
                    },
                    tx
                  })
                ).toBe(false);
                expect(
                  await repo.incrementLatestFeedback({
                    data: {
                      teamId,
                      appId: slashAppId,
                      chatId: 'chat\\a',
                      goodFeedbackDelta: 1,
                      badFeedbackDelta: 0
                    },
                    tx
                  })
                ).toBe(true);
                expect(
                  await repo.incrementLatestFeedback({
                    data: {
                      teamId,
                      appId: slashAppId,
                      chatId: 'chat\\\\a',
                      goodFeedbackDelta: 1,
                      badFeedbackDelta: 0
                    },
                    tx
                  })
                ).toBe(false);

                const slashRows = await txDb
                  .selectFrom(AppChatLogTableName)
                  .select([
                    '_id',
                    'chat_id',
                    'source_name',
                    'is_first_chat',
                    'chat_item_count',
                    'total_points',
                    'good_feedback_count'
                  ])
                  .where('team_id', '=', teamId)
                  .where('app_id', '=', slashAppId)
                  .execute();
                const byChat = new Map(slashRows.map((row) => [row.chat_id, row]));
                expect(byChat.get('chat\\a')).toMatchObject({
                  source_name: 'src "q" \\ s',
                  is_first_chat: 1,
                  chat_item_count: 2,
                  total_points: 5,
                  good_feedback_count: 1
                });
                const rawHex = await sql<{ chatHex: string }>`
                  SELECT HEX(\`chat_id\`) AS \`chatHex\`
                  FROM \`app_chat_logs\`
                  WHERE \`_id\` = ${byChat.get('chat\\a')!._id}
                `.execute(txDb);
                expect(rawHex.rows[0]?.chatHex).toBe(
                  Buffer.from('chat\\a', 'utf8').toString('hex').toUpperCase()
                );
                expect(byChat.get('chat-other')).toMatchObject({
                  is_first_chat: 0
                });
                expect(byChat.get('chat\\legacy')).toMatchObject({
                  _id: legacySlashId,
                  chat_item_count: 2,
                  total_points: 9
                });
                expect(byChat.get('chat\\\\legacy')).toMatchObject({
                  chat_item_count: 1,
                  total_points: 100
                });
              } finally {
                await sql`SET SESSION sql_mode = ${prevMode}`.execute(txDb);
              }
            },
            { dialect: 'oceanbase', datasource: 'log' }
          );
          expect(
            await repo.incrementLatestFeedback({
              data: {
                teamId,
                appId: slashAppId,
                chatId: 'chat\\a',
                goodFeedbackDelta: 0,
                badFeedbackDelta: 1
              }
            })
          ).toBe(true);
        }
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

        await insertRawChatLog({
          teamId,
          appId: appA,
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
        });
        await insertRawChatLog({
          teamId,
          appId: appA,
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
        });
        await insertRawChatLog({
          teamId,
          appId: appB,
          chatId: 'shared-chat',
          userId: 'u2',
          source: ChatSourceEnum.api,
          createTime: day2Time,
          updateTime: day2Time,
          chatItemCount: null,
          totalPoints: 2,
          isFirstChat: true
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

      it('computes getChartAggregates identically across +8h, -5h, 0, and sub-second offsets for day/week/month/quarter', async () => {
        const teamId = createEntityId();
        const appId = createEntityId();
        // 2026-11-01T23:59:59.500Z（周日）位于 +1500ms 下落入 2026-11-02（周一），位于 -1500ms 下仍落 2026-11-01；
        // 2026-11-02T04:30:00.000Z 位于 -5h 下落入 2026-11-01，位于 +8h 下落入 2026-11-02；
        // 2026-09-30T23:00:00.000Z 位于 +8h 下跨入 2026-10-01（Q4 / 10月），位于 -5h 下仍属 2026-09-30（Q3 / 9月）。
        const tBoundarySubSec = new Date('2026-11-01T23:59:59.500Z');
        const tMorningUtc = new Date('2026-11-02T04:30:00.000Z');
        const tQuarterEdge = new Date('2026-09-30T23:00:00.000Z');

        await insertRawChatLog({
          teamId,
          appId,
          chatId: 'offset-c1',
          userId: 'u-q',
          source: ChatSourceEnum.online,
          createTime: tQuarterEdge,
          updateTime: tQuarterEdge,
          chatItemCount: 1,
          isFirstChat: true
        });
        await insertRawChatLog({
          teamId,
          appId,
          chatId: 'offset-c2',
          userId: 'u-sub',
          source: ChatSourceEnum.share,
          createTime: tBoundarySubSec,
          updateTime: tBoundarySubSec,
          chatItemCount: 2,
          isFirstChat: true
        });
        await insertRawChatLog({
          teamId,
          appId,
          chatId: 'offset-c3',
          userId: 'u-morn',
          source: ChatSourceEnum.api,
          createTime: tMorningUtc,
          updateTime: tMorningUtc,
          chatItemCount: 3,
          isFirstChat: true
        });

        const rangeStart = new Date('2026-09-01T00:00:00.000Z');
        const rangeEnd = new Date('2026-12-01T00:00:00.000Z');

        // 1. +8h 覆盖 day/week/month/quarter
        const plus8WeekMonth = await repo.getChartAggregates({
          teamId,
          appId,
          dateStart: rangeStart,
          dateEnd: rangeEnd,
          offsetMilliseconds: 8 * HOUR_MS,
          retentionOffsetMilliseconds: DAY_MS,
          userTimespan: AppLogTimespanEnum.week,
          sourceTimespan: AppLogTimespanEnum.month
        });
        expect([...plus8WeekMonth.dailyMetrics].sort((a, b) => a.timestamp - b.timestamp)).toEqual([
          {
            timestamp: new Date('2026-10-01T00:00:00.000+08:00').getTime(),
            chatCount: 1,
            chatItemCount: 1,
            errorCount: 0,
            totalPoints: 0,
            totalInputTokens: 0,
            totalOutputTokens: 0,
            goodFeedbackCount: 0,
            badFeedbackCount: 0,
            totalResponseTime: 0
          },
          {
            timestamp: new Date('2026-11-02T00:00:00.000+08:00').getTime(),
            chatCount: 2,
            chatItemCount: 5,
            errorCount: 0,
            totalPoints: 0,
            totalInputTokens: 0,
            totalOutputTokens: 0,
            goodFeedbackCount: 0,
            badFeedbackCount: 0,
            totalResponseTime: 0
          }
        ]);
        expect([...plus8WeekMonth.userCounts].sort((a, b) => a.timestamp - b.timestamp)).toEqual([
          {
            timestamp: new Date('2026-09-28T00:00:00.000+08:00').getTime(),
            userCount: 1,
            newUserCount: 1
          },
          {
            timestamp: new Date('2026-11-02T00:00:00.000+08:00').getTime(),
            userCount: 2,
            newUserCount: 2
          }
        ]);
        expect(
          [...plus8WeekMonth.sourceCounts].sort(
            (a, b) => a.timestamp - b.timestamp || a.source.localeCompare(b.source)
          )
        ).toEqual([
          {
            timestamp: new Date('2026-10-01T00:00:00.000+08:00').getTime(),
            source: ChatSourceEnum.online,
            count: 1
          },
          {
            timestamp: new Date('2026-11-01T00:00:00.000+08:00').getTime(),
            source: ChatSourceEnum.api,
            count: 1
          },
          {
            timestamp: new Date('2026-11-01T00:00:00.000+08:00').getTime(),
            source: ChatSourceEnum.share,
            count: 1
          }
        ]);

        const plus8Quarter = await repo.getChartAggregates({
          teamId,
          appId,
          dateStart: rangeStart,
          dateEnd: rangeEnd,
          offsetMilliseconds: 8 * HOUR_MS,
          retentionOffsetMilliseconds: DAY_MS,
          userTimespan: AppLogTimespanEnum.quarter,
          sourceTimespan: AppLogTimespanEnum.day
        });
        expect(plus8Quarter.userCounts).toEqual([
          {
            timestamp: new Date('2026-10-01T00:00:00.000+08:00').getTime(),
            userCount: 3,
            newUserCount: 3
          }
        ]);

        // 2. -5h 覆盖负偏移 day/week/month/quarter
        const minus5 = await repo.getChartAggregates({
          teamId,
          appId,
          dateStart: rangeStart,
          dateEnd: rangeEnd,
          offsetMilliseconds: -5 * HOUR_MS,
          retentionOffsetMilliseconds: DAY_MS,
          userTimespan: AppLogTimespanEnum.week,
          sourceTimespan: AppLogTimespanEnum.quarter
        });
        expect([...minus5.dailyMetrics].sort((a, b) => a.timestamp - b.timestamp)).toEqual([
          {
            timestamp: new Date('2026-09-30T05:00:00.000Z').getTime(),
            chatCount: 1,
            chatItemCount: 1,
            errorCount: 0,
            totalPoints: 0,
            totalInputTokens: 0,
            totalOutputTokens: 0,
            goodFeedbackCount: 0,
            badFeedbackCount: 0,
            totalResponseTime: 0
          },
          {
            timestamp: new Date('2026-11-01T05:00:00.000Z').getTime(),
            chatCount: 2,
            chatItemCount: 5,
            errorCount: 0,
            totalPoints: 0,
            totalInputTokens: 0,
            totalOutputTokens: 0,
            goodFeedbackCount: 0,
            badFeedbackCount: 0,
            totalResponseTime: 0
          }
        ]);
        expect([...minus5.userCounts].sort((a, b) => a.timestamp - b.timestamp)).toEqual([
          {
            timestamp: new Date('2026-09-28T05:00:00.000Z').getTime(),
            userCount: 1,
            newUserCount: 1
          },
          {
            timestamp: new Date('2026-10-26T05:00:00.000Z').getTime(),
            userCount: 2,
            newUserCount: 2
          }
        ]);
        expect(
          [...minus5.sourceCounts].sort(
            (a, b) => a.timestamp - b.timestamp || a.source.localeCompare(b.source)
          )
        ).toEqual([
          {
            timestamp: new Date('2026-07-01T05:00:00.000Z').getTime(),
            source: ChatSourceEnum.online,
            count: 1
          },
          {
            timestamp: new Date('2026-10-01T05:00:00.000Z').getTime(),
            source: ChatSourceEnum.api,
            count: 1
          },
          {
            timestamp: new Date('2026-10-01T05:00:00.000Z').getTime(),
            source: ChatSourceEnum.share,
            count: 1
          }
        ]);

        // 3. 零偏移与正负亚秒偏移（+1500ms / -1500ms / -500ms）与 MongoDB 完全对齐
        const zeroOffset = await repo.getChartAggregates({
          teamId,
          appId,
          dateStart: new Date('2026-11-01T00:00:00.000Z'),
          dateEnd: new Date('2026-11-03T00:00:00.000Z'),
          offsetMilliseconds: 0,
          retentionOffsetMilliseconds: DAY_MS,
          userTimespan: AppLogTimespanEnum.day,
          sourceTimespan: AppLogTimespanEnum.day
        });
        expect([...zeroOffset.dailyMetrics].sort((a, b) => a.timestamp - b.timestamp)).toEqual([
          expect.objectContaining({
            timestamp: new Date('2026-11-01T00:00:00.000Z').getTime(),
            chatCount: 1,
            chatItemCount: 2
          }),
          expect.objectContaining({
            timestamp: new Date('2026-11-02T00:00:00.000Z').getTime(),
            chatCount: 1,
            chatItemCount: 3
          })
        ]);

        const subPlus = await repo.getChartAggregates({
          teamId,
          appId,
          dateStart: new Date('2026-11-01T00:00:00.000Z'),
          dateEnd: new Date('2026-11-03T00:00:00.000Z'),
          offsetMilliseconds: 1500,
          retentionOffsetMilliseconds: DAY_MS,
          userTimespan: AppLogTimespanEnum.week,
          sourceTimespan: AppLogTimespanEnum.month
        });
        expect(subPlus.dailyMetrics).toEqual([
          expect.objectContaining({
            timestamp: new Date('2026-11-02T00:00:00.000Z').getTime() - 1500,
            chatCount: 2,
            chatItemCount: 5
          })
        ]);
        expect(subPlus.userCounts).toEqual([
          {
            timestamp: new Date('2026-11-02T00:00:00.000Z').getTime() - 1500,
            userCount: 2,
            newUserCount: 2
          }
        ]);
        expect([...subPlus.sourceCounts].sort((a, b) => a.source.localeCompare(b.source))).toEqual([
          {
            timestamp: new Date('2026-11-01T00:00:00.000Z').getTime() - 1500,
            source: ChatSourceEnum.api,
            count: 1
          },
          {
            timestamp: new Date('2026-11-01T00:00:00.000Z').getTime() - 1500,
            source: ChatSourceEnum.share,
            count: 1
          }
        ]);

        const subMinus = await repo.getChartAggregates({
          teamId,
          appId,
          dateStart: new Date('2026-11-01T00:00:00.000Z'),
          dateEnd: new Date('2026-11-03T00:00:00.000Z'),
          offsetMilliseconds: -1500,
          retentionOffsetMilliseconds: DAY_MS,
          userTimespan: AppLogTimespanEnum.week,
          sourceTimespan: AppLogTimespanEnum.quarter
        });
        expect([...subMinus.dailyMetrics].sort((a, b) => a.timestamp - b.timestamp)).toEqual([
          expect.objectContaining({
            timestamp: new Date('2026-11-01T00:00:00.000Z').getTime() + 1500,
            chatCount: 1,
            chatItemCount: 2
          }),
          expect.objectContaining({
            timestamp: new Date('2026-11-02T00:00:00.000Z').getTime() + 1500,
            chatCount: 1,
            chatItemCount: 3
          })
        ]);
        expect([...subMinus.userCounts].sort((a, b) => a.timestamp - b.timestamp)).toEqual([
          {
            timestamp: new Date('2026-10-26T00:00:00.000Z').getTime() + 1500,
            userCount: 1,
            newUserCount: 1
          },
          {
            timestamp: new Date('2026-11-02T00:00:00.000Z').getTime() + 1500,
            userCount: 1,
            newUserCount: 1
          }
        ]);
        expect([...subMinus.sourceCounts].sort((a, b) => a.source.localeCompare(b.source))).toEqual(
          [
            {
              timestamp: new Date('2026-10-01T00:00:00.000Z').getTime() + 1500,
              source: ChatSourceEnum.api,
              count: 1
            },
            {
              timestamp: new Date('2026-10-01T00:00:00.000Z').getTime() + 1500,
              source: ChatSourceEnum.share,
              count: 1
            }
          ]
        );

        const subOnlyMinus = await repo.getChartAggregates({
          teamId,
          appId,
          dateStart: new Date('2026-11-01T00:00:00.000Z'),
          dateEnd: new Date('2026-11-03T00:00:00.000Z'),
          offsetMilliseconds: -500,
          retentionOffsetMilliseconds: DAY_MS,
          userTimespan: AppLogTimespanEnum.day,
          sourceTimespan: AppLogTimespanEnum.day
        });
        expect([...subOnlyMinus.dailyMetrics].sort((a, b) => a.timestamp - b.timestamp)).toEqual([
          expect.objectContaining({
            timestamp: new Date('2026-11-01T00:00:00.000Z').getTime() + 500,
            chatCount: 1
          }),
          expect.objectContaining({
            timestamp: new Date('2026-11-02T00:00:00.000Z').getTime() + 500,
            chatCount: 1
          })
        ]);
      });

      it('computes getDashboardChatFormStats identically across UTC, fixed offsets, IANA zones (including DST edges), and rejects invalid timezones even when empty', async () => {
        const emptyStart = new Date('2026-01-01T00:00:00.000Z');
        const invalidTimezones = [
          'Invalid/Timezone',
          'z',
          '+25:00',
          '+24:00',
          '-24:00',
          '+08:60',
          '+2360'
        ];
        for (const tz of invalidTimezones) {
          await expect(
            repo.getDashboardChatFormStats({
              startTime: emptyStart,
              timezone: tz,
              granularity: 'day'
            })
          ).rejects.toBeInstanceOf(RangeError);
        }
        for (const tz of ['', '   ']) {
          await expect(
            repo.getDashboardChatFormStats({
              startTime: emptyStart,
              timezone: tz,
              granularity: 'day'
            })
          ).rejects.toMatchObject({ name: 'ZodError' });
        }
        for (const tz of [
          'Z',
          ' Z ',
          'UTC',
          'utc',
          'Etc/UTC',
          'etc/utc',
          'Etc/GMT',
          'etc/gmt',
          '+23:59',
          '-23:59',
          'America/New_York',
          'america/new_york',
          'AMERICA/NEW_YORK',
          '  america/new_york  ',
          'asia/shanghai',
          'asia/kolkata'
        ]) {
          expect(
            await repo.getDashboardChatFormStats({
              startTime: emptyStart,
              timezone: tz,
              granularity: 'day'
            })
          ).toEqual([]);
        }

        const teamId = createEntityId();
        const appId = createEntityId();
        const dstDates = [
          // Spring forward 2026-03-08T07:00:00.000Z (EST -05:00 -> EDT -04:00)
          { chatId: 'sf-1', ts: new Date('2026-03-08T04:59:59.999Z'), items: 1 }, // NY: 2026-03-07 23:59:59.999
          { chatId: 'sf-2', ts: new Date('2026-03-08T05:00:00.000Z'), items: 2 }, // NY: 2026-03-08 00:00:00.000
          { chatId: 'sf-3', ts: new Date('2026-03-08T06:59:59.999Z'), items: 3 }, // NY: 2026-03-08 01:59:59.999
          { chatId: 'sf-4', ts: new Date('2026-03-08T07:00:00.000Z'), items: 4 }, // NY: 2026-03-08 03:00:00.000
          { chatId: 'sf-5', ts: new Date('2026-03-09T03:59:59.999Z'), items: 5 }, // NY: 2026-03-08 23:59:59.999
          { chatId: 'sf-6', ts: new Date('2026-03-09T04:00:00.000Z'), items: 6 }, // NY: 2026-03-09 00:00:00.000
          // Fall back 2026-11-01T06:00:00.000Z (EDT -04:00 -> EST -05:00)
          { chatId: 'fb-1', ts: new Date('2026-11-01T03:59:59.999Z'), items: 1 }, // NY: 2026-10-31 23:59:59.999
          { chatId: 'fb-2', ts: new Date('2026-11-01T04:00:00.000Z'), items: 2 }, // NY: 2026-11-01 00:00:00.000
          { chatId: 'fb-3', ts: new Date('2026-11-01T05:59:59.999Z'), items: 3 }, // NY: 2026-11-01 01:59:59.999
          { chatId: 'fb-4', ts: new Date('2026-11-01T06:00:00.000Z'), items: 4 }, // NY: 2026-11-01 01:00:00.000
          { chatId: 'fb-5', ts: new Date('2026-11-02T04:59:59.999Z'), items: 5 }, // NY: 2026-11-01 23:59:59.999
          { chatId: 'fb-6', ts: new Date('2026-11-02T05:00:00.000Z'), items: 6 }, // NY: 2026-11-02 00:00:00.000
          // Asia/Kolkata (+05:30) 午夜边界 2026-11-01T18:30:00.000Z -> 2026-11-02 00:00 IST
          { chatId: 'ist-1', ts: new Date('2026-11-01T18:29:59.999Z'), items: 7 },
          { chatId: 'ist-2', ts: new Date('2026-11-01T18:30:00.000Z'), items: 8 }
        ];

        for (const item of dstDates) {
          await insertRawChatLog({
            teamId,
            appId,
            chatId: item.chatId,
            userId: `u-${item.chatId}`,
            source: ChatSourceEnum.online,
            createTime: item.ts,
            updateTime: item.ts,
            chatItemCount: item.items
          });
        }

        const nyDayExpected = [
          { date: new Date('2026-03-07T00:00:00.000Z'), totalChatItemCount: 1, chatCount: 1 },
          { date: new Date('2026-03-08T00:00:00.000Z'), totalChatItemCount: 14, chatCount: 4 },
          { date: new Date('2026-03-09T00:00:00.000Z'), totalChatItemCount: 6, chatCount: 1 },
          { date: new Date('2026-10-31T00:00:00.000Z'), totalChatItemCount: 1, chatCount: 1 },
          { date: new Date('2026-11-01T00:00:00.000Z'), totalChatItemCount: 29, chatCount: 6 },
          { date: new Date('2026-11-02T00:00:00.000Z'), totalChatItemCount: 6, chatCount: 1 }
        ];
        for (const tz of ['America/New_York', 'america/new_york', 'AMERICA/NEW_YORK']) {
          expect(
            await repo.getDashboardChatFormStats({
              startTime: new Date('2026-03-08T00:00:00.000Z'),
              timezone: tz,
              granularity: 'day'
            })
          ).toEqual(nyDayExpected);
        }
        const nyMonthExpected = [
          { date: new Date('2026-03-01T00:00:00.000Z'), totalChatItemCount: 21, chatCount: 6 },
          { date: new Date('2026-10-01T00:00:00.000Z'), totalChatItemCount: 1, chatCount: 1 },
          { date: new Date('2026-11-01T00:00:00.000Z'), totalChatItemCount: 35, chatCount: 7 }
        ];
        for (const tz of ['America/New_York', 'america/new_york', 'AMERICA/NEW_YORK']) {
          expect(
            await repo.getDashboardChatFormStats({
              startTime: new Date('2026-03-08T00:00:00.000Z'),
              timezone: tz,
              granularity: 'month'
            })
          ).toEqual(nyMonthExpected);
        }
        const nyQuarterExpected = [
          { date: new Date('2026-01-01T00:00:00.000Z'), totalChatItemCount: 21, chatCount: 6 },
          { date: new Date('2026-10-01T00:00:00.000Z'), totalChatItemCount: 36, chatCount: 8 }
        ];
        for (const tz of ['America/New_York', 'america/new_york', 'AMERICA/NEW_YORK']) {
          expect(
            await repo.getDashboardChatFormStats({
              startTime: new Date('2026-03-08T00:00:00.000Z'),
              timezone: tz,
              granularity: 'quarter'
            })
          ).toEqual(nyQuarterExpected);
        }

        // 2026-11-01T18:30:00.000Z 在 UTC 与 +05:30 / Asia/Kolkata / Asia/Shanghai 的日历切分及大小写归一对比
        const utcDayExpected = [
          { date: new Date('2026-11-01T00:00:00.000Z'), totalChatItemCount: 25, chatCount: 6 },
          { date: new Date('2026-11-02T00:00:00.000Z'), totalChatItemCount: 11, chatCount: 2 }
        ];
        for (const tz of ['UTC', 'utc']) {
          expect(
            await repo.getDashboardChatFormStats({
              startTime: new Date('2026-11-01T00:00:00.000Z'),
              timezone: tz,
              granularity: 'day'
            })
          ).toEqual(utcDayExpected);
        }
        const utcMonthExpected = [
          { date: new Date('2026-11-01T00:00:00.000Z'), totalChatItemCount: 36, chatCount: 8 }
        ];
        for (const tz of ['Etc/UTC', 'etc/utc']) {
          expect(
            await repo.getDashboardChatFormStats({
              startTime: new Date('2026-11-01T00:00:00.000Z'),
              timezone: tz,
              granularity: 'month'
            })
          ).toEqual(utcMonthExpected);
        }
        const kolkataDayExpected = [
          { date: new Date('2026-11-01T00:00:00.000Z'), totalChatItemCount: 17, chatCount: 5 },
          { date: new Date('2026-11-02T00:00:00.000Z'), totalChatItemCount: 19, chatCount: 3 }
        ];
        for (const tz of ['Asia/Kolkata', 'asia/kolkata']) {
          expect(
            await repo.getDashboardChatFormStats({
              startTime: new Date('2026-11-01T00:00:00.000Z'),
              timezone: tz,
              granularity: 'day'
            })
          ).toEqual(kolkataDayExpected);
        }
        expect(
          await repo.getDashboardChatFormStats({
            startTime: new Date('2026-11-01T00:00:00.000Z'),
            timezone: '+05:30',
            granularity: 'day'
          })
        ).toEqual(kolkataDayExpected);
        const shanghaiDayExpected = [
          { date: new Date('2026-11-01T00:00:00.000Z'), totalChatItemCount: 10, chatCount: 4 },
          { date: new Date('2026-11-02T00:00:00.000Z'), totalChatItemCount: 26, chatCount: 4 }
        ];
        for (const tz of ['Asia/Shanghai', 'asia/shanghai']) {
          expect(
            await repo.getDashboardChatFormStats({
              startTime: new Date('2026-11-01T00:00:00.000Z'),
              timezone: tz,
              granularity: 'day'
            })
          ).toEqual(shanghaiDayExpected);
        }
        const shanghaiQuarterExpected = [
          { date: new Date('2026-10-01T00:00:00.000Z'), totalChatItemCount: 36, chatCount: 8 }
        ];
        for (const tz of ['Asia/Shanghai', 'asia/shanghai']) {
          expect(
            await repo.getDashboardChatFormStats({
              startTime: new Date('2026-11-01T00:00:00.000Z'),
              timezone: tz,
              granularity: 'quarter'
            })
          ).toEqual(shanghaiQuarterExpected);
        }
        expect(
          await repo.getDashboardChatFormStats({
            startTime: new Date('2026-11-01T00:00:00.000Z'),
            timezone: '-05:30',
            granularity: 'quarter'
          })
        ).toEqual([
          { date: new Date('2026-10-01T00:00:00.000Z'), totalChatItemCount: 36, chatCount: 8 }
        ]);
        expect(
          await repo.getDashboardChatFormStats({
            startTime: new Date('2026-11-01T00:00:00.000Z'),
            timezone: 'Z',
            granularity: 'day'
          })
        ).toEqual([
          { date: new Date('2026-11-01T00:00:00.000Z'), totalChatItemCount: 25, chatCount: 6 },
          { date: new Date('2026-11-02T00:00:00.000Z'), totalChatItemCount: 11, chatCount: 2 }
        ]);
        for (const tz of ['Invalid/Timezone', '+25:00', '+24:00', '-24:00', '+08:60', '+2360']) {
          await expect(
            repo.getDashboardChatFormStats({
              startTime: new Date('2026-11-01T00:00:00.000Z'),
              timezone: tz,
              granularity: 'day'
            })
          ).rejects.toBeInstanceOf(RangeError);
        }
        expect(
          await repo.getDashboardChatFormStats({
            startTime: new Date('2026-11-01T00:00:00.000Z'),
            timezone: '+23:59',
            granularity: 'day'
          })
        ).toEqual([
          { date: new Date('2026-11-02T00:00:00.000Z'), totalChatItemCount: 25, chatCount: 6 },
          { date: new Date('2026-11-03T00:00:00.000Z'), totalChatItemCount: 11, chatCount: 2 }
        ]);
        expect(
          await repo.getDashboardChatFormStats({
            startTime: new Date('2026-11-01T00:00:00.000Z'),
            timezone: '-23:59',
            granularity: 'day'
          })
        ).toEqual([
          { date: new Date('2026-10-31T00:00:00.000Z'), totalChatItemCount: 25, chatCount: 6 },
          { date: new Date('2026-11-01T00:00:00.000Z'), totalChatItemCount: 11, chatCount: 2 }
        ]);
        expect(
          await repo.getDashboardChatFormStats({
            startTime: new Date('2026-11-01T00:00:00.000Z'),
            timezone: '+0530',
            granularity: 'day'
          })
        ).toEqual([
          { date: new Date('2026-11-01T00:00:00.000Z'), totalChatItemCount: 17, chatCount: 5 },
          { date: new Date('2026-11-02T00:00:00.000Z'), totalChatItemCount: 19, chatCount: 3 }
        ]);
      });

      it('buckets a single historical record accurately under a 2026 clock and handles London BST->GMT discontinuity', async () => {
        const dateNowSpy = vi
          .spyOn(Date, 'now')
          .mockReturnValue(Date.parse('2026-03-07T18:00:00.000Z'));
        try {
          const teamId = createEntityId();
          const appId = createEntityId();
          await insertRawChatLog({
            teamId,
            appId,
            chatId: 'hist-1970',
            userId: 'u-hist-1',
            source: ChatSourceEnum.online,
            createTime: new Date('1970-07-01T04:30:00.000Z'),
            updateTime: new Date('1970-07-01T04:30:00.000Z'),
            chatItemCount: 4
          });

          expect(
            await repo.getDashboardChatFormStats({
              startTime: new Date('1970-01-01T00:00:00.000Z'),
              timezone: 'America/New_York',
              granularity: 'day'
            })
          ).toEqual([
            { date: new Date('1970-07-01T00:00:00.000Z'), totalChatItemCount: 4, chatCount: 1 }
          ]);

          // Europe/London 1970-01-15 处于全年 BST (+01:00)，2026-01-15 处于 GMT (+00:00)。
          await insertRawChatLog({
            teamId,
            appId,
            chatId: 'lon-1970',
            userId: 'u-lon-1',
            source: ChatSourceEnum.online,
            createTime: new Date('1970-01-15T23:30:00.000Z'),
            updateTime: new Date('1970-01-15T23:30:00.000Z'),
            chatItemCount: 2
          });
          await insertRawChatLog({
            teamId,
            appId,
            chatId: 'lon-2026',
            userId: 'u-lon-2',
            source: ChatSourceEnum.online,
            createTime: new Date('2026-01-15T23:30:00.000Z'),
            updateTime: new Date('2026-01-15T23:30:00.000Z'),
            chatItemCount: 5
          });

          expect(
            await repo.getDashboardChatFormStats({
              startTime: new Date('1970-01-01T00:00:00.000Z'),
              timezone: 'Europe/London',
              granularity: 'day'
            })
          ).toEqual([
            { date: new Date('1970-01-16T00:00:00.000Z'), totalChatItemCount: 2, chatCount: 1 },
            { date: new Date('1970-07-01T00:00:00.000Z'), totalChatItemCount: 4, chatCount: 1 },
            { date: new Date('2026-01-15T00:00:00.000Z'), totalChatItemCount: 5, chatCount: 1 }
          ]);
        } finally {
          dateNowSpy.mockRestore();
        }
      });

      it('computes exact bucket dates quickly on a 500-year sparse date span with bounded WHEN clauses', async () => {
        const dateNowSpy = vi
          .spyOn(Date, 'now')
          .mockReturnValue(Date.parse('2026-03-07T18:00:00.000Z'));
        try {
          const teamId = createEntityId();
          const appId = createEntityId();
          await insertRawChatLog({
            teamId,
            appId,
            chatId: 'span-1970',
            userId: 'u-span-1',
            source: ChatSourceEnum.online,
            createTime: new Date('1970-07-01T04:30:00.000Z'),
            updateTime: new Date('1970-07-01T04:30:00.000Z'),
            chatItemCount: 1
          });
          await insertRawChatLog({
            teamId,
            appId,
            chatId: 'span-2026',
            userId: 'u-span-2',
            source: ChatSourceEnum.online,
            createTime: new Date('2026-03-08T07:30:00.000Z'),
            updateTime: new Date('2026-03-08T07:30:00.000Z'),
            chatItemCount: 3
          });
          await insertRawChatLog({
            teamId,
            appId,
            chatId: 'span-2470',
            userId: 'u-span-3',
            source: ChatSourceEnum.online,
            createTime: new Date('2470-07-01T04:30:00.000Z'),
            updateTime: new Date('2470-07-01T04:30:00.000Z'),
            chatItemCount: 2
          });

          const executeSpy =
            backend.dialect === 'oceanbase'
              ? vi.spyOn(getObLogDb().getExecutor(), 'executeQuery')
              : null;
          let buckets;
          let elapsedMs;
          try {
            const startedAt = performance.now();
            buckets = await repo.getDashboardChatFormStats({
              startTime: new Date('1970-01-01T00:00:00.000Z'),
              timezone: 'America/New_York',
              granularity: 'day'
            });
            elapsedMs = performance.now() - startedAt;

            if (executeSpy !== null) {
              const aggQuery = executeSpy.mock.calls
                .map(([query]) => query)
                .find((query) => query.sql.includes('dashboard_base'));
              expect(aggQuery).toBeDefined();
              expect((aggQuery!.sql.match(/\bWHEN\b/g) ?? []).length).toBeLessThanOrEqual(12);
            }
          } finally {
            executeSpy?.mockRestore();
          }

          expect(elapsedMs).toBeLessThan(200);
          expect(buckets).toEqual([
            { date: new Date('1970-07-01T00:00:00.000Z'), totalChatItemCount: 1, chatCount: 1 },
            { date: new Date('2026-03-08T00:00:00.000Z'), totalChatItemCount: 3, chatCount: 1 },
            { date: new Date('2470-07-01T00:00:00.000Z'), totalChatItemCount: 2, chatCount: 1 }
          ]);
        } finally {
          dateNowSpy.mockRestore();
        }
      });

      it('chunks >50 active UTC years along local Jan 1 boundaries with zero chatCount double counting across day/month/quarter', async () => {
        const dateNowSpy = vi
          .spyOn(Date, 'now')
          .mockReturnValue(Date.parse('2026-03-07T18:00:00.000Z'));
        try {
          const teamId = createEntityId();
          const appId = createEntityId();

          // 52 个活跃年份（1970..2021）触发分块，分界点位于 2020 当地 01-01 00:00。
          const seedRows = [
            ...Array.from({ length: 52 }, (_, idx) => {
              const year = 1970 + idx;
              return {
                chatId: `mid-${year}`,
                userId: `u-mid-${year}`,
                ts: new Date(Date.UTC(year, 6, 1, 4, 30, 0)),
                items: 1
              };
            }),
            {
              chatId: 'tokyo-split',
              userId: 'u-tokyo-split',
              ts: new Date('2019-12-31T14:59:59.999Z'),
              items: 2
            },
            {
              chatId: 'tokyo-split',
              userId: 'u-tokyo-split',
              ts: new Date('2019-12-31T15:00:00.000Z'),
              items: 3
            },
            {
              chatId: 'ny-shared',
              userId: 'u-ny-shared',
              ts: new Date('2019-12-31T23:30:00.000Z'),
              items: 5
            },
            {
              chatId: 'ny-shared',
              userId: 'u-ny-shared',
              ts: new Date('2020-01-01T04:59:59.999Z'),
              items: 7
            },
            {
              chatId: 'ny-shared',
              userId: 'u-ny-shared',
              ts: new Date('2020-01-01T05:00:00.000Z'),
              items: 11
            }
          ];
          if (backend.dialect === 'mongo') {
            const model = getDbRuntime().bindMongoModel<
              AppChatLogMongoDoc,
              Model<AppChatLogMongoDoc>
            >(appChatLogMongoCollection);
            const teamOid = new Types.ObjectId(teamId);
            const appOid = new Types.ObjectId(appId);
            await model.collection.insertMany(
              seedRows.map((row) => ({
                _id: new Types.ObjectId(),
                teamId: teamOid,
                appId: appOid,
                chatId: row.chatId,
                userId: row.userId,
                source: ChatSourceEnum.online,
                publishSource: { type: ChatSourceEnum.online },
                createTime: row.ts,
                updateTime: row.ts,
                chatItemCount: row.items
              }))
            );
          } else {
            await getObLogDb()
              .insertInto(AppChatLogTableName)
              .values(
                seedRows.map((row) => ({
                  _id: createEntityId(),
                  team_id: teamId,
                  app_id: appId,
                  chat_id: row.chatId,
                  user_id: row.userId,
                  publish_source_type: ChatSourceEnum.online,
                  publish_source_id: null,
                  source: ChatSourceEnum.online,
                  source_name: null,
                  create_time: row.ts,
                  update_time: row.ts,
                  chat_item_count: row.items,
                  error_count: 0,
                  total_points: 0,
                  total_input_tokens: 0,
                  total_output_tokens: 0,
                  good_feedback_count: 0,
                  bad_feedback_count: 0,
                  total_response_time: 0,
                  is_first_chat: 0
                }))
              )
              .execute();
          }

          const startTime = new Date('1970-01-01T00:00:00.000Z');
          const findBucket = (
            list: Array<{ date: Date; totalChatItemCount: number; chatCount: number }>,
            isoDate: string
          ) => list.find((item) => item.date.toISOString() === isoDate);

          const nyDay = await repo.getDashboardChatFormStats({
            startTime,
            timezone: 'America/New_York',
            granularity: 'day'
          });
          expect(nyDay).toHaveLength(54);
          for (let year = 1970; year <= 2021; year++) {
            expect(findBucket(nyDay, `${year}-07-01T00:00:00.000Z`)).toEqual({
              date: new Date(`${year}-07-01T00:00:00.000Z`),
              totalChatItemCount: 1,
              chatCount: 1
            });
          }
          expect(findBucket(nyDay, '2019-12-31T00:00:00.000Z')).toEqual({
            date: new Date('2019-12-31T00:00:00.000Z'),
            totalChatItemCount: 17,
            chatCount: 2
          });
          expect(findBucket(nyDay, '2020-01-01T00:00:00.000Z')).toEqual({
            date: new Date('2020-01-01T00:00:00.000Z'),
            totalChatItemCount: 11,
            chatCount: 1
          });

          const nyMonth = await repo.getDashboardChatFormStats({
            startTime,
            timezone: 'America/New_York',
            granularity: 'month'
          });
          expect(findBucket(nyMonth, '2019-12-01T00:00:00.000Z')).toEqual({
            date: new Date('2019-12-01T00:00:00.000Z'),
            totalChatItemCount: 17,
            chatCount: 2
          });
          expect(findBucket(nyMonth, '2020-01-01T00:00:00.000Z')).toEqual({
            date: new Date('2020-01-01T00:00:00.000Z'),
            totalChatItemCount: 11,
            chatCount: 1
          });

          const nyQuarter = await repo.getDashboardChatFormStats({
            startTime,
            timezone: 'America/New_York',
            granularity: 'quarter'
          });
          expect(findBucket(nyQuarter, '2019-10-01T00:00:00.000Z')).toEqual({
            date: new Date('2019-10-01T00:00:00.000Z'),
            totalChatItemCount: 17,
            chatCount: 2
          });
          expect(findBucket(nyQuarter, '2020-01-01T00:00:00.000Z')).toEqual({
            date: new Date('2020-01-01T00:00:00.000Z'),
            totalChatItemCount: 11,
            chatCount: 1
          });

          const tokyoDay = await repo.getDashboardChatFormStats({
            startTime,
            timezone: 'Asia/Tokyo',
            granularity: 'day'
          });
          expect(tokyoDay).toHaveLength(54);
          expect(findBucket(tokyoDay, '2019-12-31T00:00:00.000Z')).toEqual({
            date: new Date('2019-12-31T00:00:00.000Z'),
            totalChatItemCount: 2,
            chatCount: 1
          });
          expect(findBucket(tokyoDay, '2020-01-01T00:00:00.000Z')).toEqual({
            date: new Date('2020-01-01T00:00:00.000Z'),
            totalChatItemCount: 26,
            chatCount: 2
          });

          const tokyoMonth = await repo.getDashboardChatFormStats({
            startTime,
            timezone: 'Asia/Tokyo',
            granularity: 'month'
          });
          expect(findBucket(tokyoMonth, '2019-12-01T00:00:00.000Z')).toEqual({
            date: new Date('2019-12-01T00:00:00.000Z'),
            totalChatItemCount: 2,
            chatCount: 1
          });
          expect(findBucket(tokyoMonth, '2020-01-01T00:00:00.000Z')).toEqual({
            date: new Date('2020-01-01T00:00:00.000Z'),
            totalChatItemCount: 26,
            chatCount: 2
          });

          const tokyoQuarter = await repo.getDashboardChatFormStats({
            startTime,
            timezone: 'Asia/Tokyo',
            granularity: 'quarter'
          });
          expect(findBucket(tokyoQuarter, '2019-10-01T00:00:00.000Z')).toEqual({
            date: new Date('2019-10-01T00:00:00.000Z'),
            totalChatItemCount: 2,
            chatCount: 1
          });
          expect(findBucket(tokyoQuarter, '2020-01-01T00:00:00.000Z')).toEqual({
            date: new Date('2020-01-01T00:00:00.000Z'),
            totalChatItemCount: 26,
            chatCount: 2
          });
        } finally {
          dateNowSpy.mockRestore();
        }
      });

      it('pads disjoint chunk split boundaries so BST year-end rows crossing into a later chunk keep exact offsets', async () => {
        const dateNowSpy = vi
          .spyOn(Date, 'now')
          .mockReturnValue(Date.parse('2026-03-07T18:00:00.000Z'));
        try {
          const teamId = createEntityId();
          const appId = createEntityId();
          // 前 50 个活跃年份停在 1970，后续直接跳到 2026（通过 now 窗口并入），
          // 1970-12-31T23:30Z 在 Europe/London (BST +01:00) 为 1971-01-01 00:30，会落入下一分块。
          const seedRows = Array.from({ length: 50 }, (_, idx) => {
            const year = 1921 + idx;
            return {
              chatId: `lon-gap-${year}`,
              userId: `u-lon-gap-${year}`,
              ts:
                year === 1970
                  ? new Date('1970-12-31T23:30:00.000Z')
                  : new Date(Date.UTC(year, 5, 15, 12, 0, 0)),
              items: year === 1970 ? 9 : 1
            };
          });
          if (backend.dialect === 'mongo') {
            const model = getDbRuntime().bindMongoModel<
              AppChatLogMongoDoc,
              Model<AppChatLogMongoDoc>
            >(appChatLogMongoCollection);
            const teamOid = new Types.ObjectId(teamId);
            const appOid = new Types.ObjectId(appId);
            await model.collection.insertMany(
              seedRows.map((row) => ({
                _id: new Types.ObjectId(),
                teamId: teamOid,
                appId: appOid,
                chatId: row.chatId,
                userId: row.userId,
                source: ChatSourceEnum.online,
                publishSource: { type: ChatSourceEnum.online },
                createTime: row.ts,
                updateTime: row.ts,
                chatItemCount: row.items
              }))
            );
          } else {
            await getObLogDb()
              .insertInto(AppChatLogTableName)
              .values(
                seedRows.map((row) => ({
                  _id: createEntityId(),
                  team_id: teamId,
                  app_id: appId,
                  chat_id: row.chatId,
                  user_id: row.userId,
                  publish_source_type: ChatSourceEnum.online,
                  publish_source_id: null,
                  source: ChatSourceEnum.online,
                  source_name: null,
                  create_time: row.ts,
                  update_time: row.ts,
                  chat_item_count: row.items,
                  error_count: 0,
                  total_points: 0,
                  total_input_tokens: 0,
                  total_output_tokens: 0,
                  good_feedback_count: 0,
                  bad_feedback_count: 0,
                  total_response_time: 0,
                  is_first_chat: 0
                }))
              )
              .execute();
          }

          const londonBuckets = await repo.getDashboardChatFormStats({
            startTime: new Date('1921-01-01T00:00:00.000Z'),
            timezone: 'Europe/London',
            granularity: 'day'
          });
          expect(londonBuckets).toHaveLength(50);
          expect(
            londonBuckets.find((item) => item.date.toISOString() === '1971-01-01T00:00:00.000Z')
          ).toEqual({
            date: new Date('1971-01-01T00:00:00.000Z'),
            totalChatItemCount: 9,
            chatCount: 1
          });
        } finally {
          dateNowSpy.mockRestore();
        }
      });

      it('computes retention without row buffering and handles cross-boundary isFirstChat inside active log tx', async () => {
        const bulkTeamId = createEntityId();
        const bulkAppId = createEntityId();
        const rangeStart = new Date('2026-10-01T00:00:00.000Z');
        const rangeEnd = new Date('2026-10-07T23:59:59.999Z');

        if (backend.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<
            AppChatLogMongoDoc,
            Model<AppChatLogMongoDoc>
          >(appChatLogMongoCollection);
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
        } else {
          const obBulkRows = [];
          for (let userIndex = 0; userIndex < 200; userIndex++) {
            for (let dayOffset = 0; dayOffset < 7; dayOffset++) {
              const ts = new Date(rangeStart.getTime() + dayOffset * DAY_MS + 3600_000);
              obBulkRows.push({
                _id: createEntityId(),
                team_id: bulkTeamId,
                app_id: bulkAppId,
                chat_id: `bulk-c-${userIndex}-${dayOffset}`,
                user_id: `bulk-u-${userIndex}`,
                publish_source_type: ChatSourceEnum.online,
                publish_source_id: null,
                source: ChatSourceEnum.online,
                source_name: null,
                create_time: ts,
                update_time: ts,
                chat_item_count: 1,
                error_count: 0,
                total_points: 0,
                total_input_tokens: 0,
                total_output_tokens: 0,
                good_feedback_count: 0,
                bad_feedback_count: 0,
                total_response_time: 0,
                is_first_chat: 0
              });
            }
          }
          for (let i = 0; i < obBulkRows.length; i += 500) {
            await getObLogDb()
              .insertInto(AppChatLogTableName)
              .values(obBulkRows.slice(i, i + 500))
              .execute();
          }
        }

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
        if (backend.dialect !== 'mongo') {
          return;
        }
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
        const now = await getDbServerNow();

        if (backend.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<
            AppChatLogMongoDoc,
            Model<AppChatLogMongoDoc>
          >(appChatLogMongoCollection);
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
            const firstCallArgs: readonly unknown[] | undefined = updateSpy.mock.calls[0];
            const txWriteOptions = firstCallArgs?.[2];
            expect(txWriteOptions).toMatchObject({ session: expect.anything() });
            expect(txWriteOptions).not.toHaveProperty('writeConcern');
          } finally {
            updateSpy.mockRestore();
          }
        } else {
          await runInTransaction(
            async (tx) => {
              expect(tx.dialect).toBe('oceanbase');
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

        // 拒绝 main datasource 与跨方言 DbSession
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

        const { session: foreignDialectSession } = createManagedDbSession({
          dialect: backend.dialect === 'mongo' ? 'oceanbase' : 'mongo',
          datasource: 'log',
          nativeTx: {}
        });
        await expect(
          repo.deleteByApp({ teamId, appId, tx: foreignDialectSession })
        ).rejects.toThrow(DbConfigurationError);

        if (backend.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<
            AppChatLogMongoDoc,
            Model<AppChatLogMongoDoc>
          >(appChatLogMongoCollection);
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

  it('routes reads, writes, and transactions exclusively to logDb under OceanBase logMode=separate, supports IANA timezones, and rejects foreign sessions', async () => {
    const uri = process.env.FASTGPT_TEST_OCEANBASE_URI;
    if (uri === undefined || uri.trim().length === 0) {
      if (process.env.FASTGPT_TEST_REQUIRED_OCEANBASE === '1') {
        throw new Error(
          'FASTGPT_TEST_REQUIRED_OCEANBASE=1 requires FASTGPT_TEST_OCEANBASE_URI for separate logMode test'
        );
      }
      return;
    }

    const harness = await createOceanBaseTestHarness({
      uri,
      tables: [AppChatLogTableName],
      ddls: [],
      logMode: 'separate'
    });

    try {
      await sql.raw(APP_CHAT_LOG_OCEANBASE_DDL).execute(harness.logDb);

      const mainTablesRes = await sql<{ cnt: string }>`
        SELECT COUNT(*) AS \`cnt\`
        FROM information_schema.tables
        WHERE table_schema = DATABASE()
          AND table_name = ${AppChatLogTableName}
      `.execute(harness.db);
      expect(Number(mainTablesRes.rows[0]?.cnt ?? 0)).toBe(0);

      const repo = injectRepo(AppChatLogRepoToken);
      const teamId = createEntityId();
      const appId = createEntityId();
      const now = new Date('2026-11-02T02:30:00.000Z');

      await repo.recordChatRound({
        data: {
          teamId,
          appId,
          chatId: 'ob-sep-chat',
          userId: 'ob-sep-user',
          source: ChatSourceEnum.online,
          now
        }
      });
      expect((await repo.getTotalStats({ teamId, appId })).totalUsers).toBe(1);

      // IANA 时区 America/New_York (2026-11-01 DST 切换前后)、UTC / Asia/Shanghai / +08:00 看板与图表聚合在 logMode=separate 下全部走 logDb
      await expect(
        repo.getDashboardChatFormStats({
          startTime: new Date('2026-11-01T00:00:00.000Z'),
          timezone: 'Invalid/Zone',
          granularity: 'day'
        })
      ).rejects.toBeInstanceOf(RangeError);

      await repo.recordChatRound({
        data: {
          teamId,
          appId,
          chatId: 'ob-sep-dst-before',
          userId: 'ob-sep-user-2',
          source: ChatSourceEnum.online,
          now: new Date('2026-11-01T05:59:59.000Z')
        }
      });
      await repo.recordChatRound({
        data: {
          teamId,
          appId,
          chatId: 'ob-sep-dst-after',
          userId: 'ob-sep-user-3',
          source: ChatSourceEnum.online,
          now: new Date('2026-11-01T06:00:00.000Z')
        }
      });

      const dashboardStats = await repo.getDashboardChatFormStats({
        startTime: new Date('2026-11-01T00:00:00.000Z'),
        timezone: 'America/New_York',
        granularity: 'day'
      });
      expect(dashboardStats).toEqual([
        {
          date: new Date('2026-11-01T00:00:00.000Z'),
          totalChatItemCount: 3,
          chatCount: 3
        }
      ]);
      expect(
        await repo.getDashboardChatFormStats({
          startTime: new Date('2026-11-01T00:00:00.000Z'),
          timezone: 'UTC',
          granularity: 'day'
        })
      ).toEqual([
        { date: new Date('2026-11-01T00:00:00.000Z'), totalChatItemCount: 2, chatCount: 2 },
        { date: new Date('2026-11-02T00:00:00.000Z'), totalChatItemCount: 1, chatCount: 1 }
      ]);
      expect(
        await repo.getDashboardChatFormStats({
          startTime: new Date('2026-11-01T00:00:00.000Z'),
          timezone: 'Asia/Shanghai',
          granularity: 'day'
        })
      ).toEqual([
        { date: new Date('2026-11-01T00:00:00.000Z'), totalChatItemCount: 2, chatCount: 2 },
        { date: new Date('2026-11-02T00:00:00.000Z'), totalChatItemCount: 1, chatCount: 1 }
      ]);
      expect(
        await repo.getDashboardChatFormStats({
          startTime: new Date('2026-11-01T00:00:00.000Z'),
          timezone: '+08:00',
          granularity: 'day'
        })
      ).toEqual([
        { date: new Date('2026-11-01T00:00:00.000Z'), totalChatItemCount: 2, chatCount: 2 },
        { date: new Date('2026-11-02T00:00:00.000Z'), totalChatItemCount: 1, chatCount: 1 }
      ]);

      const sepChart = await repo.getChartAggregates({
        teamId,
        appId,
        dateStart: new Date('2026-11-01T00:00:00.000Z'),
        dateEnd: new Date('2026-11-03T00:00:00.000Z'),
        offsetMilliseconds: 8 * HOUR_MS,
        retentionOffsetMilliseconds: DAY_MS,
        userTimespan: AppLogTimespanEnum.day,
        sourceTimespan: AppLogTimespanEnum.day
      });
      expect([...sepChart.dailyMetrics].sort((a, b) => a.timestamp - b.timestamp)).toEqual([
        expect.objectContaining({
          timestamp: new Date('2026-11-01T00:00:00.000+08:00').getTime(),
          chatCount: 2
        }),
        expect.objectContaining({
          timestamp: new Date('2026-11-02T00:00:00.000+08:00').getTime(),
          chatCount: 1
        })
      ]);
      const sepSubSecChart = await repo.getChartAggregates({
        teamId,
        appId,
        dateStart: new Date('2026-11-01T00:00:00.000Z'),
        dateEnd: new Date('2026-11-03T00:00:00.000Z'),
        offsetMilliseconds: -1500,
        retentionOffsetMilliseconds: DAY_MS,
        userTimespan: AppLogTimespanEnum.day,
        sourceTimespan: AppLogTimespanEnum.day
      });
      expect([...sepSubSecChart.dailyMetrics].sort((a, b) => a.timestamp - b.timestamp)).toEqual([
        expect.objectContaining({
          timestamp: new Date('2026-11-01T00:00:00.000Z').getTime() + 1500,
          chatCount: 2
        }),
        expect.objectContaining({
          timestamp: new Date('2026-11-02T00:00:00.000Z').getTime() + 1500,
          chatCount: 1
        })
      ]);

      await runInTransaction(
        async (logTx) => {
          expect(logTx.datasource).toBe('log');
          await repo.recordChatRound({
            data: {
              teamId,
              appId,
              chatId: 'ob-sep-tx',
              userId: 'ob-sep-tx-user',
              source: ChatSourceEnum.api,
              now
            },
            tx: logTx
          });
        },
        { dialect: 'oceanbase', datasource: 'log' }
      );
      expect((await repo.getTotalStats({ teamId, appId })).totalUsers).toBe(4);

      await expect(
        runInTransaction(
          async (logTx) => {
            await repo.recordChatRound({
              data: {
                teamId,
                appId,
                chatId: 'ob-sep-rb',
                userId: 'ob-sep-rb-user',
                source: ChatSourceEnum.api,
                now
              },
              tx: logTx
            });
            throw new Error('simulated ob separate appChatLog rollback');
          },
          { dialect: 'oceanbase', datasource: 'log' }
        )
      ).rejects.toThrow('simulated ob separate appChatLog rollback');
      expect((await repo.getTotalStats({ teamId, appId })).totalUsers).toBe(4);

      await runInTransaction(
        async (mainTx) => {
          expect(mainTx.datasource).toBe('main');
          await expect(repo.deleteByApp({ teamId, appId, tx: mainTx })).rejects.toThrow(
            /datasource mismatch/i
          );
          await expect(repo.getTotalStats({ teamId, appId, tx: mainTx })).rejects.toThrow(
            /datasource mismatch/i
          );
        },
        { dialect: 'oceanbase', datasource: 'main' }
      );

      const foreignMongoSession = createManagedDbSession({
        dialect: 'mongo',
        datasource: 'log',
        nativeTx: { engine: 'mongo-mock' }
      }).session;
      await expect(repo.getTotalStats({ teamId, appId, tx: foreignMongoSession })).rejects.toThrow(
        /dialect mismatch/i
      );
    } finally {
      await harness.close();
    }
  }, 90_000);
});
