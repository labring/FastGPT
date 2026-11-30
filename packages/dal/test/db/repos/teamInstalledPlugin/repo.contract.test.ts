import fs from 'node:fs';
import path from 'node:path';
import { Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import z from 'zod';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  TeamPluginInstallSourceEnum,
  TeamPluginPolicyStatusEnum
} from '@fastgpt/global/core/plugin/schema/type';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbTransactionConflictError,
  DbUniqueConflictError,
  isDbUniqueConflictError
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
import { TeamInstalledPluginRepoToken } from '@fastgpt/dal/db/repos/teamInstalledPlugin/repo';
import { TeamInstalledPluginDomainReadSchema } from '@fastgpt/dal/db/repos/teamInstalledPlugin/repo.type';
import {
  TeamInstalledPluginCollectionName,
  teamInstalledPluginMongoCollection,
  type TeamInstalledPluginMongoDoc
} from '../../../../db/repos/teamInstalledPlugin/mongo/schema';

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

describe('TeamInstalledPluginRepository Phase 1A dialect, schema purity & contract guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('keeps repo.type.ts 100% database-driver independent', () => {
    const repoTypePath = path.resolve(
      import.meta.dirname,
      '../../../../db/repos/teamInstalledPlugin/repo.type.ts'
    );
    const source = fs.readFileSync(repoTypePath, 'utf8');

    expect(source).not.toMatch(
      /\b(mongoose|mongodb|bson|kysely|mysql2|ObjectId|ClientSession|FilterQuery)\b/i
    );
  });

  it('validates TeamInstalledPluginDomainReadSchema date fields strictly without coercing strings or numbers', () => {
    const baseRow = {
      _id: createEntityId(),
      teamId: createEntityId(),
      pluginId: 'weather'
    };
    const dateFields = [
      'permissionsConfirmedAt',
      'installedAt',
      'updatedAt',
      'deletedAt',
      'createTime',
      'updateTime'
    ] as const;
    const validDate = new Date('2026-11-30T10:00:00.000Z');

    const undefinedParsed = TeamInstalledPluginDomainReadSchema.parse(baseRow);
    const nullParsed = TeamInstalledPluginDomainReadSchema.parse({
      ...baseRow,
      permissionsConfirmedAt: null,
      installedAt: null,
      updatedAt: null,
      deletedAt: null,
      createTime: null,
      updateTime: null
    });
    const validParsed = TeamInstalledPluginDomainReadSchema.parse({
      ...baseRow,
      permissionsConfirmedAt: validDate,
      installedAt: validDate,
      updatedAt: validDate,
      deletedAt: validDate,
      createTime: validDate,
      updateTime: validDate
    });

    for (const field of dateFields) {
      expect(undefinedParsed[field]).toBeUndefined();
      expect(nullParsed[field]).toBeUndefined();
      expect(validParsed[field]).toEqual(validDate);
    }

    const invalidValues = [
      '',
      '   ',
      '2026-11-30T10:00:00.000Z',
      'not-a-date',
      Number.NaN,
      new Date(Number.NaN),
      0,
      1700000000000,
      false,
      {}
    ];
    for (const field of dateFields) {
      for (const invalidValue of invalidValues) {
        expect(
          TeamInstalledPluginDomainReadSchema.safeParse({
            ...baseRow,
            [field]: invalidValue
          }).success,
          `Expected ${field}=${String(invalidValue)} to fail validation`
        ).toBe(false);
      }
    }
  });

  it('fails closed with DbConfigurationError under pure oceanbase dialect without fallbackMongo', () => {
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt'
    });

    const repo = injectRepo(TeamInstalledPluginRepoToken);

    expect(() => repo.findById({ id: createEntityId(), teamId: createEntityId() })).toThrow(
      DbConfigurationError
    );
    expect(() =>
      repo.findByTeamAndPlugin({ teamId: createEntityId(), pluginId: 'weather' })
    ).toThrow(/TeamInstalledPluginRepository/);
    expect(() => repo.listByTeam({ teamId: createEntityId() })).toThrow(DbConfigurationError);
    expect(() =>
      repo.upsertInstalled({
        data: {
          teamId: createEntityId(),
          pluginId: 'weather',
          installSource: TeamPluginInstallSourceEnum.upload,
          tmbId: 'tmb-1'
        }
      })
    ).toThrow(DbConfigurationError);
  });

  it('registers only mongo backend in Phase 1A even when FASTGPT_TEST_REQUIRED_OCEANBASE=1', () => {
    const backends = createContractBackends({
      mongoCollections: [teamInstalledPluginMongoCollection],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(backends.map((entry) => entry.name)).toEqual(['mongo']);
  });
});

