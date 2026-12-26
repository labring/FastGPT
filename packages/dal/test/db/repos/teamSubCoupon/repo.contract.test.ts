import { sql, type Kysely } from 'kysely';
import { Schema, Types, type Model } from 'mongoose';
import { ZodError } from 'zod';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { DEFAULT_MONGO_INSERT_CHUNK_SIZE } from '../../../../db/mongo/query';
import {
  TeamSubCouponCollectionName,
  teamSubCouponMongoCollection,
  type TeamSubCouponMongoDoc
} from '../../../../db/repos/teamSubCoupon/mongo/schema';
import {
  TEAM_SUB_COUPON_OCEANBASE_DDL,
  TeamSubCouponTableName,
  type TeamSubCouponDatabase
} from '../../../../db/repos/teamSubCoupon/oceanbase/table';
import { TeamSubCouponRepoToken } from '@fastgpt/dal/db/repos/teamSubCoupon/repo';
import { CreateTeamSubCouponWriteSchema } from '@fastgpt/dal/db/repos/teamSubCoupon/repo.type';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertOceanBaseExplainEntries,
  createOceanBaseExplainCapture,
  assertLegacyMongoIndexUpgradeInPlace,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  getCurrentMongoServerTime,
  withOceanBaseNoBackslashEscapesInTx,
  type ContractBackendContext,
  type MongoTestHarness
} from '@fastgpt/dal/testing';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { StandardSubLevelEnum, SubTypeEnum } from '@fastgpt/global/support/wallet/sub/constants';
import { CouponTypeEnum } from '@fastgpt/global/support/wallet/sub/coupon/constants';

const legacySubCouponIndexes = [{ key: { key: 1 as const }, options: { unique: true } }] as const;

