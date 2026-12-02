import { Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  MongoExplainStatsSchema,
  assertLegacyMongoIndexUpgradeInPlace,
  collectMongoWinningPlanStages,
  createContractBackends,
  createHybridOceanBaseMongoTestHarness,
  createMongoTestHarness,
  getCurrentMongoServerTime,
  getMongoServerTime,
  isMongoIndexScanStage,
  type ContractBackendContext
} from '@fastgpt/dal/db/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { CountLimitRepoToken } from '@fastgpt/dal/db/repos/countLimit/repo';
import {
  COUNT_LIMIT_TTL_MS,
  DEFAULT_COUNT_LIMIT_DELETE_BATCH_LIMIT
} from '@fastgpt/dal/db/repos/countLimit/repo.type';
import {
  CountLimitCollectionName,
  countLimitMongoCollection,
  type CountLimitMongoDoc
} from '../../../../db/repos/countLimit/mongo/schema';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * 构造相对真实墙钟未来 1 小时的基准时间，仅用于大批量 `deleteExpiredBefore({ before })` 分批测试，
 * 避免后台 30 天 TTL 巡检干扰夹具。
 */
const createLogicalBaseTime = () => new Date(Date.now() + 60 * 60 * 1000);

describe('CountLimitRepository Phase 1A dialect & contract backend guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('fails closed with DbConfigurationError under pure oceanbase dialect without fallbackMongo', () => {
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt'
    });

    const repo = injectRepo(CountLimitRepoToken);
    const expiredBefore = new Date(createLogicalBaseTime().getTime() - COUNT_LIMIT_TTL_MS);

    expect(() => repo.findById({ id: createEntityId() })).toThrow(DbConfigurationError);
    expect(() => repo.findByTypeAndKey({ type: 'notice:30PercentPoints', key: 'team-1' })).toThrow(
      /CountLimitRepository/
    );
    expect(() => repo.findByKey({ key: 'team-1' })).toThrow(DbConfigurationError);
    expect(() =>
      repo.tryIncrement({
        data: {
          type: 'notice:30PercentPoints',
          key: 'team-1',
          delta: 1,
          maxCount: 3,
          ttlMs: COUNT_LIMIT_TTL_MS
        }
      })
    ).toThrow(DbConfigurationError);
    expect(() => repo.deleteByKey({ key: 'team-1' })).toThrow(DbConfigurationError);
    expect(() => repo.deleteExpiredBefore({ before: expiredBefore })).toThrow(DbConfigurationError);
  });

  it('registers only mongo backend in Phase 1A even when FASTGPT_TEST_REQUIRED_OCEANBASE=1', () => {
    const backends = createContractBackends({
      mongoCollections: [countLimitMongoCollection],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(backends.map((entry) => entry.name)).toEqual(['mongo']);
  });
});