describe('TeamInstalledPluginRepository live contract (Phase 1A MongoDB)', () => {
  // Phase 1A 显式省略 oceanBaseTables / oceanBaseDdls，避免 CI 开启 SeekDB 强门禁时误报。
  const backends = createContractBackends({
    mongoCollections: [teamInstalledPluginMongoCollection]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(TeamInstalledPluginRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      });

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      it('creates, queries by id/team/plugin with team isolation, and validates inputs', async () => {
        const id = createEntityId();
        const teamId = createEntityId();
        const otherTeamId = createEntityId();
        const now = new Date('2026-11-30T10:00:00.000Z');

        const created = await repo.upsertInstalled({
          data: {
            _id: id.toUpperCase(),
            teamId: teamId.toUpperCase(),
            pluginId: 'weather',
            version: '1.0.0',
            etag: 'etag-1',
            installSource: TeamPluginInstallSourceEnum.marketplace,
            confirmedPermissions: ['user:read'],
            packageSource: {
              marketplaceToolId: 'mp-weather',
              marketplaceSource: 'official',
              downloadUrlHash: 'sha256-abc'
            },
            tmbId: 'tmb-1',
            now
          }
        });

        expect(created._id).toBe(id);
        expect(created.teamId).toBe(teamId);
        expect(created.pluginType).toBe('tool');
        expect(created.pluginId).toBe('weather');
        expect(created.version).toBe('1.0.0');
        expect(created.etag).toBe('etag-1');
        expect(created.installSource).toBe(TeamPluginInstallSourceEnum.marketplace);
        expect(created.status).toBe(TeamPluginPolicyStatusEnum.installed);
        expect(created.installed).toBe(true);
        expect(created.confirmedPermissions).toEqual(['user:read']);
        expect(created.packageSource).toEqual({
          marketplaceToolId: 'mp-weather',
          marketplaceSource: 'official',
          downloadUrlHash: 'sha256-abc'
        });
        expect(created.createTime).toEqual(now);
        expect(created.updateTime).toEqual(now);

        expect(await repo.findById({ id: id.toUpperCase(), teamId: teamId.toUpperCase() })).toEqual(
          created
        );
        expect(await repo.findById({ id, teamId: otherTeamId })).toBeNull();
        expect(
          await repo.findByTeamAndPlugin({
            teamId: teamId.toUpperCase(),
            pluginId: 'weather',
            useReadReplica: true
          })
        ).toEqual(created);

        // 非法或缺失 ID 在只读方法安全返回空值，写方法在入口 Zod 失败
        expect(await repo.findById({ id: 'invalid', teamId })).toBeNull();
        expect(await repo.findById({ id, teamId: 'invalid' })).toBeNull();
        expect(
          await repo.findByTeamAndPlugin({ teamId: 'invalid', pluginId: 'weather' })
        ).toBeNull();
        expect(await repo.findByTeamAndPlugin({ teamId, pluginId: '' })).toBeNull();
        expect(await repo.listByTeam({ teamId: 'invalid' })).toEqual([]);
        await expect(
          repo.upsertInstalled({
            data: {
              teamId: 'not-entity-id',
              pluginId: 'weather',
              installSource: TeamPluginInstallSourceEnum.upload,
              tmbId: 'tmb-1'
            }
          })
        ).rejects.toThrow();
      });

      it('preserves existing _id and createTime on upsertInstalled conflict and clears stale delete/optional metadata', async () => {
        const teamId = createEntityId();
        const originalId = createEntityId();
        const t1 = new Date('2026-11-30T08:00:00.000Z');
        const t2 = new Date('2026-11-30T09:00:00.000Z');
        const t3 = new Date('2026-11-30T10:00:00.000Z');

        const first = await repo.upsertInstalled({
          data: {
            _id: originalId,
            teamId,
            pluginId: 'weather',
            version: '1.0.0',
            etag: 'etag-1',
            installSource: TeamPluginInstallSourceEnum.marketplace,
            confirmedPermissions: ['perm:a'],
            packageSource: {
              marketplaceToolId: 'mp-weather',
              downloadUrlHash: 'hash-1'
            },
            tmbId: 'tmb-1',
            now: t1
          }
        });
        expect(first._id).toBe(originalId);

        // 软删除应保留版本与来源元数据，仅切状态为 deleted 并记录删除审计信息
        const deleted = await repo.markDeleted({
          data: {
            teamId,
            pluginId: 'weather',
            deletedByTmbId: 'tmb-deleter',
            now: t2
          }
        });
        expect(deleted).not.toBeNull();
        expect(deleted?._id).toBe(originalId);
        expect(deleted?.status).toBe(TeamPluginPolicyStatusEnum.deleted);
        expect(deleted?.installed).toBe(false);
        expect(deleted?.version).toBe('1.0.0');
        expect(deleted?.etag).toBe('etag-1');
        expect(deleted?.deletedByTmbId).toBe('tmb-deleter');
        expect(deleted?.deletedAt).toEqual(t2);
        expect(deleted?.updateTime).toEqual(t2);

        // 对不存在插件 markDeleted 返回 null
        expect(
          await repo.markDeleted({
            data: { teamId, pluginId: 'non-existent', deletedByTmbId: 'tmb-deleter', now: t2 }
          })
        ).toBeNull();

        // 重装同 (teamId, pluginId) 且刻意传入不同 _id 与省略 etag/packageSource：
        // 必须保留原 _id 与 createTime，且清掉 deletedAt/deletedByTmbId 及旧 etag/packageSource
        const reinstalled = await repo.upsertInstalled({
          data: {
            _id: createEntityId(),
            teamId,
            pluginId: 'weather',
            version: '2.0.0',
            installSource: TeamPluginInstallSourceEnum.upload,
            confirmedPermissions: ['perm:b'],
            tmbId: 'tmb-2',
            now: t3
          }
        });

        expect(reinstalled._id).toBe(originalId);
        expect(reinstalled.createTime).toEqual(t1);
        expect(reinstalled.version).toBe('2.0.0');
        expect(reinstalled.etag).toBeUndefined();
        expect(reinstalled.packageSource).toBeUndefined();
        expect(reinstalled.installSource).toBe(TeamPluginInstallSourceEnum.upload);
        expect(reinstalled.status).toBe(TeamPluginPolicyStatusEnum.installed);
        expect(reinstalled.installed).toBe(true);
        expect(reinstalled.confirmedPermissions).toEqual(['perm:b']);
        expect(reinstalled.deletedByTmbId).toBeUndefined();
        expect(reinstalled.deletedAt).toBeUndefined();
        expect(reinstalled.updatedAt).toEqual(t3);
      });

      it('normalizes legacy null/missing fields, fails fast on single corrupted reads, and warns & skips in listByTeam', async () => {
        const teamId = createEntityId();
        const legacyId = createEntityId();
        const corruptedStatusId = createEntityId();
        const corruptedDateId = createEntityId();
        const badIsoDateId = createEntityId();

        // 历史缺失/null 字段记录应安全归一
        await ctx.insertRawRow({
          table: TeamInstalledPluginCollectionName,
          row: {
            _id: new Types.ObjectId(legacyId),
            teamId: new Types.ObjectId(teamId),
            pluginType: null,
            pluginId: 'legacy-tool',
            version: null,
            etag: null,
            installSource: null,
            status: null,
            packageSource: null,
            confirmedPermissions: null,
            permissionsConfirmedAt: null,
            installedByTmbId: null,
            installedAt: null,
            updatedByTmbId: null,
            updatedAt: null,
            deletedByTmbId: null,
            deletedAt: null,
            createTime: null,
            updateTime: null,
            installed: null
          }
        });

        const normalized = await repo.findByTeamAndPlugin({ teamId, pluginId: 'legacy-tool' });
        expect(normalized).toEqual({
          _id: legacyId,
          teamId,
          pluginType: 'tool',
          pluginId: 'legacy-tool',
          confirmedPermissions: []
        });

        // 写入两条损坏记录（非法 status 与非法字符串日期）
        await ctx.insertRawRow({
          table: TeamInstalledPluginCollectionName,
          row: {
            _id: new Types.ObjectId(corruptedStatusId),
            teamId: new Types.ObjectId(teamId),
            pluginId: 'bad-status-tool',
            status: 'unknown-status'
          }
        });
        await ctx.insertRawRow({
          table: TeamInstalledPluginCollectionName,
          row: {
            _id: new Types.ObjectId(corruptedDateId),
            teamId: new Types.ObjectId(teamId),
            pluginId: 'bad-date-tool',
            updateTime: 'not-a-date'
          }
        });
        await ctx.insertRawRow({
          table: TeamInstalledPluginCollectionName,
          row: {
            _id: new Types.ObjectId(badIsoDateId),
            teamId: new Types.ObjectId(teamId),
            pluginId: 'iso-string-date-tool',
            updateTime: '2026-11-30T10:00:00.000Z'
          }
        });

        await expect(repo.findById({ id: corruptedStatusId, teamId })).rejects.toBeInstanceOf(
          DbRecordCorruptedError
        );
        await expect(
          repo.findByTeamAndPlugin({ teamId, pluginId: 'bad-date-tool' })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);
        await expect(
          repo.findByTeamAndPlugin({ teamId, pluginId: 'iso-string-date-tool' })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);

        // 列表读取 Warn & Skip：记录错误日志并跳过损坏行，正常返回健康行
        const errorSpy = vi.spyOn(getDbRuntime().getLogger(), 'error');
        try {
          const list = await repo.listByTeam({ teamId });
          expect(list).toEqual([normalized]);
          expect(errorSpy).toHaveBeenCalledTimes(3);
        } finally {
          errorSpy.mockRestore();
        }
      });

      it('enforces unique constraints with DbUniqueConflictError and converges concurrent upserts', async () => {
        const teamId = createEntityId();
        const firstId = createEntityId();

        await repo.upsertInstalled({
          data: {
            _id: firstId,
            teamId,
            pluginId: 'alpha',
            installSource: TeamPluginInstallSourceEnum.upload,
            tmbId: 'tmb-1'
          }
        });

        // 另一条插件尝试复用已有记录的 _id 时必须抛 DbUniqueConflictError
        let caught: unknown;
        try {
          await repo.upsertInstalled({
            data: {
              _id: firstId,
              teamId,
              pluginId: 'beta',
              installSource: TeamPluginInstallSourceEnum.upload,
              tmbId: 'tmb-1'
            }
          });
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(DbUniqueConflictError);
        if (caught instanceof DbUniqueConflictError) {
          expect(caught.code).toBe('DB_UNIQUE_CONFLICT');
          expect(caught.table).toBe(TeamInstalledPluginCollectionName);
        }

        // 原始集合 (teamId, pluginId) 唯一索引必须拦截重复写入
        await expect(
          ctx.insertRawRow({
            table: TeamInstalledPluginCollectionName,
            row: {
              _id: new Types.ObjectId(),
              teamId: new Types.ObjectId(teamId),
              pluginId: 'alpha'
            }
          })
        ).rejects.toThrow();

        // 并发同 (teamId, pluginId) upsertInstalled 必须安全收敛至同一 _id 且库内仅 1 行
        const concurrentResults = await Promise.all(
          Array.from({ length: 6 }, (_, index) =>
            repo.upsertInstalled({
              data: {
                teamId,
                pluginId: 'concurrent-tool',
                version: `1.0.${index}`,
                installSource: TeamPluginInstallSourceEnum.marketplace,
                tmbId: `tmb-${index}`
              }
            })
          )
        );
        const distinctIds = new Set(concurrentResults.map((item) => item._id));
        expect(distinctIds.size).toBe(1);
        const list = await repo.listByTeam({ teamId });
        expect(list.filter((item) => item.pluginId === 'concurrent-tool')).toHaveLength(1);
      });

      it('lists deterministically by team (including v4.14.10 installed-only legacy rows), supports read-your-writes & rollback in tx with afterCommit', async () => {
        const teamId = createEntityId();
        const t1 = new Date('2026-11-30T01:00:00.000Z');
        const t2 = new Date('2026-11-30T02:00:00.000Z');
        const t3 = new Date('2026-11-30T03:00:00.000Z');

        await repo.upsertInstalled({
          data: {
            teamId,
            pluginId: 'zeta',
            installSource: TeamPluginInstallSourceEnum.upload,
            tmbId: 'tmb-1',
            now: t1
          }
        });
        await repo.upsertInstalled({
          data: {
            teamId,
            pluginId: 'alpha',
            installSource: TeamPluginInstallSourceEnum.upload,
            tmbId: 'tmb-1',
            now: t2
          }
        });
        await repo.upsertInstalled({
          data: {
            teamId,
            pluginId: 'deleted-one',
            installSource: TeamPluginInstallSourceEnum.upload,
            tmbId: 'tmb-1',
            now: t1
          }
        });
        await repo.markDeleted({
          data: { teamId, pluginId: 'deleted-one', deletedByTmbId: 'tmb-1', now: t3 }
        });

        expect((await repo.listByTeam({ teamId })).map((item) => item.pluginId)).toEqual([
          'alpha',
          'deleted-one',
          'zeta'
        ]);
        expect(
          (await repo.listByTeam({ teamId, useReadReplica: true })).map((item) => item.pluginId)
        ).toEqual(['alpha', 'deleted-one', 'zeta']);

        // 历史版本（如 v4.14.10）仅写入 installed 布尔值、缺失 status 时，listByTeam 必须完整返回以保留兼容判定
        const legacyTeamId = createEntityId();
        await ctx.insertRawRow({
          table: TeamInstalledPluginCollectionName,
          row: {
            _id: new Types.ObjectId(),
            teamId: new Types.ObjectId(legacyTeamId),
            pluginId: 'legacy-enabled',
            installed: true
          }
        });
        await ctx.insertRawRow({
          table: TeamInstalledPluginCollectionName,
          row: {
            _id: new Types.ObjectId(),
            teamId: new Types.ObjectId(legacyTeamId),
            pluginId: 'legacy-disabled',
            installed: false
          }
        });

        const legacyRows = await repo.listByTeam({ teamId: legacyTeamId });
        expect(
          legacyRows.map((item) => ({
            pluginId: item.pluginId,
            status: item.status,
            installed: item.installed
          }))
        ).toEqual([
          { pluginId: 'legacy-disabled', status: undefined, installed: false },
          { pluginId: 'legacy-enabled', status: undefined, installed: true }
        ]);

        // 事务成功提交：读己之写 + markDeleted + afterCommit 触发一次
        const commitEvents: string[] = [];
        const txTeamId = createEntityId();
        await runInTransaction(async (tx) => {
          const inserted = await repo.upsertInstalled({
            data: {
              teamId: txTeamId,
              pluginId: 'tx-plugin',
              installSource: TeamPluginInstallSourceEnum.marketplace,
              tmbId: 'tmb-tx',
              now: t1
            },
            tx
          });
          const readInTx = await repo.findByTeamAndPlugin({
            teamId: txTeamId,
            pluginId: 'tx-plugin',
            tx,
            useReadReplica: true
          });
          expect(readInTx?._id).toBe(inserted._id);

          const deletedInTx = await repo.markDeleted({
            data: {
              teamId: txTeamId,
              pluginId: 'tx-plugin',
              deletedByTmbId: 'tmb-tx',
              now: t2
            },
            tx
          });
          expect(deletedInTx?.status).toBe(TeamPluginPolicyStatusEnum.deleted);

          tx.afterCommit(() => {
            commitEvents.push(`committed:${inserted._id}`);
          });
        });
        expect(commitEvents).toHaveLength(1);
        expect(
          (await repo.findByTeamAndPlugin({ teamId: txTeamId, pluginId: 'tx-plugin' }))?.status
        ).toBe(TeamPluginPolicyStatusEnum.deleted);

        // 事务失败回滚：未落库且不触发 afterCommit
        const abortHook = vi.fn();
        const rollbackTeamId = createEntityId();
        await expect(
          runInTransaction(async (tx) => {
            await repo.upsertInstalled({
              data: {
                teamId: rollbackTeamId,
                pluginId: 'rollback-plugin',
                installSource: TeamPluginInstallSourceEnum.upload,
                tmbId: 'tmb-rollback'
              },
              tx
            });
            tx.afterCommit(abortHook);
            throw new Error('simulated tx abort');
          })
        ).rejects.toThrow('simulated tx abort');

        expect(abortHook).not.toHaveBeenCalled();
        expect(await repo.listByTeam({ teamId: rollbackTeamId })).toEqual([]);
      });

      it('rolls back on real replset write conflict (112) inside active tx and converges cleanly on retry', async () => {
        if (getDbRuntime().dialect !== 'mongo') {
          return;
        }
        const teamId = createEntityId();
        const sentinelPluginId = 'tx-real-conflict-sentinel';
        const racePluginId = 'tx-real-conflict-race';

        const model = getDbRuntime().bindMongoModel<
          TeamInstalledPluginMongoDoc,
          Model<TeamInstalledPluginMongoDoc>
        >(teamInstalledPluginMongoCollection);

        // 1. 单个原始活跃事务内触发真实 MongoDB 副本集 112 WriteConflict 并验证服务端真实回滚：
        //    事务内先写 sibling 行，再以旧快照读空 racePluginId；事务外提交同键后，
        //    事务内仓储 upsertInstalled 收到真实服务端 112 冲突，中止事务后 sibling 写入完整回滚。
        const rawSession = await model.db.startSession();
        let rawConflictError: unknown;
        try {
          rawSession.startTransaction();
          const tx = createManagedDbSession({
            dialect: 'mongo',
            datasource: 'main',
            nativeTx: rawSession
          }).session;

          await repo.upsertInstalled({
            data: {
              teamId,
              pluginId: sentinelPluginId,
              version: '1.0.0',
              installSource: TeamPluginInstallSourceEnum.upload,
              tmbId: 'tmb-tx-sentinel'
            },
            tx
          });

          expect(await repo.findByTeamAndPlugin({ teamId, pluginId: racePluginId, tx })).toBeNull();

          await repo.upsertInstalled({
            data: {
              teamId,
              pluginId: racePluginId,
              version: '1.0.0',
              installSource: TeamPluginInstallSourceEnum.upload,
              tmbId: 'tmb-outside'
            }
          });

          try {
            await repo.upsertInstalled({
              data: {
                teamId,
                pluginId: racePluginId,
                version: '2.0.0',
                installSource: TeamPluginInstallSourceEnum.marketplace,
                tmbId: 'tmb-inside'
              },
              tx
            });
          } catch (error) {
            rawConflictError = error;
          } finally {
            if (rawSession.inTransaction()) {
              await rawSession.abortTransaction();
            }
          }
        } finally {
          await rawSession.endSession();
        }

        expect(rawConflictError).toMatchObject({ code: 112 });
        expect(await repo.findByTeamAndPlugin({ teamId, pluginId: sentinelPluginId })).toBeNull();
        expect((await repo.findByTeamAndPlugin({ teamId, pluginId: racePluginId }))?.version).toBe(
          '1.0.0'
        );

        // 2. 通过 runInTransaction 在真实副本集上触发 112 写冲突：首轮写入与 afterCommit 被回滚清空，
        //    第二轮在新快照下收敛提交成功，保留外部记录原 _id 并升级到 2.0.0。
        const retryRacePluginId = 'tx-real-conflict-retry-race';
        let retryExternalId: string | undefined;
        let attempts = 0;
        const committedAttempts: number[] = [];

        const converged = await runInTransaction(async (tx) => {
          attempts += 1;
          const attemptNo = attempts;
          tx.afterCommit(() => {
            committedAttempts.push(attemptNo);
          });

          await repo.upsertInstalled({
            data: {
              teamId,
              pluginId: `tx-real-conflict-sentinel-attempt-${attemptNo}`,
              version: `1.0.${attemptNo}`,
              installSource: TeamPluginInstallSourceEnum.upload,
              tmbId: 'tmb-tx-sentinel'
            },
            tx
          });

          const seen = await repo.findByTeamAndPlugin({
            teamId,
            pluginId: retryRacePluginId,
            tx
          });
          if (attemptNo === 1) {
            expect(seen).toBeNull();
            const outside = await repo.upsertInstalled({
              data: {
                teamId,
                pluginId: retryRacePluginId,
                version: '1.0.0',
                installSource: TeamPluginInstallSourceEnum.upload,
                tmbId: 'tmb-outside'
              }
            });
            retryExternalId = outside._id;
          } else {
            expect(seen?._id).toBe(retryExternalId);
          }

          return repo.upsertInstalled({
            data: {
              teamId,
              pluginId: retryRacePluginId,
              version: '2.0.0',
              installSource: TeamPluginInstallSourceEnum.marketplace,
              tmbId: 'tmb-inside'
            },
            tx
          });
        });

        expect(attempts).toBe(2);
        expect(committedAttempts).toEqual([2]);
        expect(converged._id).toBe(retryExternalId);
        expect(converged.version).toBe('2.0.0');
        // 首轮冲突事务的 sentinel 已被服务端回滚，仅第二轮 sentinel 落盘。
        expect(
          await repo.findByTeamAndPlugin({
            teamId,
            pluginId: 'tx-real-conflict-sentinel-attempt-1'
          })
        ).toBeNull();
        expect(
          (
            await repo.findByTeamAndPlugin({
              teamId,
              pluginId: 'tx-real-conflict-sentinel-attempt-2'
            })
          )?.version
        ).toBe('1.0.2');
      });

      it('maps real Mongo (teamId, pluginId) E11000 inside active tx directly to DbTransactionConflictError without same-tx retry', async () => {
        if (getDbRuntime().dialect !== 'mongo') {
          return;
        }
        const teamId = createEntityId();
        const pluginId = 'tx-unique-conflict-mapping-plugin';
        await repo.upsertInstalled({
          data: {
            teamId,
            pluginId,
            version: '1.0.0',
            installSource: TeamPluginInstallSourceEnum.upload,
            tmbId: 'tmb-initial'
          }
        });

        // 从真实 Mongo 8 唯一索引捕获原生 E11000（携带真实 keyPattern: { teamId: 1, pluginId: 1 }），
        // 此用例专门验证仓储在活跃事务分支捕获 E11000 后不复用已中止会话重试、直接映射为 DbTransactionConflictError。
        let realDuplicateError: unknown;
        try {
          await ctx.insertRawRow({
            table: TeamInstalledPluginCollectionName,
            row: {
              _id: new Types.ObjectId(),
              teamId: new Types.ObjectId(teamId),
              pluginId
            }
          });
        } catch (error) {
          realDuplicateError = error;
        }
        expect(isDbUniqueConflictError(realDuplicateError)).toBe(true);

        const model = getDbRuntime().bindMongoModel<
          TeamInstalledPluginMongoDoc,
          Model<TeamInstalledPluginMongoDoc>
        >(teamInstalledPluginMongoCollection);

        const collectionUpsertSpy = vi
          .spyOn(model.collection, 'findOneAndUpdate')
          .mockRejectedValueOnce(realDuplicateError);
        let caught: unknown;
        let singleTxCalls = 0;
        try {
          await runInTransaction(
            async (tx) =>
              repo.upsertInstalled({
                data: {
                  teamId,
                  pluginId,
                  version: '2.0.0',
                  installSource: TeamPluginInstallSourceEnum.marketplace,
                  tmbId: 'tmb-inside'
                },
                tx
              }),
            { maxConflictRetries: 0 }
          );
        } catch (error) {
          caught = error;
        } finally {
          singleTxCalls = collectionUpsertSpy.mock.calls.length;
          collectionUpsertSpy.mockRestore();
        }

        expect(caught).toBeInstanceOf(DbTransactionConflictError);
        if (caught instanceof DbTransactionConflictError) {
          expect(caught.code).toBe('DB_TRANSACTION_CONFLICT');
          expect(caught.message).toMatch(/inside transaction/i);
          expect(caught.cause).toBe(realDuplicateError);
        }
        expect(singleTxCalls).toBe(1);
      });

      it('treats ordinary non-transactional ClientSession as retryable on concurrent upsertInstalled', async () => {
        if (getDbRuntime().dialect !== 'mongo') {
          return;
        }
        const teamId = createEntityId();
        const client = (
          getDbRuntime().bindMongoModel(teamInstalledPluginMongoCollection).db as {
            getClient: () => {
              startSession: () => Promise<{ endSession: () => Promise<void> }>;
            };
          }
        ).getClient();

        const sessions = await Promise.all([
          client.startSession(),
          client.startSession(),
          client.startSession(),
          client.startSession(),
          client.startSession(),
          client.startSession()
        ]);
        try {
          const results = await Promise.all(
            sessions.map((nativeSession, idx) =>
              repo.upsertInstalled({
                data: {
                  teamId,
                  pluginId: 'concurrent-nontx-session',
                  installSource: TeamPluginInstallSourceEnum.upload,
                  tmbId: `tmb-${idx}`
                },
                tx: createManagedDbSession({
                  dialect: 'mongo',
                  datasource: 'main',
                  nativeTx: nativeSession
                }).session
              })
            )
          );
          const ids = new Set(results.map((item) => item._id));
          expect(ids.size).toBe(1);
        } finally {
          await Promise.all(sessions.map((s) => s.endSession().catch(() => undefined)));
        }
      });
    });
  }
});

