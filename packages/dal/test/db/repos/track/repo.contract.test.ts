import { Schema, Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { TrackEnum } from '@fastgpt/global/common/middle/tracks/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbTransactionConflictError, DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { isPureMongoDuplicateKeyBulkError } from '@fastgpt/dal/db/mongo/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { closeDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  assertPhase1APureOceanBaseFailClosed,
  createContractBackends,
  createMongoTestHarness,
  inspectMongoExplainResult,
  runPhase1AHybridVerification,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { TrackRepoToken } from '@fastgpt/dal/db/repos/track/repo';
import {
  CreateTrackWriteSchema,
  TRACK_SHARE_BRAND_EXPOSURE_UNIQUE_CONSTRAINT,
  TRACK_WORKFLOW_BUILDER_CLICK_UNIQUE_CONSTRAINT,
  TrackReadSchema
} from '@fastgpt/dal/db/repos/track/repo.type';
import {
  TrackCollectionName,
  trackMongoCollection,
  type TrackMongoDoc
} from '../../../../db/repos/track/mongo/schema';

describe('TrackRepository Phase 1A topology & schema guards', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDbRuntime();
  });

  it('fails closed with DbConfigurationError under pure oceanbase dialect without fallbackMongo across all methods', async () => {
    const repo = injectRepo(TrackRepoToken);

    await assertPhase1APureOceanBaseFailClosed({
      expectedMessagePattern: /TrackRepository/,
      invocations: [
        () =>
          repo.create({
            data: {
              event: TrackEnum.login,
              uid: 'user-1',
              data: { type: 'password' }
            }
          }),
        () =>
          repo.flushCountBatch({
            items: [
              {
                event: TrackEnum.workflowBuilderClick,
                count: 1,
                createTime: new Date('2026-10-27T10:00:00.000Z')
              }
            ]
          }),
        () =>
          repo.listTeamChatQpmCounts({
            startTime: new Date('2026-10-27T00:00:00.000Z')
          })
      ]
    });
  });

  it('registers only mongo backend in Phase 1A even when FASTGPT_TEST_REQUIRED_OCEANBASE=1', () => {
    const backends = createContractBackends({
      mongoCollections: [trackMongoCollection],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(backends.map((entry) => entry.name)).toEqual(['mongo']);
  });

  it('routes to fallbackMongo in OceanBase hybrid mode, derives mongo tx via repos, and rejects foreign DbSessions', async () => {
    await runPhase1AHybridVerification({
      collections: [trackMongoCollection],
      verify: async ({ foreignOceanBaseSession }) => {
        const model = getDbRuntime('mongo').bindMongoModel<TrackMongoDoc, Model<TrackMongoDoc>>(
          trackMongoCollection
        );
        const rawSession = await model.db.startSession();
        try {
          const repo = injectRepo(TrackRepoToken);
          const qpmBucket = new Date('2026-11-01T12:00:00.000Z');

          await runInTransaction(
            async (tx) => {
              expect(tx.dialect).toBe('mongo');
              const created = await repo.create({
                data: {
                  event: TrackEnum.createApp,
                  teamId: 'team-hybrid',
                  tmbId: 'tmb-hybrid',
                  data: { appId: 'app-1' }
                },
                tx
              });
              expect(created.teamId).toBe('team-hybrid');

              await repo.flushCountBatch({
                items: [
                  {
                    event: TrackEnum.teamChatQPM,
                    teamId: 'team-hybrid',
                    count: 15,
                    createTime: qpmBucket
                  }
                ],
                tx
              });
            },
            {
              repos: [TrackRepoToken]
            }
          );

          const qpmRows = await repo.listTeamChatQpmCounts({
            startTime: new Date('2026-11-01T11:00:00.000Z'),
            useReadReplica: true
          });
          expect(qpmRows).toEqual([{ qpm: 15, count: 1 }]);

          await expect(
            repo.create({
              data: { event: TrackEnum.login, uid: 'u1', data: {} },
              tx: foreignOceanBaseSession
            })
          ).rejects.toThrow(/dialect mismatch/i);
          await expect(
            repo.flushCountBatch({ items: [], tx: foreignOceanBaseSession })
          ).rejects.toThrow(/dialect mismatch/i);
          await expect(
            repo.listTeamChatQpmCounts({ startTime: qpmBucket, tx: foreignOceanBaseSession })
          ).rejects.toThrow(/dialect mismatch/i);

          const foreignLogTx = createManagedDbSession({
            dialect: 'mongo',
            datasource: 'log',
            nativeTx: rawSession
          }).session;
          await expect(repo.flushCountBatch({ items: [], tx: foreignLogTx })).rejects.toThrow(
            /datasource mismatch/i
          );
          await expect(
            repo.listTeamChatQpmCounts({ startTime: qpmBucket, tx: foreignLogTx })
          ).rejects.toThrow(/datasource mismatch/i);

          const disposedManaged = createManagedDbSession({
            dialect: 'mongo',
            datasource: 'main',
            nativeTx: rawSession
          });
          disposedManaged.dispose('aborted');
          await expect(
            repo.flushCountBatch({ items: [], tx: disposedManaged.session })
          ).rejects.toThrow(/Invalid or unregistered DbSession instance/i);
        } finally {
          await rawSession.endSession();
        }
      }
    });
  });

  it('falls back unknown persisted track event on read and strictly rejects unknown write event', () => {
    const parsed = TrackReadSchema.parse({
      _id: createEntityId(),
      event: 'legacyRemovedOrFutureTrackEvent',
      uid: 'u1',
      data: { foo: 1 }
    });
    expect(parsed.event).toBe('unknown');
    expect(parsed.uid).toBe('u1');
    expect(parsed.data).toEqual({ foo: 1 });

    expect(
      CreateTrackWriteSchema.safeParse({
        event: TrackEnum.dailyUserActive,
        uid: 'u1'
      }).success
    ).toBe(true);

    const invalidWrite = CreateTrackWriteSchema.safeParse({
      event: 'legacyRemovedOrFutureTrackEvent',
      uid: 'u1'
    });
    expect(invalidWrite.success).toBe(false);
    if (!invalidWrite.success) {
      expect(invalidWrite.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: 'invalid_value', path: ['event'] })
        ])
      );
    }
  });

  it('upgrades a legacy 2-arg tracks model and all 5 frozen indexes in place with zero drift', async () => {
    const harness = await createMongoTestHarness({ collections: [] });

    try {
      const legacySchema = new Schema({
        event: { type: String, required: true, enum: Object.values(TrackEnum) },
        eventId: String,
        uid: String,
        teamId: String,
        tmbId: String,
        createTime: { type: Date, default: () => new Date() },
        data: Object
      });
      const legacyModel = harness.client.model('tracks', legacySchema);
      expect(legacyModel.collection.name).toBe(trackMongoCollection.name);

      const legacyTime = new Date('2026-10-01T08:00:00.000Z');
      await legacyModel.create({
        event: TrackEnum.teamChatQPM,
        teamId: 'legacy-team',
        createTime: legacyTime,
        data: { requestCount: 25 }
      });
      await harness.insertRawRow({
        collection: TrackCollectionName,
        doc: {
          _id: new Types.ObjectId(),
          event: TrackEnum.dailyUserActive,
          uid: 'legacy-user',
          createTime: legacyTime,
          __v: 0
        }
      });

      const { report: syncSummary, liveIndexes } = await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: trackMongoCollection,
        legacyIndexes: [
          { key: { event: 1 } },
          {
            key: { event: 1, eventId: 1 },
            options: {
              unique: true,
              partialFilterExpression: {
                event: TrackEnum.shareBrandExposure,
                eventId: { $type: 'string' }
              }
            }
          },
          {
            key: { event: 1, teamId: 1, 'data.datasetId': 1, createTime: -1 },
            options: {
              partialFilterExpression: {
                event: TrackEnum.datasetSearch
              }
            }
          },
          {
            key: { event: 1, createTime: -1, 'data.requestCount': 1 },
            options: {
              partialFilterExpression: {
                event: TrackEnum.teamChatQPM
              }
            }
          },
          {
            key: { event: 1, createTime: 1 },
            options: {
              unique: true,
              partialFilterExpression: { event: TrackEnum.workflowBuilderClick }
            }
          }
        ]
      });
      expect(syncSummary.created).toEqual([]);
      expect(syncSummary.skippedExisting).toHaveLength(5);
      expect(liveIndexes.map((idx) => idx.name).sort()).toEqual([
        '_id_',
        'event_1',
        'event_1_createTime_-1_data.requestCount_1',
        'event_1_createTime_1',
        'event_1_eventId_1',
        'event_1_teamId_1_data.datasetId_1_createTime_-1'
      ]);

      const inspectReport = await inspectMongoIndexes({
        client: harness.client,
        collections: [trackMongoCollection]
      });
      expect(inspectReport.missingIndexes).toEqual([]);
      expect(inspectReport.optionMismatches).toEqual([]);
      expect(inspectReport.extraManagedIndexes).toEqual([]);
      expect(inspectReport.legacyOrCustomerIndexes).toEqual([]);

      const db = harness.client.connection.db!;
      const rawDocs = await db.collection(TrackCollectionName).find({}).toArray();
      const parsedLegacyDocs = rawDocs.map((row) => TrackReadSchema.parse(row));
      expect(parsedLegacyDocs).toHaveLength(2);
      expect(parsedLegacyDocs.find((d) => d.event === TrackEnum.dailyUserActive)?.data).toEqual({});
      expect(parsedLegacyDocs.find((d) => d.event === TrackEnum.teamChatQPM)?.data).toEqual({
        requestCount: 25
      });
    } finally {
      await harness.close();
    }
  });
});