describe.each(
  createContractBackends({
    mongoCollections: [teamSubCouponMongoCollection],
    oceanBaseTables: [TeamSubCouponTableName],
    oceanBaseDdls: [TEAM_SUB_COUPON_OCEANBASE_DDL]
  })
)('TeamSubCouponRepository contract (%s backend)', (backend) => {
  const repo = injectRepo(TeamSubCouponRepoToken);
  let ctx: ContractBackendContext;

  const getServerNow = async (): Promise<Date> => {
    if (ctx.dialect === 'mongo') {
      return getCurrentMongoServerTime(teamSubCouponMongoCollection);
    }
    const obDb = getDbRuntime('oceanbase').getOceanBaseExecutorResolver()({
      datasource: 'main',
      useReadReplica: false
    }) as Kysely<TeamSubCouponDatabase>;
    const res = await sql<{ server_now: Date }>`SELECT UTC_TIMESTAMP(3) AS server_now`.execute(
      obDb
    );
    return res.rows[0]!.server_now;
  };

  beforeAll(async () => {
    ctx = await backend.setup();
  }, 60_000);

  afterAll(async () => {
    await backend.teardown();
  }, 60_000);

  beforeEach(async () => {
    await ctx.clearAll();
  });

  it('creates in batches, enforces unique keys, lists active coupons, redeems with CAS, and disables in chunks', async () => {
    const teamA = createEntityId();
    const teamB = createEntityId();
    const now = await getServerNow();
    const expSoon = new Date(now.getTime() + 2 * 24 * 3600 * 1000);
    const expLater = new Date(now.getTime() + 10 * 24 * 3600 * 1000);
    const expPast = new Date(now.getTime() - 24 * 3600 * 1000);

    expect(await repo.createMany({ items: [] })).toBe(0);

    const inserted = await repo.createMany({
      items: [
        {
          key: 'coupon-later',
          type: CouponTypeEnum.bank,
          price: 100,
          paidAmount: 80,
          transactionId: 'TXN-001',
          description: 'Bank coupon',
          expiredAt: expLater,
          subscriptions: [
            {
              type: SubTypeEnum.standard,
              durationDay: 30,
              level: StandardSubLevelEnum.basic,
              totalPoints: 5000,
              customConfig: { maxTeamMember: 20 }
            }
          ]
        },
        {
          key: 'coupon-soon',
          type: CouponTypeEnum.activity,
          expiredAt: expSoon,
          subscriptions: [
            {
              type: SubTypeEnum.extraPoints,
              durationDay: 15,
              totalPoints: 1000
            }
          ]
        },
        {
          key: 'coupon-expired',
          type: CouponTypeEnum.activity,
          expiredAt: expPast,
          subscriptions: [
            {
              type: SubTypeEnum.extraDatasetSize,
              durationDay: 30,
              extraDatasetSize: 1000
            }
          ]
        }
      ]
    });
    expect(inserted).toBe(3);

    // 签发写边界校验：标准套餐校验部分自定义配额（剔除 null、保留 0/false、拒绝非法值）与必填 level
    expect(
      await repo.createMany({
        items: [
          {
            key: 'coupon-custom-normalized',
            type: CouponTypeEnum.activity,
            expiredAt: expLater,
            subscriptions: [
              {
                type: SubTypeEnum.standard,
                durationDay: 30,
                level: StandardSubLevelEnum.custom,
                totalPoints: 2000,
                customConfig: {
                  maxTeamMember: 25,
                  customDomain: 0,
                  enableSandbox: false,
                  ticketResponseTime: null
                }
              }
            ]
          },
          {
            key: 'coupon-custom-all-null',
            type: CouponTypeEnum.activity,
            expiredAt: expLater,
            subscriptions: [
              {
                type: SubTypeEnum.standard,
                durationDay: 30,
                level: StandardSubLevelEnum.custom,
                customConfig: {
                  ticketResponseTime: null
                }
              }
            ]
          }
        ]
      })
    ).toBe(2);
    expect(
      (await repo.findByKey({ key: 'coupon-custom-normalized' }))?.subscriptions[0]?.customConfig
    ).toEqual({
      maxTeamMember: 25,
      customDomain: 0,
      enableSandbox: false
    });
    expect(
      (await repo.findByKey({ key: 'coupon-custom-all-null' }))?.subscriptions[0]?.customConfig
    ).toBeUndefined();

    await expect(
      repo.createMany({
        items: [
          {
            key: 'coupon-invalid-custom-config',
            type: CouponTypeEnum.activity,
            subscriptions: [
              {
                type: SubTypeEnum.standard,
                durationDay: 30,
                level: StandardSubLevelEnum.custom,
                customConfig: {
                  // @ts-expect-error 验证运行时拦截非法非数值自定义配额
                  maxTeamMember: 'not-a-number'
                }
              }
            ]
          }
        ]
      })
    ).rejects.toThrow(ZodError);
    await expect(
      repo.createMany({
        items: [
          {
            key: 'coupon-string-custom-config',
            type: CouponTypeEnum.activity,
            subscriptions: [
              {
                type: SubTypeEnum.standard,
                durationDay: 30,
                level: StandardSubLevelEnum.custom,
                // @ts-expect-error 新标准券签发仍严格拒绝字符串 customConfig
                customConfig: ''
              }
            ]
          }
        ]
      })
    ).rejects.toThrow(ZodError);
    await expect(
      repo.createMany({
        items: [
          {
            key: 'coupon-missing-level',
            type: CouponTypeEnum.activity,
            subscriptions: [
              {
                type: SubTypeEnum.standard,
                durationDay: 30
              }
            ]
          }
        ]
      })
    ).rejects.toThrow(ZodError);
    expect(await repo.findByKey({ key: 'coupon-invalid-custom-config' })).toBeNull();
    expect(await repo.findByKey({ key: 'coupon-string-custom-config' })).toBeNull();
    expect(await repo.findByKey({ key: 'coupon-missing-level' })).toBeNull();
    await repo.disableByKeys({ keys: ['coupon-custom-normalized', 'coupon-custom-all-null'] });

    // 重复 key 写入统一映射为 DbUniqueConflictError
    await expect(
      repo.createMany({
        items: [
          {
            key: 'coupon-soon',
            type: CouponTypeEnum.activity,
            subscriptions: [{ type: SubTypeEnum.extraPoints, durationDay: 7, totalPoints: 100 }]
          }
        ]
      })
    ).rejects.toThrow(DbUniqueConflictError);

    // findByKey 与窄投影 listActive 行为校验
    expect(await repo.findByKey({ key: '' })).toBeNull();
    expect(await repo.findByKey({ key: 'missing-key' })).toBeNull();
    const bankCoupon = await repo.findByKey({ key: 'coupon-later', useReadReplica: true });
    expect(bankCoupon).toMatchObject({
      key: 'coupon-later',
      type: CouponTypeEnum.bank,
      price: 100,
      paidAmount: 80,
      transactionId: 'TXN-001',
      description: 'Bank coupon',
      expiredAt: expLater
    });
    expect(bankCoupon?.redeemedAt).toBeUndefined();
    expect(bankCoupon?.redeemedTeamId).toBeUndefined();
    expect(bankCoupon?.createdAt).toBeInstanceOf(Date);

    const activeList = await repo.listActive({ useReadReplica: true });
    expect(activeList.map((item) => item.key)).toEqual(['coupon-soon', 'coupon-later']);
    expect(Object.keys(activeList[0] ?? {}).sort()).toEqual(['expiredAt', 'key', 'subscriptions']);

    // 并发 CAS 核销防双花：仅 1 个团队能抢占成功
    expect(await repo.markRedeemedByKey({ key: '', teamId: teamA })).toBe(false);
    expect(await repo.markRedeemedByKey({ key: 'coupon-soon', teamId: 'bad-team' })).toBe(false);
    expect(await repo.markRedeemedByKey({ key: 'coupon-expired', teamId: teamA })).toBe(false);

    const raceResults = await Promise.all([
      repo.markRedeemedByKey({ key: 'coupon-soon', teamId: teamA.toUpperCase() }),
      repo.markRedeemedByKey({ key: 'coupon-soon', teamId: teamB }),
      repo.markRedeemedByKey({ key: 'coupon-soon', teamId: teamA })
    ]);
    expect(raceResults.filter(Boolean)).toHaveLength(1);
    const redeemedCoupon = await repo.findByKey({ key: 'coupon-soon' });
    expect(redeemedCoupon?.redeemedAt).toBeInstanceOf(Date);
    expect([teamA, teamB]).toContain(redeemedCoupon?.redeemedTeamId);

    // 已兑换券不再出现在 listActive
    expect((await repo.listActive()).map((item) => item.key)).toEqual(['coupon-later']);

    // disableByKeys 使用数据库服务端时钟置过期，立即从 listActive 消失且无法再兑换
    expect(await repo.disableByKeys({ keys: ['', ''] })).toBe(0);
    expect(await repo.disableByKeys({ keys: ['coupon-later', 'coupon-later', ''] })).toBe(1);
    expect(await repo.listActive()).toEqual([]);
    expect(await repo.markRedeemedByKey({ key: 'coupon-later', teamId: teamA })).toBe(false);
  });

  it('supports chunked createMany and disableByKeys across DEFAULT_MONGO_INSERT_CHUNK_SIZE + 1 items', async () => {
    const total = DEFAULT_MONGO_INSERT_CHUNK_SIZE + 1;
    const now = await getServerNow();
    const future = new Date(now.getTime() + 7 * 24 * 3600 * 1000);
    const keys = Array.from({ length: total }, (_, idx) => `chunk-key-${idx}`);

    const createdCount = await repo.createMany({
      items: keys.map((key) => ({
        key,
        type: CouponTypeEnum.activity,
        expiredAt: future,
        subscriptions: [{ type: SubTypeEnum.extraPoints, durationDay: 7, totalPoints: 100 }]
      }))
    });
    expect(createdCount).toBe(total);
    expect((await repo.listActive()).length).toBe(total);

    const disabledCount = await repo.disableByKeys({ keys: [...keys, keys[0], ''] });
    expect(disabledCount).toBe(total);
    expect(await repo.listActive()).toEqual([]);
  });

  it('preserves legacy listing scope and allows atomic redemption of nullable historical coupons', async () => {
    const teamId = createEntityId();
    const now = await getServerNow();
    const future = new Date(now.getTime() + 7 * 24 * 3600 * 1000);
    const past = new Date(now.getTime() - 24 * 3600 * 1000);

    // 1. 历史记录：缺失/空 type 与 createdAt、含小数积分与部分 customConfig（OceanBase 两态 redeemed_at=NULL 视同未兑换；Mongo 显式 null redeemedAt 排除另在单侧用例验证）
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: TeamSubCouponCollectionName,
            row: {
              _id: new Types.ObjectId(),
              key: 'legacy-nullable-coupon',
              type: null,
              price: null,
              paidAmount: null,
              transactionId: null,
              description: null,
              subscriptions: [
                {
                  type: SubTypeEnum.extraPoints,
                  durationDay: 10,
                  totalPoints: 666666.7,
                  level: null,
                  extraDatasetSize: null,
                  customConfig: null
                }
              ],
              createdAt: null,
              redeemedTeamId: null,
              expiredAt: future
            }
          }
        : {
            table: TeamSubCouponTableName,
            row: {
              _id: createEntityId(),
              coupon_key: 'legacy-nullable-coupon',
              type: null,
              price: null,
              paid_amount: null,
              transaction_id: null,
              description: null,
              subscriptions_json: JSON.stringify([
                {
                  type: SubTypeEnum.extraPoints,
                  durationDay: 10,
                  totalPoints: 666666.7,
                  level: null,
                  extraDatasetSize: null,
                  customConfig: null
                }
              ]),
              created_at: null,
              redeemed_at: null,
              redeemed_team_id: null,
              expired_at: future
            }
          }
    );

    // 2. 历史文档：v4.18.0 额外积分券携带无关的非对象 customConfig: ''（列表必须可见且可按 key 读取与核销）
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: TeamSubCouponCollectionName,
            row: {
              _id: new Types.ObjectId(),
              key: 'legacy-extra-points-empty-custom-config',
              type: CouponTypeEnum.activity,
              subscriptions: [
                {
                  type: SubTypeEnum.extraPoints,
                  durationDay: 30,
                  totalPoints: 500,
                  customConfig: ''
                }
              ],
              createdAt: now,
              expiredAt: future
            }
          }
        : {
            table: TeamSubCouponTableName,
            row: {
              _id: createEntityId(),
              coupon_key: 'legacy-extra-points-empty-custom-config',
              type: CouponTypeEnum.activity,
              subscriptions_json: JSON.stringify([
                {
                  type: SubTypeEnum.extraPoints,
                  durationDay: 30,
                  totalPoints: 500,
                  customConfig: ''
                }
              ]),
              created_at: now,
              expired_at: future
            }
          }
    );

    // 3. 历史文档：缺少 expiredAt（永不过期语义）且 redeemedAt: null
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: TeamSubCouponCollectionName,
            row: {
              _id: new Types.ObjectId(),
              key: 'legacy-no-expiry',
              subscriptions: [{ type: SubTypeEnum.extraPoints, durationDay: 5, totalPoints: 500 }],
              redeemedAt: null,
              expiredAt: null
            }
          }
        : {
            table: TeamSubCouponTableName,
            row: {
              _id: createEntityId(),
              coupon_key: 'legacy-no-expiry',
              subscriptions_json: JSON.stringify([
                { type: SubTypeEnum.extraPoints, durationDay: 5, totalPoints: 500 }
              ]),
              redeemed_at: null,
              expired_at: null
            }
          }
    );

    // 4. 损坏文档：Mongo 为字符串 expiredAt，OceanBase 为非法非数组 subscriptions_json + 已过期日期
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: TeamSubCouponCollectionName,
            row: {
              _id: new Types.ObjectId(),
              key: 'corrupted-date-coupon',
              subscriptions: [{ type: SubTypeEnum.extraPoints, durationDay: 5, totalPoints: 500 }],
              expiredAt: '2099-01-01T00:00:00.000Z'
            }
          }
        : {
            table: TeamSubCouponTableName,
            row: {
              _id: createEntityId(),
              coupon_key: 'corrupted-date-coupon',
              subscriptions_json: JSON.stringify({ corrupted: 'not-an-array' }),
              expired_at: past
            }
          }
    );

    const legacyDoc = await repo.findByKey({ key: 'legacy-nullable-coupon' });
    expect(legacyDoc).toMatchObject({
      key: 'legacy-nullable-coupon',
      expiredAt: future,
      subscriptions: [{ type: SubTypeEnum.extraPoints, durationDay: 10, totalPoints: 666666.7 }]
    });
    expect(legacyDoc?.type).toBeUndefined();
    expect(legacyDoc?.createdAt).toBeUndefined();
    expect(legacyDoc?.redeemedAt).toBeUndefined();
    expect(legacyDoc?.redeemedTeamId).toBeUndefined();

    const legacyEmptyConfigDoc = await repo.findByKey({
      key: 'legacy-extra-points-empty-custom-config'
    });
    expect(legacyEmptyConfigDoc).toMatchObject({
      key: 'legacy-extra-points-empty-custom-config',
      subscriptions: [
        {
          type: SubTypeEnum.extraPoints,
          durationDay: 30,
          totalPoints: 500,
          customConfig: ''
        }
      ]
    });

    // 5. 历史未知/空串枚举字段：读接口原样保留以便兑换层返回 CouponErrEnum.invalid 并支持展示降级，写入仍严格拒绝
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: TeamSubCouponCollectionName,
            row: {
              _id: new Types.ObjectId(),
              key: 'legacy-unknown-enum-coupon',
              type: 'future_coupon_type_v9',
              subscriptions: [
                {
                  type: SubTypeEnum.standard,
                  durationDay: 30,
                  level: ''
                },
                {
                  type: 'future_sub_type_v9',
                  durationDay: 7,
                  level: 'future_level_v9'
                }
              ],
              createdAt: now,
              expiredAt: future
            }
          }
        : {
            table: TeamSubCouponTableName,
            row: {
              _id: createEntityId(),
              coupon_key: 'legacy-unknown-enum-coupon',
              type: 'future_coupon_type_v9',
              subscriptions_json: JSON.stringify([
                {
                  type: SubTypeEnum.standard,
                  durationDay: 30,
                  level: ''
                },
                {
                  type: 'future_sub_type_v9',
                  durationDay: 7,
                  level: 'future_level_v9'
                }
              ]),
              created_at: now,
              expired_at: future
            }
          }
    );

    const unknownEnumDoc = await repo.findByKey({ key: 'legacy-unknown-enum-coupon' });
    expect(unknownEnumDoc).toMatchObject({
      key: 'legacy-unknown-enum-coupon',
      type: 'future_coupon_type_v9',
      subscriptions: [
        {
          type: SubTypeEnum.standard,
          durationDay: 30,
          level: ''
        },
        {
          type: 'future_sub_type_v9',
          durationDay: 7,
          level: 'future_level_v9'
        }
      ]
    });

    const invalidTypeParse = CreateTeamSubCouponWriteSchema.safeParse({
      key: 'strict-invalid-sub-type',
      type: CouponTypeEnum.activity,
      subscriptions: [{ type: 'future_sub_type_v9', durationDay: 7 }]
    });
    expect(invalidTypeParse.success).toBe(false);
    if (!invalidTypeParse.success) {
      expect(invalidTypeParse.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: 'invalid_value',
            path: ['subscriptions', 0, 'type']
          })
        ])
      );
    }

    const invalidLevelParse = CreateTeamSubCouponWriteSchema.safeParse({
      key: 'strict-invalid-sub-level',
      type: CouponTypeEnum.activity,
      subscriptions: [
        {
          type: SubTypeEnum.standard,
          durationDay: 7,
          level: 'future_level_v9'
        }
      ]
    });
    expect(invalidLevelParse.success).toBe(false);
    if (!invalidLevelParse.success) {
      expect(invalidLevelParse.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: 'invalid_value',
            path: ['subscriptions', 0, 'level']
          })
        ])
      );
    }

    // listActive 列出未兑换且未过期券（OceanBase 两态下 redeemed_at=NULL 亦可见；Mongo 显式 null 排除在单侧用例验证）
    const activeKeys = (await repo.listActive()).map((item) => item.key);
    expect(activeKeys).toContain('legacy-nullable-coupon');
    expect(activeKeys).toContain('legacy-extra-points-empty-custom-config');
    expect(activeKeys).toContain('legacy-unknown-enum-coupon');
    expect(activeKeys).not.toContain('corrupted-date-coupon');

    expect(await repo.markRedeemedByKey({ key: 'legacy-nullable-coupon', teamId })).toBe(true);

    // CAS 核销在 redeemedAt: null + 无 expiredAt 或带旧 customConfig 时均可正常抢占，损坏/过期券 fail-closed 返回 false
    expect(
      await repo.markRedeemedByKey({
        key: 'legacy-extra-points-empty-custom-config',
        teamId
      })
    ).toBe(true);
    expect(await repo.markRedeemedByKey({ key: 'legacy-no-expiry', teamId })).toBe(true);
    expect(await repo.markRedeemedByKey({ key: 'corrupted-date-coupon', teamId })).toBe(false);

    // findByKey 遇损坏文档 Fail-Fast 抛 DbRecordCorruptedError
    await expect(repo.findByKey({ key: 'corrupted-date-coupon' })).rejects.toThrow(
      DbRecordCorruptedError
    );
  });

  it('distinguishes trailing ASCII spaces and round-trips long coupon keys (>= 256 ASCII chars) with fg_tsc_key uniqueness', async () => {
    const teamId = createEntityId();
    const now = await getServerNow();
    const future = new Date(now.getTime() + 7 * 24 * 3600 * 1000);
    const baseKey = `exact-${createEntityId()}`;
    const trailingSpaceKey = `${baseKey} `;
    const redeemBaseKey = `redeem-${createEntityId()}`;
    const redeemSpaceKey = `${redeemBaseKey} `;
    const longKey = `long-${'k'.repeat(295)}`;
    expect(longKey.length).toBe(300);

    // 1. K 与 K + " " 互不冲突且查/禁/核销均按原始字节精确匹配
    expect(
      await repo.createMany({
        items: [
          {
            key: baseKey,
            type: CouponTypeEnum.activity,
            expiredAt: future,
            subscriptions: [{ type: SubTypeEnum.extraPoints, durationDay: 7, totalPoints: 100 }]
          },
          {
            key: redeemBaseKey,
            type: CouponTypeEnum.activity,
            expiredAt: future,
            subscriptions: [{ type: SubTypeEnum.extraPoints, durationDay: 7, totalPoints: 100 }]
          }
        ]
      })
    ).toBe(2);

    expect(await repo.findByKey({ key: trailingSpaceKey })).toBeNull();
    expect(await repo.disableByKeys({ keys: [trailingSpaceKey] })).toBe(0);
    expect((await repo.findByKey({ key: baseKey }))?.expiredAt).toEqual(future);
    expect(await repo.markRedeemedByKey({ key: redeemSpaceKey, teamId })).toBe(false);
    expect((await repo.findByKey({ key: redeemBaseKey }))?.redeemedAt).toBeUndefined();

    // 可同时创建 K 与 K + " " 且重复创建 K + " " 精准报 fg_tsc_key 唯一冲突
    expect(
      await repo.createMany({
        items: [
          {
            key: trailingSpaceKey,
            type: CouponTypeEnum.activity,
            expiredAt: future,
            subscriptions: [{ type: SubTypeEnum.extraPoints, durationDay: 7, totalPoints: 200 }]
          }
        ]
      })
    ).toBe(1);
    expect((await repo.findByKey({ key: trailingSpaceKey }))?.subscriptions[0]?.totalPoints).toBe(
      200
    );
    expect((await repo.findByKey({ key: baseKey }))?.subscriptions[0]?.totalPoints).toBe(100);

    const dupSpaceErr = await repo
      .createMany({
        items: [
          {
            key: trailingSpaceKey,
            type: CouponTypeEnum.activity,
            expiredAt: future,
            subscriptions: [{ type: SubTypeEnum.extraPoints, durationDay: 7, totalPoints: 300 }]
          }
        ]
      })
      .catch((error) => error);
    expect(dupSpaceErr).toBeInstanceOf(DbUniqueConflictError);
    if (ctx.dialect === 'oceanbase') {
      expect(dupSpaceErr).toMatchObject({
        table: TeamSubCouponTableName,
        constraint: 'fg_tsc_key'
      });
    }

    expect(await repo.disableByKeys({ keys: [trailingSpaceKey] })).toBe(1);
    expect((await repo.listActive()).map((item) => item.key)).toContain(baseKey);
    expect((await repo.listActive()).map((item) => item.key)).not.toContain(trailingSpaceKey);
    expect(await repo.markRedeemedByKey({ key: redeemBaseKey, teamId })).toBe(true);

    // 2. 长券码（>= 256 ASCII 字符）无损存取、核销、禁用及真重复唯一冲突
    expect(
      await repo.createMany({
        items: [
          {
            key: longKey,
            type: CouponTypeEnum.activity,
            expiredAt: future,
            subscriptions: [{ type: SubTypeEnum.extraPoints, durationDay: 7, totalPoints: 500 }]
          }
        ]
      })
    ).toBe(1);
    const loadedLong = await repo.findByKey({ key: longKey });
    expect(loadedLong?.key).toBe(longKey);

    const dupLongErr = await repo
      .createMany({
        items: [
          {
            key: longKey,
            type: CouponTypeEnum.activity,
            expiredAt: future,
            subscriptions: [{ type: SubTypeEnum.extraPoints, durationDay: 7, totalPoints: 600 }]
          }
        ]
      })
      .catch((error) => error);
    expect(dupLongErr).toBeInstanceOf(DbUniqueConflictError);
    if (ctx.dialect === 'oceanbase') {
      expect(dupLongErr).toMatchObject({ table: TeamSubCouponTableName, constraint: 'fg_tsc_key' });
    }

    expect(await repo.markRedeemedByKey({ key: longKey, teamId })).toBe(true);
    expect((await repo.findByKey({ key: longKey }))?.redeemedTeamId).toBe(teamId);
    expect(await repo.disableByKeys({ keys: [longKey] })).toBe(1);
    expect((await repo.findByKey({ key: longKey }))?.expiredAt?.getTime()).toBeLessThan(
      future.getTime()
    );
  });

  it('commits and rolls back atomically in runInTransaction and enforces line-1 session validation', async () => {
    const teamId = createEntityId();
    const now = await getServerNow();
    const future = new Date(now.getTime() + 7 * 24 * 3600 * 1000);

    await runInTransaction(
      async (tx) => {
        const count = await repo.createMany({
          items: [
            {
              key: 'tx-coupon-1',
              type: CouponTypeEnum.activity,
              expiredAt: future,
              subscriptions: [{ type: SubTypeEnum.extraPoints, durationDay: 7, totalPoints: 200 }]
            }
          ],
          tx
        });
        expect(count).toBe(1);
      },
      { repos: [TeamSubCouponRepoToken] }
    );
    expect((await repo.findByKey({ key: 'tx-coupon-1' }))?.key).toBe('tx-coupon-1');

    await expect(
      runInTransaction(
        async (tx) => {
          expect(await repo.markRedeemedByKey({ key: 'tx-coupon-1', teamId, tx })).toBe(true);
          throw new Error('simulated redeem rollback');
        },
        { repos: [TeamSubCouponRepoToken] }
      )
    ).rejects.toThrow('simulated redeem rollback');
    expect((await repo.findByKey({ key: 'tx-coupon-1' }))?.redeemedAt).toBeUndefined();

    const wrongDatasourceManaged = createManagedDbSession({
      dialect: ctx.dialect,
      datasource: 'log',
      nativeTx: undefined
    });
    const wrongDialectManaged = createManagedDbSession({
      dialect: ctx.dialect === 'mongo' ? 'oceanbase' : 'mongo',
      datasource: 'main',
      nativeTx:
        ctx.dialect === 'mongo' ? createMockOceanBaseKysely(() => ({ rows: [] })).db : undefined
    });
    try {
      await expect(repo.findByKey({ key: '', tx: wrongDatasourceManaged.session })).rejects.toThrow(
        DbConfigurationError
      );
      await expect(repo.listActive({ tx: wrongDialectManaged.session })).rejects.toThrow(
        DbConfigurationError
      );
      await expect(repo.createMany({ items: [], tx: wrongDialectManaged.session })).rejects.toThrow(
        DbConfigurationError
      );
      await expect(
        repo.markRedeemedByKey({ key: '', teamId: 'bad', tx: wrongDatasourceManaged.session })
      ).rejects.toThrow(DbConfigurationError);
      await expect(
        repo.disableByKeys({ keys: [], tx: wrongDialectManaged.session })
      ).rejects.toThrow(DbConfigurationError);
    } finally {
      wrongDatasourceManaged.dispose('aborted');
      wrongDialectManaged.dispose('aborted');
    }

    await expect(repo.findByKey({ key: '', tx: wrongDatasourceManaged.session })).rejects.toThrow(
      DbConfigurationError
    );

    if (ctx.dialect === 'oceanbase') {
      // createMany 外方言会话 + 非法非空载荷首行抛 DbConfigurationError（而非 ZodError）
      const foreignManaged = createManagedDbSession({
        dialect: 'mongo',
        datasource: 'main',
        nativeTx: {}
      });
      try {
        await expect(
          repo.createMany({
            // @ts-expect-error 故意传入非法非空载荷，验证首行先拒绝外方言会话而非抛 ZodError
            items: [{}],
            tx: foreignManaged.session
          })
        ).rejects.toThrow(DbConfigurationError);
      } finally {
        foreignManaged.dispose('aborted');
      }

      // 真实 SeekDB EXPLAIN 验证
      const obDb = getDbRuntime('oceanbase').getOceanBaseExecutorResolver()({
        datasource: 'main',
        useReadReplica: false
      }) as Kysely<TeamSubCouponDatabase>;
      const future = new Date(Date.now() + 7 * 24 * 3600 * 1000);
      await repo.createMany({
        items: Array.from({ length: 25 }, (_, i) => ({
          key: `explain-ob-coupon-${i}`,
          type: CouponTypeEnum.activity,
          expiredAt: future,
          subscriptions: [{ type: SubTypeEnum.extraPoints, durationDay: 7, totalPoints: 100 }]
        }))
      });
      await sql.raw(`ANALYZE TABLE \`${TeamSubCouponTableName}\``).execute(obDb);

      const { captureNonTx, captureRolledBackTx, explainQueries } =
        createOceanBaseExplainCapture<TeamSubCouponDatabase>({
          executor: obDb,
          repoToken: TeamSubCouponRepoToken
        });

      const explainSubCoupon = (
        captured: Awaited<ReturnType<typeof captureNonTx>>,
        rules: Array<{
          sqlPrefix: 'select' | 'update' | 'delete';
          label: string;
          scans: Array<{ table: string; index: string | readonly string[] }>;
        }>,
        label: string
      ) =>
        assertOceanBaseExplainEntries({
          captured,
          explainQueries,
          rules,
          label
        });

      await explainSubCoupon(
        await captureNonTx(() => repo.findByKey({ key: 'explain-ob-coupon-1' })),
        [
          {
            sqlPrefix: 'select',
            label: 'teamSubCoupon.findByKey',
            scans: [{ table: TeamSubCouponTableName, index: 'fg_tsc_key' }]
          }
        ],
        'teamSubCoupon.findByKey'
      );
      await explainSubCoupon(
        await captureNonTx(() => repo.listActive()),
        [
          {
            sqlPrefix: 'select',
            label: 'teamSubCoupon.listActive',
            scans: [{ table: TeamSubCouponTableName, index: 'fg_tsc_redeemed_expired_id' }]
          }
        ],
        'teamSubCoupon.listActive'
      );
      await explainSubCoupon(
        await captureRolledBackTx((tx) =>
          repo.markRedeemedByKey({
            key: 'explain-ob-coupon-1',
            teamId: createEntityId(),
            tx
          })
        ),
        [
          {
            sqlPrefix: 'update',
            label: 'teamSubCoupon.markRedeemedByKey',
            scans: [{ table: TeamSubCouponTableName, index: 'fg_tsc_key' }]
          }
        ],
        'teamSubCoupon.markRedeemedByKey'
      );
      await explainSubCoupon(
        await captureRolledBackTx((tx) =>
          repo.disableByKeys({ keys: ['explain-ob-coupon-2'], tx })
        ),
        [
          {
            sqlPrefix: 'update',
            label: 'teamSubCoupon.disableByKeys',
            scans: [{ table: TeamSubCouponTableName, index: 'fg_tsc_key' }]
          }
        ],
        'teamSubCoupon.disableByKeys'
      );

      // 81,921 字节 description 及 129 字符 transactionId 写后回读无截断
      const longCouponKey = `long-desc-${createEntityId()}`;
      const longDescription = '券'.repeat(27_307);
      const longTxId = `tx-${'9'.repeat(126)}`;
      await repo.createMany({
        items: [
          {
            key: longCouponKey,
            type: CouponTypeEnum.activity,
            transactionId: longTxId,
            description: longDescription,
            expiredAt: future,
            subscriptions: [{ type: SubTypeEnum.extraPoints, durationDay: 7, totalPoints: 10 }]
          }
        ]
      });
      const loadedLongCoupon = await repo.findByKey({ key: longCouponKey });
      expect(loadedLongCoupon?.description).toBe(longDescription);
      expect(loadedLongCoupon?.transactionId).toBe(longTxId);

      // 验证 createMany 空与非空调用均仅解析一次执行器
      const activeRuntime = getDbRuntime('oceanbase');
      const resolveSpy = vi.spyOn(activeRuntime, 'getOceanBaseExecutorResolver');
      try {
        await repo.createMany({ items: [] });
        expect(resolveSpy).toHaveBeenCalledTimes(1);
        resolveSpy.mockClear();
        await repo.createMany({
          items: [
            {
              key: `single-resolve-${createEntityId()}`,
              type: CouponTypeEnum.activity,
              expiredAt: future,
              subscriptions: [{ type: SubTypeEnum.extraPoints, durationDay: 7, totalPoints: 10 }]
            }
          ]
        });
        expect(resolveSpy).toHaveBeenCalledTimes(1);
      } finally {
        resolveSpy.mockRestore();
      }
    }
  });

  it('round-trips and matches backslash coupon keys/metadata losslessly under OceanBase NO_BACKSLASH_ESCAPES', async () => {
    if (ctx.dialect !== 'oceanbase') {
      return;
    }
    const teamId = createEntityId();
    const now = await getServerNow();
    const future = new Date(now.getTime() + 7 * 24 * 3600 * 1000);
    const keyA = 'coupon\\a';
    const doubleKeyA = 'coupon\\\\a';
    const keyB = 'coupon\\b';
    const doubleKeyB = 'coupon\\\\b';

    await runInTransaction(
      async (tx) => {
        await withOceanBaseNoBackslashEscapesInTx({
          tx,
          run: async () => {
            expect(
              await repo.createMany({
                items: [
                  {
                    key: keyA,
                    type: CouponTypeEnum.activity,
                    transactionId: 'tx\\1',
                    description: 'desc\\1"q',
                    expiredAt: future,
                    subscriptions: [
                      { type: SubTypeEnum.extraPoints, durationDay: 7, totalPoints: 50 }
                    ]
                  },
                  {
                    key: keyB,
                    type: CouponTypeEnum.activity,
                    expiredAt: future,
                    subscriptions: [
                      { type: SubTypeEnum.extraPoints, durationDay: 7, totalPoints: 60 }
                    ]
                  }
                ],
                tx
              })
            ).toBe(2);

            const found = await repo.findByKey({ key: keyA, tx });
            expect(found).toMatchObject({
              key: keyA,
              transactionId: 'tx\\1',
              description: 'desc\\1"q'
            });
            expect(await repo.findByKey({ key: doubleKeyA, tx })).toBeNull();

            expect(await repo.markRedeemedByKey({ key: doubleKeyA, teamId, tx })).toBe(false);
            expect(await repo.markRedeemedByKey({ key: keyA, teamId, tx })).toBe(true);

            expect(await repo.disableByKeys({ keys: [doubleKeyB], tx })).toBe(0);
            expect(await repo.disableByKeys({ keys: [keyB], tx })).toBe(1);
          }
        });
      },
      { repos: [TeamSubCouponRepoToken] }
    );
  });
});

