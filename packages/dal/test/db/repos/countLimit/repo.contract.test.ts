import { Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import z from 'zod';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { createMongoRuntimeDeps } from '@fastgpt/dal/db/mongo/runtime';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  createContractBackends,
  createMongoTestHarness,
  type ContractBackendContext
} from '@fastgpt/dal/db/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { CountLimitRepoToken } from '@fastgpt/dal/db/repos/countLimit/repo';
import {
  COUNT_LIMIT_TTL_MS,
  COUNT_LIMIT_TTL_SECONDS,
  DEFAULT_COUNT_LIMIT_DELETE_BATCH_LIMIT
} from '@fastgpt/dal/db/repos/countLimit/repo.type';
import {
  CountLimitCollectionName,
  countLimitMongoCollection,
  type CountLimitMongoDoc
} from '../../../../db/repos/countLimit/mongo/schema';

const ExplainStatsSchema = z.object({
  queryPlanner: z.object({
    winningPlan: z.looseObject({
      queryPlan: z.unknown().optional()
    })
  }),
  executionStats: z.object({
    nReturned: z.number(),
    totalKeysExamined: z.number(),
    totalDocsExamined: z.number()
  })
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const PLAN_CHILD_KEYS = [
  'queryPlan',
  'inputStage',
  'inputStages',
  'outerStage',
  'innerStage',
  'thenStage',
  'elseStage',
  'shards',
  'winningPlan'
];

const collectExplainStages = (node: unknown): Array<{ stage: string; indexName?: string }> => {
  if (Array.isArray(node)) {
    return node.flatMap(collectExplainStages);
  }
  if (!isRecord(node)) {
    return [];
  }
  const stages: Array<{ stage: string; indexName?: string }> = [];
  if (typeof node.stage === 'string') {
    const indexName = typeof node.indexName === 'string' ? node.indexName : undefined;
    stages.push({ stage: node.stage, indexName });
  }
  for (const key of PLAN_CHILD_KEYS) {
    if (key in node) {
      stages.push(...collectExplainStages(node[key]));
    }
  }
  return stages;
};

/** 从获胜逻辑计划提取 stage 节点（兼容经典引擎 `winningPlan` 与 MongoDB 7/8 SBE `winningPlan.queryPlan`）。 */
const collectWinningPlanStages = (explain: z.infer<typeof ExplainStatsSchema>) =>
  collectExplainStages(
    explain.queryPlanner.winningPlan.queryPlan ?? explain.queryPlanner.winningPlan
  );

/**
 * 构造相对真实墙钟未来 1 小时的基准时间。
 * 测试内使用 `windowStart + COUNT_LIMIT_TTL_MS` 模拟 30 天滑动过期，避免后台 TTL 巡检线程误删夹具。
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
    const now = createLogicalBaseTime();
    const expiredBefore = new Date(now.getTime() - COUNT_LIMIT_TTL_MS);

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
          now,
          expiredBefore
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

      it('handles CRUD lookups, ID normalization, minCreateTime filtering, and deleteByKey', async () => {
        const baseNow = createLogicalBaseTime();
        const expiredBefore = new Date(baseNow.getTime() - COUNT_LIMIT_TTL_MS);
        const idA = createEntityId();
        const idB = createEntityId();

        const createdA = await repo.tryIncrement({
          data: {
            _id: idA.toUpperCase(),
            type: 'notice:30PercentPoints',
            key: 'team-crud',
            delta: 1,
            maxCount: 3,
            now: baseNow,
            expiredBefore
          }
        });
        expect(createdA).toEqual({
          _id: idA,
          type: 'notice:30PercentPoints',
          key: 'team-crud',
          count: 1,
          createTime: baseNow
        });

        const laterNow = new Date(baseNow.getTime() + 5_000);
        const createdB = await repo.tryIncrement({
          data: {
            _id: idB,
            type: 'notice:10PercentPoints',
            key: 'team-crud',
            delta: 2,
            maxCount: 5,
            now: laterNow,
            expiredBefore
          }
        });
        expect(createdB?.count).toBe(2);

        await repo.tryIncrement({
          data: {
            type: 'notice:30PercentPoints',
            key: 'team-other',
            delta: 1,
            maxCount: 3,
            now: laterNow,
            expiredBefore
          }
        });

        expect(await repo.findById({ id: idA.toUpperCase() })).toEqual(createdA);
        expect(await repo.findById({ id: 'invalid-id' })).toBeNull();
        expect(await repo.findById({ id: createEntityId() })).toBeNull();

        expect(
          await repo.findByTypeAndKey({
            type: 'notice:30PercentPoints',
            key: 'team-crud',
            minCreateTime: new Date(baseNow.getTime() - 1)
          })
        ).toEqual(createdA);
        expect(
          await repo.findByTypeAndKey({
            type: 'notice:30PercentPoints',
            key: 'team-crud',
            minCreateTime: baseNow
          })
        ).toBeNull();
        expect(await repo.findByTypeAndKey({ type: '', key: 'team-crud' })).toBeNull();
        expect(await repo.findByTypeAndKey({ type: 'notice:30PercentPoints', key: '' })).toBeNull();
        expect(await repo.findByTypeAndKey({ type: '   ', key: 'team-crud' })).toBeNull();
        expect(
          await repo.findByTypeAndKey({ type: 'notice:30PercentPoints', key: '   ' })
        ).toBeNull();

        expect(await repo.findByKey({ key: '' })).toEqual([]);
        expect(await repo.findByKey({ key: '   ' })).toEqual([]);
        expect(await repo.findByKey({ key: 'team-crud' })).toEqual([createdB, createdA]);
        expect(await repo.findByKey({ key: 'team-crud', minCreateTime: baseNow })).toEqual([
          createdB
        ]);

        // 写校验拒绝非法入参（含空字符串与纯空白 type/key，与查询/删除非空白口径一致）
        await expect(
          repo.tryIncrement({
            data: {
              type: '',
              key: 'team-crud',
              delta: 1,
              maxCount: 3,
              now: baseNow,
              expiredBefore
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
              now: baseNow,
              expiredBefore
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
              now: baseNow,
              expiredBefore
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
              now: baseNow,
              expiredBefore
            }
          })
        ).rejects.toThrow();
        await expect(
          repo.tryIncrement({
            data: {
              type: 'notice:30PercentPoints',
              key: 'team-crud',
              delta: 1,
              maxCount: 3,
              now: baseNow,
              expiredBefore: new Date('invalid-date')
            }
          })
        ).rejects.toThrow();

        // deleteByKey 忽略空白 key，精准删除目标 key 全部记录并保留其他 key
        expect(await repo.deleteByKey({ key: '' })).toBe(0);
        expect(await repo.deleteByKey({ key: '   ' })).toBe(0);
        expect(await repo.deleteByKey({ key: 'team-crud' })).toBe(2);
        expect(await repo.findByKey({ key: 'team-crud' })).toEqual([]);
        expect(
          await repo.findByTypeAndKey({ type: 'notice:30PercentPoints', key: 'team-other' })
        ).not.toBeNull();
      });

      it('fails fast on corrupted single rows and warns & skips corrupted rows in findByKey', async () => {
        const baseNow = createLogicalBaseTime();
        const expiredBefore = new Date(baseNow.getTime() - COUNT_LIMIT_TTL_MS);

        const valid = await repo.tryIncrement({
          data: {
            type: 'notice:30PercentPoints',
            key: 'team-corrupt-list',
            delta: 1,
            maxCount: 3,
            now: baseNow,
            expiredBefore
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
              createTime: baseNow.toISOString()
            }
          },
          {
            type: 'notice:badCount',
            key: 'team-corrupt-single',
            raw: {
              type: 'notice:badCount',
              key: 'team-corrupt-single',
              count: 'bad',
              createTime: baseNow
            }
          },
          {
            type: '',
            key: 'team-corrupt-empty-type',
            raw: {
              type: '',
              key: 'team-corrupt-empty-type',
              count: 1,
              createTime: baseNow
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
              now: baseNow,
              expiredBefore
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
                minCreateTime: new Date(baseNow.getTime() - 10_000)
              })
            ).rejects.toBeInstanceOf(DbRecordCorruptedError);
            await expect(
              repo.tryIncrement({
                data: {
                  type: item.type,
                  key: item.key,
                  delta: 1,
                  maxCount: 3,
                  now: baseNow,
                  expiredBefore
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
                    now: baseNow,
                    expiredBefore
                  },
                  tx
                })
              )
            ).rejects.toBeInstanceOf(DbRecordCorruptedError);
          }
        }

        // ISO 字符串 createTime 在 findByKey（无论是否带 minCreateTime）均被统一跳过，避免列表与单条口径相反
        expect(
          await repo.findByKey({
            key: 'team-corrupt-list',
            minCreateTime: new Date(baseNow.getTime() - 10_000)
          })
        ).toEqual([valid]);

        // 已过期但 count 损坏的记录（如 count='bad'）在非事务和事务 tryIncrement 下均不得被重置覆写
        const expiredCorruptTime = new Date(expiredBefore.getTime() - 5_000);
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
              now: baseNow,
              expiredBefore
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
                now: baseNow,
                expiredBefore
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
            label: 'active array createTime [baseNow]',
            type: 'notice:activeArrayDate',
            key: 'team-corrupt-array-3',
            count: 1,
            createTime: [baseNow]
          },
          {
            label: 'active array count [1]',
            type: 'notice:activeArrayCount',
            key: 'team-corrupt-array-4',
            count: [1],
            createTime: baseNow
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
            createTime: baseNow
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
                now: baseNow,
                expiredBefore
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
                  now: baseNow,
                  expiredBefore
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

      it('enforces maxCount rejection and 30d inline sliding-window reset while preserving _id', async () => {
        const windowStart = createLogicalBaseTime();
        const originalId = createEntityId();

        // maxCount <= 0 直接返回 null 且不落库
        expect(
          await repo.tryIncrement({
            data: {
              type: 'notice:30PercentPoints',
              key: 'team-zero-max',
              delta: 1,
              maxCount: 0,
              now: windowStart,
              expiredBefore: new Date(windowStart.getTime() - COUNT_LIMIT_TTL_MS)
            }
          })
        ).toBeNull();
        expect(await repo.findByKey({ key: 'team-zero-max' })).toEqual([]);

        // 在同一 30 天窗口内依次递增至上限 3（保留初始 createTime）
        const first = await repo.tryIncrement({
          data: {
            _id: originalId,
            type: 'notice:30PercentPoints',
            key: 'team-window',
            delta: 1,
            maxCount: 3,
            now: windowStart,
            expiredBefore: new Date(windowStart.getTime() - COUNT_LIMIT_TTL_MS)
          }
        });
        expect(first).toEqual({
          _id: originalId,
          type: 'notice:30PercentPoints',
          key: 'team-window',
          count: 1,
          createTime: windowStart
        });

        const midTime = new Date(windowStart.getTime() + 10 * 24 * 60 * 60 * 1000);
        const second = await repo.tryIncrement({
          data: {
            type: 'notice:30PercentPoints',
            key: 'team-window',
            delta: 1,
            maxCount: 3,
            now: midTime,
            expiredBefore: new Date(midTime.getTime() - COUNT_LIMIT_TTL_MS)
          }
        });
        expect(second).toEqual({
          _id: originalId,
          type: 'notice:30PercentPoints',
          key: 'team-window',
          count: 2,
          createTime: windowStart
        });

        const almostExpiredNow = new Date(windowStart.getTime() + COUNT_LIMIT_TTL_MS - 1);
        const third = await repo.tryIncrement({
          data: {
            type: 'notice:30PercentPoints',
            key: 'team-window',
            delta: 1,
            maxCount: 3,
            now: almostExpiredNow,
            expiredBefore: new Date(almostExpiredNow.getTime() - COUNT_LIMIT_TTL_MS)
          }
        });
        expect(third?.count).toBe(3);

        // 未过期且 count === maxCount 时拒绝递增返回 null
        expect(
          await repo.tryIncrement({
            data: {
              type: 'notice:30PercentPoints',
              key: 'team-window',
              delta: 1,
              maxCount: 3,
              now: almostExpiredNow,
              expiredBefore: new Date(almostExpiredNow.getTime() - COUNT_LIMIT_TTL_MS)
            }
          })
        ).toBeNull();

        // 到达精确 30 天边界（createTime === expiredBefore）：即使此前已满 3 次，也原地重置为 delta=1 且保留原 _id
        const boundaryResetNow = new Date(windowStart.getTime() + COUNT_LIMIT_TTL_MS);
        const boundaryReset = await repo.tryIncrement({
          data: {
            _id: createEntityId(),
            type: 'notice:30PercentPoints',
            key: 'team-window',
            delta: 1,
            maxCount: 3,
            now: boundaryResetNow,
            expiredBefore: new Date(boundaryResetNow.getTime() - COUNT_LIMIT_TTL_MS)
          }
        });
        expect(boundaryReset).toEqual({
          _id: originalId,
          type: 'notice:30PercentPoints',
          key: 'team-window',
          count: 1,
          createTime: boundaryResetNow
        });

        // 严格过期（createTime < expiredBefore）：同样原地重置并保留原 _id
        const strictResetNow = new Date(boundaryResetNow.getTime() + COUNT_LIMIT_TTL_MS + 1_000);
        const strictReset = await repo.tryIncrement({
          data: {
            _id: createEntityId(),
            type: 'notice:30PercentPoints',
            key: 'team-window',
            delta: 2,
            maxCount: 3,
            now: strictResetNow,
            expiredBefore: new Date(strictResetNow.getTime() - COUNT_LIMIT_TTL_MS)
          }
        });
        expect(strictReset).toEqual({
          _id: originalId,
          type: 'notice:30PercentPoints',
          key: 'team-window',
          count: 2,
          createTime: strictResetNow
        });
        expect(await repo.findById({ id: originalId })).toEqual(strictReset);
      });

      it('enforces exact maxCount under 6-way concurrent tryIncrement contention on empty and expired slots', async () => {
        const logicalNow = createLogicalBaseTime();
        const expiredBefore = new Date(logicalNow.getTime() - COUNT_LIMIT_TTL_MS);

        // 1. 空槽 6 路并发竞争 maxCount=3：恰好 3 路成功（1,2,3），3 路返回 null
        const emptySlotResults = await Promise.all(
          Array.from({ length: 6 }, () =>
            repo.tryIncrement({
              data: {
                type: 'notice:30PercentPoints',
                key: 'team-race-empty',
                delta: 1,
                maxCount: 3,
                now: logicalNow,
                expiredBefore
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
        const staleId = createEntityId();
        const staleStart = new Date(logicalNow.getTime() - 10_000);
        await repo.tryIncrement({
          data: {
            _id: staleId,
            type: 'notice:30PercentPoints',
            key: 'team-race-expired',
            delta: 3,
            maxCount: 3,
            now: staleStart,
            expiredBefore: new Date(staleStart.getTime() - COUNT_LIMIT_TTL_MS)
          }
        });

        const resetNow = new Date(staleStart.getTime() + COUNT_LIMIT_TTL_MS + 5_000);
        const resetExpiredBefore = new Date(resetNow.getTime() - COUNT_LIMIT_TTL_MS);
        const expiredSlotResults = await Promise.all(
          Array.from({ length: 6 }, () =>
            repo.tryIncrement({
              data: {
                _id: createEntityId(),
                type: 'notice:30PercentPoints',
                key: 'team-race-expired',
                delta: 1,
                maxCount: 3,
                now: resetNow,
                expiredBefore: resetExpiredBefore
              }
            })
          )
        );
        const expiredWinners = expiredSlotResults.filter((item) => item !== null);
        expect(expiredWinners).toHaveLength(3);
        expect(expiredSlotResults.filter((item) => item === null)).toHaveLength(3);
        expect(expiredWinners.map((item) => item.count).sort((a, b) => a - b)).toEqual([1, 2, 3]);
        expect(new Set(expiredWinners.map((item) => item._id))).toEqual(new Set([staleId]));
        expect(await repo.findById({ id: staleId })).toEqual({
          _id: staleId,
          type: 'notice:30PercentPoints',
          key: 'team-race-expired',
          count: 3,
          createTime: resetNow
        });
      });

      it('surfaces duplicate _id conflict as DbUniqueConflictError outside and inside transactions', async () => {
        const logicalNow = createLogicalBaseTime();
        const expiredBefore = new Date(logicalNow.getTime() - COUNT_LIMIT_TTL_MS);
        const duplicatedId = createEntityId();

        await repo.tryIncrement({
          data: {
            _id: duplicatedId,
            type: 'notice:30PercentPoints',
            key: 'team-dup-owner',
            delta: 1,
            maxCount: 3,
            now: logicalNow,
            expiredBefore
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
              now: logicalNow,
              expiredBefore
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
                now: logicalNow,
                expiredBefore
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
        const logicalNow = createLogicalBaseTime();
        const expiredBefore = new Date(logicalNow.getTime() - COUNT_LIMIT_TTL_MS);
        const events: string[] = [];

        // 1. 事务提交与有序 afterCommit
        const committed = await runInTransaction(async (tx) => {
          const row = await repo.tryIncrement({
            data: {
              type: 'notice:30PercentPoints',
              key: 'team-tx-ok',
              delta: 3,
              maxCount: 3,
              now: logicalNow,
              expiredBefore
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
              now: logicalNow,
              expiredBefore
            },
            tx
          });
          const followUp = await repo.tryIncrement({
            data: {
              type: 'notice:10PercentPoints',
              key: 'team-tx-ok',
              delta: 1,
              maxCount: 5,
              now: logicalNow,
              expiredBefore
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
        const staleStart = new Date(logicalNow.getTime() - 10_000);
        const staleTarget = await repo.tryIncrement({
          data: {
            type: 'notice:LackOfPoints',
            key: 'team-tx-rollback',
            delta: 2,
            maxCount: 5,
            now: staleStart,
            expiredBefore: new Date(staleStart.getTime() - COUNT_LIMIT_TTL_MS)
          }
        });
        const resetAttemptNow = new Date(staleStart.getTime() + COUNT_LIMIT_TTL_MS + 1_000);
        const abortedHook = vi.fn();

        await expect(
          runInTransaction(async (tx) => {
            await repo.tryIncrement({
              data: {
                type: 'notice:30PercentPoints',
                key: 'team-tx-rollback',
                delta: 1,
                maxCount: 3,
                now: logicalNow,
                expiredBefore
              },
              tx
            });
            await repo.tryIncrement({
              data: {
                type: 'notice:LackOfPoints',
                key: 'team-tx-rollback',
                delta: 1,
                maxCount: 5,
                now: resetAttemptNow,
                expiredBefore: new Date(resetAttemptNow.getTime() - COUNT_LIMIT_TTL_MS)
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
                  now: logicalNow,
                  expiredBefore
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
      });

      it('retries ordinary non-transactional ClientSessions accurately under mid-flight first-write race', async () => {
        const logicalNow = createLogicalBaseTime();
        const expiredBefore = new Date(logicalNow.getTime() - COUNT_LIMIT_TTL_MS);

        const boundModel = getDbRuntime().bindMongoModel<
          CountLimitMongoDoc,
          Model<CountLimitMongoDoc>
        >(countLimitMongoCollection);
        const client = boundModel.db.getClient();

        // 1. 确定性竞态：普通非事务 ClientSession 在 tryIncrementActive 未命中后、findExistingRaw 前被并发首写 count=1（maxCount=3），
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
                createTime: logicalNow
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
              now: logicalNow,
              expiredBefore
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
                  now: logicalNow,
                  expiredBefore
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
    const harness = await createMongoTestHarness({ collections: [countLimitMongoCollection] });
    try {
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
      const liveIndexes = await collection.indexes();
      const typeKeyIdx = liveIndexes.find((idx) => idx.name === 'type_1_key_1');
      const ttlIdx = liveIndexes.find((idx) => idx.name === 'createTime_1');

      expect(typeKeyIdx?.key).toEqual({ type: 1, key: 1 });
      expect(typeKeyIdx?.unique).toBe(true);
      expect(ttlIdx?.key).toEqual({ createTime: 1 });
      expect(ttlIdx?.expireAfterSeconds).toBe(COUNT_LIMIT_TTL_SECONDS);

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

      // 1. 验证 findByTypeAndKey 走 type_1_key_1 唯一索引且零 SORT、单键单文档
      const lookupExplain = ExplainStatsSchema.parse(
        await collection
          .find({ type: 'notice:30PercentPoints', key: 'expired-key-0' })
          .explain('executionStats')
      );
      const lookupStages = collectWinningPlanStages(lookupExplain);
      expect(lookupStages.some((stage) => stage.stage === 'SORT')).toBe(false);
      expect(
        lookupStages.some(
          (stage) =>
            (stage.stage === 'IXSCAN' || stage.stage === 'EXPRESS_IXSCAN') &&
            stage.indexName === 'type_1_key_1'
        ),
        `Unexpected winningPlan: ${JSON.stringify(lookupExplain.queryPlanner.winningPlan)}`
      ).toBe(true);
      expect(lookupExplain.executionStats.nReturned).toBe(1);
      expect(lookupExplain.executionStats.totalKeysExamined).toBeLessThanOrEqual(1);
      expect(lookupExplain.executionStats.totalDocsExamined).toBeLessThanOrEqual(1);

      // 2. 验证 deleteExpiredBefore 读批走 createTime_1 索引排序且无内存 SORT
      const cleanupExplain = ExplainStatsSchema.parse(
        await collection
          .find({ createTime: { $lte: cutoff } }, { projection: { _id: 1 } })
          .sort({ createTime: 1 })
          .limit(DEFAULT_COUNT_LIMIT_DELETE_BATCH_LIMIT)
          .explain('executionStats')
      );
      const cleanupStages = collectWinningPlanStages(cleanupExplain);
      expect(cleanupStages.some((stage) => stage.stage === 'SORT')).toBe(false);
      expect(
        cleanupStages.some(
          (stage) => stage.stage === 'IXSCAN' && stage.indexName === 'createTime_1'
        )
      ).toBe(true);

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
      const renewedTime = new Date(cutoff.getTime() + 60_000);
      await repo.tryIncrement({
        data: {
          type: 'notice:30PercentPoints',
          key: 'race-renewed-key',
          delta: 1,
          maxCount: 3,
          now: cutoff,
          expiredBefore: new Date(cutoff.getTime() - COUNT_LIMIT_TTL_MS)
        }
      });
      await repo.tryIncrement({
        data: {
          type: 'notice:30PercentPoints',
          key: 'race-still-expired-key',
          delta: 1,
          maxCount: 3,
          now: cutoff,
          expiredBefore: new Date(cutoff.getTime() - COUNT_LIMIT_TTL_MS)
        }
      });

      const model = harness.getModel(countLimitMongoCollection);
      const originalDeleteMany = model.deleteMany.bind(model);
      const deleteSpy = vi.spyOn(model, 'deleteMany').mockImplementationOnce((async (
        ...args: Parameters<typeof model.deleteMany>
      ) => {
        // 模拟在 find 选中待删 _id 列表之后、deleteMany 执行之前，其中一个 key 被并发重置续期
        await repo.tryIncrement({
          data: {
            type: 'notice:30PercentPoints',
            key: 'race-renewed-key',
            delta: 1,
            maxCount: 3,
            now: renewedTime,
            expiredBefore: cutoff
          }
        });
        return originalDeleteMany(...args);
      }) as typeof model.deleteMany);

      try {
        expect(await repo.deleteExpiredBefore({ before: cutoff })).toBe(1);
      } finally {
        deleteSpy.mockRestore();
      }

      expect(
        await repo.findByTypeAndKey({
          type: 'notice:30PercentPoints',
          key: 'race-still-expired-key'
        })
      ).toBeNull();
      expect(
        await repo.findByTypeAndKey({
          type: 'notice:30PercentPoints',
          key: 'race-renewed-key'
        })
      ).toMatchObject({
        count: 1,
        createTime: renewedTime
      });
    } finally {
      await harness.close();
    }
  });

  it('routes CountLimitRepoToken through companion fallbackMongo in hybrid mode and rejects oceanbase tx', async () => {
    const harness = await createMongoTestHarness({ collections: [countLimitMongoCollection] });
    try {
      const mongoDeps = createMongoRuntimeDeps({ getMainClient: () => harness.client });
      await closeDbRuntime();

      configureDbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        transactionRunner: async ({ execute }) => execute({ mockOceanBaseTx: true }),
        fallbackMongo: {
          mainWriteUrl: 'mongodb://127.0.0.1:27017/fastgpt',
          ...mongoDeps
        }
      });

      const repo = injectRepo(CountLimitRepoToken);
      const logicalNow = createLogicalBaseTime();
      const expiredBefore = new Date(logicalNow.getTime() - COUNT_LIMIT_TTL_MS);

      const incremented = await runInTransaction(
        (tx) =>
          repo.tryIncrement({
            data: {
              type: 'notice:30PercentPoints',
              key: 'hybrid-mongo-tx-key',
              delta: 1,
              maxCount: 3,
              now: logicalNow,
              expiredBefore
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
              now: logicalNow,
              expiredBefore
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