describe('TrackRepository live contract (Phase 1A MongoDB)', () => {
  const backends = createContractBackends({
    mongoCollections: [trackMongoCollection]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(TrackRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      });

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterEach(() => {
        vi.restoreAllMocks();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      it('rejects wrong-datasource, wrong-dialect, and unregistered DbSessions before early returns', async () => {
        const model = getDbRuntime('mongo').bindMongoModel<TrackMongoDoc, Model<TrackMongoDoc>>(
          trackMongoCollection
        );
        const rawSession = await model.db.startSession();
        const startTime = new Date('2026-10-01T00:00:00.000Z');

        try {
          const wrongDatasourceTx = createManagedDbSession({
            dialect: 'mongo',
            datasource: 'log',
            nativeTx: rawSession
          }).session;

          await expect(
            repo.create({
              data: { event: TrackEnum.login, uid: 'u1', data: {} },
              tx: wrongDatasourceTx
            })
          ).rejects.toThrow(/datasource mismatch/i);
          await expect(repo.flushCountBatch({ items: [], tx: wrongDatasourceTx })).rejects.toThrow(
            /datasource mismatch/i
          );
          await expect(
            repo.listTeamChatQpmCounts({ startTime, tx: wrongDatasourceTx })
          ).rejects.toThrow(/datasource mismatch/i);

          const oceanBaseTx = createManagedDbSession({
            dialect: 'oceanbase',
            datasource: 'main',
            nativeTx: { engine: 'oceanbase-mock' }
          }).session;

          await expect(
            repo.create({
              data: { event: TrackEnum.login, uid: 'u1', data: {} },
              tx: oceanBaseTx
            })
          ).rejects.toThrow(/dialect mismatch/i);
          await expect(repo.flushCountBatch({ items: [], tx: oceanBaseTx })).rejects.toThrow(
            /dialect mismatch/i
          );
          await expect(
            repo.listTeamChatQpmCounts({ startTime, useReadReplica: true, tx: oceanBaseTx })
          ).rejects.toThrow(/dialect mismatch/i);

          const disposedManaged = createManagedDbSession({
            dialect: 'mongo',
            datasource: 'main',
            nativeTx: rawSession
          });
          disposedManaged.dispose('aborted');

          await expect(
            repo.flushCountBatch({ items: [], tx: disposedManaged.session })
          ).rejects.toThrow(/Invalid or unregistered DbSession instance/i);
          await expect(
            repo.listTeamChatQpmCounts({ startTime, tx: disposedManaged.session })
          ).rejects.toThrow(/Invalid or unregistered DbSession instance/i);
        } finally {
          await rawSession.endSession();
        }
      });

      it('creates records preserving string IDs and empty data, reads historical null/missing fields, and validates inputs', async () => {
        const model = getDbRuntime('mongo').bindMongoModel<TrackMongoDoc, Model<TrackMongoDoc>>(
          trackMongoCollection
        );
        const explicitId = createEntityId();
        const customCreateTime = new Date('2026-10-15T09:30:00.000Z');
        const hexLikeTeamId = createEntityId();

        const created = await repo.create({
          data: {
            _id: explicitId,
            event: TrackEnum.createApp,
            teamId: hexLikeTeamId,
            tmbId: 'member-1',
            createTime: customCreateTime,
            data: { appId: 'app-1', type: 'workflow' }
          }
        });

        expect(TrackReadSchema.parse(created)).toEqual(created);
        expect(created).toEqual({
          _id: explicitId,
          event: TrackEnum.createApp,
          teamId: hexLikeTeamId,
          tmbId: 'member-1',
          createTime: customCreateTime,
          data: { appId: 'app-1', type: 'workflow' }
        });

        // 验证字符串字段不转 ObjectId、省略字段不落 null、versionKey 为 false
        const rawDoc = await model.collection.findOne({ _id: new Types.ObjectId(explicitId) });
        expect(rawDoc).not.toBeNull();
        expect(typeof rawDoc?.teamId).toBe('string');
        expect(rawDoc?.teamId).toBe(hexLikeTeamId);
        expect(typeof rawDoc?.tmbId).toBe('string');
        expect(Object.hasOwn(rawDoc!, 'uid')).toBe(false);
        expect(Object.hasOwn(rawDoc!, 'eventId')).toBe(false);
        expect(Object.hasOwn(rawDoc!, '__v')).toBe(false);

        // 历史空对象落库省略，读取仍返回 {}
        const emptyDataTrack = await repo.create({
          data: {
            event: TrackEnum.dailyUserActive,
            uid: 'user-empty-data',
            data: {}
          }
        });
        expect(emptyDataTrack.data).toEqual({});
        const emptyDataRaw = await model.collection.findOne({
          _id: new Types.ObjectId(emptyDataTrack._id)
        });
        expect(emptyDataRaw).not.toHaveProperty('data');

        // rootkey 场景下空串 teamId/tmbId 兼容写入
        const rootKeyTrack = await repo.create({
          data: {
            event: TrackEnum.clientError,
            teamId: '',
            tmbId: '',
            data: { route: '/login', log: 'err' }
          }
        });
        expect(rootKeyTrack.teamId).toBe('');
        expect(rootKeyTrack.tmbId).toBe('');

        // 历史缺失/null 字段在 ReadSchema 边界安全归一，结构损坏行触发 DbRecordCorruptedError
        const legacyMissingDataId = new Types.ObjectId();
        const legacyNullFieldsId = new Types.ObjectId();
        await ctx.insertRawRow({
          table: TrackCollectionName,
          row: {
            _id: legacyMissingDataId,
            event: TrackEnum.dailyUserActive,
            uid: 'legacy-u1',
            createTime: customCreateTime
          }
        });
        await ctx.insertRawRow({
          table: TrackCollectionName,
          row: {
            _id: legacyNullFieldsId,
            event: TrackEnum.login,
            eventId: null,
            uid: null,
            teamId: null,
            tmbId: null,
            createTime: null,
            data: null,
            __v: 0
          }
        });

        const parsedMissing = TrackReadSchema.parse(
          await model.collection.findOne({ _id: legacyMissingDataId })
        );
        expect(parsedMissing).toEqual({
          _id: legacyMissingDataId.toHexString(),
          event: TrackEnum.dailyUserActive,
          uid: 'legacy-u1',
          createTime: customCreateTime,
          data: {}
        });

        const parsedNull = TrackReadSchema.parse(
          await model.collection.findOne({ _id: legacyNullFieldsId })
        );
        expect(parsedNull.data).toEqual({});
        expect(parsedNull.eventId).toBeUndefined();
        expect(parsedNull.uid).toBeUndefined();
        expect(parsedNull.teamId).toBeUndefined();
        expect(parsedNull.tmbId).toBeUndefined();
        expect(parsedNull.createTime).toBeUndefined();

        expect(() =>
          TrackReadSchema.parse({
            _id: new Types.ObjectId(),
            event: TrackEnum.login,
            data: 'corrupted-string-data'
          })
        ).toThrow();
        expect(() =>
          TrackReadSchema.parse({
            _id: new Types.ObjectId(),
            event: TrackEnum.login,
            createTime: '2026-10-15T00:00:00.000Z',
            data: {}
          })
        ).toThrow();

        // 严格写契约拒绝非法 _id / 空 eventId / NaN createTime
        await expect(
          repo.create({
            data: { _id: 'bad-id', event: TrackEnum.login, uid: 'u1', data: {} }
          })
        ).rejects.toThrow();
        await expect(
          repo.create({
            data: {
              event: TrackEnum.shareBrandExposure,
              eventId: '',
              teamId: 't1',
              data: {}
            }
          })
        ).rejects.toThrow();
        await expect(
          repo.create({
            data: {
              event: TrackEnum.login,
              uid: 'u1',
              createTime: new Date(Number.NaN),
              data: {}
            }
          })
        ).rejects.toThrow();
      });

      it('maps shareBrandExposure partial unique E11000 with business constraint and distinguishes _id conflicts', async () => {
        const first = await repo.create({
          data: {
            event: TrackEnum.shareBrandExposure,
            eventId: 'exposure-abc',
            teamId: 'team-1',
            data: { appId: 'app-1', shareId: 'share-1' }
          }
        });

        // 重复曝光 eventId 抛 DbUniqueConflictError 且精确携带曝光唯一约束名
        const dupExposureErr = await repo
          .create({
            data: {
              event: TrackEnum.shareBrandExposure,
              eventId: 'exposure-abc',
              teamId: 'team-1',
              data: { appId: 'app-1', shareId: 'share-1' }
            }
          })
          .catch((error: unknown) => error);
        expect(dupExposureErr).toBeInstanceOf(DbUniqueConflictError);
        expect((dupExposureErr as DbUniqueConflictError).table).toBe(TrackCollectionName);
        expect((dupExposureErr as DbUniqueConflictError).constraint).toBe(
          TRACK_SHARE_BRAND_EXPOSURE_UNIQUE_CONSTRAINT
        );

        // 缺少 eventId 的历史曝光记录和点击事件不受部分唯一索引限制
        await repo.create({
          data: { event: TrackEnum.shareBrandExposure, teamId: 'team-1', data: {} }
        });
        await repo.create({
          data: { event: TrackEnum.shareBrandExposure, teamId: 'team-1', data: {} }
        });
        await repo.create({
          data: {
            event: TrackEnum.shareBrandClick,
            eventId: 'exposure-abc',
            teamId: 'team-1',
            data: {}
          }
        });
        await repo.create({
          data: {
            event: TrackEnum.shareBrandClick,
            eventId: 'exposure-abc',
            teamId: 'team-1',
            data: {}
          }
        });

        // _id 主键冲突仍映射 DbUniqueConflictError，但不携带曝光唯一约束名
        const pkErr = await repo
          .create({
            data: {
              _id: first._id,
              event: TrackEnum.shareBrandExposure,
              eventId: 'exposure-distinct',
              teamId: 'team-1',
              data: {}
            }
          })
          .catch((error: unknown) => error);
        expect(pkErr).toBeInstanceOf(DbUniqueConflictError);
        expect((pkErr as DbUniqueConflictError).table).toBe(TrackCollectionName);
        expect((pkErr as DbUniqueConflictError).constraint).not.toBe(
          TRACK_SHARE_BRAND_EXPOSURE_UNIQUE_CONSTRAINT
        );

        // 直接通过 create 写入重复 workflowBuilderClick 小时桶也精确携带对应业务唯一约束名
        const clickHour = new Date('2026-10-27T09:00:00.000Z');
        await repo.create({
          data: {
            event: TrackEnum.workflowBuilderClick,
            createTime: clickHour,
            data: { count: 1 }
          }
        });
        const dupClickErr = await repo
          .create({
            data: {
              event: TrackEnum.workflowBuilderClick,
              createTime: clickHour,
              data: { count: 1 }
            }
          })
          .catch((error: unknown) => error);
        expect(dupClickErr).toBeInstanceOf(DbUniqueConflictError);
        expect((dupClickErr as DbUniqueConflictError).table).toBe(TrackCollectionName);
        expect((dupClickErr as DbUniqueConflictError).constraint).toBe(
          TRACK_WORKFLOW_BUILDER_CLICK_UNIQUE_CONSTRAINT
        );
      });

      it('atomically flushes all 3 counter events across batches, prevents $ injection, and handles concurrent click races', async () => {
        const model = getDbRuntime('mongo').bindMongoModel<TrackMongoDoc, Model<TrackMongoDoc>>(
          trackMongoCollection
        );
        const clickHour1 = new Date('2026-10-27T10:00:00.000Z');
        const clickHour2 = new Date('2026-10-27T11:00:00.000Z');
        const searchBucket = new Date('2026-10-27T10:20:00.000Z');
        const qpmBucket = new Date('2026-10-27T10:23:00.000Z');
        const dollarTeamId = '$dollarTeam';
        const dollarDatasetId = '$dollarDataset';

        await repo.flushCountBatch({ items: [] });
        expect(await model.countDocuments()).toBe(0);

        await repo.flushCountBatch({
          items: [
            { event: TrackEnum.workflowBuilderClick, count: 2, createTime: clickHour1 },
            { event: TrackEnum.workflowBuilderClick, count: 1, createTime: clickHour2 },
            {
              event: TrackEnum.datasetSearch,
              count: 3,
              teamId: dollarTeamId,
              datasetId: dollarDatasetId,
              createTime: searchBucket
            },
            {
              event: TrackEnum.teamChatQPM,
              count: 4,
              teamId: dollarTeamId,
              createTime: qpmBucket
            }
          ]
        });

        await repo.flushCountBatch({
          items: [
            { event: TrackEnum.workflowBuilderClick, count: 5, createTime: clickHour1 },
            {
              event: TrackEnum.datasetSearch,
              count: 2,
              teamId: dollarTeamId,
              datasetId: dollarDatasetId,
              createTime: searchBucket
            },
            {
              event: TrackEnum.teamChatQPM,
              count: 6,
              teamId: dollarTeamId,
              createTime: qpmBucket
            }
          ]
        });

        const clickDocs = await model.collection
          .find({ event: TrackEnum.workflowBuilderClick })
          .sort({ createTime: 1 })
          .toArray();
        expect(clickDocs).toHaveLength(2);
        expect(clickDocs[0]?.data).toEqual({ count: 7 });
        expect(clickDocs[1]?.data).toEqual({ count: 1 });

        const searchDoc = await model.collection.findOne({ event: TrackEnum.datasetSearch });
        expect(searchDoc?.teamId).toBe(dollarTeamId);
        expect(searchDoc?.createTime).toEqual(searchBucket);
        expect(searchDoc?.data).toEqual({ datasetId: dollarDatasetId, count: 5 });

        const qpmDoc = await model.collection.findOne({ event: TrackEnum.teamChatQPM });
        expect(qpmDoc?.teamId).toBe(dollarTeamId);
        expect(qpmDoc?.createTime).toEqual(qpmBucket);
        expect(qpmDoc?.data).toEqual({ requestCount: 10 });

        // 并发刷新同一小时 workflowBuilderClick 桶收敛到单文档且计数精确合并
        const raceHour = new Date('2026-10-27T15:00:00.000Z');
        await Promise.all(
          Array.from({ length: 6 }, () =>
            repo.flushCountBatch({
              items: [{ event: TrackEnum.workflowBuilderClick, count: 1, createTime: raceHour }]
            })
          )
        );
        const raceDocs = await model.collection
          .find({ event: TrackEnum.workflowBuilderClick, createTime: raceHour })
          .toArray();
        expect(raceDocs).toHaveLength(1);
        expect(raceDocs[0]?.data).toEqual({ count: 6 });
      });

      it('retries only failed workflowBuilderClick ops on partial E11000, maps active-tx conflicts, and preserves mixed bulk errors', async () => {
        const model = getDbRuntime('mongo').bindMongoModel<TrackMongoDoc, Model<TrackMongoDoc>>(
          trackMongoCollection
        );
        const clickHour = new Date('2026-10-28T08:00:00.000Z');
        const qpmBucket = new Date('2026-10-28T08:01:00.000Z');

        // 1. 构造真实无序 bulkWrite E11000 错误，验证仅重试 index=1 的 workflowBuilderClick 而不重加 index=0 的 QPM
        await repo.create({
          data: {
            event: TrackEnum.workflowBuilderClick,
            createTime: clickHour,
            data: { count: 1 }
          }
        });
        let realPartialDupError: unknown;
        try {
          await model.bulkWrite<TrackMongoDoc & { 'data.requestCount'?: number }>(
            [
              {
                updateOne: {
                  filter: {
                    event: TrackEnum.teamChatQPM,
                    teamId: 't-partial',
                    createTime: qpmBucket
                  },
                  update: {
                    $setOnInsert: {
                      event: TrackEnum.teamChatQPM,
                      teamId: 't-partial',
                      createTime: qpmBucket
                    },
                    $inc: { 'data.requestCount': 3 }
                  },
                  upsert: true
                }
              },
              {
                insertOne: {
                  document: {
                    _id: new Types.ObjectId(),
                    event: TrackEnum.workflowBuilderClick,
                    createTime: clickHour,
                    data: { count: 2 }
                  }
                }
              }
            ],
            { ordered: false }
          );
        } catch (error) {
          realPartialDupError = error;
        }
        expect(realPartialDupError).toBeDefined();
        expect(isPureMongoDuplicateKeyBulkError(realPartialDupError)).toBe(true);

        const bulkSpy = vi.spyOn(model, 'bulkWrite').mockRejectedValueOnce(realPartialDupError);
        try {
          await repo.flushCountBatch({
            items: [
              {
                event: TrackEnum.teamChatQPM,
                teamId: 't-partial',
                count: 3,
                createTime: qpmBucket
              },
              { event: TrackEnum.workflowBuilderClick, count: 2, createTime: clickHour }
            ]
          });
          expect(bulkSpy).toHaveBeenCalledTimes(2);
          // 第二次重试仅包含 index=1 的 workflowBuilderClick，绝不重发 teamChatQPM
          expect(bulkSpy.mock.calls[1]?.[0]).toHaveLength(1);
          const clickDoc = await model.collection.findOne({
            event: TrackEnum.workflowBuilderClick,
            createTime: clickHour
          });
          expect(clickDoc?.data).toEqual({ count: 3 });
        } finally {
          bulkSpy.mockRestore();
        }

        // 1b. 若批量 E11000 仅含目标索引冲突而缺少 writeErrors 下标，绝不整批回放以免重复 $inc
        let realSingleInsertDupError: unknown;
        try {
          await model.collection.insertOne({
            _id: new Types.ObjectId(),
            event: TrackEnum.workflowBuilderClick,
            createTime: clickHour,
            data: { count: 1 }
          });
        } catch (error) {
          realSingleInsertDupError = error;
        }
        expect(realSingleInsertDupError).toBeDefined();
        const unindexedBulkSpy = vi
          .spyOn(model, 'bulkWrite')
          .mockRejectedValueOnce(realSingleInsertDupError);
        try {
          const unindexedErr = await repo
            .flushCountBatch({
              items: [{ event: TrackEnum.workflowBuilderClick, count: 1, createTime: clickHour }]
            })
            .catch((error: unknown) => error);
          expect(unindexedBulkSpy).toHaveBeenCalledTimes(1);
          expect(unindexedErr).toBeInstanceOf(DbUniqueConflictError);
          expect((unindexedErr as DbUniqueConflictError).constraint).toBe(
            TRACK_WORKFLOW_BUILDER_CLICK_UNIQUE_CONSTRAINT
          );
        } finally {
          unindexedBulkSpy.mockRestore();
        }

        // 2. 活跃事务内触发 E11000 绝不复用已中止会话重试，立即映射为 DbTransactionConflictError
        const txConflictHour = new Date('2026-10-28T09:00:00.000Z');
        const txSpy = vi.spyOn(model, 'bulkWrite').mockRejectedValue(realPartialDupError);
        try {
          await expect(
            runInTransaction(
              async (tx) => {
                await repo.flushCountBatch({
                  items: [
                    {
                      event: TrackEnum.workflowBuilderClick,
                      count: 1,
                      createTime: txConflictHour
                    }
                  ],
                  tx
                });
              },
              { maxConflictRetries: 0 }
            )
          ).rejects.toBeInstanceOf(DbTransactionConflictError);
          expect(txSpy).toHaveBeenCalledTimes(1);
        } finally {
          txSpy.mockRestore();
        }

        // 3. 真实无序 bulkWrite 混入 E11000 + CastError（混合批量错误）绝不能被误判为纯唯一冲突或吞错
        let realMixedBulkError: unknown;
        try {
          await Reflect.apply(model.bulkWrite, model, [
            [
              {
                insertOne: {
                  document: {
                    _id: new Types.ObjectId(),
                    event: TrackEnum.workflowBuilderClick,
                    createTime: clickHour,
                    data: { count: 1 }
                  }
                }
              },
              {
                insertOne: {
                  document: {
                    _id: new Types.ObjectId(),
                    event: TrackEnum.workflowBuilderClick,
                    createTime: 'not-a-valid-date',
                    data: { count: 1 }
                  }
                }
              }
            ],
            { ordered: false }
          ]);
        } catch (error) {
          realMixedBulkError = error;
        }
        expect(realMixedBulkError).toBeDefined();
        expect(isPureMongoDuplicateKeyBulkError(realMixedBulkError)).toBe(false);

        const mixedSpy = vi.spyOn(model, 'bulkWrite').mockRejectedValueOnce(realMixedBulkError);
        try {
          const caught = await repo
            .flushCountBatch({
              items: [{ event: TrackEnum.workflowBuilderClick, count: 1, createTime: clickHour }]
            })
            .catch((error: unknown) => error);
          expect(caught).toBe(realMixedBulkError);
        } finally {
          mixedSpy.mockRestore();
        }

        // 4. 事务提交与回滚闭环验证
        const txCommitBucket = new Date('2026-10-28T10:00:00.000Z');
        const txRollbackBucket = new Date('2026-10-28T11:00:00.000Z');
        await runInTransaction(async (tx) => {
          await repo.flushCountBatch({
            items: [
              {
                event: TrackEnum.teamChatQPM,
                teamId: 'tx-team',
                count: 9,
                createTime: txCommitBucket
              }
            ],
            tx
          });
        });
        expect(
          await model.collection.findOne({
            event: TrackEnum.teamChatQPM,
            teamId: 'tx-team',
            createTime: txCommitBucket
          })
        ).toMatchObject({ data: { requestCount: 9 } });

        await expect(
          runInTransaction(async (tx) => {
            await repo.flushCountBatch({
              items: [
                {
                  event: TrackEnum.teamChatQPM,
                  teamId: 'tx-team',
                  count: 11,
                  createTime: txRollbackBucket
                }
              ],
              tx
            });
            throw new Error('rollback flushCountBatch');
          })
        ).rejects.toThrow('rollback flushCountBatch');
        expect(
          await model.collection.findOne({
            event: TrackEnum.teamChatQPM,
            teamId: 'tx-team',
            createTime: txRollbackBucket
          })
        ).toBeNull();
      });

      it('lists teamChatQpmCounts with useReadReplica/tx routing, Warn & Skip on corrupted rows, and verifies QPM partial IXSCAN explain', async () => {
        const model = getDbRuntime('mongo').bindMongoModel<TrackMongoDoc, Model<TrackMongoDoc>>(
          trackMongoCollection
        );
        const startTime = new Date('2026-11-10T00:00:00.000Z');

        // 写入 30 条窗口之前的 QPM 记录与非 QPM 干扰记录，确保查询优化器真实选择部分 QPM 索引
        const historicalDocs = Array.from({ length: 30 }, (_, index) => ({
          _id: new Types.ObjectId(),
          event: TrackEnum.teamChatQPM,
          teamId: `old-team-${index}`,
          createTime: new Date(startTime.getTime() - (index + 1) * 60_000),
          data: { requestCount: index + 1 }
        }));
        await model.collection.insertMany([
          ...historicalDocs,
          {
            _id: new Types.ObjectId(),
            event: TrackEnum.datasetSearch,
            teamId: 'other-team',
            createTime: new Date('2026-11-10T01:00:00.000Z'),
            data: { datasetId: 'ds-1', count: 99 }
          },
          {
            _id: new Types.ObjectId(),
            event: TrackEnum.teamChatQPM,
            teamId: 'team-in-window-1',
            createTime: new Date('2026-11-10T00:00:00.000Z'),
            data: { requestCount: 12 }
          },
          {
            _id: new Types.ObjectId(),
            event: TrackEnum.teamChatQPM,
            teamId: 'team-in-window-2',
            createTime: new Date('2026-11-10T00:05:00.000Z'),
            data: { requestCount: 120 }
          },
          {
            _id: new Types.ObjectId(),
            event: TrackEnum.teamChatQPM,
            teamId: 'team-missing-count',
            createTime: new Date('2026-11-10T00:10:00.000Z'),
            data: {}
          },
          {
            _id: new Types.ObjectId(),
            event: TrackEnum.teamChatQPM,
            teamId: 'team-corrupted-count',
            createTime: new Date('2026-11-10T00:15:00.000Z'),
            data: { requestCount: 'not-a-number' }
          }
        ]);

        const aggSpy = vi.spyOn(model, 'aggregate');
        let capturedAgg: ReturnType<typeof model.aggregate> | undefined;
        let results!: Awaited<ReturnType<typeof repo.listTeamChatQpmCounts>>;
        try {
          results = await repo.listTeamChatQpmCounts({
            startTime,
            useReadReplica: true
          });
          const firstCall = aggSpy.mock.results[0];
          if (firstCall?.type === 'return') {
            capturedAgg = firstCall.value;
          }
        } finally {
          aggSpy.mockRestore();
        }

        expect(results.map((item) => item.qpm).sort((a, b) => a - b)).toEqual([0, 12, 120]);
        expect(results.every((item) => item.count === 1)).toBe(true);

        expect(capturedAgg).toBeDefined();
        if (capturedAgg === undefined) {
          throw new Error('Expected model.aggregate to return an Aggregate instance');
        }
        expect(capturedAgg.options).toMatchObject({
          allowDiskUse: true,
          readPreference: 'secondaryPreferred'
        });

        // 真实 MongoDB explain 验证命中部分 QPM 索引 event_1_createTime_-1_data.requestCount_1，零 COLLSCAN 与零 SORT
        const rawExplain: unknown = await capturedAgg.explain('executionStats');
        const inspected = inspectMongoExplainResult(rawExplain);
        expect(inspected.hasCollscan).toBe(false);
        expect(inspected.hasSort).toBe(false);
        expect(inspected.usesIndex('event_1_createTime_-1_data.requestCount_1')).toBe(true);

        // 活跃事务内忽略 useReadReplica 强制走主库并读己之写
        await runInTransaction(async (tx) => {
          await repo.flushCountBatch({
            items: [
              {
                event: TrackEnum.teamChatQPM,
                teamId: 'tx-qpm-team',
                count: 500,
                createTime: new Date('2026-11-10T02:00:00.000Z')
              }
            ],
            tx
          });

          const txAggSpy = vi.spyOn(model, 'aggregate');
          let capturedTxAgg: ReturnType<typeof model.aggregate> | undefined;
          let txRows!: Awaited<ReturnType<typeof repo.listTeamChatQpmCounts>>;
          try {
            txRows = await repo.listTeamChatQpmCounts({
              startTime,
              useReadReplica: true,
              tx
            });
            const txResult = txAggSpy.mock.results[0];
            if (txResult?.type === 'return') {
              capturedTxAgg = txResult.value;
            }
          } finally {
            txAggSpy.mockRestore();
          }

          expect(txRows.some((item) => item.qpm === 500)).toBe(true);
          expect(capturedTxAgg?.options).toMatchObject({ allowDiskUse: true });
          expect(capturedTxAgg?.options?.readPreference).toBeUndefined();
          expect(capturedTxAgg?.options?.session).toBeDefined();
        });

        await expect(
          repo.listTeamChatQpmCounts({ startTime: new Date(Number.NaN) })
        ).rejects.toThrow();
      });
    });
  }
});
