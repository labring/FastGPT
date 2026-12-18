import { Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  MongoExplainStatsSchema,
  collectMongoWinningPlanStages,
  createContractBackends,
  isMongoIndexScanStage,
  type ContractBackendContext
} from '@fastgpt/dal/db/testing';
import { createMockOceanBaseKysely } from '@fastgpt/dal/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { PluginToolSecretRepoToken } from '@fastgpt/dal/db/repos/pluginToolSecret/repo';
import { PluginToolSecretDomainReadSchema } from '@fastgpt/dal/db/repos/pluginToolSecret/repo.type';
import {
  PluginToolSecretCollectionName,
  pluginToolSecretMongoCollection,
  type PluginToolSecretMongoDoc
} from '../../../../db/repos/pluginToolSecret/mongo/schema';
import {
  PLUGIN_TOOL_SECRET_OCEANBASE_DDL,
  PluginToolSecretTableName
} from '../../../../db/repos/pluginToolSecret/oceanbase/table';
import { DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE } from '../../../../db/oceanbase/base';

describe('PluginToolSecretRepository OceanBase DDL, schema purity & L0 SQL behavior', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('validates PluginToolSecretDomainReadSchema dates strictly and normalizes optional fields', () => {
    const validDate = new Date('2026-12-02T10:00:00.000Z');
    const baseRow = {
      _id: createEntityId(),
      teamId: createEntityId(),
      tmbId: createEntityId(),
      pluginId: 'systemTool-dalle3',
      source: 'system',
      name: '默认密钥',
      createTime: validDate,
      updateTime: validDate
    };

    const parsed = PluginToolSecretDomainReadSchema.parse({
      ...baseRow,
      description: null,
      secretsVal: null
    });
    expect(parsed.description).toBeUndefined();
    expect(parsed.secretsVal).toEqual({});

    const invalidDateValues = ['', '2026-12-02T10:00:00.000Z', 1700000000000, new Date(Number.NaN)];
    for (const invalid of invalidDateValues) {
      expect(
        PluginToolSecretDomainReadSchema.safeParse({ ...baseRow, createTime: invalid }).success
      ).toBe(false);
      expect(
        PluginToolSecretDomainReadSchema.safeParse({ ...baseRow, updateTime: invalid }).success
      ).toBe(false);
    }
  });

  it('declares native OceanBase utf8mb4_bin DDL with fg_ index naming', () => {
    expect(PLUGIN_TOOL_SECRET_OCEANBASE_DDL).toContain(
      'CREATE TABLE IF NOT EXISTS `plugin_tool_secrets`'
    );
    expect(PLUGIN_TOOL_SECRET_OCEANBASE_DDL).toContain(
      'UNIQUE KEY `fg_pts_owner_name_uniq` (`team_id`, `tmb_id`, `source`, `plugin_id`, `name`)'
    );
    expect(PLUGIN_TOOL_SECRET_OCEANBASE_DDL).toContain(
      'KEY `fg_pts_owner_tool` (`team_id`, `tmb_id`, `source`, `plugin_id`, `create_time`, `_id`)'
    );
    expect(PLUGIN_TOOL_SECRET_OCEANBASE_DDL).toContain(
      'KEY `fg_pts_team_src_plugin` (`team_id`, `source`, `plugin_id`, `create_time`, `_id`)'
    );
    expect(PLUGIN_TOOL_SECRET_OCEANBASE_DDL).toContain(
      'DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;'
    );
  });

  it('compiles OceanBase Kysely queries and normalizes uppercase hex IDs without live DB', async () => {
    const id = createEntityId();
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const now = new Date('2026-12-02T10:00:00.000Z');
    const mock = createMockOceanBaseKysely(async () => ({
      rows: [
        {
          _id: id.toUpperCase(),
          team_id: teamId.toUpperCase(),
          tmb_id: tmbId.toUpperCase(),
          plugin_id: 'systemTool-dalle3',
          source: 'system',
          name: 'Key 1',
          description: null,
          secrets_val: { apiKey: { secret: 'enc' } },
          create_time: now,
          update_time: now
        }
      ]
    }));

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => mock.db
    });

    const repo = injectRepo(PluginToolSecretRepoToken);
    const found = await repo.findById({
      id: id.toUpperCase(),
      teamId: teamId.toUpperCase()
    });
    expect(found).toEqual({
      _id: id,
      teamId,
      tmbId,
      pluginId: 'systemTool-dalle3',
      source: 'system',
      name: 'Key 1',
      secretsVal: { apiKey: { secret: 'enc' } },
      createTime: now,
      updateTime: now
    });
    expect(mock.queries[0]?.parameters).toEqual([id, teamId]);
  });
});

