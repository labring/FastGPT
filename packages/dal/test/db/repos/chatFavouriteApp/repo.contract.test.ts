import { Schema, Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { DEFAULT_MONGO_INSERT_CHUNK_SIZE } from '../../../../db/mongo/query';
import {
  CHAT_FAVOURITE_APP_OCEANBASE_DDL,
  CHAT_FAVOURITE_APP_TAG_OCEANBASE_DDL,
  ChatFavouriteAppTableName,
  ChatFavouriteAppTagTableName
} from '../../../../db/repos/chatFavouriteApp/oceanbase/table';
import {
  ChatFavouriteAppCollectionName,
  chatFavouriteAppMongoCollection,
  type ChatFavouriteAppMongoDoc
} from '../../../../db/repos/chatFavouriteApp/mongo/schema';
import { ChatFavouriteAppRepoToken } from '@fastgpt/dal/db/repos/chatFavouriteApp/repo';
import { CHAT_FAVOURITE_APP_DEFAULT_ORDER } from '@fastgpt/dal/db/repos/chatFavouriteApp/repo.type';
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

const legacyChatFavouriteAppIndexes = [{ key: { teamId: 1, appId: 1 } }] as const;

describe.each(
  createContractBackends({
    mongoCollections: [chatFavouriteAppMongoCollection],
    oceanBaseTables: [ChatFavouriteAppTableName, ChatFavouriteAppTagTableName],
    oceanBaseDdls: [CHAT_FAVOURITE_APP_OCEANBASE_DDL, CHAT_FAVOURITE_APP_TAG_OCEANBASE_DDL]
  })
)('ChatFavouriteAppRepository contract (%s backend)', (backend) => {
  const repo = injectRepo(ChatFavouriteAppRepoToken);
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

  it('upserts, lists ordered by (order, _id), filters by tag, reorders/tags/removes in chunks, and deletes cleanly', async () => {
    const teamId = createEntityId();
    const otherTeamId = createEntityId();
    const app1 = createEntityId();
    const app2 = createEntityId();
    const app3 = createEntityId();

    expect(
      await repo.upsertManyByTeamAndApp({
        teamId: teamId.toUpperCase(),
        items: [
          { appId: app1.toUpperCase(), order: 20 },
          { appId: app2, order: 10 }
        ]
      })
    ).toBe(2);
    expect(
      await repo.upsertManyByTeamAndApp({
        teamId: otherTeamId,
        items: [{ appId: app1, order: 1 }]
      })
    ).toBe(1);

    const seeded = await repo.listByTeam({ teamId: teamId.toUpperCase(), useReadReplica: true });
    const created1 = seeded.find((item) => item.appId === app1)!;
    const created2 = seeded.find((item) => item.appId === app2)!;
    expect(
      await repo.updateTagsByIdsInTeam({
        teamId,
        items: [
          { id: created1._id, tags: ['tag-a'] },
          { id: created2._id, tags: ['tag-b'] }
        ]
      })
    ).toBe(2);

    const listAll = await repo.listByTeam({ teamId: teamId.toUpperCase(), useReadReplica: true });
    expect(listAll.map((item) => item._id)).toEqual([created2._id, created1._id]);
    expect(listAll[0]?.favouriteTags).toEqual(['tag-b']);

    const listTagA = await repo.listByTeam({ teamId, tag: 'tag-a' });
    expect(listTagA).toEqual([{ ...created1, favouriteTags: ['tag-a'] }]);
    expect(await repo.listByTeam({ teamId: 'bad' })).toEqual([]);

    // listAppIdsByTeam 仅读取团队内 appId 列表
    expect((await repo.listAppIdsByTeam({ teamId })).sort()).toEqual(
      [created1.appId, created2.appId].sort()
    );
    expect(await repo.listAppIdsByTeam({ teamId: 'bad' })).toEqual([]);

    // upsertManyByTeamAndApp 支持新插与更新已有（同批重复 appId 后者覆盖），并初始化 favouriteTags: []
    expect(
      await repo.upsertManyByTeamAndApp({
        teamId,
        items: [
          { appId: app3.toUpperCase(), order: 1 },
          { appId: app3, order: 5 },
          { appId: app1, order: 15 }
        ]
      })
    ).toBe(2);
    const afterUpsert = await repo.listByTeam({ teamId });
    expect(afterUpsert.map((item) => ({ appId: item.appId, order: item.order }))).toEqual([
      { appId: app3, order: 5 },
      { appId: app2, order: 10 },
      { appId: app1, order: 15 }
    ]);
    expect(afterUpsert.find((item) => item.appId === app3)?.favouriteTags).toEqual([]);
    expect(await repo.upsertManyByTeamAndApp({ teamId, items: [] })).toBe(0);
    expect(
      await repo.upsertManyByTeamAndApp({ teamId: 'bad', items: [{ appId: app1, order: 1 }] })
    ).toBe(0);

    // reorderByIdsInTeam 严格校验团队边界
    expect(
      await repo.reorderByIdsInTeam({
        teamId,
        items: [
          { id: created1._id.toUpperCase(), order: 2 },
          { id: created2._id, order: 100 }
        ]
      })
    ).toBe(2);
    expect(
      (await repo.listByTeam({ teamId })).map((item) => ({
        appId: item.appId,
        order: item.order
      }))
    ).toEqual([
      { appId: app1, order: 2 },
      { appId: app3, order: 5 },
      { appId: app2, order: 100 }
    ]);

    // updateTagsByIdsInTeam + removeTagsFromTeam（验证跨分片>500 与去重）
    expect(
      await repo.updateTagsByIdsInTeam({
        teamId,
        items: [
          { id: created1._id, tags: ['tag-x', 'tag-y'] },
          { id: created2._id, tags: ['tag-y'] }
        ]
      })
    ).toBe(2);
    const extraTagIds = Array.from(
      { length: DEFAULT_MONGO_INSERT_CHUNK_SIZE + 5 },
      (_, idx) => `extra-tag-${idx}`
    );
    expect(
      await repo.removeTagsFromTeam({
        teamId,
        tagIds: ['tag-y', ...extraTagIds, '']
      })
    ).toBe(2);
    expect((await repo.listByTeam({ teamId, tag: 'tag-x' })).map((item) => item._id)).toEqual([
      created1._id
    ]);
    expect(
      (await repo.listByTeam({ teamId })).find((item) => item._id === created2._id)?.favouriteTags
    ).toEqual([]);

    // deleteByIdInTeam / deleteByTeamAndApps / deleteByTeam 严格隔离团队
    expect(await repo.deleteByIdInTeam({ id: created1._id, teamId: otherTeamId })).toBe(0);
    expect(await repo.deleteByIdInTeam({ id: created1._id, teamId })).toBe(1);
    expect(await repo.deleteByTeamAndApps({ teamId, appIds: [app2.toUpperCase(), 'bad'] })).toBe(1);
    expect(await repo.listAppIdsByTeam({ teamId })).toEqual([app3]);
    expect(await repo.deleteByTeam({ teamId })).toBe(1);
    expect(await repo.listByTeam({ teamId })).toEqual([]);
    expect(await repo.listByTeam({ teamId: otherTeamId })).toHaveLength(1);
  });

  it('reads legacy upsert docs missing tags/order, orders null/missing order via ReadSchema, guards null favouriteTags on $pull, and skips corrupted rows', async () => {
    const teamId = createEntityId();
    const legacyAppId = createEntityId();
    const validAppId = createEntityId();
    const highOrderAppId = createEntityId();
    const orderedAppId = createEntityId();
    const legacyRowId = createEntityId();
    const validRowId = createEntityId();
    // 确保 validRowId 字典序大于 legacyRowId 以便校验同 order 下的 _id 升序稳定排序
    const [firstNullId, secondNullId] =
      legacyRowId < validRowId ? [legacyRowId, validRowId] : [validRowId, legacyRowId];

    // 历史 upsert 未写入 favouriteTags 与 order；另一条 favouriteTags/order 为显式 null；同时混入低权重与高权重已排序记录
    if (ctx.dialect === 'mongo') {
      await ctx.insertRawRow({
        table: ChatFavouriteAppCollectionName,
        row: {
          _id: new Types.ObjectId(firstNullId),
          teamId: new Types.ObjectId(teamId),
          appId: new Types.ObjectId(legacyAppId)
        }
      });
      await ctx.insertRawRow({
        table: ChatFavouriteAppCollectionName,
        row: {
          _id: new Types.ObjectId(secondNullId),
          teamId: new Types.ObjectId(teamId),
          appId: new Types.ObjectId(validAppId),
          favouriteTags: null,
          order: null
        }
      });
    } else {
      await ctx.insertRawRow({
        table: ChatFavouriteAppTableName,
        row: {
          _id: firstNullId,
          team_id: teamId,
          app_id: legacyAppId
        }
      });
      await ctx.insertRawRow({
        table: ChatFavouriteAppTableName,
        row: {
          _id: secondNullId,
          team_id: teamId,
          app_id: validAppId,
          order: null
        }
      });
    }

    await repo.upsertManyByTeamAndApp({
      teamId,
      items: [
        { appId: highOrderAppId, order: CHAT_FAVOURITE_APP_DEFAULT_ORDER + 1 },
        { appId: orderedAppId, order: 1 }
      ]
    });
    // 损坏行应在 Warn & Skip 的 listByTeam 中被隔离，不影响正常数据返回
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: ChatFavouriteAppCollectionName,
            row: {
              _id: new Types.ObjectId(),
              teamId: new Types.ObjectId(teamId),
              appId: 'corrupted-app-id',
              order: 1
            }
          }
        : {
            table: ChatFavouriteAppTableName,
            row: {
              _id: createEntityId(),
              team_id: teamId,
              app_id: 'corrupted-app-id',
              order: 1
            }
          }
    );

    const rows = await repo.listByTeam({ teamId });
    expect(rows.map((row) => ({ appId: row.appId, order: row.order }))).toEqual([
      { appId: orderedAppId, order: 1 },
      { appId: legacyAppId, order: CHAT_FAVOURITE_APP_DEFAULT_ORDER },
      { appId: validAppId, order: CHAT_FAVOURITE_APP_DEFAULT_ORDER },
      { appId: highOrderAppId, order: CHAT_FAVOURITE_APP_DEFAULT_ORDER + 1 }
    ]);
    expect(rows[1]?._id < rows[2]?._id).toBe(true);
    expect(rows.every((row) => Array.isArray(row.favouriteTags))).toBe(true);
    expect(rows.slice(0, 3).every((row) => row.favouriteTags.length === 0)).toBe(true);

    // favouriteTags: null / 空子表存在时执行 removeTagsFromTeam 不得报错
    expect(
      await repo.removeTagsFromTeam({
        teamId,
        tagIds: ['tag-to-pull']
      })
    ).toBe(0);
  });

  it('commits and rolls back atomically in runInTransaction and rejects wrong-dialect/datasource sessions', async () => {
    const teamId = createEntityId();
    const app1 = createEntityId();
    const app2 = createEntityId();

    const committedCount = await runInTransaction(
      async (tx) => {
        const count = await repo.upsertManyByTeamAndApp({
          teamId,
          items: [{ appId: app1, order: 1 }],
          tx
        });
        const rows = await repo.listByTeam({ teamId, tx });
        const favId = rows[0]?._id ?? '';
        await repo.updateTagsByIdsInTeam({
          teamId,
          items: [{ id: favId, tags: ['tx-tag'] }],
          tx
        });
        return count;
      },
      { repos: [ChatFavouriteAppRepoToken] }
    );
    expect(committedCount).toBe(1);
    expect(await repo.listAppIdsByTeam({ teamId })).toEqual([app1]);
    expect((await repo.listByTeam({ teamId }))[0]?.favouriteTags).toEqual(['tx-tag']);

    await expect(
      runInTransaction(
        async (tx) => {
          await repo.upsertManyByTeamAndApp({
            teamId,
            items: [{ appId: app2, order: 2 }],
            tx
          });
          throw new Error('simulated rollback');
        },
        { repos: [ChatFavouriteAppRepoToken] }
      )
    ).rejects.toThrow('simulated rollback');
    expect(await repo.listAppIdsByTeam({ teamId })).toEqual([app1]);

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
        repo.listByTeam({ teamId: 'bad', tx: wrongDatasourceManaged.session })
      ).rejects.toThrow(DbConfigurationError);
      await expect(
        repo.upsertManyByTeamAndApp({
          teamId,
          items: [],
          tx: wrongDialectManaged.session
        })
      ).rejects.toThrow(DbConfigurationError);
      await expect(
        repo.removeTagsFromTeam({
          teamId: createEntityId(),
          tagIds: ['tag-1'],
          tx: invalidNativeTxManaged.session
        })
      ).rejects.toThrow();
    } finally {
      await wrongDatasourceManaged.dispose('aborted');
      await wrongDialectManaged.dispose('aborted');
      await invalidNativeTxManaged.dispose('aborted');
    }

    // 已释放（未注册）的 DbSession 在短路路径也必须 fail-closed 抛 DbConfigurationError
    await expect(
      repo.removeTagsFromTeam({
        teamId,
        tagIds: [],
        tx: wrongDatasourceManaged.session
      })
    ).rejects.toThrow(DbConfigurationError);
  });
});

