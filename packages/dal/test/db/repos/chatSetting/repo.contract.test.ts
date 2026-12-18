import { Schema, Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError, DbRecordCorruptedError } from '@fastgpt/dal/db/errors';
import { DEFAULT_MONGO_INSERT_CHUNK_SIZE } from '../../../../db/mongo/query';
import {
  CHAT_SETTING_OCEANBASE_DDL,
  CHAT_SETTING_QUICK_APP_OCEANBASE_DDL,
  ChatSettingQuickAppTableName,
  ChatSettingTableName
} from '../../../../db/repos/chatSetting/oceanbase/table';
import {
  ChatSettingCollectionName,
  chatSettingMongoCollection,
  type ChatSettingMongoDoc
} from '../../../../db/repos/chatSetting/mongo/schema';
import { ChatSettingRepoToken } from '@fastgpt/dal/db/repos/chatSetting/repo';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  type ContractBackendContext,
  type MongoTestHarness
} from '@fastgpt/dal/testing';
import { createEntityId } from '@fastgpt/global/common/string/entityId';

const legacyChatSettingIndexes = [{ key: { teamId: 1 } }] as const;

describe.each(
  createContractBackends({
    mongoCollections: [chatSettingMongoCollection],
    oceanBaseTables: [ChatSettingTableName, ChatSettingQuickAppTableName],
    oceanBaseDdls: [CHAT_SETTING_OCEANBASE_DDL, CHAT_SETTING_QUICK_APP_OCEANBASE_DDL]
  })
)('ChatSettingRepository contract (%s backend)', (backend) => {
  const repo = injectRepo(ChatSettingRepoToken);
  let ctx: ContractBackendContext;

  beforeAll(async () => {
    ctx = await backend.setup();
  }, 120_000);

  afterAll(async () => {
    await backend.teardown();
  }, 120_000);

  beforeEach(async () => {
    await ctx.clearAll();
  });

  it('creates, reads with narrow projections, updates partially, removes quick apps in chunks, and deletes by team', async () => {
    const teamId = createEntityId();
    const otherTeamId = createEntityId();
    const appId = createEntityId();
    const quickApp1 = createEntityId();
    const quickApp2 = createEntityId();
    const quickApp3 = createEntityId();

    const created = await repo.create({
      data: {
        teamId: teamId.toUpperCase(),
        appId: appId.toUpperCase(),
        enableHome: false,
        slogan: 'Welcome',
        dialogTips: 'Ask anything',
        homeTabTitle: 'Portal',
        wideLogoUrl: '/wide.png',
        squareLogoUrl: '/square.png',
        quickAppIds: [quickApp1.toUpperCase(), quickApp2],
        selectedTools: [
          {
            pluginId: 'systemTool-search',
            source: 'system',
            inputs: { query: 'fastgpt' }
          }
        ],
        favouriteTags: [{ id: 'tag-1', name: '效率' }]
      }
    });

    expect(created.teamId).toBe(teamId);
    expect(created.appId).toBe(appId);
    expect(created.enableHome).toBe(false);
    expect(created.quickAppIds).toEqual([quickApp1, quickApp2]);
    expect(created.favouriteTags).toEqual([{ id: 'tag-1', name: '效率' }]);

    expect(await repo.findByTeam({ teamId: teamId.toUpperCase(), useReadReplica: true })).toEqual(
      created
    );
    expect(await repo.findByTeam({ teamId: otherTeamId })).toBeNull();
    expect(await repo.findByTeam({ teamId: 'bad-id' })).toBeNull();

    // 窄投影接口仅返回 {_id, selectedTools} 且按 (teamId, appId) 精确匹配
    const selectedToolsView = await repo.findSelectedToolsByTeamAndApp({
      teamId: teamId.toUpperCase(),
      appId: appId.toUpperCase()
    });
    expect(selectedToolsView).toEqual({
      _id: created._id,
      selectedTools: [
        {
          pluginId: 'systemTool-search',
          source: 'system',
          inputs: { query: 'fastgpt' }
        }
      ]
    });
    expect(Object.keys(selectedToolsView ?? {}).sort()).toEqual(['_id', 'selectedTools']);
    expect(
      await repo.findSelectedToolsByTeamAndApp({ teamId, appId: createEntityId() })
    ).toBeNull();
    expect(await repo.findSelectedToolsByTeamAndApp({ teamId: 'bad', appId })).toBeNull();

    expect(
      await repo.existsByTeamAndApp({
        teamId: teamId.toUpperCase(),
        appId: appId.toUpperCase()
      })
    ).toBe(true);
    expect(await repo.existsByTeamAndApp({ teamId, appId: createEntityId() })).toBe(false);
    expect(await repo.existsByTeamAndApp({ teamId: 'bad', appId })).toBe(false);

    // updateByTeam 对 undefined 字段保原值，仅更新传入字段，空 patch 不写库
    expect(
      await repo.updateByTeam({
        teamId,
        data: {}
      })
    ).toEqual({ matchedCount: 0, modifiedCount: 0 });
    expect(
      await repo.updateByTeam({
        teamId: 'bad-id',
        data: { homeTabTitle: 'Ignored' }
      })
    ).toEqual({ matchedCount: 0, modifiedCount: 0 });
    expect(
      await repo.updateByTeam({
        teamId,
        data: {
          homeTabTitle: 'Updated Portal',
          quickAppIds: [quickApp1, quickApp2, quickApp3.toUpperCase()]
        }
      })
    ).toEqual({ matchedCount: 1, modifiedCount: 1 });

    const afterPartial = await repo.findByTeam({ teamId });
    expect(afterPartial?.slogan).toBe('Welcome');
    expect(afterPartial?.enableHome).toBe(false);
    expect(afterPartial?.homeTabTitle).toBe('Updated Portal');
    expect(afterPartial?.quickAppIds).toEqual([quickApp1, quickApp2, quickApp3]);

    // removeQuickAppsFromTeam 验证跨分片(>500)清理与大小写/去重安全
    const extraQuickAppIds = Array.from({ length: DEFAULT_MONGO_INSERT_CHUNK_SIZE + 5 }, () =>
      createEntityId()
    );
    expect(
      await repo.removeQuickAppsFromTeam({
        teamId,
        appIds: [quickApp1.toUpperCase(), ...extraQuickAppIds, 'invalid-id']
      })
    ).toBe(1);
    expect(await repo.removeQuickAppsFromTeam({ teamId, appIds: [] })).toBe(0);
    expect(await repo.removeQuickAppsFromTeam({ teamId: 'bad', appIds: [quickApp2] })).toBe(0);
    expect((await repo.findByTeam({ teamId }))?.quickAppIds).toEqual([quickApp2, quickApp3]);

    // deleteByTeam 仅删除目标团队设置
    await repo.create({ data: { teamId: otherTeamId, appId: createEntityId() } });
    expect(await repo.deleteByTeam({ teamId: 'bad' })).toBe(0);
    expect(await repo.deleteByTeam({ teamId })).toBe(1);
    expect(await repo.findByTeam({ teamId })).toBeNull();
    expect(await repo.findByTeam({ teamId: otherTeamId })).not.toBeNull();
  });

  it('reads legacy incomplete documents, guards null quickAppIds on $pull, and rejects corrupted rows', async () => {
    const legacyTeamId = createEntityId();
    const legacyAppId = createEntityId();
    const nullArrayTeamId = createEntityId();
    const corruptedTeamId = createEntityId();

    // 历史旧版文档缺失 enableHome / selectedTools / quickAppIds / favouriteTags 或含显式 null
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: ChatSettingCollectionName,
            row: {
              _id: new Types.ObjectId(),
              teamId: new Types.ObjectId(legacyTeamId),
              appId: new Types.ObjectId(legacyAppId),
              slogan: null,
              dialogTips: null,
              homeTabTitle: null,
              wideLogoUrl: null,
              squareLogoUrl: null,
              selectedTools: [{ pluginId: 'tool-1', source: null, inputs: null }],
              favouriteTags: null
            }
          }
        : {
            table: ChatSettingTableName,
            row: {
              _id: createEntityId(),
              team_id: legacyTeamId,
              app_id: legacyAppId,
              enable_home: null,
              slogan: null,
              dialog_tips: null,
              home_tab_title: null,
              wide_logo_url: null,
              square_logo_url: null,
              selected_tools: JSON.stringify([{ pluginId: 'tool-1', source: null, inputs: null }]),
              favourite_tags: null
            }
          }
    );

    const normalizedLegacy = await repo.findByTeam({ teamId: legacyTeamId });
    expect(normalizedLegacy).toMatchObject({
      teamId: legacyTeamId,
      appId: legacyAppId,
      enableHome: true,
      quickAppIds: [],
      favouriteTags: [],
      selectedTools: [{ pluginId: 'tool-1', inputs: {} }]
    });
    expect(normalizedLegacy?.slogan).toBeUndefined();
    expect(normalizedLegacy?.selectedTools[0]?.source).toBeUndefined();

    // quickAppIds 为显式 null / 空子表时执行 removeQuickAppsFromTeam 不得报错
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: ChatSettingCollectionName,
            row: {
              _id: new Types.ObjectId(),
              teamId: new Types.ObjectId(nullArrayTeamId),
              appId: new Types.ObjectId(),
              quickAppIds: null
            }
          }
        : {
            table: ChatSettingTableName,
            row: {
              _id: createEntityId(),
              team_id: nullArrayTeamId,
              app_id: createEntityId()
            }
          }
    );
    expect(
      await repo.removeQuickAppsFromTeam({
        teamId: nullArrayTeamId,
        appIds: [createEntityId()]
      })
    ).toBe(0);

    // 损坏行在 Fail-Fast findByTeam 抛 DbRecordCorruptedError
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: ChatSettingCollectionName,
            row: {
              _id: new Types.ObjectId(),
              teamId: new Types.ObjectId(corruptedTeamId),
              appId: 'not-an-objectid'
            }
          }
        : {
            table: ChatSettingTableName,
            row: {
              _id: createEntityId(),
              team_id: corruptedTeamId,
              app_id: 'not-an-objectid'
            }
          }
    );
    await expect(repo.findByTeam({ teamId: corruptedTeamId })).rejects.toThrow(
      DbRecordCorruptedError
    );
  });

  it('commits and rolls back atomically in runInTransaction and rejects wrong-dialect/datasource sessions', async () => {
    const teamId = createEntityId();
    const appId = createEntityId();
    const quickAppId = createEntityId();
    const rollbackTeamId = createEntityId();

    const created = await runInTransaction(
      async (tx) => {
        await repo.create({
          data: { teamId, appId, slogan: 'Committed Slogan', quickAppIds: [quickAppId] },
          tx
        });
        return repo.findByTeam({ teamId, tx });
      },
      { repos: [ChatSettingRepoToken] }
    );
    expect(created?.quickAppIds).toEqual([quickAppId]);
    expect(await repo.findByTeam({ teamId })).toEqual(created);

    await expect(
      runInTransaction(
        async (tx) => {
          await repo.create({
            data: {
              teamId: rollbackTeamId,
              appId,
              slogan: 'Should Rollback',
              quickAppIds: [quickAppId]
            },
            tx
          });
          throw new Error('simulated rollback');
        },
        { repos: [ChatSettingRepoToken] }
      )
    ).rejects.toThrow('simulated rollback');
    expect(await repo.findByTeam({ teamId: rollbackTeamId })).toBeNull();

    // 即使遇空数组或非法 ID 早退，line-1 readOpts/txOpts / db/readDb 也必须同步校验并拒绝跨方言/跨数据源会话
    const wrongDatasourceManaged = createManagedDbSession({
      dialect: ctx.dialect,
      datasource: 'log',
      nativeTx: undefined
    });
    const wrongDialect = ctx.dialect === 'mongo' ? 'oceanbase' : 'mongo';
    const wrongDialectManaged = createManagedDbSession({
      dialect: wrongDialect,
      datasource: 'main',
      nativeTx:
        wrongDialect === 'oceanbase'
          ? createMockOceanBaseKysely(() => ({ rows: [] })).db
          : undefined
    });
    const invalidNativeTxManaged = createManagedDbSession({
      dialect: ctx.dialect,
      datasource: 'main',
      nativeTx: { fake: true }
    });
    try {
      await expect(
        repo.findByTeam({ teamId: 'bad', tx: wrongDatasourceManaged.session })
      ).rejects.toThrow(DbConfigurationError);
      await expect(
        repo.removeQuickAppsFromTeam({
          teamId,
          appIds: [],
          tx: wrongDialectManaged.session
        })
      ).rejects.toThrow(DbConfigurationError);
      await expect(
        repo.deleteByTeam({ teamId: createEntityId(), tx: invalidNativeTxManaged.session })
      ).rejects.toThrow();
    } finally {
      await wrongDatasourceManaged.dispose('aborted');
      await wrongDialectManaged.dispose('aborted');
      await invalidNativeTxManaged.dispose('aborted');
    }

    // 已释放（未注册）的 DbSession 在短路路径也必须 fail-closed 抛 DbConfigurationError
    await expect(
      repo.findByTeam({ teamId: 'bad', tx: wrongDatasourceManaged.session })
    ).rejects.toThrow(DbConfigurationError);
  });
});