describe('PluginToolSecretRepository live dual-engine contract', () => {
  const backends = createContractBackends({
    mongoCollections: [pluginToolSecretMongoCollection],
    oceanBaseTables: [PluginToolSecretTableName],
    oceanBaseDdls: [PLUGIN_TOOL_SECRET_OCEANBASE_DDL]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(PluginToolSecretRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      });

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      it('supports create, findById, findByIds, owner-only update/delete, and unique name conflicts', async () => {
        const teamId = createEntityId();
        const ownerA = createEntityId();
        const ownerB = createEntityId();
        const t1 = new Date('2026-12-02T10:00:00.000Z');
        const t2 = new Date('2026-12-02T10:05:00.000Z');

        const createdA = await repo.create({
          data: {
            teamId,
            tmbId: ownerA,
            pluginId: 'systemTool-dalle3',
            source: 'system',
            name: '  生产 Key  ',
            description: '主账号',
            secretsVal: { apiKey: { secret: 'enc-a' }, baseUrl: 'https://api.example.com' },
            now: t1
          }
        });

        expect(createdA.name).toBe('生产 Key');
        expect(createdA.description).toBe('主账号');
        expect(createdA.secretsVal).toEqual({
          apiKey: { secret: 'enc-a' },
          baseUrl: 'https://api.example.com'
        });
        expect(createdA.createTime).toEqual(t1);

        // 同一创建者在同一工具下重名抛 DbUniqueConflictError
        await expect(
          repo.create({
            data: {
              teamId,
              tmbId: ownerA,
              pluginId: 'systemTool-dalle3',
              source: 'system',
              name: '生产 Key'
            }
          })
        ).rejects.toThrow(DbUniqueConflictError);

        // 不同创建者允许使用相同名称
        const createdB = await repo.create({
          data: {
            teamId,
            tmbId: ownerB,
            pluginId: 'systemTool-dalle3',
            source: 'system',
            name: '生产 Key',
            secretsVal: { apiKey: { secret: 'enc-b' } },
            now: t2
          }
        });
        expect(createdB._id).not.toBe(createdA._id);

        // findById 与跨团队隔离
        expect(await repo.findById({ id: createdA._id, teamId })).toEqual(createdA);
        expect(await repo.findById({ id: createdA._id, teamId: createEntityId() })).toBeNull();
        expect(await repo.findById({ id: 'invalid-id', teamId })).toBeNull();

        // findByIds 去重并忽略非法 ID
        const batch = await repo.findByIds({
          ids: [createdA._id, createdB._id, createdA._id, 'not-an-id'],
          teamId
        });
        expect(batch.map((item) => item._id).sort()).toEqual([createdA._id, createdB._id].sort());

        // 非创建者（含其他成员）不可修改或删除
        expect(
          await repo.updateByOwner({
            id: createdA._id,
            teamId,
            tmbId: ownerB,
            data: { name: '恶意改名' }
          })
        ).toBeNull();
        expect(
          await repo.deleteByOwner({
            id: createdA._id,
            teamId,
            tmbId: ownerB
          })
        ).toBe(false);

        // 创建者本人可更新名称并清空 description
        const updatedA = await repo.updateByOwner({
          id: createdA._id,
          teamId,
          tmbId: ownerA,
          data: {
            name: '生产 Key v2',
            description: '',
            now: t2
          }
        });
        expect(updatedA?.name).toBe('生产 Key v2');
        expect(updatedA?.description).toBeUndefined();
        expect(updatedA?.updateTime).toEqual(t2);

        // 同一 owner 改名为已存在密钥名称抛 DbUniqueConflictError
        const extraA = await repo.create({
          data: {
            teamId,
            tmbId: ownerA,
            pluginId: 'systemTool-dalle3',
            source: 'system',
            name: '备用 Key',
            now: t2
          }
        });
        await expect(
          repo.updateByOwner({
            id: extraA._id,
            teamId,
            tmbId: ownerA,
            data: { name: '生产 Key v2' }
          })
        ).rejects.toThrow(DbUniqueConflictError);

        // 创建者本人可删除
        expect(await repo.deleteByOwner({ id: createdA._id, teamId, tmbId: ownerA })).toBe(true);
        expect(await repo.deleteByOwner({ id: createdA._id, teamId, tmbId: ownerA })).toBe(false);
        expect(await repo.findById({ id: createdA._id, teamId })).toBeNull();
      });

      it('lists own secrets plus explicitly authorized sharedSecretIds scoped by team/source/pluginId', async () => {
        const teamId = createEntityId();
        const otherTeamId = createEntityId();
        const ownerA = createEntityId();
        const ownerB = createEntityId();
        const baseTime = new Date('2026-12-02T10:00:00.000Z');

        const aSecret1 = await repo.create({
          data: {
            teamId,
            tmbId: ownerA,
            pluginId: 'systemTool-dalle3',
            source: 'system',
            name: 'A 密钥1',
            now: new Date(baseTime.getTime() + 1000)
          }
        });
        const bPrivate = await repo.create({
          data: {
            teamId,
            tmbId: ownerB,
            pluginId: 'systemTool-dalle3',
            source: 'system',
            name: 'B 私有',
            now: new Date(baseTime.getTime() + 2000)
          }
        });
        const bSharedToA = await repo.create({
          data: {
            teamId,
            tmbId: ownerB,
            pluginId: 'systemTool-dalle3',
            source: 'system',
            name: 'B 共享给 A',
            now: new Date(baseTime.getTime() + 3000)
          }
        });
        // 不同 source 或不同团队的密钥即使传入 sharedSecretIds 也不应混入
        const differentSourceSecret = await repo.create({
          data: {
            teamId,
            tmbId: ownerB,
            pluginId: 'systemTool-dalle3',
            source: `teamId:${teamId}`,
            name: '团队插件来源',
            now: new Date(baseTime.getTime() + 4000)
          }
        });
        const otherTeamSecret = await repo.create({
          data: {
            teamId: otherTeamId,
            tmbId: ownerB,
            pluginId: 'systemTool-dalle3',
            source: 'system',
            name: '其他团队密钥',
            now: new Date(baseTime.getTime() + 5000)
          }
        });

        // 无 sharedSecretIds 时仅返回本人密钥
        const ownOnly = await repo.listAccessibleByTool({
          teamId,
          tmbId: ownerA,
          source: 'system',
          pluginId: 'systemTool-dalle3'
        });
        expect(ownOnly.map((item) => item._id)).toEqual([aSecret1._id]);

        // 传入细粒度授权集合后返回本人 + 被授权密钥，排除未授权 bPrivate / 异源 / 异团队
        const withShared = await repo.listAccessibleByTool({
          teamId,
          tmbId: ownerA,
          sharedSecretIds: [
            bSharedToA._id,
            differentSourceSecret._id,
            otherTeamSecret._id,
            'invalid-id'
          ],
          source: 'system',
          pluginId: 'systemTool-dalle3'
        });
        expect(withShared.map((item) => item._id)).toEqual([bSharedToA._id, aSecret1._id]);
        expect(withShared.some((item) => item._id === bPrivate._id)).toBe(false);
      });

      it('fails fast on corrupted single row, skips corrupted rows in list queries, and chunks findByIds > 500', async () => {
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const valid = await repo.create({
          data: {
            teamId,
            tmbId,
            pluginId: 'systemTool-dalle3',
            source: 'system',
            name: 'Valid Key'
          }
        });
        const corruptedId = createEntityId();
        const now = new Date('2026-12-02T11:00:00.000Z');
        await ctx.insertRawRow({
          table:
            ctx.dialect === 'mongo' ? PluginToolSecretCollectionName : PluginToolSecretTableName,
          row:
            ctx.dialect === 'mongo'
              ? {
                  _id: new Types.ObjectId(corruptedId),
                  teamId: new Types.ObjectId(teamId),
                  tmbId: new Types.ObjectId(tmbId),
                  pluginId: 'systemTool-dalle3',
                  source: 'system',
                  name: '',
                  createTime: now,
                  updateTime: now
                }
              : {
                  _id: corruptedId,
                  team_id: teamId,
                  tmb_id: tmbId,
                  plugin_id: 'systemTool-dalle3',
                  source: 'system',
                  name: '',
                  description: null,
                  secrets_val: JSON.stringify({}),
                  create_time: now,
                  update_time: now
                }
        });

        await expect(repo.findById({ id: corruptedId, teamId })).rejects.toThrow(
          DbRecordCorruptedError
        );
        expect(
          (
            await repo.listAccessibleByTool({
              teamId,
              tmbId,
              source: 'system',
              pluginId: 'systemTool-dalle3'
            })
          ).map((item) => item._id)
        ).toEqual([valid._id]);

        const manyMissingIds = Array.from({ length: DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE + 5 }, () =>
          createEntityId()
        );
        const batch = await repo.findByIds({
          ids: [...manyMissingIds, valid._id, corruptedId],
          teamId
        });
        expect(batch.map((item) => item._id)).toEqual([valid._id]);
      });

      it('supports transaction commit and rollback', async () => {
        const teamId = createEntityId();
        const ownerA = createEntityId();

        const committed = await runInTransaction(
          async (tx) =>
            repo.create({
              data: {
                teamId,
                tmbId: ownerA,
                pluginId: 'systemTool-dalle3',
                source: 'system',
                name: '事务提交'
              },
              tx
            }),
          { dialect: ctx.dialect }
        );
        expect(await repo.findById({ id: committed._id, teamId })).not.toBeNull();

        const rolledBackId = createEntityId();
        await expect(
          runInTransaction(
            async (tx) => {
              await repo.create({
                data: {
                  _id: rolledBackId,
                  teamId,
                  tmbId: ownerA,
                  pluginId: 'systemTool-dalle3',
                  source: 'system',
                  name: '事务回滚'
                },
                tx
              });
              throw new Error('force rollback');
            },
            { dialect: ctx.dialect }
          )
        ).rejects.toThrow('force rollback');

        expect(await repo.findById({ id: rolledBackId, teamId })).toBeNull();
      });

      it('rejects wrong-dialect sessions fail-fast even on invalid IDs or empty inputs', async () => {
        const foreignManaged = createManagedDbSession({
          dialect: ctx.dialect === 'mongo' ? 'oceanbase' : 'mongo',
          datasource: 'main',
          nativeTx: { engine: 'foreign-mock' }
        });
        const foreignTx = foreignManaged.session;
        const validId = createEntityId();

        try {
          await expect(
            repo.findById({ id: 'invalid-id', teamId: validId, tx: foreignTx })
          ).rejects.toThrow(DbConfigurationError);
          await expect(repo.findByIds({ ids: [], teamId: validId, tx: foreignTx })).rejects.toThrow(
            DbConfigurationError
          );
          await expect(
            repo.listAccessibleByTool({
              teamId: 'invalid-id',
              tmbId: validId,
              source: '',
              pluginId: '',
              tx: foreignTx
            })
          ).rejects.toThrow(DbConfigurationError);
          await expect(
            repo.create({
              data: {
                teamId: validId,
                tmbId: validId,
                pluginId: 'systemTool-dalle3',
                source: 'system',
                name: 'wrong-dialect'
              },
              tx: foreignTx
            })
          ).rejects.toThrow(DbConfigurationError);
          await expect(
            repo.updateByOwner({
              id: 'invalid-id',
              teamId: validId,
              tmbId: validId,
              data: { name: 'noop' },
              tx: foreignTx
            })
          ).rejects.toThrow(DbConfigurationError);
          await expect(
            repo.deleteByOwner({
              id: 'invalid-id',
              teamId: validId,
              tmbId: validId,
              tx: foreignTx
            })
          ).rejects.toThrow(DbConfigurationError);
        } finally {
          foreignManaged.dispose('aborted');
        }
      });

      it('uses managed fg_ indexes for listAccessibleByTool index scans', async () => {
        if (getDbRuntime().dialect !== 'mongo') return;

        const teamId = createEntityId();
        const ownerA = createEntityId();
        const created = await repo.create({
          data: {
            teamId,
            tmbId: ownerA,
            pluginId: 'systemTool-dalle3',
            source: 'system',
            name: 'Explain Test'
          }
        });

        const model = getDbRuntime().bindMongoModel<
          PluginToolSecretMongoDoc,
          Model<PluginToolSecretMongoDoc>
        >(pluginToolSecretMongoCollection);
        // 1. 单分支查询（无 sharedSecretIds）应精确命中 fg_tool_secret_owner_tool 且无全表扫描
        const ownOnlyExplainRaw = await model
          .find({
            teamId: new Types.ObjectId(teamId),
            tmbId: new Types.ObjectId(ownerA),
            source: 'system',
            pluginId: 'systemTool-dalle3'
          })
          .sort({ createTime: -1, _id: -1 })
          .clone()
          .explain('executionStats');
        const ownOnlyStages = collectMongoWinningPlanStages(
          MongoExplainStatsSchema.parse(ownOnlyExplainRaw)
        );
        expect(
          ownOnlyStages.some((stage) => isMongoIndexScanStage(stage, 'fg_tool_secret_owner_tool'))
        ).toBe(true);
        expect(ownOnlyStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);

        // 2. 带 sharedSecretIds 的 $or 查询也不应退化为全表扫描
        const sharedExplainRaw = await model
          .find({
            teamId: new Types.ObjectId(teamId),
            source: 'system',
            pluginId: 'systemTool-dalle3',
            $or: [
              { tmbId: new Types.ObjectId(ownerA) },
              { _id: { $in: [new Types.ObjectId(created._id)] } }
            ]
          })
          .sort({ createTime: -1, _id: -1 })
          .clone()
          .explain('executionStats');
        const sharedStages = collectMongoWinningPlanStages(
          MongoExplainStatsSchema.parse(sharedExplainRaw)
        );
        expect(sharedStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
        expect(
          sharedStages.some((stage) => stage.stage === 'IXSCAN' || stage.stage === 'EXPRESS_IXSCAN')
        ).toBe(true);
      });
    });
  }
});