describe('TeamSubCouponRepository Mongo-specific behavior, legacy upgrade, hybrid mode, and IXSCAN verification', () => {
  afterEach(async () => {
    await closeDbRuntime();
    vi.restoreAllMocks();
  });

  it('upgrades a legacy 2-arg mongoose "team_sub_coupons" collection in place without index drift', async () => {
    const harness: MongoTestHarness = await createMongoTestHarness({ collections: [] });
    try {
      const legacySchema = new Schema(
        {
          key: { type: String, required: true },
          subscriptions: { type: [Object], required: true }
        },
        { versionKey: false }
      );
      const legacyModel = harness.client.connection.model(
        TeamSubCouponCollectionName,
        legacySchema
      );
      expect(legacyModel.collection.name).toBe(TeamSubCouponCollectionName);

      const { liveIndexes } = await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: teamSubCouponMongoCollection,
        legacyIndexes: legacySubCouponIndexes,
        expectedCreatedIndexNames: ['fg_tsc_redeemed_expired_id']
      });

      expect(liveIndexes.map((idx) => idx.name).sort()).toEqual([
        '_id_',
        'fg_tsc_redeemed_expired_id',
        'key_1'
      ]);
    } finally {
      await harness.close();
    }
  });

  it('excludes explicit null redeemedAt from listActive while still allowing atomic redemption', async () => {
    const harness = await createMongoTestHarness({ collections: [teamSubCouponMongoCollection] });
    try {
      const repo = injectRepo(TeamSubCouponRepoToken);
      const model = getDbRuntime('mongo').bindMongoModel<
        TeamSubCouponMongoDoc,
        Model<TeamSubCouponMongoDoc>
      >(teamSubCouponMongoCollection);
      const teamId = createEntityId();
      const serverNow = await getCurrentMongoServerTime(teamSubCouponMongoCollection);
      const future = new Date(serverNow.getTime() + 7 * 24 * 3600 * 1000);

      await model.collection.insertOne({
        _id: new Types.ObjectId(),
        key: 'mongo-explicit-null-redeemed',
        type: CouponTypeEnum.activity,
        subscriptions: [{ type: SubTypeEnum.extraPoints, durationDay: 10, totalPoints: 100 }],
        createdAt: serverNow,
        redeemedAt: null,
        redeemedTeamId: null,
        expiredAt: future
      });

      const activeKeys = (await repo.listActive()).map((item) => item.key);
      expect(activeKeys).not.toContain('mongo-explicit-null-redeemed');
      expect(await repo.markRedeemedByKey({ key: 'mongo-explicit-null-redeemed', teamId })).toBe(
        true
      );
      expect((await repo.findByKey({ key: 'mongo-explicit-null-redeemed' }))?.redeemedTeamId).toBe(
        teamId
      );
    } finally {
      await harness.close();
    }
  });

  it('uses IXSCAN on key_1 and fg_tsc_redeemed_expired_id without COLLSCAN or in-memory SORT', async () => {
    const harness = await createMongoTestHarness({ collections: [teamSubCouponMongoCollection] });
    try {
      const repo = injectRepo(TeamSubCouponRepoToken);
      const model = getDbRuntime('mongo').bindMongoModel<
        TeamSubCouponMongoDoc,
        Model<TeamSubCouponMongoDoc>
      >(teamSubCouponMongoCollection);
      const future = new Date(Date.now() + 7 * 24 * 3600 * 1000);

      await repo.createMany({
        items: [
          {
            key: 'explain-key-1',
            type: CouponTypeEnum.activity,
            expiredAt: future,
            subscriptions: [{ type: SubTypeEnum.extraPoints, durationDay: 7, totalPoints: 100 }]
          }
        ]
      });

      const byKeyExplain = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () => repo.findByKey({ key: 'explain-key-1' })
      });
      expect(byKeyExplain.explain.usesIndex('key_1')).toBe(true);
      expect(byKeyExplain.explain.hasCollscan).toBe(false);

      const listActiveExplain = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listActive()
      });
      expect(listActiveExplain.explain.usesIndex('fg_tsc_redeemed_expired_id')).toBe(true);
      expect(listActiveExplain.explain.hasCollscan).toBe(false);
      expect(listActiveExplain.explain.hasSort).toBe(false);

      const disableExplain = await captureAndExplainMongoQuery({
        model,
        method: 'updateMany',
        run: () => repo.disableByKeys({ keys: ['explain-key-1'] })
      });
      expect(disableExplain.explain.usesIndex('key_1')).toBe(true);
      expect(disableExplain.explain.hasCollscan).toBe(false);

      const redeemExplain = await captureAndExplainMongoQuery({
        model,
        method: 'updateOne',
        run: () => repo.markRedeemedByKey({ key: 'explain-key-1', teamId: createEntityId() })
      });
      expect(redeemExplain.explain.usesIndex('key_1')).toBe(true);
      expect(redeemExplain.explain.hasCollscan).toBe(false);
    } finally {
      await harness.close();
    }
  });

  it('supports bridged Mongo ClientSessions (co-transactional pays rollback) and OceanBase L0 DDL + closed-runtime guards', async () => {
    const harness = await createMongoTestHarness({ collections: [teamSubCouponMongoCollection] });
    try {
      const repo = injectRepo(TeamSubCouponRepoToken);
      const teamId = createEntityId();
      const future = new Date(Date.now() + 7 * 24 * 3600 * 1000);

      await runInTransaction(
        async (tx) => {
          expect(
            await repo.createMany({
              items: [
                {
                  key: 'hybrid-coupon-1',
                  type: CouponTypeEnum.activity,
                  expiredAt: future,
                  subscriptions: [
                    { type: SubTypeEnum.extraPoints, durationDay: 7, totalPoints: 100 }
                  ]
                }
              ],
              tx
            })
          ).toBe(1);
        },
        { repos: [TeamSubCouponRepoToken] }
      );

      // 验证桥接原生 ClientSession 与存量 pays 集合共享事务并原子回滚
      const paysCollection = harness.client.connection.db!.collection('pays');
      await paysCollection.insertOne({ _id: new Types.ObjectId(), marker: 'init' });
      const activeSession = await harness.client.startSession();
      const billId = new Types.ObjectId();
      try {
        await expect(
          activeSession.withTransaction(async () => {
            const managed = createManagedDbSession({
              dialect: 'mongo',
              datasource: 'main',
              nativeTx: activeSession
            });
            try {
              expect(
                await repo.markRedeemedByKey({
                  key: 'hybrid-coupon-1',
                  teamId,
                  tx: managed.session
                })
              ).toBe(true);
              await paysCollection.insertOne(
                { _id: billId, orderId: 'coupon-hybrid-coupon-1-abcde' },
                { session: activeSession }
              );
              throw new Error('abort co-transactional coupon redeem');
            } finally {
              managed.dispose('aborted');
            }
          })
        ).rejects.toThrow('abort co-transactional coupon redeem');

        expect((await repo.findByKey({ key: 'hybrid-coupon-1' }))?.redeemedAt).toBeUndefined();
        expect(await paysCollection.findOne({ _id: billId })).toBeNull();
      } finally {
        await activeSession.endSession();
      }
    } finally {
      await harness.close();
    }

    expect(TEAM_SUB_COUPON_OCEANBASE_DDL).toContain(
      'CREATE TABLE IF NOT EXISTS `team_sub_coupons`'
    );
    expect(TEAM_SUB_COUPON_OCEANBASE_DDL).toContain('`coupon_key` MEDIUMTEXT NOT NULL');
    expect(TEAM_SUB_COUPON_OCEANBASE_DDL).toContain(
      '`coupon_key_sha256` CHAR(64) GENERATED ALWAYS AS (SHA2(`coupon_key`, 256)) STORED NOT NULL'
    );
    expect(TEAM_SUB_COUPON_OCEANBASE_DDL).toContain(
      'UNIQUE KEY `fg_tsc_key` (`coupon_key_sha256`)'
    );
    expect(TEAM_SUB_COUPON_OCEANBASE_DDL).toContain(
      'KEY `fg_tsc_redeemed_expired_id` (`redeemed_at`, `expired_at`, `_id`)'
    );
    expect(TEAM_SUB_COUPON_OCEANBASE_DDL).toContain('DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;');
    expect(TEAM_SUB_COUPON_OCEANBASE_DDL).not.toContain('explicit_null_mask');

    const { db, queries } = createMockOceanBaseKysely(() => ({ rows: [] }));
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });
    const obRepo = injectRepo(TeamSubCouponRepoToken);
    const boundFindByKey = obRepo.findByKey.bind(obRepo);
    const boundListActive = obRepo.listActive.bind(obRepo);
    const boundCreateMany = obRepo.createMany.bind(obRepo);
    const boundMarkRedeemedByKey = obRepo.markRedeemedByKey.bind(obRepo);
    const boundDisableByKeys = obRepo.disableByKeys.bind(obRepo);
    expect(await boundFindByKey({ key: 'sample-key' })).toBeNull();
    expect(queries[0]?.sql).toContain('from `team_sub_coupons`');

    await closeDbRuntime();
    await expect(boundFindByKey({ key: 'any-key' })).rejects.toThrow(DbConfigurationError);
    await expect(boundListActive()).rejects.toThrow(DbConfigurationError);
    await expect(
      boundCreateMany({
        items: [
          {
            key: 'ob-key',
            type: CouponTypeEnum.activity,
            subscriptions: [{ type: SubTypeEnum.extraPoints, durationDay: 7, totalPoints: 100 }]
          }
        ]
      })
    ).rejects.toThrow(DbConfigurationError);
    await expect(
      boundMarkRedeemedByKey({ key: 'ob-key', teamId: createEntityId() })
    ).rejects.toThrow(DbConfigurationError);
    await expect(boundDisableByKeys({ keys: ['ob-key'] })).rejects.toThrow(DbConfigurationError);
  });
});