describe('ChatSettingRepository OceanBase DDL & L0 SQL behavior', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('declares native OceanBase utf8mb4_bin DDLs and executes subtable/JSON queries in L0 mock', async () => {
    expect(CHAT_SETTING_OCEANBASE_DDL).toContain('CREATE TABLE IF NOT EXISTS `chat_settings`');
    expect(CHAT_SETTING_OCEANBASE_DDL).toContain('KEY `fg_cs_team_app` (`team_id`, `app_id`)');
    expect(CHAT_SETTING_OCEANBASE_DDL).toContain('DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;');
    expect(CHAT_SETTING_QUICK_APP_OCEANBASE_DDL).toContain(
      'CREATE TABLE IF NOT EXISTS `chat_setting_quick_apps`'
    );
    expect(CHAT_SETTING_QUICK_APP_OCEANBASE_DDL).toContain(
      'KEY `fg_csqa_app_setting` (`app_id`, `setting_id`)'
    );
    expect(CHAT_SETTING_QUICK_APP_OCEANBASE_DDL).toContain(
      'DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;'
    );

    const teamId = createEntityId();
    const appId = createEntityId();
    const quickAppId = createEntityId();
    const settingId = createEntityId();

    const { db, queries } = createMockOceanBaseKysely((q) => {
      if (q.sql.includes('from `chat_settings`') && q.sql.includes('for update')) {
        return { rows: [{ _id: settingId }] };
      }
      if (q.sql.startsWith('delete from')) {
        return { rows: [], numAffectedRows: 1n };
      }
      return { rows: [] };
    });

    await closeDbRuntime();
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db,
      transactionRunner: async ({ execute }) => execute(db)
    });

    const repo = injectRepo(ChatSettingRepoToken);
    const created = await repo.create({
      data: {
        _id: settingId.toUpperCase(),
        teamId: teamId.toUpperCase(),
        appId: appId.toUpperCase(),
        quickAppIds: [quickAppId.toUpperCase()],
        selectedTools: [{ pluginId: 'tool-a', inputs: { k: 'v' } }],
        favouriteTags: [{ id: 't1', name: 'T1' }]
      }
    });
    expect(created.quickAppIds).toEqual([quickAppId]);
    expect(queries.some((q) => q.sql.includes('insert into `chat_settings`'))).toBe(true);
    expect(queries.some((q) => q.sql.includes('insert into `chat_setting_quick_apps`'))).toBe(true);

    expect(await repo.deleteByTeam({ teamId })).toBe(1);
    expect(queries.some((q) => q.sql.includes('delete from `chat_setting_quick_apps`'))).toBe(true);
  });
});