describe('CountLimitRepository live contract (Phase 1A MongoDB)', () => {
  // Phase 1A 显式省略 oceanBaseTables / oceanBaseDdls，避免 CI 开启 SeekDB 强门禁时误报。
  const backends = createContractBackends({
    mongoCollections: [countLimitMongoCollection]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(CountLimitRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      });

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      it('handles CRUD lookups, ID normalization, server-clock ttlMs filtering, legacy whitespace key read/delete, and strict write validation', async () => {
        const serverBefore = await getCurrentMongoServerTime(countLimitMongoCollection);
        const idA = createEntityId();
        const idB = createEntityId();

        const createdA = await repo.tryIncrement({
          data: {
            _id: idA.toUpperCase(),
            type: 'notice:30PercentPoints',
            key: 'team-crud',
            delta: 1,
            maxCount: 3,
            ttlMs: COUNT_LIMIT_TTL_MS
          }
        });
        const serverAfter = await getCurrentMongoServerTime(countLimitMongoCollection);
        expect(createdA).not.toBeNull();
        expect(createdA?._id).toBe(idA);
        expect(createdA?.type).toBe('notice:30PercentPoints');
        expect(createdA?.key).toBe('team-crud');
        expect(createdA?.count).toBe(1);
        expect(createdA!.createTime.getTime()).toBeGreaterThanOrEqual(
          serverBefore.getTime() - 1_000
        );
        expect(createdA!.createTime.getTime()).toBeLessThanOrEqual(serverAfter.getTime() + 1_000);

        const createdB = await repo.tryIncrement({
          data: {
            _id: idB,
            type: 'notice:10PercentPoints',
            key: 'team-crud',
            delta: 2,
            maxCount: 5,
            ttlMs: COUNT_LIMIT_TTL_MS
          }
        });
        expect(createdB?.count).toBe(2);

        await repo.tryIncrement({
          data: {
            type: 'notice:30PercentPoints',
            key: 'team-other',
            delta: 1,
            maxCount: 3,
            ttlMs: COUNT_LIMIT_TTL_MS
          }
        });

        expect(await repo.findById({ id: idA.toUpperCase() })).toEqual(createdA);
        expect(await repo.findById({ id: 'invalid-id' })).toBeNull();
        expect(await repo.findById({ id: createEntityId() })).toBeNull();

        // 按数据库服务端时钟做 ttlMs 过滤：刚创建记录在 60s 窗口内可见；把 createTime 回拨 2 分钟后在 60s 窗口内被过滤
        expect(
          await repo.findByTypeAndKey({
            type: 'notice:30PercentPoints',
            key: 'team-crud',
            ttlMs: 60_000
          })
        ).toEqual(createdA);
        expect(await repo.findByKey({ key: 'team-crud', ttlMs: 60_000 })).toEqual([
          createdB,
          createdA
        ]);

        const staleCreateTime = new Date(serverAfter.getTime() - 120_000);
        const boundModel = getDbRuntime().bindMongoModel<
          CountLimitMongoDoc,
          Model<CountLimitMongoDoc>
        >(countLimitMongoCollection);
        await boundModel.updateOne(
          { _id: new Types.ObjectId(idA) },
          { $set: { createTime: staleCreateTime } }
        );
        expect(
          await repo.findByTypeAndKey({
            type: 'notice:30PercentPoints',
            key: 'team-crud',
            ttlMs: 60_000
          })
        ).toBeNull();
        expect(await repo.findByKey({ key: 'team-crud', ttlMs: 60_000 })).toEqual([createdB]);

        expect(await repo.findByTypeAndKey({ type: '', key: 'team-crud' })).toBeNull();
        expect(await repo.findByTypeAndKey({ type: 'notice:30PercentPoints', key: '' })).toBeNull();
        expect(await repo.findByKey({ key: '' })).toEqual([]);

        // 兼容历史旧版写入的纯空白 key（如 '   '）：按 _id / type+key / key 均可正常读出并显式清理，不报 DB_RECORD_CORRUPTED
        const legacyBlankKeyId = createEntityId();
        await ctx.insertRawRow({
          table: CountLimitCollectionName,
          row: {
            _id: new Types.ObjectId(legacyBlankKeyId),
            type: 'notice:30PercentPoints',
            key: '   ',
            count: 2,
            createTime: serverAfter
          }
        });
        const expectedLegacyBlankRow = {
          _id: legacyBlankKeyId,
          type: 'notice:30PercentPoints',
          key: '   ',
          count: 2,
          createTime: serverAfter
        };
        expect(await repo.findById({ id: legacyBlankKeyId })).toEqual(expectedLegacyBlankRow);
        expect(await repo.findByTypeAndKey({ type: 'notice:30PercentPoints', key: '   ' })).toEqual(
          expectedLegacyBlankRow
        );
        expect(await repo.findByKey({ key: '   ' })).toEqual([expectedLegacyBlankRow]);
        expect(await repo.deleteByKey({ key: '   ' })).toBe(1);
        expect(await repo.findById({ id: legacyBlankKeyId })).toBeNull();

        // 写校验仍严格拒绝空串、纯空白 type/key、非正 delta 及非正整数 ttlMs
        await expect(
          repo.tryIncrement({
            data: {
              type: '',
              key: 'team-crud',
              delta: 1,
              maxCount: 3,
              ttlMs: COUNT_LIMIT_TTL_MS
            }
          })
        ).rejects.toThrow();
        await expect(
          repo.tryIncrement({
            data: {
              type: '   ',
              key: 'team-crud',
              delta: 1,
              maxCount: 3,
              ttlMs: COUNT_LIMIT_TTL_MS
            }
          })
        ).rejects.toThrow();
        await expect(
          repo.tryIncrement({
            data: {
              type: 'notice:30PercentPoints',
              key: '   ',
              delta: 1,
              maxCount: 3,
              ttlMs: COUNT_LIMIT_TTL_MS
            }
          })
        ).rejects.toThrow();
        await expect(
          repo.tryIncrement({
            data: {
              type: 'notice:30PercentPoints',
              key: 'team-crud',
              delta: 0,
              maxCount: 3,
              ttlMs: COUNT_LIMIT_TTL_MS
            }
          })
        ).rejects.toThrow();
        for (const badTtl of [0, -1_000, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
          await expect(
            repo.tryIncrement({
              data: {
                type: 'notice:30PercentPoints',
                key: 'team-crud',
                delta: 1,
                maxCount: 3,
                ttlMs: badTtl
              }
            })
          ).rejects.toThrow();
        }

        // deleteByKey 忽略空串，精准删除目标 key 全部记录并保留其他 key
        expect(await repo.deleteByKey({ key: '' })).toBe(0);
        expect(await repo.deleteByKey({ key: 'team-crud' })).toBe(2);
        expect(await repo.findByKey({ key: 'team-crud' })).toEqual([]);
        expect(
          await repo.findByTypeAndKey({ type: 'notice:30PercentPoints', key: 'team-other' })
        ).not.toBeNull();

        // 以 `$` 开头的 type/key 在聚合管道 upsert 写入中按字面值保存，防止 `$` 字段路径注入
        const literalRow = await repo.tryIncrement({
          data: {
            type: '$createTime',
            key: '$$NOW',
            delta: 1,
            maxCount: 3,
            ttlMs: COUNT_LIMIT_TTL_MS
          }
        });
        expect(literalRow?.type).toBe('$createTime');
        expect(literalRow?.key).toBe('$$NOW');
        expect(await repo.findByTypeAndKey({ type: '$createTime', key: '$$NOW' })).toEqual(
          literalRow
        );
      });

      it('fails fast on corrupted single rows and warns & skips corrupted rows in findByKey', async () => {
        const serverNow = await getCurrentMongoServerTime(countLimitMongoCollection);
        const shortTtlMs = 60_000;

        const valid = await repo.tryIncrement({
          data: {
            type: 'notice:30PercentPoints',
            key: 'team-corrupt-list',
            delta: 1,
            maxCount: 3,
            ttlMs: shortTtlMs
          }
        });
        expect(valid).not.toBeNull();

        const corruptedRows: Array<{ type: string; key: string; raw: Record<string, unknown> }> = [
          {
            type: 'notice:nullDate',
            key: 'team-corrupt-list',
            raw: { type: 'notice:nullDate', key: 'team-corrupt-list', count: 1, createTime: null }
          },
          {
            type: 'notice:emptyDate',
            key: 'team-corrupt-single',
            raw: { type: 'notice:emptyDate', key: 'team-corrupt-single', count: 1, createTime: '' }
          },
          {
            type: 'notice:badDate',
            key: 'team-corrupt-single',
            raw: {
              type: 'notice:badDate',
              key: 'team-corrupt-single',
              count: 1,
              createTime: 'not-a-date'
            }
          },
          {
            type: 'notice:stringIsoDate',
            key: 'team-corrupt-list',
            raw: {
              type: 'notice:stringIsoDate',
              key: 'team-corrupt-list',
              count: 1,
              createTime: serverNow.toISOString()
            }
          },
          {
            type: 'notice:badCount',
            key: 'team-corrupt-single',
            raw: {
              type: 'notice:badCount',
              key: 'team-corrupt-single',
              count: 'bad',
              createTime: serverNow
            }
          },
          {
            type: '',
            key: 'team-corrupt-empty-type',
            raw: {
              type: '',
              key: 'team-corrupt-empty-type',
              count: 1,
              createTime: serverNow
            }
          }
        ];

        const badNullDateId = createEntityId();
        await ctx.insertRawRow({
          table: CountLimitCollectionName,
          row: { _id: new Types.ObjectId(badNullDateId), ...corruptedRows[0].raw }
        });

        // findByKey Warn & Skip：保留有效记录，跳过坏行
        const listResult = await repo.findByKey({ key: 'team-corrupt-list' });
        expect(listResult).toEqual([valid]);

        // 单行读与 tryIncrement 均走 Fail-Fast 抛 DbRecordCorruptedError
        await expect(repo.findById({ id: badNullDateId })).rejects.toBeInstanceOf(
          DbRecordCorruptedError
        );
        await expect(
          repo.findByTypeAndKey({ type: 'notice:nullDate', key: 'team-corrupt-list' })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);
        await expect(
          repo.tryIncrement({
            data: {
              type: 'notice:nullDate',
              key: 'team-corrupt-list',
              delta: 1,
              maxCount: 3,
              ttlMs: shortTtlMs
            }
          })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);

        for (const item of corruptedRows.slice(1)) {
          const badId = createEntityId();
          await ctx.insertRawRow({
            table: CountLimitCollectionName,
            row: { _id: new Types.ObjectId(badId), ...item.raw }
          });

          await expect(repo.findById({ id: badId })).rejects.toBeInstanceOf(DbRecordCorruptedError);
          if (item.type.length > 0) {
            await expect(
              repo.findByTypeAndKey({ type: item.type, key: item.key })
            ).rejects.toBeInstanceOf(DbRecordCorruptedError);
            await expect(
              repo.findByTypeAndKey({
                type: item.type,
                key: item.key,
                ttlMs: shortTtlMs
              })
            ).rejects.toBeInstanceOf(DbRecordCorruptedError);
            await expect(
              repo.tryIncrement({
                data: {
                  type: item.type,
                  key: item.key,
                  delta: 1,
                  maxCount: 3,
                  ttlMs: shortTtlMs
                }
              })
            ).rejects.toBeInstanceOf(DbRecordCorruptedError);
            await expect(
              runInTransaction((tx) =>
                repo.tryIncrement({
                  data: {
                    type: item.type,
                    key: item.key,
                    delta: 1,
                    maxCount: 3,
                    ttlMs: shortTtlMs
                  },
                  tx
                })
              )
            ).rejects.toBeInstanceOf(DbRecordCorruptedError);
          }
        }

        // ISO 字符串 createTime 在 findByKey（无论是否带 ttlMs）均被统一跳过，避免列表与单条口径相反
        expect(
          await repo.findByKey({
            key: 'team-corrupt-list',
            ttlMs: shortTtlMs
          })
        ).toEqual([valid]);

        // 已过期（超过 shortTtlMs 但仍在 30d Mongo TTL 内）且 count 损坏的记录不得被重置覆写
        const expiredCorruptTime = new Date(serverNow.getTime() - shortTtlMs - 10_000);
        const expiredBadCountId = createEntityId();
        await ctx.insertRawRow({
          table: CountLimitCollectionName,
          row: {
            _id: new Types.ObjectId(expiredBadCountId),
            type: 'notice:expiredBadCount',
            key: 'team-corrupt-expired',
            count: 'bad',
            createTime: expiredCorruptTime
          }
        });

        await expect(
          repo.tryIncrement({
            data: {
              type: 'notice:expiredBadCount',
              key: 'team-corrupt-expired',
              delta: 1,
              maxCount: 3,
              ttlMs: shortTtlMs
            }
          })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);
        await expect(
          runInTransaction((tx) =>
            repo.tryIncrement({
              data: {
                type: 'notice:expiredBadCount',
                key: 'team-corrupt-expired',
                delta: 1,
                maxCount: 3,
                ttlMs: shortTtlMs
              },
              tx
            })
          )
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);

        const boundModel = getDbRuntime().bindMongoModel<
          CountLimitMongoDoc,
          Model<CountLimitMongoDoc>
        >(countLimitMongoCollection);
        const preservedBadRow = await boundModel
          .findOne({ _id: new Types.ObjectId(expiredBadCountId) })
          .lean();
        expect(preservedBadRow?.count).toBe('bad');
        expect(preservedBadRow?.createTime).toEqual(expiredCorruptTime);

        // 数组形态与非有限数值损坏记录（过期/活跃）在非事务与事务 tryIncrement 下均不得被原子重置或递增，原值与原时间必须保持不变
        const corruptWriteProtectionCases: Array<{
          label: string;
          type: string;
          key: string;
          count: unknown;
          createTime: unknown;
        }> = [
          {
            label: 'expired array count [1]',
            type: 'notice:expiredArrayCount',
            key: 'team-corrupt-array-1',
            count: [1],
            createTime: expiredCorruptTime
          },
          {
            label: 'expired array createTime [expiredDate]',
            type: 'notice:expiredArrayDate',
            key: 'team-corrupt-array-2',
            count: 1,
            createTime: [expiredCorruptTime]
          },
          {
            label: 'active array createTime [serverNow]',
            type: 'notice:activeArrayDate',
            key: 'team-corrupt-array-3',
            count: 1,
            createTime: [serverNow]
          },
          {
            label: 'active array count [1]',
            type: 'notice:activeArrayCount',
            key: 'team-corrupt-array-4',
            count: [1],
            createTime: serverNow
          },
          {
            label: 'expired NaN count',
            type: 'notice:expiredNanCount',
            key: 'team-corrupt-nan',
            count: Number.NaN,
            createTime: expiredCorruptTime
          },
          {
            label: 'active Infinity count',
            type: 'notice:activeInfCount',
            key: 'team-corrupt-inf',
            count: Number.POSITIVE_INFINITY,
            createTime: serverNow
          }
        ];

        for (const testCase of corruptWriteProtectionCases) {
          const rowId = createEntityId();
          await ctx.insertRawRow({
            table: CountLimitCollectionName,
            row: {
              _id: new Types.ObjectId(rowId),
              type: testCase.type,
              key: testCase.key,
              count: testCase.count,
              createTime: testCase.createTime
            }
          });

          await expect(repo.findById({ id: rowId }), testCase.label).rejects.toBeInstanceOf(
            DbRecordCorruptedError
          );
          await expect(
            repo.findByTypeAndKey({ type: testCase.type, key: testCase.key }),
            testCase.label
          ).rejects.toBeInstanceOf(DbRecordCorruptedError);
          await expect(
            repo.tryIncrement({
              data: {
                type: testCase.type,
                key: testCase.key,
                delta: 1,
                maxCount: 3,
                ttlMs: shortTtlMs
              }
            }),
            `${testCase.label} (non-tx)`
          ).rejects.toBeInstanceOf(DbRecordCorruptedError);
          await expect(
            runInTransaction((tx) =>
              repo.tryIncrement({
                data: {
                  type: testCase.type,
                  key: testCase.key,
                  delta: 1,
                  maxCount: 3,
                  ttlMs: shortTtlMs
                },
                tx
              })
            ),
            `${testCase.label} (tx)`
          ).rejects.toBeInstanceOf(DbRecordCorruptedError);

          const rawPreserved = await boundModel.collection.findOne({
            _id: new Types.ObjectId(rowId)
          });
          expect(rawPreserved, testCase.label).not.toBeNull();
          if (typeof testCase.count === 'number' && Number.isNaN(testCase.count)) {
            expect(Number.isNaN(rawPreserved?.count), testCase.label).toBe(true);
          } else {
            expect(rawPreserved?.count, testCase.label).toEqual(testCase.count);
          }
          expect(rawPreserved?.createTime, testCase.label).toEqual(testCase.createTime);
        }
      });

      it('enforces maxCount rejection and server-clock $$NOW sliding-window reset while preserving _id', async () => {
        const windowTtlMs = 30 * 60 * 1000;
        const originalId = createEntityId();

        // maxCount <= 0 直接返回 null 且不落库
        expect(
          await repo.tryIncrement({
            data: {
              type: 'notice:30PercentPoints',
              key: 'team-zero-max',
              delta: 1,
              maxCount: 0,
              ttlMs: windowTtlMs
            }
          })
        ).toBeNull();
        expect(await repo.findByKey({ key: 'team-zero-max' })).toEqual([]);

        // 在同一窗口内依次递增至上限 3（保留初始 createTime）
        const first = await repo.tryIncrement({
          data: {
            _id: originalId,
            type: 'notice:30PercentPoints',
            key: 'team-window',
            delta: 1,
            maxCount: 3,
            ttlMs: windowTtlMs
          }
        });
        expect(first?._id).toBe(originalId);
        expect(first?.count).toBe(1);
        const initialCreateTime = first!.createTime;

        const second = await repo.tryIncrement({
          data: {
            type: 'notice:30PercentPoints',
            key: 'team-window',
            delta: 1,
            maxCount: 3,
            ttlMs: windowTtlMs
          }
        });
        expect(second).toEqual({
          _id: originalId,
          type: 'notice:30PercentPoints',
          key: 'team-window',
          count: 2,
          createTime: initialCreateTime
        });

        const third = await repo.tryIncrement({
          data: {
            type: 'notice:30PercentPoints',
            key: 'team-window',
            delta: 1,
            maxCount: 3,
            ttlMs: windowTtlMs
          }
        });
        expect(third?.count).toBe(3);

        // 模拟距 MongoDB 服务端窗口到期仍剩 10 分钟（createTime = serverNow - (ttlMs - 10min)）：
        // 即使不同应用实例宿主机时钟快 20 分钟，服务端 $$NOW 判定仍未过期，必须统一拒绝。
        const boundModel = getDbRuntime().bindMongoModel<
          CountLimitMongoDoc,
          Model<CountLimitMongoDoc>
        >(countLimitMongoCollection);
        const serverNowBefore = await getCurrentMongoServerTime(countLimitMongoCollection);
        await boundModel.updateOne(
          { _id: new Types.ObjectId(originalId) },
          { $set: { createTime: new Date(serverNowBefore.getTime() - windowTtlMs + 10 * 60_000) } }
        );
        expect(
          await repo.tryIncrement({
            data: {
              type: 'notice:30PercentPoints',
              key: 'team-window',
              delta: 1,
              maxCount: 3,
              ttlMs: windowTtlMs
            }
          })
        ).toBeNull();

        // 超过 MongoDB 服务端窗口（createTime = serverNow - ttlMs - 1_000）：原地重置为 delta=2、刷新 createTime 为 $$NOW 且保留原 _id
        const serverNowReset = await getCurrentMongoServerTime(countLimitMongoCollection);
        await boundModel.updateOne(
          { _id: new Types.ObjectId(originalId) },
          { $set: { createTime: new Date(serverNowReset.getTime() - windowTtlMs - 1_000) } }
        );
        const resetResult = await repo.tryIncrement({
          data: {
            _id: createEntityId(),
            type: 'notice:30PercentPoints',
            key: 'team-window',
            delta: 2,
            maxCount: 3,
            ttlMs: windowTtlMs
          }
        });
        const serverNowAfter = await getCurrentMongoServerTime(countLimitMongoCollection);
        expect(resetResult?._id).toBe(originalId);
        expect(resetResult?.count).toBe(2);
        expect(resetResult!.createTime.getTime()).toBeGreaterThanOrEqual(
          serverNowReset.getTime() - 1_000
        );
        expect(resetResult!.createTime.getTime()).toBeLessThanOrEqual(
          serverNowAfter.getTime() + 1_000
        );
        expect(await repo.findById({ id: originalId })).toEqual(resetResult);
      });

      it('enforces exact maxCount under 6-way concurrent tryIncrement contention on empty and expired slots', async () => {
        const shortTtlMs = 60_000;

        // 1. 空槽 6 路并发竞争 maxCount=3：恰好 3 路成功（1,2,3），3 路返回 null
        const emptySlotResults = await Promise.all(
          Array.from({ length: 6 }, () =>
            repo.tryIncrement({
              data: {
                type: 'notice:30PercentPoints',
                key: 'team-race-empty',
                delta: 1,
                maxCount: 3,
                ttlMs: shortTtlMs
              }
            })
          )
        );
        const emptyWinners = emptySlotResults.filter((item) => item !== null);
        expect(emptyWinners).toHaveLength(3);
        expect(emptySlotResults.filter((item) => item === null)).toHaveLength(3);
        expect(emptyWinners.map((item) => item.count).sort((a, b) => a - b)).toEqual([1, 2, 3]);
        expect(
          (await repo.findByTypeAndKey({ type: 'notice:30PercentPoints', key: 'team-race-empty' }))
            ?.count
        ).toBe(3);

        // 2. 已过期且原 count >= maxCount 的槽位 6 路并发竞争：恰好 3 路成功且全员保留原 _id
        const serverNow = await getCurrentMongoServerTime(countLimitMongoCollection);
        const staleId = createEntityId();
        await ctx.insertRawRow({
          table: CountLimitCollectionName,
          row: {
            _id: new Types.ObjectId(staleId),
            type: 'notice:30PercentPoints',
            key: 'team-race-expired',
            count: 3,
            createTime: new Date(serverNow.getTime() - shortTtlMs - 5_000)
          }
        });

        const expiredSlotResults = await Promise.all(
          Array.from({ length: 6 }, () =>
            repo.tryIncrement({
              data: {
                _id: createEntityId(),
                type: 'notice:30PercentPoints',
                key: 'team-race-expired',
                delta: 1,
                maxCount: 3,
                ttlMs: shortTtlMs
              }
            })
          )
        );
        const serverAfter = await getCurrentMongoServerTime(countLimitMongoCollection);
        const expiredWinners = expiredSlotResults.filter((item) => item !== null);
        expect(expiredWinners).toHaveLength(3);
        expect(expiredSlotResults.filter((item) => item === null)).toHaveLength(3);
        expect(expiredWinners.map((item) => item.count).sort((a, b) => a - b)).toEqual([1, 2, 3]);
        expect(new Set(expiredWinners.map((item) => item._id))).toEqual(new Set([staleId]));
        const finalStale = await repo.findById({ id: staleId });
        expect(finalStale?.count).toBe(3);
        expect(finalStale!.createTime.getTime()).toBeGreaterThanOrEqual(
          serverNow.getTime() - 1_000
        );
        expect(finalStale!.createTime.getTime()).toBeLessThanOrEqual(serverAfter.getTime() + 1_000);
      });

      it('surfaces duplicate _id conflict as DbUniqueConflictError outside and inside transactions', async () => {
        const duplicatedId = createEntityId();

        await repo.tryIncrement({
          data: {
            _id: duplicatedId,
            type: 'notice:30PercentPoints',
            key: 'team-dup-owner',
            delta: 1,
            maxCount: 3,
            ttlMs: COUNT_LIMIT_TTL_MS
          }
        });

        let nonTxError: unknown;
        try {
          await repo.tryIncrement({
            data: {
              _id: duplicatedId,
              type: 'notice:10PercentPoints',
              key: 'team-dup-non-tx',
              delta: 1,
              maxCount: 5,
              ttlMs: COUNT_LIMIT_TTL_MS
            }
          });
        } catch (error) {
          nonTxError = error;
        }
        expect(nonTxError).toBeInstanceOf(DbUniqueConflictError);
        if (nonTxError instanceof DbUniqueConflictError) {
          expect(nonTxError.code).toBe('DB_UNIQUE_CONFLICT');
          expect(nonTxError.table).toBe(CountLimitCollectionName);
        }

        let txError: unknown;
        try {
          await runInTransaction(async (tx) =>
            repo.tryIncrement({
              data: {
                _id: duplicatedId,
                type: 'notice:LackOfPoints',
                key: 'team-dup-in-tx',
                delta: 1,
                maxCount: 5,
                ttlMs: COUNT_LIMIT_TTL_MS
              },
              tx
            })
          );
        } catch (error) {
          txError = error;
        }
        expect(txError).toBeInstanceOf(DbUniqueConflictError);
        if (txError instanceof DbUniqueConflictError) {
          expect(txError.table).toBe(CountLimitCollectionName);
        }
      });

      it('supports tx commit/afterCommit/rollback, active-limit non-poisoning, and concurrent tx retry', async () => {
        const shortTtlMs = 60_000;
        const events: string[] = [];

        // 1. 事务提交与有序 afterCommit
        const committed = await runInTransaction(async (tx) => {
          const row = await repo.tryIncrement({
            data: {
              type: 'notice:30PercentPoints',
              key: 'team-tx-ok',
              delta: 3,
              maxCount: 3,
              ttlMs: shortTtlMs
            },
            tx
          });
          tx.afterCommit(() => {
            events.push(`first:${row?._id}`);
          });
          tx.afterCommit(() => {
            events.push(`second:${row?.count}`);
          });
          return row;
        });
        expect(committed?.count).toBe(3);
        expect(events).toEqual([`first:${committed?._id}`, 'second:3']);

        // 2. 活跃上限已满不触发 E11000 中毒外层事务：同事务后续写操作与 afterCommit 正常提交
        const followUpEvents: string[] = [];
        const txContendedResult = await runInTransaction(async (tx) => {
          const rejected = await repo.tryIncrement({
            data: {
              type: 'notice:30PercentPoints',
              key: 'team-tx-ok',
              delta: 1,
              maxCount: 3,
              ttlMs: shortTtlMs
            },
            tx
          });
          const followUp = await repo.tryIncrement({
            data: {
              type: 'notice:10PercentPoints',
              key: 'team-tx-ok',
              delta: 1,
              maxCount: 5,
              ttlMs: shortTtlMs
            },
            tx
          });
          tx.afterCommit(() => {
            followUpEvents.push(`followup:${followUp?.count}`);
          });
          return { rejected, followUp };
        });
        expect(txContendedResult.rejected).toBeNull();
        expect(txContendedResult.followUp?.count).toBe(1);
        expect(followUpEvents).toEqual(['followup:1']);

        // 3. 事务异常回滚：同时回滚新建记录、活跃递增与过期重置，且不触发 afterCommit
        const serverNow = await getCurrentMongoServerTime(countLimitMongoCollection);
        const staleTargetId = createEntityId();
        const staleStart = new Date(serverNow.getTime() - shortTtlMs - 5_000);
        await ctx.insertRawRow({
          table: CountLimitCollectionName,
          row: {
            _id: new Types.ObjectId(staleTargetId),
            type: 'notice:LackOfPoints',
            key: 'team-tx-rollback',
            count: 2,
            createTime: staleStart
          }
        });
        const staleTarget = await repo.findById({ id: staleTargetId });
        const abortedHook = vi.fn();

        await expect(
          runInTransaction(async (tx) => {
            await repo.tryIncrement({
              data: {
                type: 'notice:30PercentPoints',
                key: 'team-tx-rollback',
                delta: 1,
                maxCount: 3,
                ttlMs: shortTtlMs
              },
              tx
            });
            await repo.tryIncrement({
              data: {
                type: 'notice:LackOfPoints',
                key: 'team-tx-rollback',
                delta: 1,
                maxCount: 5,
                ttlMs: shortTtlMs
              },
              tx
            });
            tx.afterCommit(abortedHook);
            throw new Error('simulated tx abort');
          })
        ).rejects.toThrow('simulated tx abort');

        expect(abortedHook).not.toHaveBeenCalled();
        expect(
          await repo.findByTypeAndKey({
            type: 'notice:30PercentPoints',
            key: 'team-tx-rollback'
          })
        ).toBeNull();
        expect(
          await repo.findByTypeAndKey({
            type: 'notice:LackOfPoints',
            key: 'team-tx-rollback'
          })
        ).toEqual(staleTarget);

        // 4. 并发事务竞争同一空槽（maxCount=2）：通过 DbTransactionConflictError 自动重试收敛，2 路递增（1,2）且第 3 路返回 null
        const raceResults = await Promise.all(
          Array.from({ length: 3 }, () =>
            runInTransaction((tx) =>
              repo.tryIncrement({
                data: {
                  type: 'notice:30PercentPoints',
                  key: 'team-tx-race',
                  delta: 1,
                  maxCount: 2,
                  ttlMs: shortTtlMs
                },
                tx
              })
            )
          )
        );
        const raceWinners = raceResults.filter((item) => item !== null);
        expect(raceWinners).toHaveLength(2);
        expect(raceResults.filter((item) => item === null)).toHaveLength(1);
        expect(raceWinners.map((item) => item.count).sort((a, b) => a - b)).toEqual([1, 2]);

        // 5. 事务跨过期边界回归：单条原子 findOneAndUpdate 用同一 $$NOW 决定重置或递增，
        //    count=1 < maxCount=3 的记录无论在窗口内还是刚跨过到期截止，事务内都绝不能误判超限返回 null。
        const boundModel = getDbRuntime().bindMongoModel<
          CountLimitMongoDoc,
          Model<CountLimitMongoDoc>
        >(countLimitMongoCollection);
        const boundaryKey = 'team-tx-expiry-boundary';
        const boundaryTtlMs = 200;
        const seeded = await repo.tryIncrement({
          data: {
            type: 'notice:30PercentPoints',
            key: boundaryKey,
            delta: 1,
            maxCount: 3,
            ttlMs: boundaryTtlMs
          }
        });
        expect(seeded?.count).toBe(1);

        // 等待数据库服务端时钟跨过 200ms 过期截止，验证事务内通过单次 findOneAndUpdate 原子重置为 delta=1（保留 _id）
        await new Promise((resolve) => setTimeout(resolve, boundaryTtlMs + 50));
        const findOneAndUpdateSpy = vi.spyOn(boundModel, 'findOneAndUpdate');
        try {
          const txBoundaryReset = await runInTransaction((tx) =>
            repo.tryIncrement({
              data: {
                type: 'notice:30PercentPoints',
                key: boundaryKey,
                delta: 1,
                maxCount: 3,
                ttlMs: boundaryTtlMs
              },
              tx
            })
          );
          expect(findOneAndUpdateSpy).toHaveBeenCalledTimes(1);
          expect(txBoundaryReset).not.toBeNull();
          expect(txBoundaryReset?._id).toBe(seeded?._id);
          expect(txBoundaryReset?.count).toBe(1);
          expect(txBoundaryReset!.createTime.getTime()).toBeGreaterThan(
            seeded!.createTime.getTime()
          );

          // 活跃期内事务递增同样在单次 findOneAndUpdate 内完成并保留重置后的 createTime
          findOneAndUpdateSpy.mockClear();
          const txActiveIncrement = await runInTransaction((tx) =>
            repo.tryIncrement({
              data: {
                type: 'notice:30PercentPoints',
                key: boundaryKey,
                delta: 1,
                maxCount: 3,
                ttlMs: 60_000
              },
              tx
            })
          );
          expect(findOneAndUpdateSpy).toHaveBeenCalledTimes(1);
          expect(txActiveIncrement).toEqual({
            _id: seeded?._id,
            type: 'notice:30PercentPoints',
            key: boundaryKey,
            count: 2,
            createTime: txBoundaryReset!.createTime
          });
        } finally {
          findOneAndUpdateSpy.mockRestore();
        }
      });

      it('retries ordinary non-transactional ClientSessions accurately under mid-flight first-write race', async () => {
        const serverNow = await getCurrentMongoServerTime(countLimitMongoCollection);
        const shortTtlMs = 60_000;

        const boundModel = getDbRuntime().bindMongoModel<
          CountLimitMongoDoc,
          Model<CountLimitMongoDoc>
        >(countLimitMongoCollection);
        const client = boundModel.db.getClient();

        // 1. 确定性竞态：普通非事务 ClientSession 在 tryResetOrIncrementExisting 未命中后、findExistingRaw 前被并发首写 count=1（maxCount=3），
        //    必须重试并成功递增至 count=2，绝不能误判超限返回 null。
        const originalFindOne = boundModel.findOne.bind(boundModel);
        let injectedFirstWrite = false;
        const findOneSpy = vi.spyOn(boundModel, 'findOne').mockImplementation((...args) => {
          const query = originalFindOne(...args);
          if (!injectedFirstWrite && isRecord(args[0]) && args[0].key === 'team-ordinary-race') {
            injectedFirstWrite = true;
            const originalLean = query.lean.bind(query);
            query.lean = (async (...leanArgs: Parameters<typeof query.lean>) => {
              await boundModel.create({
                type: 'notice:30PercentPoints',
                key: 'team-ordinary-race',
                count: 1,
                createTime: serverNow
              });
              return originalLean(...leanArgs);
            }) as typeof query.lean;
          }
          return query;
        });

        const ordinarySession = await client.startSession();
        try {
          expect(ordinarySession.inTransaction()).toBe(false);
          const ordinaryTx = createManagedDbSession({
            dialect: 'mongo',
            datasource: 'main',
            nativeTx: ordinarySession
          }).session;

          const incremented = await repo.tryIncrement({
            data: {
              type: 'notice:30PercentPoints',
              key: 'team-ordinary-race',
              delta: 1,
              maxCount: 3,
              ttlMs: shortTtlMs
            },
            tx: ordinaryTx
          });
          expect(injectedFirstWrite).toBe(true);
          expect(incremented?.count).toBe(2);
        } finally {
          findOneSpy.mockRestore();
          await ordinarySession.endSession();
        }

        // 2. 6 个并发普通 ClientSession 竞争同一空槽（maxCount=3）：3 个获 1,2,3、3 个返回 null、0 DbTransactionConflictError
        const concurrentSessions = await Promise.all(
          Array.from({ length: 6 }, () => client.startSession())
        );
        try {
          const raceResults = await Promise.all(
            concurrentSessions.map((session) => {
              const tx = createManagedDbSession({
                dialect: 'mongo',
                datasource: 'main',
                nativeTx: session
              }).session;
              return repo.tryIncrement({
                data: {
                  type: 'notice:30PercentPoints',
                  key: 'team-ordinary-concurrent-race',
                  delta: 1,
                  maxCount: 3,
                  ttlMs: shortTtlMs
                },
                tx
              });
            })
          );
          const winners = raceResults.filter((item) => item !== null);
          expect(winners).toHaveLength(3);
          expect(raceResults.filter((item) => item === null)).toHaveLength(3);
          expect(winners.map((item) => item.count).sort((a, b) => a - b)).toEqual([1, 2, 3]);
        } finally {
          await Promise.all(concurrentSessions.map((session) => session.endSession()));
        }
      });
    });
  }
});

