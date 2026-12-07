import { Schema, Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError, DbRecordCorruptedError } from '@fastgpt/dal/db/errors';
import { DEFAULT_MONGO_INSERT_CHUNK_SIZE } from '../../../../db/mongo/query';
import {
  ChatSettingCollectionName,
  chatSettingMongoCollection,
  type ChatSettingMongoDoc
} from '../../../../db/repos/chatSetting/mongo/schema';
import { ChatSettingRepoToken } from '@fastgpt/dal/db/repos/chatSetting/repo';
import { closeDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  assertPhase1APureOceanBaseFailClosed,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  runPhase1AHybridVerification,
  type ContractBackendContext,
  type MongoTestHarness
} from '@fastgpt/dal/testing';
import { createEntityId } from '@fastgpt/global/common/string/entityId';

const legacyChatSettingIndexes = [{ key: { teamId: 1 } }] as const;

describe.each(createContractBackends({ mongoCollections: [chatSettingMongoCollection] }))(
  'ChatSettingRepository contract (%s backend)',
  (backend) => {
    const repo = injectRepo(ChatSettingRepoToken);
    let ctx: ContractBackendContext;

    beforeAll(async () => {
      ctx = await backend.setup();
    });

    afterAll(async () => {
      await backend.teardown();
    });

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
      await ctx.insertRawRow({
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
      });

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

      // quickAppIds 为显式 null 时执行 removeQuickAppsFromTeam 不得报 Mongo 16837 错误
      await ctx.insertRawRow({
        table: ChatSettingCollectionName,
        row: {
          _id: new Types.ObjectId(),
          teamId: new Types.ObjectId(nullArrayTeamId),
          appId: new Types.ObjectId(),
          quickAppIds: null
        }
      });
      expect(
        await repo.removeQuickAppsFromTeam({
          teamId: nullArrayTeamId,
          appIds: [createEntityId()]
        })
      ).toBe(0);

      // 损坏行在 Fail-Fast findByTeam 抛 DbRecordCorruptedError
      await ctx.insertRawRow({
        table: ChatSettingCollectionName,
        row: {
          _id: new Types.ObjectId(),
          teamId: new Types.ObjectId(corruptedTeamId),
          appId: 'not-an-objectid'
        }
      });
      await expect(repo.findByTeam({ teamId: corruptedTeamId })).rejects.toThrow(
        DbRecordCorruptedError
      );
    });

    it('commits and rolls back atomically in runInTransaction and rejects wrong-dialect/datasource sessions', async () => {
      const teamId = createEntityId();
      const appId = createEntityId();
      const rollbackTeamId = createEntityId();

      const created = await runInTransaction(
        async (tx) =>
          repo.create({
            data: { teamId, appId, slogan: 'Committed Slogan' },
            tx
          }),
        { repos: [ChatSettingRepoToken] }
      );
      expect(await repo.findByTeam({ teamId })).toEqual(created);

      await expect(
        runInTransaction(
          async (tx) => {
            await repo.create({
              data: { teamId: rollbackTeamId, appId, slogan: 'Should Rollback' },
              tx
            });
            throw new Error('simulated rollback');
          },
          { repos: [ChatSettingRepoToken] }
        )
      ).rejects.toThrow('simulated rollback');
      expect(await repo.findByTeam({ teamId: rollbackTeamId })).toBeNull();

      // 即使遇空数组或非法 ID 早退，line-1 readOpts/txOpts 也必须同步校验并拒绝跨方言/跨数据源会话
      const wrongDatasourceManaged = createManagedDbSession({
        dialect: 'mongo',
        datasource: 'log',
        nativeTx: undefined
      });
      const wrongDialectManaged = createManagedDbSession({
        dialect: 'oceanbase',
        datasource: 'main',
        nativeTx: createMockOceanBaseKysely(() => ({ rows: [] })).db
      });
      const invalidNativeTxManaged = createManagedDbSession({
        dialect: 'mongo',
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
  }
);

describe('ChatSettingRepository Mongo-specific behavior, legacy upgrade, hybrid mode, and IXSCAN verification', () => {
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

  it('supports bridged Mongo ClientSessions and hybrid OceanBase+Mongo tx isolation', async () => {
    await runPhase1AHybridVerification({
      collections: [chatSettingMongoCollection],
      verify: async ({ harness, assertRejectsOceanBaseTx }) => {
        const repo = injectRepo(ChatSettingRepoToken);
        const teamId = createEntityId();
        const appId = createEntityId();

        const created = await runInTransaction(
          async (tx) =>
            repo.create({
              data: { teamId, appId, slogan: 'Hybrid Portal' },
              tx
            }),
          { repos: [ChatSettingRepoToken] }
        );
        expect(created.slogan).toBe('Hybrid Portal');

        await assertRejectsOceanBaseTx((obTx) => repo.findByTeam({ teamId: 'bad', tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) =>
          repo.removeQuickAppsFromTeam({ teamId, appIds: [], tx: obTx })
        );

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
      }
    });
  });

  it('fails closed across all operations in Phase 1A pure OceanBase mode', async () => {
    const repo = injectRepo(ChatSettingRepoToken);
    const id = createEntityId();

    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () => repo.findByTeam({ teamId: id }),
        () => repo.findSelectedToolsByTeamAndApp({ teamId: id, appId: id }),
        () => repo.existsByTeamAndApp({ teamId: id, appId: id }),
        () => repo.create({ data: { teamId: id, appId: id } }),
        () => repo.updateByTeam({ teamId: id, data: { homeTabTitle: 'OB' } }),
        () => repo.removeQuickAppsFromTeam({ teamId: id, appIds: [id] }),
        () => repo.deleteByTeam({ teamId: id })
      ]
    });
  });

  it('rejects createContractBackends with OceanBase tables when FASTGPT_TEST_REQUIRED_OCEANBASE=1 lacks URI', () => {
    expect(() =>
      createContractBackends({
        mongoCollections: [chatSettingMongoCollection],
        oceanBaseTables: ['chat_settings'],
        oceanBaseDdls: ['CREATE TABLE chat_settings (id VARCHAR(24))'],
        env: { FASTGPT_TEST_REQUIRED_OCEANBASE: '1' }
      })
    ).toThrow(DbConfigurationError);
  });
});
