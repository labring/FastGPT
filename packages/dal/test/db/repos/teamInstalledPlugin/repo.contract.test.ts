import { Types, type Model } from 'mongoose';
import { sql, type Kysely } from 'kysely';
import { ZodError } from 'zod';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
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
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { getOceanBaseExecutor } from '../../../../db/oceanbase/base';
import {
  MongoExplainStatsSchema,
  assertOceanBaseExplainEntries,
  collectMongoWinningPlanStages,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  createOceanBaseExplainCapture,
  isMongoIndexScanStage,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { OceanBaseTeamInstalledPluginRepository } from '../../../../db/repos/teamInstalledPlugin/oceanbase/repo';
import { TeamInstalledPluginRepoToken } from '@fastgpt/dal/db/repos/teamInstalledPlugin/repo';
import {
  TeamInstalledPluginDomainReadSchema,
  UpsertTeamInstalledPluginWriteSchema
} from '@fastgpt/dal/db/repos/teamInstalledPlugin/repo.type';
import {
  TeamInstalledPluginCollectionName,
  teamInstalledPluginMongoCollection,
  type TeamInstalledPluginMongoDoc
} from '../../../../db/repos/teamInstalledPlugin/mongo/schema';
import {
  TEAM_INSTALLED_PLUGIN_OCEANBASE_DDL,
  TeamInstalledPluginTableName,
  type TeamInstalledPluginDatabase
} from '../../../../db/repos/teamInstalledPlugin/oceanbase/table';

describe('TeamInstalledPluginRepository OceanBase DDL, schema purity & L0 SQL behavior', () => {
  afterEach(async () => {
    await closeDbRuntime();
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

  it('declares native OceanBase utf8mb4_bin DDL with fg_ index naming', () => {
    expect(TEAM_INSTALLED_PLUGIN_OCEANBASE_DDL).toContain(
      'CREATE TABLE IF NOT EXISTS `team_installed_plugins`'
    );
    expect(TEAM_INSTALLED_PLUGIN_OCEANBASE_DDL).toContain('`plugin_id` VARBINARY(2048) NOT NULL');
    expect(TEAM_INSTALLED_PLUGIN_OCEANBASE_DDL).not.toContain('plugin_id_key');
    expect(TEAM_INSTALLED_PLUGIN_OCEANBASE_DDL).toContain(
      'UNIQUE KEY `fg_tip_team_plugin_uniq` (`team_id`, `plugin_id`)'
    );
    expect(TEAM_INSTALLED_PLUGIN_OCEANBASE_DDL).toContain(
      'KEY `fg_tip_team_status_upd` (`team_id`, `status`, `update_time`)'
    );
    expect(TEAM_INSTALLED_PLUGIN_OCEANBASE_DDL).toContain(
      'DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;'
    );
  });

  it('compiles OceanBase Kysely queries and normalizes uppercase hex IDs without live DB', async () => {
    const id = createEntityId();
    const teamId = createEntityId();
    const now = new Date('2026-11-30T10:00:00.000Z');
    const mock = createMockOceanBaseKysely(async () => ({
      rows: [
        {
          _id: id.toUpperCase(),
          team_id: teamId.toUpperCase(),
          plugin_type: null,
          plugin_id: 'weather',
          version: null,
          etag: null,
          install_source: null,
          status: null,
          package_source: null,
          confirmed_permissions: ['read'],
          permissions_confirmed_at: null,
          installed_by_tmb_id: null,
          installed_at: null,
          updated_by_tmb_id: null,
          updated_at: null,
          deleted_by_tmb_id: null,
          deleted_at: null,
          create_time: now,
          update_time: now,
          installed: 1
        }
      ]
    }));

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => mock.db
    });

    const repo = injectRepo(TeamInstalledPluginRepoToken);
    const found = await repo.findByTeamAndPlugin({
      teamId: teamId.toUpperCase(),
      pluginId: 'weather'
    });
    expect(found).toEqual({
      _id: id,
      teamId,
      pluginType: 'tool',
      pluginId: 'weather',
      confirmedPermissions: ['read'],
      createTime: now,
      updateTime: now,
      installed: true
    });
    expect(mock.queries[0]?.parameters[0]).toBe(teamId);
    expect(Buffer.isBuffer(mock.queries[0]?.parameters[1])).toBe(true);
    expect(Buffer.from(mock.queries[0]?.parameters[1] as Buffer).toString('utf8')).toBe('weather');
  });
});

describe('TeamInstalledPluginRepository dual-engine live contract (MongoDB + OceanBase/SeekDB)', () => {
  const backends = createContractBackends({
    mongoCollections: [teamInstalledPluginMongoCollection],
    oceanBaseTables: [TeamInstalledPluginTableName],
    oceanBaseDdls: [TEAM_INSTALLED_PLUGIN_OCEANBASE_DDL]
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
        ).rejects.toBeInstanceOf(ZodError);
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

      it('normalizes legacy null/missing fields, degrades unknown enums, fails fast on corrupted rows, and warns & skips in listByTeam', async () => {
        const teamId = createEntityId();
        const legacyId = createEntityId();
        const futureEnumId = createEntityId();
        const corruptedFirstId = createEntityId();
        const corruptedSecondId = createEntityId();
        const rawTable =
          ctx.dialect === 'mongo'
            ? TeamInstalledPluginCollectionName
            : TeamInstalledPluginTableName;

        // 历史缺失/null 字段记录应安全归一
        await ctx.insertRawRow({
          table: rawTable,
          row:
            ctx.dialect === 'mongo'
              ? {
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
              : {
                  _id: legacyId,
                  team_id: teamId,
                  plugin_type: null,
                  plugin_id: 'legacy-tool',
                  version: null,
                  etag: null,
                  install_source: null,
                  status: null,
                  package_source: null,
                  confirmed_permissions: null,
                  permissions_confirmed_at: null,
                  installed_by_tmb_id: null,
                  installed_at: null,
                  updated_by_tmb_id: null,
                  updated_at: null,
                  deleted_by_tmb_id: null,
                  deleted_at: null,
                  create_time: null,
                  update_time: null,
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

        // 未来/未知枚举记录：status 降级为 'unknown'（供上游 fail-closed），installSource 降级为 undefined
        await ctx.insertRawRow({
          table: rawTable,
          row:
            ctx.dialect === 'mongo'
              ? {
                  _id: new Types.ObjectId(futureEnumId),
                  teamId: new Types.ObjectId(teamId),
                  pluginId: 'future-enum-tool',
                  installSource: 'future_source',
                  status: 'suspended',
                  installed: true
                }
              : {
                  _id: futureEnumId,
                  team_id: teamId,
                  plugin_id: 'future-enum-tool',
                  install_source: 'future_source',
                  status: 'suspended',
                  installed: 1
                }
        });

        // 写入两条损坏记录（Mongo 验证非法的日期字段，OceanBase 验证损坏的 pluginType 与数组结构）
        await ctx.insertRawRow({
          table: rawTable,
          row:
            ctx.dialect === 'mongo'
              ? {
                  _id: new Types.ObjectId(corruptedFirstId),
                  teamId: new Types.ObjectId(teamId),
                  pluginId: 'bad-first-tool',
                  updateTime: 'not-a-date'
                }
              : {
                  _id: corruptedFirstId,
                  team_id: teamId,
                  plugin_id: 'bad-first-tool',
                  plugin_type: 'corrupted_type'
                }
        });
        await ctx.insertRawRow({
          table: rawTable,
          row:
            ctx.dialect === 'mongo'
              ? {
                  _id: new Types.ObjectId(corruptedSecondId),
                  teamId: new Types.ObjectId(teamId),
                  pluginId: 'bad-second-tool',
                  updateTime: '2026-11-30T10:00:00.000Z'
                }
              : {
                  _id: corruptedSecondId,
                  team_id: teamId,
                  plugin_id: 'bad-second-tool',
                  confirmed_permissions: JSON.stringify({ corrupted: true })
                }
        });

        const degraded = await repo.findById({ id: futureEnumId, teamId });
        expect(degraded).toEqual({
          _id: futureEnumId,
          teamId,
          pluginType: 'tool',
          pluginId: 'future-enum-tool',
          status: UNKNOWN_ENUM_VALUE,
          installed: true,
          confirmedPermissions: []
        });
        expect(degraded?.installSource).toBeUndefined();

        await expect(
          repo.findByTeamAndPlugin({ teamId, pluginId: 'bad-first-tool' })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);
        await expect(
          repo.findByTeamAndPlugin({ teamId, pluginId: 'bad-second-tool' })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);

        // 写入边界仍严格拒绝非法 installSource
        expect(
          UpsertTeamInstalledPluginWriteSchema.safeParse({
            teamId,
            pluginId: 'invalid-write-source',
            installSource: 'future_source',
            tmbId: 'tmb-1'
          }).success
        ).toBe(false);

        // 列表读取 Warn & Skip：记录错误日志并跳过损坏行，保留健康行与未知枚举降级行
        const errorSpy = vi.spyOn(getDbRuntime().getLogger(), 'error');
        try {
          const list = await repo.listByTeam({ teamId });
          expect(list).toEqual([degraded, normalized]);
          expect(errorSpy).toHaveBeenCalledTimes(2);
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
          expect(caught.table).toBe(
            ctx.dialect === 'mongo'
              ? TeamInstalledPluginCollectionName
              : TeamInstalledPluginTableName
          );
        }

        // 原始集合/表 (teamId, pluginId) 唯一索引必须拦截重复写入
        await expect(
          ctx.insertRawRow({
            table:
              ctx.dialect === 'mongo'
                ? TeamInstalledPluginCollectionName
                : TeamInstalledPluginTableName,
            row:
              ctx.dialect === 'mongo'
                ? {
                    _id: new Types.ObjectId(),
                    teamId: new Types.ObjectId(teamId),
                    pluginId: 'alpha'
                  }
                : {
                    _id: createEntityId(),
                    team_id: teamId,
                    plugin_id: 'alpha'
                  }
          })
        ).rejects.toThrow(/duplicate|E11000/i);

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
        const rawTable =
          ctx.dialect === 'mongo'
            ? TeamInstalledPluginCollectionName
            : TeamInstalledPluginTableName;
        await ctx.insertRawRow({
          table: rawTable,
          row:
            ctx.dialect === 'mongo'
              ? {
                  _id: new Types.ObjectId(),
                  teamId: new Types.ObjectId(legacyTeamId),
                  pluginId: 'legacy-enabled',
                  installed: true
                }
              : {
                  _id: createEntityId(),
                  team_id: legacyTeamId,
                  plugin_id: 'legacy-enabled',
                  installed: 1
                }
        });
        await ctx.insertRawRow({
          table: rawTable,
          row:
            ctx.dialect === 'mongo'
              ? {
                  _id: new Types.ObjectId(),
                  teamId: new Types.ObjectId(legacyTeamId),
                  pluginId: 'legacy-disabled',
                  installed: false
                }
              : {
                  _id: createEntityId(),
                  team_id: legacyTeamId,
                  plugin_id: 'legacy-disabled',
                  installed: 0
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
        await runInTransaction(
          async (tx) => {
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
          },
          { dialect: ctx.dialect }
        );
        expect(commitEvents).toHaveLength(1);
        expect(
          (await repo.findByTeamAndPlugin({ teamId: txTeamId, pluginId: 'tx-plugin' }))?.status
        ).toBe(TeamPluginPolicyStatusEnum.deleted);

        // 事务失败回滚：未落库且不触发 afterCommit
        const abortHook = vi.fn();
        const rollbackTeamId = createEntityId();
        await expect(
          runInTransaction(
            async (tx) => {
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
            },
            { dialect: ctx.dialect }
          )
        ).rejects.toThrow('simulated tx abort');

        expect(abortHook).not.toHaveBeenCalled();
        expect(await repo.listByTeam({ teamId: rollbackTeamId })).toEqual([]);
      });

      it('rejects foreign-dialect tx sessions fail-fast even on invalid IDs or empty inputs', async () => {
        const foreignManaged = createManagedDbSession({
          dialect: ctx.dialect === 'mongo' ? 'oceanbase' : 'mongo',
          datasource: 'main',
          nativeTx: { engine: 'foreign-mock' }
        });
        const foreignTx = foreignManaged.session;
        try {
          await expect(
            repo.findById({ id: 'invalid', teamId: 'invalid', tx: foreignTx })
          ).rejects.toThrow(DbConfigurationError);
          await expect(
            repo.findByTeamAndPlugin({ teamId: 'invalid', pluginId: '', tx: foreignTx })
          ).rejects.toThrow(DbConfigurationError);
          await expect(repo.listByTeam({ teamId: 'invalid', tx: foreignTx })).rejects.toThrow(
            DbConfigurationError
          );
          await expect(
            repo.upsertInstalled({
              data: {
                teamId: createEntityId(),
                pluginId: 'x',
                installSource: TeamPluginInstallSourceEnum.upload,
                tmbId: 'tmb-1'
              },
              tx: foreignTx
            })
          ).rejects.toThrow(DbConfigurationError);
          await expect(
            repo.markDeleted({
              data: {
                teamId: createEntityId(),
                pluginId: 'x',
                deletedByTmbId: 'tmb-1'
              },
              tx: foreignTx
            })
          ).rejects.toThrow(DbConfigurationError);
        } finally {
          foreignManaged.dispose('aborted');
        }
      });

      describe.skipIf(backend.dialect !== 'mongo')(
        'optional Mongo-only methods (pending OceanBase adaptation)',
        () => {
          it('lists installed plugins in ascending _id cursor pages with narrow projection via listInstalledPage', async () => {
            expect(repo.listInstalledPage).toBeTypeOf('function');
            const listInstalledPage = repo.listInstalledPage!;

            const teamId = createEntityId();
            const legacyTeamId = createEntityId();
            const t1 = new Date('2026-11-30T10:00:00.000Z');
            const t2 = new Date('2026-11-30T10:05:00.000Z');

            await repo.upsertInstalled({
              data: {
                teamId,
                pluginId: 'alpha',
                version: '1.0.0',
                installSource: TeamPluginInstallSourceEnum.marketplace,
                confirmedPermissions: ['user:read'],
                tmbId: 'tmb-1',
                now: t1
              }
            });
            await repo.upsertInstalled({
              data: {
                teamId,
                pluginId: 'zeta',
                version: '2.0.0',
                installSource: TeamPluginInstallSourceEnum.upload,
                tmbId: 'tmb-1',
                now: t1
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
              data: { teamId, pluginId: 'deleted-one', deletedByTmbId: 'tmb-1', now: t2 }
            });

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

            expect(await listInstalledPage({ afterId: 'not-an-object-id', limit: 10 })).toEqual({
              items: []
            });

            const collected: Array<{ _id: string; teamId: string; pluginId: string }> = [];
            let cursor: string | undefined;
            let pageCount = 0;
            while (true) {
              const page = await listInstalledPage({ afterId: cursor, limit: 2 });
              pageCount += 1;
              for (const item of page.items) {
                expect(Object.keys(item).sort()).toEqual(
                  expect.arrayContaining(['_id', 'teamId', 'pluginId'])
                );
                expect('confirmedPermissions' in item).toBe(false);
                expect('packageSource' in item).toBe(false);
                collected.push({ _id: item._id, teamId: item.teamId, pluginId: item.pluginId });
              }
              if (!page.nextCursor) break;
              cursor = page.nextCursor;
              expect(pageCount).toBeLessThan(20);
            }

            expect(pageCount).toBeGreaterThanOrEqual(2);
            expect(collected.map((item) => item._id)).toEqual(
              [...collected.map((item) => item._id)].sort()
            );
            const collectedKeys = collected.map((item) => `${item.teamId}:${item.pluginId}`);
            expect(collectedKeys).toContain(`${teamId}:alpha`);
            expect(collectedKeys).toContain(`${teamId}:zeta`);
            expect(collectedKeys).toContain(`${legacyTeamId}:legacy-enabled`);
            expect(collectedKeys).not.toContain(`${teamId}:deleted-one`);
            expect(collectedKeys).not.toContain(`${legacyTeamId}:legacy-disabled`);
          });

          it('rejects foreign-dialect tx sessions fail-fast on listInstalledPage', async () => {
            expect(repo.listInstalledPage).toBeTypeOf('function');
            const listInstalledPage = repo.listInstalledPage!;

            const foreignManaged = createManagedDbSession({
              dialect: 'oceanbase',
              datasource: 'main',
              nativeTx: { engine: 'foreign-mock' }
            });
            try {
              await expect(
                listInstalledPage({ afterId: 'invalid', limit: 10, tx: foreignManaged.session })
              ).rejects.toThrow(DbConfigurationError);
            } finally {
              foreignManaged.dispose('aborted');
            }
          });
        }
      );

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
        const client = getDbRuntime()
          .bindMongoModel<
            TeamInstalledPluginMongoDoc,
            Model<TeamInstalledPluginMongoDoc>
          >(teamInstalledPluginMongoCollection)
          .db.getClient();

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

      it('keeps upsertInstalled and markDeleted write and read-back atomic under interleaved concurrent writes', async () => {
        const teamId = createEntityId();
        const t1 = new Date('2026-11-30T11:00:00.000Z');
        const t2 = new Date('2026-11-30T11:05:00.000Z');
        const t3 = new Date('2026-11-30T11:10:00.000Z');
        const created = await repo.upsertInstalled({
          data: {
            teamId,
            pluginId: 'atomic-plugin',
            version: '1.0.0',
            installSource: TeamPluginInstallSourceEnum.upload,
            tmbId: 'tmb-1',
            now: t1
          }
        });

        if (ctx.dialect === 'oceanbase') {
          const proto: {
            fetchRowByIdFromExecutor: (
              executor: Kysely<TeamInstalledPluginDatabase>,
              id: string
            ) => Promise<unknown>;
          } = Object.getPrototypeOf(new OceanBaseTeamInstalledPluginRepository());
          const originalFetch = proto.fetchRowByIdFromExecutor.bind(repo);
          let triggered = false;
          let concurrentSettledBeforeRead = false;
          let concurrentSettled = false;
          let concurrentPromise: Promise<unknown> | undefined;
          const spy = vi
            .spyOn(proto, 'fetchRowByIdFromExecutor')
            .mockImplementation(async (executor, id) => {
              if (!triggered) {
                triggered = true;
                concurrentPromise = repo
                  .upsertInstalled({
                    data: {
                      teamId,
                      pluginId: 'atomic-plugin',
                      version: '2.0.0',
                      installSource: TeamPluginInstallSourceEnum.upload,
                      tmbId: 'tmb-2',
                      now: t2
                    }
                  })
                  .then(
                    () => undefined,
                    () => undefined
                  )
                  .finally(() => {
                    concurrentSettled = true;
                  });
                await new Promise((resolve) => setTimeout(resolve, 150));
                concurrentSettledBeforeRead = concurrentSettled;
              }
              return originalFetch(executor, id);
            });

          try {
            const updated = await repo.upsertInstalled({
              data: {
                teamId,
                pluginId: 'atomic-plugin',
                version: '1.1.0',
                installSource: TeamPluginInstallSourceEnum.upload,
                tmbId: 'tmb-1',
                now: t2
              }
            });
            expect(triggered).toBe(true);
            expect(concurrentSettledBeforeRead).toBe(false);
            expect(updated._id).toBe(created._id);
            expect(updated.version).toBe('1.1.0');
            await concurrentPromise;
            expect(concurrentSettled).toBe(true);
          } finally {
            spy.mockRestore();
          }
          expect(
            (await repo.findByTeamAndPlugin({ teamId, pluginId: 'atomic-plugin' }))?.version
          ).toBe('2.0.0');

          const deleteProto: {
            fetchRowByTeamAndPluginFromExecutor: (
              executor: Kysely<TeamInstalledPluginDatabase>,
              teamId: string,
              pluginId: unknown
            ) => Promise<unknown>;
          } = Object.getPrototypeOf(new OceanBaseTeamInstalledPluginRepository());
          const originalDeleteFetch = deleteProto.fetchRowByTeamAndPluginFromExecutor.bind(repo);
          let deleteTriggered = false;
          let deleteConcurrentSettledBeforeRead = false;
          let deleteConcurrentSettled = false;
          let deleteConcurrentPromise: Promise<unknown> | undefined;
          const deleteSpy = vi
            .spyOn(deleteProto, 'fetchRowByTeamAndPluginFromExecutor')
            .mockImplementation(async (executor, normalizedTeamId, pluginIdKey) => {
              if (!deleteTriggered) {
                deleteTriggered = true;
                deleteConcurrentPromise = repo
                  .upsertInstalled({
                    data: {
                      teamId: normalizedTeamId,
                      pluginId: 'atomic-plugin',
                      version: '3.0.0',
                      installSource: TeamPluginInstallSourceEnum.upload,
                      tmbId: 'tmb-2',
                      now: t3
                    }
                  })
                  .then(
                    () => undefined,
                    () => undefined
                  )
                  .finally(() => {
                    deleteConcurrentSettled = true;
                  });
                await new Promise((resolve) => setTimeout(resolve, 150));
                deleteConcurrentSettledBeforeRead = deleteConcurrentSettled;
              }
              return originalDeleteFetch(executor, normalizedTeamId, pluginIdKey);
            });

          try {
            const marked = await repo.markDeleted({
              data: {
                teamId,
                pluginId: 'atomic-plugin',
                deletedByTmbId: 'tmb-1',
                now: t3
              }
            });
            expect(deleteTriggered).toBe(true);
            expect(deleteConcurrentSettledBeforeRead).toBe(false);
            expect(marked?.installed).toBe(false);
            expect(marked?.status).toBe(TeamPluginPolicyStatusEnum.deleted);
            await deleteConcurrentPromise;
            expect(deleteConcurrentSettled).toBe(true);
          } finally {
            deleteSpy.mockRestore();
          }
          const final = await repo.findByTeamAndPlugin({ teamId, pluginId: 'atomic-plugin' });
          expect(final?.installed).toBe(true);
          expect(final?.version).toBe('3.0.0');
          return;
        }

        const updated = await repo.upsertInstalled({
          data: {
            teamId,
            pluginId: 'atomic-plugin',
            version: '1.1.0',
            installSource: TeamPluginInstallSourceEnum.upload,
            tmbId: 'tmb-1',
            now: t2
          }
        });
        expect(updated.version).toBe('1.1.0');
        const marked = await repo.markDeleted({
          data: { teamId, pluginId: 'atomic-plugin', deletedByTmbId: 'tmb-1', now: t3 }
        });
        expect(marked?.installed).toBe(false);
      });

      it('preserves NO-PAD trailing-space semantics for pluginId uniqueness, lookup, sort, and delete', async () => {
        const teamId = createEntityId();
        const now = new Date('2026-11-30T12:00:00.000Z');
        const base = await repo.upsertInstalled({
          data: {
            teamId,
            pluginId: 'plugin-nopad',
            installSource: TeamPluginInstallSourceEnum.marketplace,
            tmbId: 'tmb-1',
            now
          }
        });
        const spaced = await repo.upsertInstalled({
          data: {
            teamId,
            pluginId: 'plugin-nopad ',
            installSource: TeamPluginInstallSourceEnum.marketplace,
            tmbId: 'tmb-1',
            now
          }
        });
        expect(spaced._id).not.toBe(base._id);

        expect((await repo.findByTeamAndPlugin({ teamId, pluginId: 'plugin-nopad' }))?._id).toBe(
          base._id
        );
        expect((await repo.findByTeamAndPlugin({ teamId, pluginId: 'plugin-nopad ' }))?._id).toBe(
          spaced._id
        );
        expect((await repo.listByTeam({ teamId })).map((item) => item.pluginId)).toEqual([
          'plugin-nopad',
          'plugin-nopad '
        ]);

        const deletedBase = await repo.markDeleted({
          data: { teamId, pluginId: 'plugin-nopad', deletedByTmbId: 'tmb-1', now }
        });
        expect(deletedBase?._id).toBe(base._id);
        expect(
          (await repo.findByTeamAndPlugin({ teamId, pluginId: 'plugin-nopad ' }))?.installed
        ).toBe(true);
      });

      if (backend.dialect === 'oceanbase') {
        it('uses fg_ and PRIMARY index plans without TABLE FULL SCAN on OceanBase core queries', async () => {
          const obDb = getDbRuntime('oceanbase').getOceanBaseExecutorResolver()({
            datasource: 'main'
          }) as Kysely<TeamInstalledPluginDatabase>;
          const teamId = createEntityId();
          const baseTimeMs = Date.now() - 86_400_000;
          const target = await repo.upsertInstalled({
            data: {
              teamId,
              pluginId: 'weather',
              version: '1.0.0',
              installSource: TeamPluginInstallSourceEnum.upload,
              confirmedPermissions: ['user:read'],
              tmbId: 'tmb-1',
              now: new Date(baseTimeMs + 10_000)
            }
          });

          const noiseInstallSources = [
            TeamPluginInstallSourceEnum.upload,
            TeamPluginInstallSourceEnum.marketplace
          ] as const;
          const noiseMembers = ['tmb-1', 'tmb-2', 'tmb-3'] as const;

          await obDb
            .insertInto(TeamInstalledPluginTableName)
            .values(
              Array.from({ length: 80 }, (_, i) => {
                const rowTime = new Date(baseTimeMs - (i + 1) * 60_000);
                const isDeleted = i % 5 === 0;
                const member = noiseMembers[i % noiseMembers.length]!;
                return {
                  _id: createEntityId(),
                  team_id: createEntityId(),
                  plugin_type: 'tool',
                  plugin_id: Buffer.from(`noise-plugin-${i}`, 'utf8'),
                  version: '1.0.0',
                  etag: null,
                  install_source: noiseInstallSources[i % noiseInstallSources.length]!,
                  status: isDeleted
                    ? TeamPluginPolicyStatusEnum.deleted
                    : TeamPluginPolicyStatusEnum.installed,
                  package_source: null,
                  confirmed_permissions: null,
                  permissions_confirmed_at: rowTime,
                  installed_by_tmb_id: member,
                  installed_at: rowTime,
                  updated_by_tmb_id: member,
                  updated_at: rowTime,
                  deleted_by_tmb_id: isDeleted ? member : null,
                  deleted_at: isDeleted ? rowTime : null,
                  create_time: rowTime,
                  update_time: rowTime,
                  installed: isDeleted ? 0 : 1
                };
              })
            )
            .execute();
          // 同租户噪声行：覆盖不同插件、安装来源、成员、状态与分散时间，验证联合索引后续列选择性
          await obDb
            .insertInto(TeamInstalledPluginTableName)
            .values(
              Array.from({ length: 80 }, (_, i) => {
                const rowTime = new Date(baseTimeMs - (i + 1) * 120_000);
                const isDeleted = i % 3 === 0;
                const member = noiseMembers[i % noiseMembers.length]!;
                return {
                  _id: createEntityId(),
                  team_id: teamId,
                  plugin_type: 'tool',
                  plugin_id: Buffer.from(`team-noise-plugin-${i}`, 'utf8'),
                  version: '1.0.0',
                  etag: null,
                  install_source: noiseInstallSources[i % noiseInstallSources.length]!,
                  status: isDeleted
                    ? TeamPluginPolicyStatusEnum.deleted
                    : TeamPluginPolicyStatusEnum.installed,
                  package_source: null,
                  confirmed_permissions: null,
                  permissions_confirmed_at: rowTime,
                  installed_by_tmb_id: member,
                  installed_at: rowTime,
                  updated_by_tmb_id: member,
                  updated_at: rowTime,
                  deleted_by_tmb_id: isDeleted ? member : null,
                  deleted_at: isDeleted ? rowTime : null,
                  create_time: rowTime,
                  update_time: rowTime,
                  installed: isDeleted ? 0 : 1
                };
              })
            )
            .execute();
          await sql`ANALYZE TABLE team_installed_plugins`.execute(obDb);

          const capture = createOceanBaseExplainCapture({
            executor: obDb,
            repoToken: TeamInstalledPluginRepoToken
          });

          const findByIdCaptured = await capture.captureNonTx(() =>
            repo.findById({ id: target._id, teamId })
          );
          await assertOceanBaseExplainEntries({
            captured: findByIdCaptured,
            explainQueries: capture.explainQueries,
            label: 'teamInstalledPlugin.findById',
            rules: [
              {
                sqlPrefix: 'select',
                scans: [{ table: TeamInstalledPluginTableName, index: 'PRIMARY' }],
                sqlIncludes: /where `_id` = \? and `team_id` = \?/,
                label: 'findById'
              }
            ]
          });

          const findByTeamAndPluginCaptured = await capture.captureNonTx(() =>
            repo.findByTeamAndPlugin({ teamId, pluginId: 'weather' })
          );
          await assertOceanBaseExplainEntries({
            captured: findByTeamAndPluginCaptured,
            explainQueries: capture.explainQueries,
            label: 'teamInstalledPlugin.findByTeamAndPlugin',
            rules: [
              {
                sqlPrefix: 'select',
                scans: [{ table: TeamInstalledPluginTableName, index: 'fg_tip_team_plugin_uniq' }],
                sqlIncludes: /where `team_id` = \? and `plugin_id` = /,
                label: 'findByTeamAndPlugin'
              }
            ]
          });

          const listByTeamCaptured = await capture.captureNonTx(() => repo.listByTeam({ teamId }));
          await assertOceanBaseExplainEntries({
            captured: listByTeamCaptured,
            explainQueries: capture.explainQueries,
            label: 'teamInstalledPlugin.listByTeam',
            rules: [
              {
                sqlPrefix: 'select',
                scans: [{ table: TeamInstalledPluginTableName, index: 'fg_tip_team_plugin_uniq' }],
                sqlIncludes: /order by `plugin_id` asc/,
                label: 'listByTeam'
              }
            ]
          });

          const upsertCaptured = await capture.captureRolledBackTx(async (tx) => {
            await repo.upsertInstalled({
              data: {
                teamId,
                pluginId: 'weather',
                version: '2.0.0',
                installSource: TeamPluginInstallSourceEnum.upload,
                confirmedPermissions: ['user:read'],
                tmbId: 'tmb-1',
                now: new Date(),
                _id: createEntityId()
              },
              tx
            });
          });
          await assertOceanBaseExplainEntries({
            captured: upsertCaptured,
            explainQueries: capture.explainQueries,
            label: 'teamInstalledPlugin.upsertInstalled',
            rules: [
              {
                sqlPrefix: 'select',
                scans: [{ table: TeamInstalledPluginTableName, index: 'fg_tip_team_plugin_uniq' }],
                sqlIncludes: /for update/,
                label: 'upsertInstalled(lock)'
              },
              {
                sqlPrefix: 'update',
                scans: [{ table: TeamInstalledPluginTableName, index: 'PRIMARY' }],
                sqlIncludes: /where `_id` = \?/,
                label: 'upsertInstalled(update)'
              },
              {
                sqlPrefix: 'select',
                scans: [{ table: TeamInstalledPluginTableName, index: 'PRIMARY' }],
                sqlIncludes: /where `_id` = \?/,
                label: 'upsertInstalled(readback)'
              }
            ]
          });

          const markDeletedCaptured = await capture.captureRolledBackTx(async (tx) => {
            await repo.markDeleted({
              data: {
                teamId,
                pluginId: 'weather',
                deletedByTmbId: 'tmb-1',
                now: new Date()
              },
              tx
            });
          });
          await assertOceanBaseExplainEntries({
            captured: markDeletedCaptured,
            explainQueries: capture.explainQueries,
            label: 'teamInstalledPlugin.markDeleted',
            rules: [
              {
                sqlPrefix: 'update',
                scans: [{ table: TeamInstalledPluginTableName, index: 'fg_tip_team_plugin_uniq' }],
                sqlIncludes: /where `team_id` = \? and `plugin_id` = /,
                label: 'markDeleted(update)'
              },
              {
                sqlPrefix: 'select',
                scans: [{ table: TeamInstalledPluginTableName, index: 'fg_tip_team_plugin_uniq' }],
                sqlIncludes: /where `team_id` = \? and `plugin_id` = /,
                label: 'markDeleted(readback)'
              }
            ]
          });
        });

        it('round-trips backslash and JSON values under NO_BACKSLASH_ESCAPES', async () => {
          const teamId = createEntityId();
          const pluginId = 'plugin\\nbs_%!';
          const version = '1.0\\"x';
          const packageSource = { uploadedFileName: 'file\\"name.zip' };
          const confirmedPermissions = ['perm\\1'];

          await runInTransaction(
            async (tx) => {
              const db = getOceanBaseExecutor({ datasource: 'main', tx });
              const modeRow = await sql<{ mode: string }>`
                SELECT @@SESSION.sql_mode AS mode
              `.execute(db);
              const originalMode = modeRow.rows[0]?.mode ?? '';
              try {
                await sql`
                  SET SESSION sql_mode = CONCAT_WS(',', NULLIF(@@SESSION.sql_mode, ''), 'NO_BACKSLASH_ESCAPES')
                `.execute(db);
                const created = await repo.upsertInstalled({
                  data: {
                    teamId,
                    pluginId,
                    version,
                    installSource: TeamPluginInstallSourceEnum.upload,
                    packageSource,
                    confirmedPermissions,
                    tmbId: 'tmb\\1',
                    now: new Date()
                  },
                  tx
                });
                expect(created).toMatchObject({
                  teamId,
                  pluginId,
                  version,
                  packageSource,
                  confirmedPermissions,
                  installedByTmbId: 'tmb\\1'
                });
                const found = await repo.findByTeamAndPlugin({ teamId, pluginId, tx });
                expect(found).toMatchObject({ _id: created._id, version, packageSource });
                expect(
                  (await repo.listByTeam({ teamId, tx })).map((item) => item.pluginId)
                ).toEqual([pluginId]);
                const deleted = await repo.markDeleted({
                  data: { teamId, pluginId, deletedByTmbId: 'tmb\\1', now: new Date() },
                  tx
                });
                expect(deleted).toMatchObject({
                  status: TeamPluginPolicyStatusEnum.deleted,
                  installed: false,
                  deletedByTmbId: 'tmb\\1'
                });
              } finally {
                await sql`SET SESSION sql_mode = ${originalMode}`.execute(db);
              }
            },
            { dialect: 'oceanbase' }
          );
        });
      }
    });
  }
});

describe('TeamInstalledPluginRepository MongoDB indexes & query plans', () => {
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
      const findOneExplain = MongoExplainStatsSchema.parse(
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
      const listAllExplain = MongoExplainStatsSchema.parse(
        await listAllQuery!.clone().explain('executionStats')
      );

      // 补验 listInstalledPage 首页与续页查询计划及窄投影（均沿 _id_ 唯一索引有序扫描，零 COLLSCAN / 零 SORT）
      const pageFindSpy = vi.spyOn(model, 'find');
      let firstPageQuery: ReturnType<typeof model.find> | undefined;
      let nextPageQuery: ReturnType<typeof model.find> | undefined;
      try {
        const firstPage = await repo.listInstalledPage!({ limit: 1 });
        expect(firstPage.items).toHaveLength(1);
        expect(firstPage.nextCursor).toBeDefined();
        const firstPageResult = pageFindSpy.mock.results[0];
        if (firstPageResult?.type === 'return') {
          firstPageQuery = firstPageResult.value;
        }

        await repo.listInstalledPage!({ afterId: firstPage.nextCursor, limit: 1 });
        const secondPageResult = pageFindSpy.mock.results[1];
        if (secondPageResult?.type === 'return') {
          nextPageQuery = secondPageResult.value;
        }
      } finally {
        pageFindSpy.mockRestore();
      }
      expect(firstPageQuery).toBeDefined();
      expect(nextPageQuery).toBeDefined();
      expect(firstPageQuery?.projection()).toEqual({
        _id: 1,
        teamId: 1,
        pluginId: 1,
        version: 1,
        etag: 1
      });
      expect(nextPageQuery?.projection()).toEqual({
        _id: 1,
        teamId: 1,
        pluginId: 1,
        version: 1,
        etag: 1
      });
      const firstPageExplain = MongoExplainStatsSchema.parse(
        await firstPageQuery!.clone().explain('executionStats')
      );
      const nextPageExplain = MongoExplainStatsSchema.parse(
        await nextPageQuery!.clone().explain('executionStats')
      );

      const expectedPlans = [
        { explain: findOneExplain, expectedIndex: 'teamId_1_pluginId_1' },
        { explain: listAllExplain, expectedIndex: 'teamId_1_pluginId_1' },
        { explain: firstPageExplain, expectedIndex: '_id_' },
        { explain: nextPageExplain, expectedIndex: '_id_' }
      ] as const;

      for (const { explain, expectedIndex } of expectedPlans) {
        const stages = collectMongoWinningPlanStages(explain);
        expect(stages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
        expect(stages.some((stage) => stage.stage === 'SORT')).toBe(false);
        expect(
          stages.some((stage) => isMongoIndexScanStage(stage, expectedIndex)),
          `Expected IXSCAN with ${expectedIndex}, got ${JSON.stringify(stages)}`
        ).toBe(true);
      }
    } finally {
      await harness.close();
    }
  });
});