describe('CountLimitRepository MongoDB indexes, query plans, bounded cleanup & hybrid mode', () => {
  it('preserves legacy indexes, hits IXSCAN without SORT, and enforces bounded deleteExpiredBefore with secondary guard', async () => {
    const harness = await createMongoTestHarness({ collections: [] });
    try {
      const { report: syncReport, liveIndexes } = await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: countLimitMongoCollection,
        legacyIndexes: [
          { key: { type: 1, key: 1 }, options: { unique: true } },
          { key: { createTime: 1 }, options: { expireAfterSeconds: 60 * 60 * 24 * 30 } }
        ],
        expectedCreatedIndexNames: ['fg_count_limit_key_type']
      });
      expect(syncReport.created).toEqual([
        { collection: CountLimitCollectionName, indexName: 'fg_count_limit_key_type' }
      ]);
      expect(syncReport.skippedExisting.map((item) => item.matchedLiveName).sort()).toEqual([
        'createTime_1',
        'type_1_key_1'
      ]);

      const inspect = await inspectMongoIndexes({
        client: harness.client,
        collections: [countLimitMongoCollection]
      });
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);
      expect(inspect.extraManagedIndexes).toEqual([]);

      const db = harness.client.connection.db;
      expect(db).toBeDefined();
      if (db === undefined) {
        return;
      }

      const collection = db.collection(CountLimitCollectionName);
      const typeKeyIdx = liveIndexes.find((idx) => idx.name === 'type_1_key_1');
      const ttlIdx = liveIndexes.find((idx) => idx.name === 'createTime_1');
      const keyTypeIdx = liveIndexes.find((idx) => idx.name === 'fg_count_limit_key_type');

      expect(typeKeyIdx?.key).toEqual({ type: 1, key: 1 });
      expect(typeKeyIdx?.unique).toBe(true);
      expect(ttlIdx?.key).toEqual({ createTime: 1 });
      expect(ttlIdx?.expireAfterSeconds).toBe(60 * 60 * 24 * 30);
      expect(keyTypeIdx?.key).toEqual({ key: 1, type: 1, _id: 1 });

      const repo = injectRepo(CountLimitRepoToken);
      const logicalBase = createLogicalBaseTime();
      const cutoff = new Date(logicalBase.getTime() + 10 * 60 * 1000);
      const totalExpired = DEFAULT_COUNT_LIMIT_DELETE_BATCH_LIMIT + 2;

      await collection.insertMany([
        ...Array.from({ length: totalExpired - 1 }, (_, index) => ({
          _id: new Types.ObjectId(),
          type: 'notice:30PercentPoints',
          key: `expired-key-${index}`,
          count: 1,
          createTime: new Date(cutoff.getTime() - 5 * 60 * 1000 + index)
        })),
        {
          _id: new Types.ObjectId(),
          type: 'notice:30PercentPoints',
          key: 'expired-key-boundary',
          count: 3,
          createTime: cutoff
        },
        {
          _id: new Types.ObjectId(),
          type: 'notice:30PercentPoints',
          key: 'active-key-keep',
          count: 1,
          createTime: new Date(cutoff.getTime() + 1)
        }
      ]);

      // 1. 验证 findByTypeAndKey 与 tryResetOrIncrementExisting 真实查询均走 type_1_key_1 唯一索引且零 SORT/COLLSCAN、单键单文档
      const lookupExplain = MongoExplainStatsSchema.parse(
        await collection
          .find({ type: 'notice:30PercentPoints', key: 'expired-key-0' })
          .explain('executionStats')
      );
      const lookupStages = collectMongoWinningPlanStages(lookupExplain);
      expect(lookupStages.some((stage) => stage.stage === 'SORT')).toBe(false);
      expect(lookupStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
      expect(
        lookupStages.some((stage) => isMongoIndexScanStage(stage, 'type_1_key_1')),
        `Unexpected winningPlan: ${JSON.stringify(lookupExplain.queryPlanner.winningPlan)}`
      ).toBe(true);
      expect(lookupExplain.executionStats.nReturned).toBe(1);
      expect(lookupExplain.executionStats.totalKeysExamined).toBeLessThanOrEqual(1);
      expect(lookupExplain.executionStats.totalDocsExamined).toBeLessThanOrEqual(1);

      const atomicUpdateExplain = MongoExplainStatsSchema.parse(
        await collection
          .find({
            type: 'notice:30PercentPoints',
            key: 'expired-key-0',
            $expr: {
              $and: [
                { $eq: [{ $type: '$type' }, 'string'] },
                { $eq: [{ $type: '$key' }, 'string'] },
                { $eq: [{ $type: '$createTime' }, 'date'] },
                { $in: [{ $type: '$count' }, ['double', 'int', 'long']] },
                { $gte: ['$count', -Number.MAX_VALUE] },
                { $lte: ['$count', Number.MAX_VALUE] },
                {
                  $or: [
                    { $lte: ['$createTime', { $subtract: ['$$NOW', COUNT_LIMIT_TTL_MS] }] },
                    { $lt: ['$count', 3] }
                  ]
                }
              ]
            }
          })
          .explain('executionStats')
      );
      const atomicUpdateStages = collectMongoWinningPlanStages(atomicUpdateExplain);
      expect(atomicUpdateStages.some((stage) => stage.stage === 'SORT')).toBe(false);
      expect(atomicUpdateStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
      expect(
        atomicUpdateStages.some((stage) => isMongoIndexScanStage(stage, 'type_1_key_1')),
        `Unexpected atomicUpdate winningPlan: ${JSON.stringify(atomicUpdateExplain.queryPlanner.winningPlan)}`
      ).toBe(true);
      expect(atomicUpdateExplain.executionStats.totalKeysExamined).toBeLessThanOrEqual(1);
      expect(atomicUpdateExplain.executionStats.totalDocsExamined).toBeLessThanOrEqual(1);

      // 2. 验证 findByKey 走 fg_count_limit_key_type（零 COLLSCAN / SORT）且 deleteExpiredBefore 读批走 createTime_1 索引排序
      const byKeyExplain = MongoExplainStatsSchema.parse(
        await collection
          .find({ key: 'expired-key-0' })
          .sort({ type: 1, _id: 1 })
          .explain('executionStats')
      );
      const byKeyStages = collectMongoWinningPlanStages(byKeyExplain);
      expect(byKeyStages.some((stage) => stage.stage === 'SORT')).toBe(false);
      expect(byKeyStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
      expect(
        byKeyStages.some((stage) => isMongoIndexScanStage(stage, 'fg_count_limit_key_type'))
      ).toBe(true);

      const cleanupExplain = MongoExplainStatsSchema.parse(
        await collection
          .find({ createTime: { $lte: cutoff } }, { projection: { _id: 1 } })
          .sort({ createTime: 1 })
          .limit(DEFAULT_COUNT_LIMIT_DELETE_BATCH_LIMIT)
          .explain('executionStats')
      );
      const cleanupStages = collectMongoWinningPlanStages(cleanupExplain);
      expect(cleanupStages.some((stage) => stage.stage === 'SORT')).toBe(false);
      expect(cleanupStages.some((stage) => isMongoIndexScanStage(stage, 'createTime_1'))).toBe(
        true
      );

      // 3. 边界与有界默认分批清理（忽略非正/非整数 limit，缺省分批 500 -> 2 -> 0）
      expect(await repo.deleteExpiredBefore({ before: cutoff, limit: 0 })).toBe(0);
      expect(await repo.deleteExpiredBefore({ before: cutoff, limit: -1 })).toBe(0);
      expect(await repo.deleteExpiredBefore({ before: cutoff, limit: 1.5 })).toBe(0);
      expect(await repo.deleteExpiredBefore({ before: cutoff, limit: Number.NaN })).toBe(0);

      expect(await repo.deleteExpiredBefore({ before: cutoff })).toBe(
        DEFAULT_COUNT_LIMIT_DELETE_BATCH_LIMIT
      );
      expect(await repo.deleteExpiredBefore({ before: cutoff })).toBe(2);
      expect(await repo.deleteExpiredBefore({ before: cutoff })).toBe(0);
      expect(await collection.countDocuments({})).toBe(1);
      expect(
        await repo.findByTypeAndKey({ type: 'notice:30PercentPoints', key: 'expired-key-boundary' })
      ).toBeNull();
      expect(
        await repo.findByTypeAndKey({ type: 'notice:30PercentPoints', key: 'active-key-keep' })
      ).not.toBeNull();

      // 4. 二次守卫验证：在读批与 deleteMany 间隙被 tryIncrement 原地重置续期的记录不得遭误删
      await harness.clearAll();
      const serverNow = await getMongoServerTime(harness.client);
      const shortTtlMs = 60_000;
      const staleCreateTime = new Date(serverNow.getTime() - shortTtlMs - 10_000);
      await collection.insertMany([
        {
          _id: new Types.ObjectId(),
          type: 'notice:30PercentPoints',
          key: 'race-renewed-key',
          count: 1,
          createTime: staleCreateTime
        },
        {
          _id: new Types.ObjectId(),
          type: 'notice:30PercentPoints',
          key: 'race-still-expired-key',
          count: 1,
          createTime: staleCreateTime
        }
      ]);

      const model = harness.getModel(countLimitMongoCollection);
      const originalDeleteMany = model.deleteMany.bind(model);
      const deleteSpy = vi.spyOn(model, 'deleteMany').mockImplementationOnce((async (
        ...args: Parameters<typeof model.deleteMany>
      ) => {
        // 模拟在 find 选中待删 _id 列表之后、deleteMany 执行之前，其中一个 key 被并发重置续期（createTime 刷新为 $$NOW）
        await repo.tryIncrement({
          data: {
            type: 'notice:30PercentPoints',
            key: 'race-renewed-key',
            delta: 1,
            maxCount: 3,
            ttlMs: shortTtlMs
          }
        });
        return originalDeleteMany(...args);
      }) as typeof model.deleteMany);

      try {
        expect(await repo.deleteExpiredBefore({ ttlMs: shortTtlMs })).toBe(1);
      } finally {
        deleteSpy.mockRestore();
      }

      expect(
        await repo.findByTypeAndKey({
          type: 'notice:30PercentPoints',
          key: 'race-still-expired-key'
        })
      ).toBeNull();
      const renewedDoc = await repo.findByTypeAndKey({
        type: 'notice:30PercentPoints',
        key: 'race-renewed-key'
      });
      expect(renewedDoc?.count).toBe(1);
      expect(renewedDoc!.createTime.getTime()).toBeGreaterThan(staleCreateTime.getTime());
    } finally {
      await harness.close();
    }
  });

  it('routes CountLimitRepoToken through companion fallbackMongo in hybrid mode and rejects oceanbase tx', async () => {
    const harness = await createHybridOceanBaseMongoTestHarness({
      collections: [countLimitMongoCollection],
      oceanBaseTransactionRunner: async ({ execute }) => execute({ mockOceanBaseTx: true })
    });
    try {
      const repo = injectRepo(CountLimitRepoToken);

      const incremented = await runInTransaction(
        (tx) =>
          repo.tryIncrement({
            data: {
              type: 'notice:30PercentPoints',
              key: 'hybrid-mongo-tx-key',
              delta: 1,
              maxCount: 3,
              ttlMs: COUNT_LIMIT_TTL_MS
            },
            tx
          }),
        { dialect: 'mongo' }
      );
      expect(incremented?.key).toBe('hybrid-mongo-tx-key');
      expect(
        await repo.findByTypeAndKey({
          type: 'notice:30PercentPoints',
          key: 'hybrid-mongo-tx-key'
        })
      ).toEqual(incremented);

      // 混合模式下默认主事务为 oceanbase，传入 Mongo-only 仓储必须 fail-closed 报错
      await expect(
        runInTransaction((tx) =>
          repo.tryIncrement({
            data: {
              type: 'notice:30PercentPoints',
              key: 'hybrid-ob-tx-mismatch',
              delta: 1,
              maxCount: 3,
              ttlMs: COUNT_LIMIT_TTL_MS
            },
            tx
          })
        )
      ).rejects.toThrow(DbConfigurationError);
    } finally {
      await harness.close();
    }
  });
});
