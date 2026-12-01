import { Types, type Model, type Mongoose } from 'mongoose';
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
import { S3DownloadAliasRepoToken } from '@fastgpt/dal/db/repos/s3DownloadAlias/repo';
import { DEFAULT_S3_DOWNLOAD_ALIAS_DELETE_BATCH_LIMIT } from '@fastgpt/dal/db/repos/s3DownloadAlias/repo.type';
import {
  S3DownloadAliasCollectionName,
  s3DownloadAliasMongoCollection,
  type S3DownloadAliasMongoDoc
} from '../../../../db/repos/s3DownloadAlias/mongo/schema';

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

/** 兼容 MongoDB 6/7 `IXSCAN` 与 MongoDB 8.0 唯一索引单行快速路径 `EXPRESS_IXSCAN`。 */
const isIndexScanStage = (
  stage: { stage: string; indexName?: string },
  indexName: string
): boolean =>
  (stage.stage === 'IXSCAN' || stage.stage === 'EXPRESS_IXSCAN') && stage.indexName === indexName;

const S3_DOWNLOAD_ALIAS_EXPLAIN_PROJECTION = {
  _id: 1,
  aliasId: 1,
  aliasKey: 1,
  bucketName: 1,
  objectKey: 1,
  filename: 1,
  responseContentType: 1,
  createTime: 1,
  updateTime: 1,
  lastIssuedAt: 1,
  purgeAt: 1,
  disabledAt: 1
} as const;

const makeAliasKey = (seed: string) => seed.padEnd(64, '0').slice(0, 64);

const getMongoServerTime = async (client: Mongoose): Promise<Date> => {
  const database = client.connection.db;
  if (database === undefined) {
    throw new Error('MongoDB is not connected');
  }
  const { localTime } = await database.command({ hello: 1 });
  if (!(localTime instanceof Date)) {
    throw new Error('MongoDB hello response does not contain localTime');
  }
  return localTime;
};

const getCurrentRuntimeMongoServerTime = async (): Promise<Date> => {
  const boundModel = getDbRuntime().bindMongoModel<
    S3DownloadAliasMongoDoc,
    Model<S3DownloadAliasMongoDoc>
  >(s3DownloadAliasMongoCollection);
  const database = boundModel.db.db;
  if (database === undefined) {
    throw new Error('MongoDB is not connected');
  }
  const { localTime } = await database.command({ hello: 1 });
  if (!(localTime instanceof Date)) {
    throw new Error('MongoDB hello response does not contain localTime');
  }
  return localTime;
};

describe('S3DownloadAliasRepository Phase 1A dialect, hybrid mode & contract backend guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('fails closed with DbConfigurationError under pure oceanbase dialect without fallbackMongo', async () => {
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt'
    });

    const repo = injectRepo(S3DownloadAliasRepoToken);

    expect(() => repo.findById({ id: createEntityId() })).toThrow(DbConfigurationError);
    expect(() => repo.findByAliasId({ aliasId: 'alias-1' })).toThrow(/S3DownloadAliasRepository/);
    expect(() =>
      repo.create({
        data: {
          aliasId: 'alias-1',
          aliasKey: makeAliasKey('1'),
          bucketName: 'fastgpt-private',
          objectKey: 'chat/a.txt',
          lastIssuedAt: new Date(),
          purgeAt: new Date(Date.now() + 60_000)
        }
      })
    ).toThrow(DbConfigurationError);
  });

  it('registers only mongo backend in Phase 1A even when FASTGPT_TEST_REQUIRED_OCEANBASE=1', () => {
    const backends = createContractBackends({
      mongoCollections: [s3DownloadAliasMongoCollection],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(backends.map((entry) => entry.name)).toEqual(['mongo']);
  });

  it('routes to fallbackMongo in OceanBase hybrid mode and rejects OceanBase DbSession', async () => {
    const harness = await createMongoTestHarness({
      collections: [s3DownloadAliasMongoCollection]
    });

    try {
      await closeDbRuntime();
      const mongoDeps = createMongoRuntimeDeps({
        getMainClient: () => harness.client
      });

      configureDbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        transactionRunner: async ({ execute }) => execute({ fakeOceanBaseTx: true }),
        fallbackMongo: {
          mainWriteUrl: 'mongodb://127.0.0.1:27017/hybrid-fallback',
          ...mongoDeps
        }
      });

      const repo = injectRepo(S3DownloadAliasRepoToken);
      const now = new Date();
      const purgeAt = new Date(now.getTime() + 60 * 60 * 1000);

      // 混合模式下通过显式 { dialect: 'mongo' } 事务写入伴生 Mongo 成功。
      const created = await runInTransaction(
        (tx) =>
          repo.create({
            data: {
              aliasId: 'hybrid-alias-1',
              aliasKey: makeAliasKey('hybrid1'),
              bucketName: 'fastgpt-private',
              objectKey: 'chat/hybrid-1.txt',
              lastIssuedAt: now,
              purgeAt
            },
            tx
          }),
        { dialect: 'mongo' }
      );
      expect(created.aliasId).toBe('hybrid-alias-1');
      expect(await repo.findByAliasId({ aliasId: 'hybrid-alias-1', onlyActive: true })).toEqual(
        created
      );

      // 默认主方言 OceanBase DbSession 传入 Mongo-only 仓储时必须在事务边界显式拒绝。
      await expect(
        runInTransaction((tx) =>
          repo.create({
            data: {
              aliasId: 'hybrid-alias-bad-tx',
              aliasKey: makeAliasKey('hybrid2'),
              bucketName: 'fastgpt-private',
              objectKey: 'chat/hybrid-2.txt',
              lastIssuedAt: now,
              purgeAt
            },
            tx
          })
        )
      ).rejects.toThrow(DbConfigurationError);

      expect(await repo.findByAliasId({ aliasId: 'hybrid-alias-bad-tx' })).toBeNull();
    } finally {
      await harness.close();
    }
  });
});