describe('ChatSettingRepository Mongo-specific behavior, legacy upgrade, and IXSCAN verification', () => {
  afterEach(async () => {
    await closeDbRuntime();
    vi.restoreAllMocks();
  });

  it('upgrades a legacy 2-arg mongoose "chat_settings" collection in place without index drift', async () => {
    const harness: MongoTestHarness = await createMongoTestHarness({ collections: [] });
    try {
      const legacySchema = new Schema(
        {
          teamId: { type: Schema.Types.ObjectId, required: true },
          appId: { type: Schema.Types.ObjectId, required: true }
        },
        { versionKey: false }
      );
      const legacyModel = harness.client.connection.model(ChatSettingCollectionName, legacySchema);
      expect(legacyModel.collection.name).toBe(ChatSettingCollectionName);

      const { liveIndexes } = await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: chatSettingMongoCollection,
        legacyIndexes: legacyChatSettingIndexes,
        expectedCreatedIndexNames: []
      });

      expect(liveIndexes.map((idx) => idx.name).sort()).toEqual(['_id_', 'teamId_1']);
    } finally {
      await harness.close();
    }
  });

  it('uses IXSCAN on teamId_1 without COLLSCAN across core queries', async () => {
    const harness = await createMongoTestHarness({ collections: [chatSettingMongoCollection] });
    try {
      const repo = injectRepo(ChatSettingRepoToken);
      const model = getDbRuntime('mongo').bindMongoModel<
        ChatSettingMongoDoc,
        Model<ChatSettingMongoDoc>
      >(chatSettingMongoCollection);
      const teamId = createEntityId();
      const appId = createEntityId();

      await repo.create({
        data: { teamId, appId, slogan: 'Explain Test' }
      });

      const byTeamExplain = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () => repo.findByTeam({ teamId })
      });
      expect(byTeamExplain.explain.hasStage('IXSCAN')).toBe(true);
      expect(byTeamExplain.explain.hasCollscan).toBe(false);
      expect(byTeamExplain.explain.usesIndex('teamId_1')).toBe(true);

      const selectedToolsExplain = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () => repo.findSelectedToolsByTeamAndApp({ teamId, appId })
      });
      expect(selectedToolsExplain.explain.hasStage('IXSCAN')).toBe(true);
      expect(selectedToolsExplain.explain.hasCollscan).toBe(false);
      expect(selectedToolsExplain.explain.usesIndex('teamId_1')).toBe(true);
    } finally {
      await harness.close();
    }
  });

  it('supports bridged Mongo ClientSessions', async () => {
    const harness = await createMongoTestHarness({ collections: [chatSettingMongoCollection] });
    try {
      const repo = injectRepo(ChatSettingRepoToken);
      const appId = createEntityId();

      const activeSession = await harness.client.startSession();
      const rollbackTeamId = createEntityId();
      try {
        await expect(
          activeSession.withTransaction(async () => {
            const managed = createManagedDbSession({
              dialect: 'mongo',
              datasource: 'main',
              nativeTx: activeSession
            });
            try {
              await repo.create({
                data: { teamId: rollbackTeamId, appId },
                tx: managed.session
              });
              throw new Error('abort native clientSession');
            } finally {
              managed.dispose('aborted');
            }
          })
        ).rejects.toThrow('abort native clientSession');
        expect(await repo.findByTeam({ teamId: rollbackTeamId })).toBeNull();
      } finally {
        await activeSession.endSession();
      }
    } finally {
      await harness.close();
    }
  });
});