describe('ChatFavouriteAppRepository OceanBase DDL & L0 SQL behavior', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('declares native OceanBase utf8mb4_bin DDLs and executes atomic upsert & tag cascades in L0 mock', async () => {
    expect(CHAT_FAVOURITE_APP_OCEANBASE_DDL).toContain(
      'CREATE TABLE IF NOT EXISTS `chat_favourite_apps`'
    );
    expect(CHAT_FAVOURITE_APP_OCEANBASE_DDL).toContain(
      'UNIQUE KEY `fg_cfa_team_app` (`team_id`, `app_id`)'
    );
    expect(CHAT_FAVOURITE_APP_OCEANBASE_DDL).toContain(
      'DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;'
    );
    expect(CHAT_FAVOURITE_APP_TAG_OCEANBASE_DDL).toContain(
      'CREATE TABLE IF NOT EXISTS `chat_favourite_app_tags`'
    );
    expect(CHAT_FAVOURITE_APP_TAG_OCEANBASE_DDL).toContain(
      'KEY `fg_cfat_tag_fav` (`tag_id`, `favourite_app_id`)'
    );
    expect(CHAT_FAVOURITE_APP_TAG_OCEANBASE_DDL).toContain(
      'DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;'
    );

    const teamId = createEntityId();
    const appId = createEntityId();
    const favId = createEntityId();

    const { db, queries } = createMockOceanBaseKysely((q) => {
      if (q.sql.includes('from `chat_favourite_apps`') && q.sql.includes('for update')) {
        if (q.sql.includes('limit ?')) {
          return { rows: [{ _id: favId }] };
        }
        return { rows: [] };
      }
      if (q.sql.startsWith('insert into `chat_favourite_apps`')) {
        return { rows: [], numAffectedRows: 1n };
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

    const repo = injectRepo(ChatFavouriteAppRepoToken);
    expect(
      await repo.upsertManyByTeamAndApp({
        teamId: teamId.toUpperCase(),
        items: [{ appId: appId.toUpperCase(), order: 1 }]
      })
    ).toBe(1);
    expect(queries.some((q) => q.sql.includes('on duplicate key update'))).toBe(true);

    expect(await repo.deleteByTeam({ teamId })).toBe(1);
    expect(queries.some((q) => q.sql.includes('delete from `chat_favourite_app_tags`'))).toBe(true);
  });
});

describe('ChatFavouriteAppRepository Mongo-specific behavior, legacy upgrade, and IXSCAN verification', () => {
  afterEach(async () => {
    await closeDbRuntime();
    vi.restoreAllMocks();
  });

  it('upgrades a legacy 2-arg mongoose "chat_favourite_apps" collection in place without index drift', async () => {
    const harness: MongoTestHarness = await createMongoTestHarness({ collections: [] });
    try {
      const legacySchema = new Schema(
        {
          teamId: { type: Schema.Types.ObjectId, required: true },
          appId: { type: Schema.Types.ObjectId, required: true }
        },
        { versionKey: false }
      );
      const legacyModel = harness.client.connection.model(
        ChatFavouriteAppCollectionName,
        legacySchema
      );
      expect(legacyModel.collection.name).toBe(ChatFavouriteAppCollectionName);

      const { liveIndexes } = await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: chatFavouriteAppMongoCollection,
        legacyIndexes: legacyChatFavouriteAppIndexes,
        expectedCreatedIndexNames: []
      });

      expect(liveIndexes.map((idx) => idx.name).sort()).toEqual(['_id_', 'teamId_1_appId_1']);
    } finally {
      await harness.close();
    }
  });

  it('uses IXSCAN on teamId_1_appId_1 without COLLSCAN across core queries', async () => {
    const harness = await createMongoTestHarness({
      collections: [chatFavouriteAppMongoCollection]
    });
    try {
      const repo = injectRepo(ChatFavouriteAppRepoToken);
      const model = getDbRuntime('mongo').bindMongoModel<
        ChatFavouriteAppMongoDoc,
        Model<ChatFavouriteAppMongoDoc>
      >(chatFavouriteAppMongoCollection);
      const teamId = createEntityId();
      const appId = createEntityId();

      await repo.upsertManyByTeamAndApp({
        teamId,
        items: [{ appId, order: 1 }]
      });

      const listExplain = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listByTeam({ teamId })
      });
      expect(listExplain.explain.hasStage('IXSCAN')).toBe(true);
      expect(listExplain.explain.hasCollscan).toBe(false);
      expect(listExplain.explain.usesIndex('teamId_1_appId_1')).toBe(true);

      const listAppIdsExplain = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listAppIdsByTeam({ teamId })
      });
      expect(listAppIdsExplain.explain.hasStage('IXSCAN')).toBe(true);
      expect(listAppIdsExplain.explain.hasCollscan).toBe(false);
      expect(listAppIdsExplain.explain.usesIndex('teamId_1_appId_1')).toBe(true);
    } finally {
      await harness.close();
    }
  });

  it('supports bridged Mongo ClientSessions', async () => {
    const harness = await createMongoTestHarness({
      collections: [chatFavouriteAppMongoCollection]
    });
    try {
      const repo = injectRepo(ChatFavouriteAppRepoToken);
      const teamId = createEntityId();
      const appId = createEntityId();

      const activeSession = await harness.client.startSession();
      const rollbackAppId = createEntityId();
      try {
        await expect(
          activeSession.withTransaction(async () => {
            const managed = createManagedDbSession({
              dialect: 'mongo',
              datasource: 'main',
              nativeTx: activeSession
            });
            try {
              await repo.upsertManyByTeamAndApp({
                teamId,
                items: [{ appId: rollbackAppId, order: 9 }],
                tx: managed.session
              });
              throw new Error('abort native clientSession');
            } finally {
              managed.dispose('aborted');
            }
          })
        ).rejects.toThrow('abort native clientSession');
        expect(await repo.listAppIdsByTeam({ teamId })).toEqual([]);
      } finally {
        await activeSession.endSession();
      }
      expect(appId).toBeTruthy();
    } finally {
      await harness.close();
    }
  });
});