describe('TeamInstalledPluginRepository MongoDB indexes, query plans & OceanBase mixed mode', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('preserves both legacy indexes identically and executes IXSCAN with zero SORT', async () => {
    const harness = await createMongoTestHarness({
      collections: [teamInstalledPluginMongoCollection]
    });

    try {
      const inspect = await inspectMongoIndexes({
        client: harness.client,
        collections: [teamInstalledPluginMongoCollection]
      });
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);
      expect(inspect.extraManagedIndexes).toEqual([]);

      const db = harness.client.connection.db;
      expect(db).toBeDefined();
      if (db === undefined) {
        return;
      }

      const collection = db.collection(TeamInstalledPluginCollectionName);
      const liveIndexes = await collection.indexes();
      const indexByName = new Map(liveIndexes.map((idx) => [idx.name, idx]));

      expect(indexByName.get('teamId_1_pluginId_1')?.key).toEqual({ teamId: 1, pluginId: 1 });
      expect(indexByName.get('teamId_1_pluginId_1')?.unique).toBe(true);
      expect(indexByName.get('teamId_1_status_1_updateTime_-1')?.key).toEqual({
        teamId: 1,
        status: 1,
        updateTime: -1
      });

      const teamIds = Array.from({ length: 8 }, () => new Types.ObjectId());
      const baseMs = Date.UTC(2026, 10, 30, 0, 0, 0);
      await collection.insertMany(
        Array.from({ length: 160 }, (_, index) => ({
          _id: new Types.ObjectId(),
          teamId: teamIds[index % teamIds.length],
          pluginType: 'tool',
          pluginId: `plugin-${index}`,
          status:
            index % 3 === 0
              ? TeamPluginPolicyStatusEnum.deleted
              : TeamPluginPolicyStatusEnum.installed,
          installed: index % 3 !== 0,
          updateTime: new Date(baseMs + index * 1000)
        }))
      );

      const repo = injectRepo(TeamInstalledPluginRepoToken);
      const model = getDbRuntime().bindMongoModel<
        TeamInstalledPluginMongoDoc,
        Model<TeamInstalledPluginMongoDoc>
      >(teamInstalledPluginMongoCollection);
      const targetTeamId = teamIds[2]!.toHexString();

      // 保留 model.findOne / model.find 原实现并从真实仓储调用捕获 Query，核验投影、排序与 IXSCAN/零 SORT
      const findOneSpy = vi.spyOn(model, 'findOne');
      let findOneQuery: ReturnType<typeof model.findOne> | undefined;
      try {
        await repo.findByTeamAndPlugin({ teamId: targetTeamId, pluginId: 'plugin-2' });
        const firstResult = findOneSpy.mock.results[0];
        if (firstResult?.type === 'return') {
          findOneQuery = firstResult.value;
        }
      } finally {
        findOneSpy.mockRestore();
      }
      expect(findOneQuery).toBeDefined();
      expect(findOneQuery?.projection()).toMatchObject({
        _id: 1,
        teamId: 1,
        pluginId: 1,
        status: 1,
        installed: 1
      });
      const findOneExplain = ExplainStatsSchema.parse(
        await findOneQuery!.clone().explain('executionStats')
      );

      const findSpy = vi.spyOn(model, 'find');
      let listAllQuery: ReturnType<typeof model.find> | undefined;
      try {
        await repo.listByTeam({ teamId: targetTeamId });
        const firstResult = findSpy.mock.results[0];
        if (firstResult?.type === 'return') {
          listAllQuery = firstResult.value;
        }
      } finally {
        findSpy.mockRestore();
      }
      expect(listAllQuery).toBeDefined();
      expect(listAllQuery?.getOptions().sort).toEqual({ pluginId: 1 });
      expect(listAllQuery?.projection()).toMatchObject({
        _id: 1,
        teamId: 1,
        pluginId: 1,
        status: 1,
        installed: 1
      });
      const listAllExplain = ExplainStatsSchema.parse(
        await listAllQuery!.clone().explain('executionStats')
      );

      const expectedPlans = [
        { explain: findOneExplain, expectedIndex: 'teamId_1_pluginId_1' },
        { explain: listAllExplain, expectedIndex: 'teamId_1_pluginId_1' }
      ] as const;

      for (const { explain, expectedIndex } of expectedPlans) {
        const stages = collectWinningPlanStages(explain);
        expect(stages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
        expect(stages.some((stage) => stage.stage === 'SORT')).toBe(false);
        expect(
          stages.some((stage) => stage.stage === 'IXSCAN' && stage.indexName === expectedIndex),
          `Expected IXSCAN with ${expectedIndex}, got ${JSON.stringify(stages)}`
        ).toBe(true);
      }
    } finally {
      await harness.close();
    }
  });

  it('routes to fallbackMongo in OceanBase hybrid mode and rejects OceanBase transactions', async () => {
    const harness = await createMongoTestHarness({
      collections: [teamInstalledPluginMongoCollection]
    });

    try {
      const mongoDeps = createMongoRuntimeDeps({
        getMainClient: () => harness.client
      });
      const obTxRunner = vi.fn(async ({ execute }) => execute({ engine: 'oceanbase-mock' }));

      // 释放 harness 预注册的纯 Mongo Runtime（保持底层连接存活），再以伴生 fallbackMongo 挂载至 OceanBase 混合模式
      await closeDbRuntime();
      configureDbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        transactionRunner: obTxRunner,
        fallbackMongo: {
          mainWriteUrl: `mongodb://127.0.0.1:27017/${harness.client.connection.name || 'fg_hybrid_fallback'}`,
          ...mongoDeps
        }
      });

      const repo = injectRepo(TeamInstalledPluginRepoToken);
      const teamId = createEntityId();

      const committed = await runInTransaction(
        async (mongoTx) =>
          repo.upsertInstalled({
            data: {
              teamId,
              pluginId: 'hybrid-plugin',
              installSource: TeamPluginInstallSourceEnum.upload,
              tmbId: 'tmb-hybrid'
            },
            tx: mongoTx
          }),
        { dialect: 'mongo' }
      );

      expect(obTxRunner).not.toHaveBeenCalled();
      expect(await repo.findById({ id: committed._id, teamId })).toEqual(committed);

      await expect(
        runInTransaction(async (obTx) =>
          repo.upsertInstalled({
            data: {
              teamId,
              pluginId: 'hybrid-reject',
              installSource: TeamPluginInstallSourceEnum.upload,
              tmbId: 'tmb-hybrid'
            },
            tx: obTx
          })
        )
      ).rejects.toThrow(DbConfigurationError);

      await expect(
        runInTransaction(async (obTx) => repo.findById({ id: committed._id, teamId, tx: obTx }))
      ).rejects.toThrow(/dialect mismatch/i);
      expect(obTxRunner).toHaveBeenCalledTimes(2);
    } finally {
      await harness.close();
    }
  });
});