describe('S3DownloadAliasRepository live contract (Phase 1A MongoDB)', () => {
  const backends = createContractBackends({
    mongoCollections: [s3DownloadAliasMongoCollection]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(S3DownloadAliasRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      });

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      it('normalizes IDs, dates, optional nulls, and supports CRUD reads', async () => {
        const createTime = new Date('2026-11-30T08:00:00.123Z');
        const updateTime = new Date('2026-11-30T08:01:00.123Z');
        const lastIssuedAt = new Date('2026-11-30T08:02:00.123Z');
        const purgeAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

        const created = await repo.create({
          data: {
            aliasId: 'alias-crud-1',
            aliasKey: makeAliasKey('crud1'),
            bucketName: 'fastgpt-private',
            objectKey: 'dataset/team-1/file.pdf',
            filename: 'file.pdf',
            responseContentType: 'application/pdf',
            createTime,
            updateTime,
            lastIssuedAt,
            purgeAt
          }
        });

        expect(created._id).toMatch(/^[0-9a-f]{24}$/);
        expect(created).toEqual({
          _id: created._id,
          aliasId: 'alias-crud-1',
          aliasKey: makeAliasKey('crud1'),
          bucketName: 'fastgpt-private',
          objectKey: 'dataset/team-1/file.pdf',
          filename: 'file.pdf',
          responseContentType: 'application/pdf',
          createTime,
          updateTime,
          lastIssuedAt,
          purgeAt,
          disabledAt: undefined
        });

        expect(await repo.findById({ id: created._id.toUpperCase() })).toEqual(created);
        expect(await repo.findById({ id: 'invalid-id' })).toBeNull();
        expect(await repo.findById({ id: createEntityId() })).toBeNull();
        expect(await repo.findByAliasId({ aliasId: 'alias-crud-1' })).toEqual(created);
        expect(await repo.findByAliasKey({ aliasKey: makeAliasKey('crud1') })).toEqual(created);
        expect(
          await repo.findByAliasKeys({
            aliasKeys: [makeAliasKey('crud1'), makeAliasKey('crud1'), makeAliasKey('missing')]
          })
        ).toEqual([created]);
        expect(await repo.findByAliasKeys({ aliasKeys: [] })).toEqual([]);
        expect(
          await repo.findByObject({
            bucketName: 'fastgpt-private',
            objectKey: 'dataset/team-1/file.pdf'
          })
        ).toEqual([created]);

        // 历史原始行携带 null 可选字段且采用标准 BSON Date 时，按主键、内联 minPurgeAt 与过期抢占均安全归一化。
        const legacyId = createEntityId();
        const legacyBaseTime = new Date('2026-11-30T07:00:00.000Z');
        await ctx.insertRawRow({
          table: S3DownloadAliasCollectionName,
          row: {
            _id: new Types.ObjectId(legacyId),
            aliasId: 'alias-legacy-1',
            aliasKey: makeAliasKey('legacy1'),
            bucketName: 'fastgpt-private',
            objectKey: 'dataset/team-1/legacy.txt',
            filename: null,
            responseContentType: null,
            createTime: legacyBaseTime,
            updateTime: legacyBaseTime,
            lastIssuedAt: legacyBaseTime,
            purgeAt,
            disabledAt: null
          }
        });

        const legacyRow = await repo.findById({ id: legacyId });
        expect(legacyRow).toEqual({
          _id: legacyId,
          aliasId: 'alias-legacy-1',
          aliasKey: makeAliasKey('legacy1'),
          bucketName: 'fastgpt-private',
          objectKey: 'dataset/team-1/legacy.txt',
          filename: undefined,
          responseContentType: undefined,
          createTime: legacyBaseTime,
          updateTime: legacyBaseTime,
          lastIssuedAt: legacyBaseTime,
          purgeAt,
          disabledAt: undefined
        });
        expect(
          await repo.findByAliasId({
            aliasId: 'alias-legacy-1',
            onlyActive: true
          })
        ).toEqual(legacyRow);
        expect(
          await repo.findByAliasKey({
            aliasKey: makeAliasKey('legacy1'),
            onlyActive: true
          })
        ).toEqual(legacyRow);
      });

      it('fails fast on corrupted single rows and warns & skips on list queries', async () => {
        const now = new Date();
        const futurePurge = new Date(now.getTime() + 60 * 60 * 1000);

        const valid = await repo.create({
          data: {
            aliasId: 'alias-valid',
            aliasKey: makeAliasKey('valid'),
            bucketName: 'fastgpt-private',
            objectKey: 'shared/object.png',
            lastIssuedAt: now,
            purgeAt: futurePurge
          }
        });

        // 1. 损坏必填日期与字符串字段（包括 null / '' / 非法日期）
        const badDateId = createEntityId();
        await ctx.insertRawRow({
          table: S3DownloadAliasCollectionName,
          row: {
            _id: new Types.ObjectId(badDateId),
            aliasId: 'alias-bad-date',
            aliasKey: makeAliasKey('baddate'),
            bucketName: 'fastgpt-private',
            objectKey: 'shared/object.png',
            createTime: null,
            updateTime: now,
            lastIssuedAt: now,
            purgeAt: futurePurge
          }
        });

        const badEmptyDisabledAtId = createEntityId();
        await ctx.insertRawRow({
          table: S3DownloadAliasCollectionName,
          row: {
            _id: new Types.ObjectId(badEmptyDisabledAtId),
            aliasId: 'alias-bad-disabled',
            aliasKey: makeAliasKey('baddisabled'),
            bucketName: 'fastgpt-private',
            objectKey: 'shared/object.png',
            createTime: now,
            updateTime: now,
            lastIssuedAt: now,
            purgeAt: futurePurge,
            disabledAt: ''
          }
        });

        const badAliasIdDocId = createEntityId();
        await ctx.insertRawRow({
          table: S3DownloadAliasCollectionName,
          row: {
            _id: new Types.ObjectId(badAliasIdDocId),
            aliasId: '',
            aliasKey: makeAliasKey('badaliasid'),
            bucketName: 'fastgpt-private',
            objectKey: 'shared/object.png',
            createTime: now,
            updateTime: now,
            lastIssuedAt: now,
            purgeAt: futurePurge
          }
        });

        // ISO 字符串 purgeAt 无法参与 BSON Date 范围过滤和后台 TTL 索引，与单条/带 minPurgeAt 查询统一按损坏行处理
        const badStringPurgeId = createEntityId();
        await ctx.insertRawRow({
          table: S3DownloadAliasCollectionName,
          row: {
            _id: new Types.ObjectId(badStringPurgeId),
            aliasId: 'alias-string-purge',
            aliasKey: makeAliasKey('stringpurge'),
            bucketName: 'fastgpt-private',
            objectKey: 'shared/object.png',
            createTime: now,
            updateTime: now,
            lastIssuedAt: now,
            purgeAt: futurePurge.toISOString()
          }
        });

        await expect(repo.findById({ id: badDateId })).rejects.toBeInstanceOf(
          DbRecordCorruptedError
        );
        await expect(repo.findByAliasId({ aliasId: 'alias-bad-date' })).rejects.toBeInstanceOf(
          DbRecordCorruptedError
        );
        await expect(
          repo.findByAliasKey({ aliasKey: makeAliasKey('baddisabled') })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);
        await expect(repo.findById({ id: badAliasIdDocId })).rejects.toBeInstanceOf(
          DbRecordCorruptedError
        );
        await expect(repo.findById({ id: badStringPurgeId })).rejects.toBeInstanceOf(
          DbRecordCorruptedError
        );
        await expect(
          repo.findByAliasId({ aliasId: 'alias-string-purge', onlyActive: true })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);
        await expect(
          repo.findByAliasKey({ aliasKey: makeAliasKey('stringpurge'), onlyActive: true })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);

        // 2. 列表查询（findByAliasKeys & findByObject）走 Warn & Skip 跳过脏行
        const byKeys = await repo.findByAliasKeys({
          aliasKeys: [
            valid.aliasKey,
            makeAliasKey('baddate'),
            makeAliasKey('baddisabled'),
            makeAliasKey('badaliasid'),
            makeAliasKey('stringpurge')
          ]
        });
        expect(byKeys).toEqual([valid]);

        const byObject = await repo.findByObject({
          bucketName: 'fastgpt-private',
          objectKey: 'shared/object.png'
        });
        expect(byObject).toEqual([valid]);
      });

      it('enforces server-clock onlyActive filtering across all read queries', async () => {
        const serverNow = await getCurrentRuntimeMongoServerTime();
        const expiredPurgeAt = new Date(serverNow.getTime() - 1_500);
        const freshPurgeAt = new Date(serverNow.getTime() + 60 * 60 * 1000);

        await repo.create({
          data: {
            aliasId: 'alias-ttl-expired',
            aliasKey: makeAliasKey('ttlexp'),
            bucketName: 'fastgpt-private',
            objectKey: 'ttl/obj.txt',
            lastIssuedAt: serverNow,
            purgeAt: expiredPurgeAt
          }
        });

        const fresh = await repo.create({
          data: {
            aliasId: 'alias-ttl-fresh',
            aliasKey: makeAliasKey('ttlfresh'),
            bucketName: 'fastgpt-private',
            objectKey: 'ttl/obj.txt',
            lastIssuedAt: serverNow,
            purgeAt: freshPurgeAt
          }
        });

        expect(
          await repo.findByAliasId({ aliasId: 'alias-ttl-expired', onlyActive: true })
        ).toBeNull();
        expect(await repo.findByAliasId({ aliasId: 'alias-ttl-fresh', onlyActive: true })).toEqual(
          fresh
        );

        expect(
          await repo.findByAliasKey({ aliasKey: makeAliasKey('ttlexp'), onlyActive: true })
        ).toBeNull();
        expect(
          await repo.findByAliasKey({ aliasKey: makeAliasKey('ttlfresh'), onlyActive: true })
        ).toEqual(fresh);

        expect(
          await repo.findByAliasKeys({
            aliasKeys: [makeAliasKey('ttlexp'), makeAliasKey('ttlfresh')],
            onlyActive: true
          })
        ).toEqual([fresh]);

        const emptyWithTime = await repo.findByAliasKeysWithServerTime({
          aliasKeys: [],
          onlyActive: true
        });
        expect(emptyWithTime.items).toEqual([]);
        expect(emptyWithTime.serverTime).toBeInstanceOf(Date);

        const missWithTime = await repo.findByAliasKeysWithServerTime({
          aliasKeys: [makeAliasKey('ttlmiss')],
          onlyActive: true
        });
        expect(missWithTime.items).toEqual([]);
        expect(missWithTime.serverTime).toBeInstanceOf(Date);
        expect(
          Math.abs(
            missWithTime.serverTime.getTime() - (await getCurrentRuntimeMongoServerTime()).getTime()
          )
        ).toBeLessThan(10_000);

        const hitWithTime = await repo.findByAliasKeysWithServerTime({
          aliasKeys: [makeAliasKey('ttlexp'), makeAliasKey('ttlfresh')],
          onlyActive: true
        });
        expect(hitWithTime.items).toEqual([fresh]);
        expect(hitWithTime.serverTime).toBeInstanceOf(Date);

        expect(
          await repo.findByObject({
            bucketName: 'fastgpt-private',
            objectKey: 'ttl/obj.txt',
            onlyActive: true
          })
        ).toEqual([fresh]);
      });

      it('preempts expired aliasKey rows via DB server clock $$NOW preserving _id, clearing stale metadata, preventing skewed-clock preemption, and guarding $literal strings', async () => {
        const serverNow = await getCurrentRuntimeMongoServerTime();
        const expiredPurgeAt = new Date(serverNow.getTime() - 1_500);
        const activePurgeAt = new Date(serverNow.getTime() + 60 * 60 * 1000);
        // 模拟宿主机时钟拨快 2 分钟，而库内 purgeAt 仍比 MongoDB 服务端时钟晚 1 分钟：绝不可被提前抢占。
        const skewedHostNow = new Date(serverNow.getTime() + 2 * 60 * 1000);
        const nearFuturePurgeAt = new Date(serverNow.getTime() + 60 * 1000);

        const nearFutureRow = await repo.create({
          data: {
            aliasId: 'skew-protected-alias-id',
            aliasKey: makeAliasKey('skewguard'),
            bucketName: 'fastgpt-private',
            objectKey: 'skew/protected.pdf',
            lastIssuedAt: serverNow,
            purgeAt: nearFuturePurgeAt
          }
        });
        expect(
          await repo.findByAliasKey({ aliasKey: nearFutureRow.aliasKey, onlyActive: true })
        ).toEqual(nearFutureRow);
        await expect(
          repo.create({
            data: {
              aliasId: 'skew-attacker-alias-id',
              aliasKey: nearFutureRow.aliasKey,
              bucketName: 'fastgpt-private',
              objectKey: 'skew/protected.pdf',
              lastIssuedAt: skewedHostNow,
              purgeAt: activePurgeAt
            },
            preemptExpired: true
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);
        expect(await repo.findByAliasKey({ aliasKey: nearFutureRow.aliasKey })).toEqual(
          nearFutureRow
        );

        const expiredRow = await repo.create({
          data: {
            aliasId: 'old-expired-alias-id',
            aliasKey: makeAliasKey('preempt1'),
            bucketName: 'fastgpt-private',
            objectKey: 'old/file.pdf',
            filename: 'old-stale.pdf',
            responseContentType: 'application/pdf',
            lastIssuedAt: new Date(serverNow.getTime() - 5_000),
            purgeAt: expiredPurgeAt,
            disabledAt: new Date(serverNow.getTime() - 1_000)
          }
        });

        // 未启用 preemptExpired 时遇到已过期唯一键仍抛出 DbUniqueConflictError。
        await expect(
          repo.create({
            data: {
              aliasId: 'new-alias-no-preempt',
              aliasKey: makeAliasKey('preempt1'),
              bucketName: 'fastgpt-private',
              objectKey: 'new/file.pdf',
              lastIssuedAt: serverNow,
              purgeAt: activePurgeAt
            }
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);

        // 启用 preemptExpired 后按 $$NOW 原子抢占过期行，保留原 _id 并彻底清理省略的可选字段。
        const preempted = await repo.create({
          data: {
            aliasId: 'new-preempted-alias-id',
            aliasKey: makeAliasKey('preempt1'),
            bucketName: 'fastgpt-private',
            objectKey: 'new/file-no-meta.bin',
            lastIssuedAt: serverNow,
            purgeAt: activePurgeAt
          },
          preemptExpired: true
        });

        expect(preempted._id).toBe(expiredRow._id);
        expect(preempted.aliasId).toBe('new-preempted-alias-id');
        expect(preempted.objectKey).toBe('new/file-no-meta.bin');
        expect(preempted.filename).toBeUndefined();
        expect(preempted.responseContentType).toBeUndefined();
        expect(preempted.disabledAt).toBeUndefined();
        expect(preempted.purgeAt).toEqual(activePurgeAt);

        // 以 `$` 开头的字符串字段在聚合更新管道抢占中必须按字面值保存，不得触发字段引用注入。
        const literalSeed = await repo.create({
          data: {
            aliasId: 'literal-old-alias',
            aliasKey: makeAliasKey('literalpreempt'),
            bucketName: 'fastgpt-private',
            objectKey: 'literal/old.txt',
            lastIssuedAt: serverNow,
            purgeAt: expiredPurgeAt
          }
        });
        const literalPreempted = await repo.create({
          data: {
            aliasId: '$aliasKey',
            aliasKey: literalSeed.aliasKey,
            bucketName: '$purgeAt',
            objectKey: '$$NOW/file.txt',
            filename: '$disabledAt.txt',
            responseContentType: '$bucketName',
            lastIssuedAt: serverNow,
            purgeAt: activePurgeAt
          },
          preemptExpired: true
        });
        expect(literalPreempted._id).toBe(literalSeed._id);
        expect(literalPreempted.aliasId).toBe('$aliasKey');
        expect(literalPreempted.bucketName).toBe('$purgeAt');
        expect(literalPreempted.objectKey).toBe('$$NOW/file.txt');
        expect(literalPreempted.filename).toBe('$disabledAt.txt');
        expect(literalPreempted.responseContentType).toBe('$bucketName');

        // createMany 混合批次：[新行0, 过期抢占行1, 新行2]
        const expiredBoundary = await repo.create({
          data: {
            aliasId: 'old-boundary-alias-id',
            aliasKey: makeAliasKey('preempt2'),
            bucketName: 'fastgpt-private',
            objectKey: 'old/boundary.txt',
            filename: 'stale.txt',
            disabledAt: serverNow,
            lastIssuedAt: serverNow,
            purgeAt: expiredPurgeAt
          }
        });

        const batchCreated = await repo.createMany({
          items: [
            {
              aliasId: 'fresh-batch-0',
              aliasKey: makeAliasKey('batch0'),
              bucketName: 'fastgpt-private',
              objectKey: 'batch/0.txt',
              lastIssuedAt: serverNow,
              purgeAt: activePurgeAt
            },
            {
              aliasId: 'new-boundary-alias-id',
              aliasKey: makeAliasKey('preempt2'),
              bucketName: 'fastgpt-private',
              objectKey: 'new/boundary.txt',
              lastIssuedAt: serverNow,
              purgeAt: activePurgeAt
            },
            {
              aliasId: 'fresh-batch-2',
              aliasKey: makeAliasKey('batch2'),
              bucketName: 'fastgpt-private',
              objectKey: 'batch/2.txt',
              lastIssuedAt: serverNow,
              purgeAt: activePurgeAt
            }
          ],
          preemptExpired: true
        });

        expect(batchCreated).toHaveLength(3);
        expect(batchCreated[0]?.aliasId).toBe('fresh-batch-0');
        expect(batchCreated[1]?._id).toBe(expiredBoundary._id);
        expect(batchCreated[1]?.aliasId).toBe('new-boundary-alias-id');
        expect(batchCreated[1]?.filename).toBeUndefined();
        expect(batchCreated[1]?.disabledAt).toBeUndefined();
        expect(batchCreated[2]?.aliasId).toBe('fresh-batch-2');

        // 活跃 aliasKey 冲突必须抛 DbUniqueConflictError
        await expect(
          repo.create({
            data: {
              aliasId: 'dup-active-alias-id',
              aliasKey: makeAliasKey('preempt1'),
              bucketName: 'fastgpt-private',
              objectKey: 'other/file.bin',
              lastIssuedAt: serverNow,
              purgeAt: activePurgeAt
            },
            preemptExpired: true
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);

        // aliasId 冲突（不同 aliasKey）必须抛 DbUniqueConflictError
        await expect(
          repo.create({
            data: {
              aliasId: 'new-preempted-alias-id',
              aliasKey: makeAliasKey('distinctkey'),
              bucketName: 'fastgpt-private',
              objectKey: 'other/file2.bin',
              lastIssuedAt: serverNow,
              purgeAt: activePurgeAt
            },
            preemptExpired: true
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);

        // 批量 createMany 含一个活跃冲突键 A 与一个可抢占过期键 B 时，无论 [A, B] 或 [B, A] 顺序：
        // B 均应先被成功抢占续期，随后统一抛 DbUniqueConflictError（使 SDK 回查同时取到 A 与 B）。
        for (const order of ['active-first', 'expired-first'] as const) {
          const activeItem = {
            aliasId: `batch-race-active-${order}`,
            aliasKey: makeAliasKey(`racea${order}`),
            bucketName: 'fastgpt-private',
            objectKey: `race/a-${order}.bin`,
            lastIssuedAt: serverNow,
            purgeAt: activePurgeAt
          };
          const expiredSeed = {
            aliasId: `batch-race-old-${order}`,
            aliasKey: makeAliasKey(`raceb${order}`),
            bucketName: 'fastgpt-private',
            objectKey: `race/b-old-${order}.bin`,
            lastIssuedAt: serverNow,
            purgeAt: expiredPurgeAt
          };
          const seededActive = await repo.create({ data: activeItem });
          const seededExpired = await repo.create({ data: expiredSeed });

          const batchActiveArg = {
            aliasId: `batch-race-dup-${order}`,
            aliasKey: activeItem.aliasKey,
            bucketName: 'fastgpt-private',
            objectKey: `race/a-dup-${order}.bin`,
            lastIssuedAt: serverNow,
            purgeAt: activePurgeAt
          };
          const batchExpiredArg = {
            aliasId: `batch-race-new-${order}`,
            aliasKey: expiredSeed.aliasKey,
            bucketName: 'fastgpt-private',
            objectKey: `race/b-new-${order}.bin`,
            lastIssuedAt: serverNow,
            purgeAt: activePurgeAt
          };
          const batchItems =
            order === 'active-first'
              ? [batchActiveArg, batchExpiredArg]
              : [batchExpiredArg, batchActiveArg];

          await expect(
            repo.createMany({
              items: batchItems,
              preemptExpired: true
            })
          ).rejects.toBeInstanceOf(DbUniqueConflictError);

          const recovered = await repo.findByAliasKeys({
            aliasKeys: [activeItem.aliasKey, expiredSeed.aliasKey],
            onlyActive: true
          });
          expect(recovered).toHaveLength(2);
          const recoveredB = recovered.find((row) => row.aliasKey === expiredSeed.aliasKey);
          expect(recoveredB?._id).toBe(seededExpired._id);
          expect(recoveredB?.aliasId).toBe(batchExpiredArg.aliasId);
          expect(recoveredB?.purgeAt).toEqual(activePurgeAt);
          expect(recovered.find((row) => row.aliasKey === activeItem.aliasKey)?._id).toBe(
            seededActive._id
          );
        }

        // 先发生唯一键冲突、后续抢占遇到系统异常（如连接中断）时，绝不能被前序冲突吞掉
        if (getDbRuntime().dialect === 'mongo') {
          const activeConflictSeed = await repo.create({
            data: {
              aliasId: 'conflict-before-error-active',
              aliasKey: makeAliasKey('conflictbeforeerr_a'),
              bucketName: 'fastgpt-private',
              objectKey: 'race/conflict-before-err-a.bin',
              lastIssuedAt: serverNow,
              purgeAt: activePurgeAt
            }
          });
          await repo.create({
            data: {
              aliasId: 'conflict-before-error-expired',
              aliasKey: makeAliasKey('conflictbeforeerr_b'),
              bucketName: 'fastgpt-private',
              objectKey: 'race/conflict-before-err-b.bin',
              lastIssuedAt: serverNow,
              purgeAt: expiredPurgeAt
            }
          });

          const boundModel = getDbRuntime().bindMongoModel<
            S3DownloadAliasMongoDoc,
            Model<S3DownloadAliasMongoDoc>
          >(s3DownloadAliasMongoCollection);
          const originalFindOneAndUpdate = boundModel.findOneAndUpdate.bind(boundModel);
          let preemptCalls = 0;
          const preemptSpy = vi
            .spyOn(boundModel, 'findOneAndUpdate')
            .mockImplementation((...args: Parameters<typeof boundModel.findOneAndUpdate>) => {
              preemptCalls += 1;
              if (preemptCalls === 2) {
                throw new Error('simulated network disconnect');
              }
              return originalFindOneAndUpdate(...args);
            });

          try {
            await expect(
              repo.createMany({
                items: [
                  {
                    aliasId: 'conflict-before-error-dup',
                    aliasKey: activeConflictSeed.aliasKey,
                    bucketName: 'fastgpt-private',
                    objectKey: 'race/conflict-before-err-dup.bin',
                    lastIssuedAt: serverNow,
                    purgeAt: activePurgeAt
                  },
                  {
                    aliasId: 'conflict-before-error-renew',
                    aliasKey: makeAliasKey('conflictbeforeerr_b'),
                    bucketName: 'fastgpt-private',
                    objectKey: 'race/conflict-before-err-renew.bin',
                    lastIssuedAt: serverNow,
                    purgeAt: activePurgeAt
                  }
                ],
                preemptExpired: true
              })
            ).rejects.toThrow('simulated network disconnect');
            expect(preemptCalls).toBe(2);
          } finally {
            preemptSpy.mockRestore();
          }
        }

        // 抢占过期 aliasKey 时若新 aliasId 与另一活跃文档冲突，必须抛 DbUniqueConflictError
        await repo.create({
          data: {
            aliasId: 'expired-for-alias-collision',
            aliasKey: makeAliasKey('expcollision'),
            bucketName: 'fastgpt-private',
            objectKey: 'exp/c.txt',
            lastIssuedAt: serverNow,
            purgeAt: expiredPurgeAt
          }
        });
        await expect(
          repo.create({
            data: {
              aliasId: 'fresh-batch-0',
              aliasKey: makeAliasKey('expcollision'),
              bucketName: 'fastgpt-private',
              objectKey: 'exp/c2.txt',
              lastIssuedAt: serverNow,
              purgeAt: activePurgeAt
            },
            preemptExpired: true
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);
      });

      it('supports monotonic $max lease touches, disableByAliasId, object deletions, and bounded deleteExpiredBefore with secondary guard', async () => {
        const now = new Date();
        const t0 = new Date(now.getTime() + 30 * 60 * 1000);
        const tOlder = new Date(now.getTime() + 15 * 60 * 1000);
        const tNewer = new Date(now.getTime() + 90 * 60 * 1000);
        const reissuedAt = new Date(now.getTime() + 5_000);

        const a1 = await repo.create({
          data: {
            aliasId: 'lease-1',
            aliasKey: makeAliasKey('lease1'),
            bucketName: 'fastgpt-private',
            objectKey: 'obj/a.txt',
            lastIssuedAt: now,
            purgeAt: t0
          }
        });
        const a2 = await repo.create({
          data: {
            aliasId: 'lease-2',
            aliasKey: makeAliasKey('lease2'),
            bucketName: 'fastgpt-private',
            objectKey: 'obj/b.txt',
            lastIssuedAt: now,
            purgeAt: t0
          }
        });
        await repo.create({
          data: {
            aliasId: 'other-bucket-same-key',
            aliasKey: makeAliasKey('otherbucket'),
            bucketName: 'fastgpt-public',
            objectKey: 'obj/a.txt',
            lastIssuedAt: now,
            purgeAt: t0
          }
        });

        await repo.touchLeases({ items: [] });
        await repo.touchLeases({
          items: [
            { aliasId: a1.aliasId, purgeAt: tNewer, lastIssuedAt: reissuedAt },
            { aliasId: a2.aliasId, purgeAt: tOlder, lastIssuedAt: reissuedAt }
          ]
        });

        const afterTouch1 = await repo.findByAliasId({ aliasId: a1.aliasId });
        const afterTouch2 = await repo.findByAliasId({ aliasId: a2.aliasId });
        expect(afterTouch1?.purgeAt).toEqual(tNewer);
        expect(afterTouch1?.lastIssuedAt).toEqual(reissuedAt);
        expect(afterTouch1?.updateTime).toEqual(reissuedAt);
        // $max 绝不回退已更大的 purgeAt
        expect(afterTouch2?.purgeAt).toEqual(t0);
        expect(afterTouch2?.lastIssuedAt).toEqual(reissuedAt);

        // 省略 lastIssuedAt 时使用数据库服务端时钟 $$NOW 写入并保持 purgeAt 单调
        const serverBeforeTouch = await getCurrentRuntimeMongoServerTime();
        await repo.touchLeases({
          items: [{ aliasId: a2.aliasId, purgeAt: tNewer }]
        });
        const serverAfterTouch = await getCurrentRuntimeMongoServerTime();
        const afterServerTouch = await repo.findByAliasId({ aliasId: a2.aliasId });
        expect(afterServerTouch?.purgeAt).toEqual(tNewer);
        expect(afterServerTouch?.lastIssuedAt.getTime()).toBeGreaterThanOrEqual(
          serverBeforeTouch.getTime()
        );
        expect(afterServerTouch?.lastIssuedAt.getTime()).toBeLessThanOrEqual(
          serverAfterTouch.getTime()
        );
        expect(afterServerTouch?.updateTime).toEqual(afterServerTouch?.lastIssuedAt);

        const disabledAt = new Date(now.getTime() + 10_000);
        expect(await repo.disableByAliasId({ aliasId: a1.aliasId, disabledAt })).toBe(true);
        expect(await repo.disableByAliasId({ aliasId: 'missing-alias', disabledAt })).toBe(false);
        const disabledDoc = await repo.findByAliasId({ aliasId: a1.aliasId });
        expect(disabledDoc?.disabledAt).toEqual(disabledAt);
        expect(disabledDoc?.updateTime).toEqual(disabledAt);

        // 按 bucket + objectKey 隔离删除
        expect(
          await repo.deleteByObject({ bucketName: 'fastgpt-private', objectKey: 'obj/a.txt' })
        ).toBe(1);
        expect(await repo.findByAliasId({ aliasId: 'other-bucket-same-key' })).not.toBeNull();

        expect(await repo.deleteByObjects({ bucketName: 'fastgpt-private', objectKeys: [] })).toBe(
          0
        );
        expect(
          await repo.deleteByObjects({
            bucketName: 'fastgpt-private',
            objectKeys: ['obj/b.txt', 'obj/b.txt', 'obj/missing.txt']
          })
        ).toBe(1);
        expect(await repo.findByAliasId({ aliasId: a2.aliasId })).toBeNull();

        // 分批过期清理与二次 purgeAt <= before 守卫验证
        await ctx.clearAll();
        const cleanupCutoff = new Date(now.getTime() + 40 * 60 * 1000);
        const oldest = new Date(cleanupCutoff.getTime() - 20_000);
        const middle = new Date(cleanupCutoff.getTime() - 10_000);
        const boundary = new Date(cleanupCutoff.getTime());
        const fresh = new Date(cleanupCutoff.getTime() + 10_000);

        const [expOldest, expMiddle, expBoundary, keepFresh] = await repo.createMany({
          items: [
            {
              aliasId: 'clean-1',
              aliasKey: makeAliasKey('clean1'),
              bucketName: 'fastgpt-private',
              objectKey: 'clean/1',
              lastIssuedAt: now,
              purgeAt: oldest
            },
            {
              aliasId: 'clean-2',
              aliasKey: makeAliasKey('clean2'),
              bucketName: 'fastgpt-private',
              objectKey: 'clean/2',
              lastIssuedAt: now,
              purgeAt: middle
            },
            {
              aliasId: 'clean-3',
              aliasKey: makeAliasKey('clean3'),
              bucketName: 'fastgpt-private',
              objectKey: 'clean/3',
              lastIssuedAt: now,
              purgeAt: boundary
            },
            {
              aliasId: 'clean-fresh',
              aliasKey: makeAliasKey('cleanfresh'),
              bucketName: 'fastgpt-private',
              objectKey: 'clean/fresh',
              lastIssuedAt: now,
              purgeAt: fresh
            }
          ]
        });

        expect(await repo.deleteExpiredBefore({ before: cleanupCutoff, limit: 0 })).toBe(0);
        expect(await repo.deleteExpiredBefore({ before: cleanupCutoff, limit: -1 })).toBe(0);
        expect(await repo.deleteExpiredBefore({ before: cleanupCutoff, limit: 1 })).toBe(1);
        expect(await repo.findById({ id: expOldest!._id })).toBeNull();
        expect(await repo.findById({ id: expMiddle!._id })).not.toBeNull();

        // 若选批后有记录被并发续租超过 before，二次 deleteMany 守卫 { purgeAt: { $lte: before } } 必须保护其不被误删。
        const boundModel = getDbRuntime().bindMongoModel<
          S3DownloadAliasMongoDoc,
          Model<S3DownloadAliasMongoDoc>
        >(s3DownloadAliasMongoCollection);
        const originalDeleteMany = boundModel.deleteMany.bind(boundModel);
        let simulatedConcurrentRenewal = false;
        const deleteManySpy = vi
          .spyOn(boundModel, 'deleteMany')
          .mockImplementation((filter, options) => {
            const query = originalDeleteMany(filter, options);
            if (!simulatedConcurrentRenewal) {
              simulatedConcurrentRenewal = true;
              const originalExec = query.exec.bind(query);
              query.exec = async () => {
                await repo.touchLeases({
                  items: [
                    {
                      aliasId: expBoundary!.aliasId,
                      purgeAt: fresh,
                      lastIssuedAt: now
                    }
                  ]
                });
                return originalExec();
              };
            }
            return query;
          });

        const deletedBatch = await repo.deleteExpiredBefore({ before: cleanupCutoff });
        expect(deletedBatch).toBe(1);
        expect(deleteManySpy).toHaveBeenCalledWith(
          expect.objectContaining({
            purgeAt: { $lte: cleanupCutoff }
          }),
          expect.any(Object)
        );
        expect(await repo.findById({ id: expMiddle!._id })).toBeNull();
        expect(await repo.findById({ id: expBoundary!._id })).not.toBeNull();
        expect(await repo.findById({ id: keepFresh!._id })).not.toBeNull();
        deleteManySpy.mockRestore();
      });

      it('commits with ordered afterCommit hooks, handles expired preemption inside tx safely, and rolls back cleanly', async () => {
        const serverNow = await getCurrentRuntimeMongoServerTime();
        const expiredPurgeAt = new Date(serverNow.getTime() - 1_500);
        const activePurgeAt = new Date(serverNow.getTime() + 60 * 60 * 1000);

        const expiredDoc = await repo.create({
          data: {
            aliasId: 'tx-old-alias',
            aliasKey: makeAliasKey('txpreempt'),
            bucketName: 'fastgpt-private',
            objectKey: 'tx/old.txt',
            filename: 'old.txt',
            disabledAt: serverNow,
            lastIssuedAt: serverNow,
            purgeAt: expiredPurgeAt
          }
        });

        const events: string[] = [];
        const committed = await runInTransaction(async (tx) => {
          const [preempted, fresh] = await repo.createMany({
            items: [
              {
                aliasId: 'tx-new-alias',
                aliasKey: makeAliasKey('txpreempt'),
                bucketName: 'fastgpt-private',
                objectKey: 'tx/new.txt',
                lastIssuedAt: serverNow,
                purgeAt: activePurgeAt
              },
              {
                aliasId: 'tx-fresh-alias',
                aliasKey: makeAliasKey('txfresh'),
                bucketName: 'fastgpt-private',
                objectKey: 'tx/fresh.txt',
                lastIssuedAt: serverNow,
                purgeAt: activePurgeAt
              }
            ],
            preemptExpired: true,
            tx
          });

          tx.afterCommit(() => {
            events.push(`preempted:${preempted!._id}:${preempted!.aliasId}`);
          });
          tx.afterCommit(() => {
            events.push(`fresh:${fresh!.aliasId}`);
          });
          return { preempted: preempted!, fresh: fresh! };
        });

        expect(committed.preempted._id).toBe(expiredDoc._id);
        expect(committed.preempted.filename).toBeUndefined();
        expect(committed.preempted.disabledAt).toBeUndefined();
        expect(events).toEqual([
          `preempted:${expiredDoc._id}:tx-new-alias`,
          'fresh:tx-fresh-alias'
        ]);
        expect(await repo.findByAliasId({ aliasId: 'tx-fresh-alias' })).not.toBeNull();

        // 事务内发生异常时，所有新增与抢占更新以及 afterCommit 均完整回滚。
        const abortedHook = vi.fn();
        await expect(
          runInTransaction(async (tx) => {
            await repo.create({
              data: {
                aliasId: 'tx-abort-alias',
                aliasKey: makeAliasKey('txabort'),
                bucketName: 'fastgpt-private',
                objectKey: 'tx/abort.txt',
                lastIssuedAt: serverNow,
                purgeAt: activePurgeAt
              },
              preemptExpired: true,
              tx
            });
            tx.afterCommit(abortedHook);
            throw new Error('simulated tx failure');
          })
        ).rejects.toThrow('simulated tx failure');

        expect(abortedHook).not.toHaveBeenCalled();
        expect(await repo.findByAliasId({ aliasId: 'tx-abort-alias' })).toBeNull();

        // 事务内活跃键冲突应抛 DbUniqueConflictError 并回滚同事务前序写入。
        await expect(
          runInTransaction(async (tx) => {
            await repo.create({
              data: {
                aliasId: 'tx-pre-conflict-alias',
                aliasKey: makeAliasKey('txpreconflict'),
                bucketName: 'fastgpt-private',
                objectKey: 'tx/pre.txt',
                lastIssuedAt: serverNow,
                purgeAt: activePurgeAt
              },
              tx
            });
            await repo.create({
              data: {
                aliasId: 'tx-conflict-alias',
                aliasKey: makeAliasKey('txfresh'),
                bucketName: 'fastgpt-private',
                objectKey: 'tx/conflict.txt',
                lastIssuedAt: serverNow,
                purgeAt: activePurgeAt
              },
              preemptExpired: true,
              tx
            });
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);

        expect(await repo.findByAliasId({ aliasId: 'tx-pre-conflict-alias' })).toBeNull();
      });

      it('forwards non-transactional ClientSession (inTransaction === false) through unordered createMany and expired preemption', async () => {
        if (getDbRuntime().dialect !== 'mongo') {
          return;
        }

        const serverNow = await getCurrentRuntimeMongoServerTime();
        const expiredPurgeAt = new Date(serverNow.getTime() - 1_500);
        const activePurgeAt = new Date(serverNow.getTime() + 60 * 60 * 1000);

        const expiredSeed = await repo.create({
          data: {
            aliasId: 'nontx-session-old-alias',
            aliasKey: makeAliasKey('nontxsession_exp'),
            bucketName: 'fastgpt-private',
            objectKey: 'nontx/old.txt',
            filename: 'stale.txt',
            disabledAt: serverNow,
            lastIssuedAt: serverNow,
            purgeAt: expiredPurgeAt
          }
        });

        const boundModel = getDbRuntime().bindMongoModel<
          S3DownloadAliasMongoDoc,
          Model<S3DownloadAliasMongoDoc>
        >(s3DownloadAliasMongoCollection);
        const rawSession = await boundModel.db.startSession();
        const insertManySpy = vi.spyOn(boundModel, 'insertMany');
        const findOneAndUpdateSpy = vi.spyOn(boundModel, 'findOneAndUpdate');

        try {
          expect(rawSession.inTransaction()).toBe(false);
          const managed = createManagedDbSession({
            dialect: 'mongo',
            datasource: 'main',
            nativeTx: rawSession
          });

          const created = await repo.createMany({
            items: [
              {
                aliasId: 'nontx-session-fresh-alias',
                aliasKey: makeAliasKey('nontxsession_fresh'),
                bucketName: 'fastgpt-private',
                objectKey: 'nontx/fresh.txt',
                lastIssuedAt: serverNow,
                purgeAt: activePurgeAt
              },
              {
                aliasId: 'nontx-session-new-alias',
                aliasKey: expiredSeed.aliasKey,
                bucketName: 'fastgpt-private',
                objectKey: 'nontx/new.txt',
                lastIssuedAt: serverNow,
                purgeAt: activePurgeAt
              }
            ],
            preemptExpired: true,
            tx: managed.session
          });

          expect(created).toHaveLength(2);
          expect(created[0]?.aliasId).toBe('nontx-session-fresh-alias');
          expect(created[1]?._id).toBe(expiredSeed._id);
          expect(created[1]?.aliasId).toBe('nontx-session-new-alias');
          expect(created[1]?.filename).toBeUndefined();
          expect(created[1]?.disabledAt).toBeUndefined();

          expect(insertManySpy).toHaveBeenCalledTimes(1);
          expect(insertManySpy.mock.calls[0]?.[1]).toMatchObject({
            session: rawSession,
            ordered: false
          });
          expect(findOneAndUpdateSpy).toHaveBeenCalledTimes(1);
          expect(findOneAndUpdateSpy.mock.calls[0]?.[2]).toMatchObject({
            session: rawSession
          });
        } finally {
          insertManySpy.mockRestore();
          findOneAndUpdateSpy.mockRestore();
          await rawSession.endSession();
        }
      });
    });
  }
});

describe('S3DownloadAliasRepository MongoDB indexes, query plans & bounded default cleanup', () => {
  it('preserves all 4 legacy indexes, uses IXSCAN without SORT, and bounds default cleanup', async () => {
    const harness = await createMongoTestHarness({
      collections: [s3DownloadAliasMongoCollection]
    });

    try {
      const inspect = await inspectMongoIndexes({
        client: harness.client,
        collections: [s3DownloadAliasMongoCollection]
      });
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);
      expect(inspect.extraManagedIndexes).toEqual([]);

      const db = harness.client.connection.db;
      expect(db).toBeDefined();
      if (db === undefined) {
        return;
      }

      const collection = db.collection(S3DownloadAliasCollectionName);
      const liveIndexes = await collection.indexes();
      const aliasIdIdx = liveIndexes.find((idx) => idx.name === 'aliasId_1');
      const aliasKeyIdx = liveIndexes.find((idx) => idx.name === 'aliasKey_1');
      const purgeAtIdx = liveIndexes.find((idx) => idx.name === 'purgeAt_1');
      const objectIdx = liveIndexes.find((idx) => idx.name === 'bucketName_1_objectKey_1');

      expect(aliasIdIdx?.key).toEqual({ aliasId: 1 });
      expect(aliasIdIdx?.unique).toBe(true);
      expect(aliasKeyIdx?.key).toEqual({ aliasKey: 1 });
      expect(aliasKeyIdx?.unique).toBe(true);
      expect(purgeAtIdx?.key).toEqual({ purgeAt: 1 });
      expect(purgeAtIdx?.expireAfterSeconds).toBe(0);
      expect(objectIdx?.key).toEqual({ bucketName: 1, objectKey: 1 });

      const now = new Date();
      const cutoff = new Date(now.getTime() + 30 * 60 * 1000);
      const totalExpiredDocs = DEFAULT_S3_DOWNLOAD_ALIAS_DELETE_BATCH_LIMIT + 2;
      const extraFreshDocs = 20;
      const basePurgeMs = cutoff.getTime() - 20 * 60 * 1000;

      await collection.insertMany([
        ...Array.from({ length: totalExpiredDocs }, (_, index) => ({
          _id: new Types.ObjectId(),
          aliasId: `plan-alias-${index}`,
          aliasKey: makeAliasKey(`plankey-${index}-`),
          bucketName: 'fastgpt-private',
          objectKey: `plan/obj-${index}`,
          createTime: now,
          updateTime: now,
          lastIssuedAt: now,
          purgeAt: new Date(basePurgeMs + index)
        })),
        ...Array.from({ length: extraFreshDocs }, (_, index) => ({
          _id: new Types.ObjectId(),
          aliasId: `plan-alias-active-${index}`,
          aliasKey: makeAliasKey(`plankey-active-${index}-`),
          bucketName: 'fastgpt-private',
          objectKey: `plan/obj-active-${index}`,
          createTime: now,
          updateTime: now,
          lastIssuedAt: now,
          purgeAt: new Date(cutoff.getTime() + (index + 1) * 60 * 1000)
        })),
        {
          _id: new Types.ObjectId(),
          aliasId: 'plan-alias-fresh',
          aliasKey: makeAliasKey('plankey-fresh-'),
          bucketName: 'fastgpt-private',
          objectKey: 'plan/obj-fresh',
          createTime: now,
          updateTime: now,
          lastIssuedAt: now,
          purgeAt: new Date(cutoff.getTime() + 30 * 60 * 1000)
        }
      ]);

      // 1. findByAliasId 真实查询形态（{ aliasId }）：兼容 IXSCAN 与 MongoDB 8 EXPRESS_IXSCAN，无 SORT / COLLSCAN
      const aliasIdExplain = ExplainStatsSchema.parse(
        await collection
          .find(
            { aliasId: 'plan-alias-fresh' },
            { projection: S3_DOWNLOAD_ALIAS_EXPLAIN_PROJECTION }
          )
          .limit(1)
          .explain('executionStats')
      );
      const aliasIdStages = collectWinningPlanStages(aliasIdExplain);
      expect(aliasIdStages.some((stage) => stage.stage === 'SORT')).toBe(false);
      expect(aliasIdStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
      expect(aliasIdStages.some((stage) => isIndexScanStage(stage, 'aliasId_1'))).toBe(true);
      expect(aliasIdExplain.executionStats.nReturned).toBe(1);

      // 2. findByAliasKey 真实查询形态（{ aliasKey }）：兼容 IXSCAN 与 MongoDB 8 EXPRESS_IXSCAN，无 SORT / COLLSCAN
      const aliasKeyExplain = ExplainStatsSchema.parse(
        await collection
          .find(
            { aliasKey: makeAliasKey('plankey-fresh-') },
            { projection: S3_DOWNLOAD_ALIAS_EXPLAIN_PROJECTION }
          )
          .limit(1)
          .explain('executionStats')
      );
      const aliasKeyStages = collectWinningPlanStages(aliasKeyExplain);
      expect(aliasKeyStages.some((stage) => stage.stage === 'SORT')).toBe(false);
      expect(aliasKeyStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
      expect(aliasKeyStages.some((stage) => isIndexScanStage(stage, 'aliasKey_1'))).toBe(true);
      expect(aliasKeyExplain.executionStats.nReturned).toBe(1);

      // 3. findByAliasKeys 真实查询形态（$in + $expr 服务端时钟 $$NOW）命中 aliasKey_1，无 SORT / COLLSCAN
      const aliasKeysExplain = ExplainStatsSchema.parse(
        await collection
          .find(
            {
              aliasKey: {
                $in: [makeAliasKey('plankey-fresh-'), makeAliasKey('plankey-0-')]
              },
              $expr: {
                $and: [{ $eq: [{ $type: '$purgeAt' }, 'date'] }, { $gt: ['$purgeAt', '$$NOW'] }]
              }
            },
            { projection: S3_DOWNLOAD_ALIAS_EXPLAIN_PROJECTION }
          )
          .explain('executionStats')
      );
      const aliasKeysStages = collectWinningPlanStages(aliasKeysExplain);
      expect(aliasKeysStages.some((stage) => stage.stage === 'SORT')).toBe(false);
      expect(aliasKeysStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
      expect(aliasKeysStages.some((stage) => isIndexScanStage(stage, 'aliasKey_1'))).toBe(true);

      // 3b. findByAliasKeysWithServerTime 实际 aggregate $facet 管道命中 aliasKey_1，无 SORT / COLLSCAN
      const rawAggregateExplain = await collection
        .aggregate(
          [
            {
              $match: {
                aliasKey: {
                  $in: [makeAliasKey('plankey-fresh-'), makeAliasKey('plankey-0-')]
                },
                $expr: {
                  $and: [{ $eq: [{ $type: '$purgeAt' }, 'date'] }, { $gt: ['$purgeAt', '$$NOW'] }]
                }
              }
            },
            {
              $facet: {
                docs: [{ $project: S3_DOWNLOAD_ALIAS_EXPLAIN_PROJECTION }]
              }
            },
            {
              $project: {
                docs: 1,
                serverTime: '$$NOW'
              }
            }
          ],
          { explain: true }
        )
        .toArray();
      const aggregateExplainRoot = isRecord(rawAggregateExplain[0])
        ? rawAggregateExplain[0]
        : rawAggregateExplain;
      const cursorStage =
        isRecord(aggregateExplainRoot) && Array.isArray(aggregateExplainRoot.stages)
          ? aggregateExplainRoot.stages.find((stage) => isRecord(stage) && '$cursor' in stage)
          : undefined;
      const aggregateCursorExplain = ExplainStatsSchema.parse(
        isRecord(cursorStage) && '$cursor' in cursorStage
          ? cursorStage.$cursor
          : aggregateExplainRoot
      );
      const aggregateStages = collectWinningPlanStages(aggregateCursorExplain);
      expect(aggregateStages.some((stage) => stage.stage === 'SORT')).toBe(false);
      expect(aggregateStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
      expect(aggregateStages.some((stage) => isIndexScanStage(stage, 'aliasKey_1'))).toBe(true);

      // 4. findByObject 真实查询形态（+ $expr 服务端时钟 $$NOW）命中 bucketName_1_objectKey_1，无 SORT / COLLSCAN
      const objectExplain = ExplainStatsSchema.parse(
        await collection
          .find(
            {
              bucketName: 'fastgpt-private',
              objectKey: 'plan/obj-fresh',
              $expr: {
                $and: [{ $eq: [{ $type: '$purgeAt' }, 'date'] }, { $gt: ['$purgeAt', '$$NOW'] }]
              }
            },
            { projection: S3_DOWNLOAD_ALIAS_EXPLAIN_PROJECTION }
          )
          .explain('executionStats')
      );
      const objectStages = collectWinningPlanStages(objectExplain);
      expect(objectStages.some((stage) => stage.stage === 'SORT')).toBe(false);
      expect(objectStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
      expect(
        objectStages.some((stage) => isIndexScanStage(stage, 'bucketName_1_objectKey_1'))
      ).toBe(true);
      expect(objectExplain.executionStats.nReturned).toBe(1);

      // 5. preemptExpiredRow 真实查询形态（aliasKey + $expr 服务端时钟 $$NOW）走索引（无过期行时优化器可能选 purgeAt_1 0 键返回，存在过期行时选 aliasKey_1 单键），无 SORT / COLLSCAN
      const preemptExplain = ExplainStatsSchema.parse(
        await collection
          .find(
            {
              aliasKey: makeAliasKey('plankey-fresh-'),
              $expr: {
                $and: [{ $eq: [{ $type: '$purgeAt' }, 'date'] }, { $lte: ['$purgeAt', '$$NOW'] }]
              }
            },
            { projection: S3_DOWNLOAD_ALIAS_EXPLAIN_PROJECTION }
          )
          .explain('executionStats')
      );
      const preemptStages = collectWinningPlanStages(preemptExplain);
      expect(preemptStages.some((stage) => stage.stage === 'SORT')).toBe(false);
      expect(preemptStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
      expect(
        preemptStages.some(
          (stage) => isIndexScanStage(stage, 'aliasKey_1') || isIndexScanStage(stage, 'purgeAt_1')
        )
      ).toBe(true);
      expect(preemptExplain.executionStats.totalKeysExamined).toBeLessThanOrEqual(1);
      expect(preemptExplain.executionStats.totalDocsExamined).toBeLessThanOrEqual(1);
      expect(preemptExplain.executionStats.nReturned).toBe(0);

      // 6. deleteExpiredBefore 沿 purgeAt_1 索引有序分批扫描，无 SORT / COLLSCAN
      const cleanupExplain = ExplainStatsSchema.parse(
        await collection
          .find({ purgeAt: { $lte: cutoff } }, { projection: { _id: 1 } })
          .sort({ purgeAt: 1 })
          .limit(DEFAULT_S3_DOWNLOAD_ALIAS_DELETE_BATCH_LIMIT)
          .explain('executionStats')
      );
      const cleanupStages = collectWinningPlanStages(cleanupExplain);
      expect(cleanupStages.some((stage) => stage.stage === 'SORT')).toBe(false);
      expect(cleanupStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
      expect(cleanupStages.some((stage) => isIndexScanStage(stage, 'purgeAt_1'))).toBe(true);

      const repo = injectRepo(S3DownloadAliasRepoToken);
      expect(await repo.deleteExpiredBefore({ before: cutoff })).toBe(
        DEFAULT_S3_DOWNLOAD_ALIAS_DELETE_BATCH_LIMIT
      );
      expect(await repo.deleteExpiredBefore({ before: cutoff })).toBe(2);
      expect(await repo.deleteExpiredBefore({ before: cutoff })).toBe(0);
      expect(await collection.countDocuments({})).toBe(extraFreshDocs + 1);
      expect(
        await repo.findByAliasId({ aliasId: 'plan-alias-fresh', onlyActive: true })
      ).not.toBeNull();

      // 省略 before 时使用数据库服务端时钟清理刚过期别名
      const serverNow = await getMongoServerTime(harness.client);
      await collection.insertOne({
        _id: new Types.ObjectId(),
        aliasId: 'plan-server-clock-expired',
        aliasKey: makeAliasKey('planserverexp-'),
        bucketName: 'fastgpt-private',
        objectKey: 'plan/server-expired',
        createTime: serverNow,
        updateTime: serverNow,
        lastIssuedAt: serverNow,
        purgeAt: new Date(serverNow.getTime() - 1_000)
      });
      expect(await repo.deleteExpiredBefore()).toBe(1);
      expect(await repo.findByAliasId({ aliasId: 'plan-server-clock-expired' })).toBeNull();
      expect(
        await repo.findByAliasId({ aliasId: 'plan-alias-fresh', onlyActive: true })
      ).not.toBeNull();
    } finally {
      await harness.close();
    }
  });
});
