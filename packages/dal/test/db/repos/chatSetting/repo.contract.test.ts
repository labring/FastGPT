import { Schema, Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sql, type Kysely } from 'kysely';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError, DbRecordCorruptedError } from '@fastgpt/dal/db/errors';
import { DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE } from '@fastgpt/dal/db/oceanbase/base';
import { DEFAULT_MONGO_INSERT_CHUNK_SIZE } from '../../../../db/mongo/query';
import {
  CHAT_SETTING_OCEANBASE_DDL,
  CHAT_SETTING_QUICK_APP_OCEANBASE_DDL,
  ChatSettingQuickAppTableName,
  ChatSettingTableName,
  type ChatSettingDatabase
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
  createOceanBaseExplainCapture,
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

    // 历史缺失/空 quickAppIds 形态下计数安全且返回零影响
    expect(
      await repo.countQuickAppsByTeamAndApps({
        teamId: legacyTeamId,
        appIds: [legacyAppId]
      })
    ).toEqual({ settingCount: 0, quickAppCount: 0 });
    expect(
      await repo.countQuickAppsByTeamAndApps({
        teamId: nullArrayTeamId,
        appIds: [createEntityId()]
      })
    ).toEqual({ settingCount: 0, quickAppCount: 0 });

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
        repo.countQuickAppsByTeamAndApps({
          teamId: 'bad',
          appIds: [],
          tx: wrongDatasourceManaged.session
        })
      ).rejects.toThrow(DbConfigurationError);
      await expect(
        repo.countQuickAppsByTeamAndApps({
          teamId: 'bad',
          appIds: [],
          tx: wrongDialectManaged.session
        })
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

  it('counts affected settings and quick app references by team and appIds symmetrically', async () => {
    const teamId = createEntityId();
    const otherTeamId = createEntityId();
    const quickApp1 = createEntityId();
    const quickApp2 = createEntityId();
    const quickApp3 = createEntityId();
    const otherApp = createEntityId();

    expect(await repo.countQuickAppsByTeamAndApps({ teamId: 'bad-id', appIds: [] })).toEqual({
      settingCount: 0,
      quickAppCount: 0
    });

    await repo.create({
      data: {
        teamId,
        appId: createEntityId(),
        quickAppIds: [quickApp1, quickApp2, quickApp1]
      }
    });
    await repo.create({
      data: {
        teamId: otherTeamId,
        appId: createEntityId(),
        quickAppIds: [quickApp1]
      }
    });

    expect(
      await repo.countQuickAppsByTeamAndApps({
        teamId: teamId.toUpperCase(),
        appIds: [quickApp1.toUpperCase(), quickApp1, quickApp2, 'bad-id']
      })
    ).toEqual({
      settingCount: 1,
      quickAppCount: 3
    });
    expect(
      await repo.countQuickAppsByTeamAndApps({
        teamId: teamId,
        appIds: [quickApp3, otherApp]
      })
    ).toEqual({
      settingCount: 0,
      quickAppCount: 0
    });
    expect(
      await repo.countQuickAppsByTeamAndApps({
        teamId: otherTeamId,
        appIds: [quickApp1]
      })
    ).toEqual({
      settingCount: 1,
      quickAppCount: 1
    });
  });

  it('keeps parent/quick-app impact counts snapshot-consistent under concurrent commits', async () => {
    const teamId = createEntityId();
    const settingAppId = createEntityId();
    const quickApp1 = createEntityId();
    const quickApp2 = createEntityId();
    const allowed = new Set(['0:0', '1:2']);

    const writer = (async () => {
      for (let i = 0; i < 6; i += 1) {
        await runInTransaction(
          async (tx) => {
            await repo.create({
              data: {
                teamId,
                appId: settingAppId,
                quickAppIds: [quickApp1, quickApp2]
              },
              tx
            });
          },
          { repos: [ChatSettingRepoToken] }
        );
        await runInTransaction(
          async (tx) => {
            await repo.deleteByTeam({ teamId, tx });
          },
          { repos: [ChatSettingRepoToken] }
        );
      }
    })();
    const reader = (async () => {
      for (let i = 0; i < 40; i += 1) {
        const impact = await repo.countQuickAppsByTeamAndApps({
          teamId,
          appIds: [quickApp1, quickApp2]
        });
        expect(allowed.has(`${impact.settingCount}:${impact.quickAppCount}`)).toBe(true);
      }
    })();

    await Promise.all([writer, reader]);
  });

  it('supports long homeTabTitle (>=256 chars), 501-app chunked counting parity, concurrent findByTeam snapshot consistency, and OceanBase EXPLAIN', async () => {
    const teamId = createEntityId();
    const appId = createEntityId();
    const appHit1 = createEntityId();
    const appHit2 = createEntityId();
    const appRemain = createEntityId();
    const longTitle256 = '门'.repeat(256);
    const longTitle512 = '首页标题-'.repeat(100);

    const created = await repo.create({
      data: {
        teamId,
        appId,
        homeTabTitle: longTitle256,
        quickAppIds: [appHit1, appRemain, appHit2]
      }
    });
    expect(created.homeTabTitle).toBe(longTitle256);
    expect((await repo.findByTeam({ teamId }))?.homeTabTitle).toBe(longTitle256);

    expect(
      await repo.updateByTeam({
        teamId,
        data: { homeTabTitle: longTitle512 }
      })
    ).toEqual({ matchedCount: 1, modifiedCount: 1 });
    expect((await repo.findByTeam({ teamId }))?.homeTabTitle).toBe(longTitle512);

    // 501 个 appIds 首(0)尾(500)各命中同一 chat_settings：Mongo 与 OceanBase 按片累加均返回 2
    const crossChunkIds = [
      appHit1,
      ...Array.from({ length: DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE - 1 }, () => createEntityId()),
      appHit2
    ];
    // 501 个 appIds：首片命中 appHit1、尾片命中 appHit2
    // settingCount 按 chunk 累加为 2（与 removeQuickAppsFromTeam 分片修改计数口径一致，非唯一父设置数），quickAppCount 为真实引用子行数 2
    expect(
      await repo.countQuickAppsByTeamAndApps({
        teamId,
        appIds: crossChunkIds
      })
    ).toEqual({
      settingCount: 2,
      quickAppCount: 2
    });
    expect(
      await repo.removeQuickAppsFromTeam({
        teamId,
        appIds: crossChunkIds
      })
    ).toBe(2);
    expect(
      await repo.countQuickAppsByTeamAndApps({
        teamId,
        appIds: crossChunkIds
      })
    ).toEqual({
      settingCount: 0,
      quickAppCount: 0
    });
    expect((await repo.findByTeam({ teamId }))?.quickAppIds).toEqual([appRemain]);

    // 模拟 Pro selectedToolsPatch 并发读-改-写：两个事务同时读取并各自追加工具，最终必须同时保留 A 与 B
    const concurrentTeamId = createEntityId();
    const concurrentAppId = createEntityId();
    await repo.create({
      data: { teamId: concurrentTeamId, appId: concurrentAppId, selectedTools: [] }
    });
    const appendToolInTx = async (
      pluginId: string,
      hooks?: { afterRead?: () => Promise<void>; beforeRead?: () => void }
    ) =>
      runInTransaction(
        async (tx) => {
          hooks?.beforeRead?.();
          const current = await repo.findByTeam({
            teamId: concurrentTeamId,
            tx,
            forUpdate: true
          });
          expect(current).not.toBeNull();
          await hooks?.afterRead?.();
          const nextTools = [
            ...(current?.selectedTools ?? []),
            { pluginId, source: 'system', inputs: {} }
          ];
          const res = await repo.updateByTeam({
            teamId: concurrentTeamId,
            data: { selectedTools: nextTools },
            tx
          });
          expect(res.matchedCount).toBe(1);
        },
        { repos: [ChatSettingRepoToken] }
      );

    if (ctx.dialect === 'oceanbase') {
      // 确定性屏障验证：Tx1 读后持锁不放，Tx2 调 findByTeam 必须阻塞等待至 Tx1 提交后才读到工具 A
      let markTx1Read!: () => void;
      const tx1ReadDone = new Promise<void>((resolve) => {
        markTx1Read = resolve;
      });
      let markTx2Entered!: () => void;
      const tx2Entered = new Promise<void>((resolve) => {
        markTx2Entered = resolve;
      });
      let tx2Finished = false;
      const tx1 = appendToolInTx('systemTool-concurrent-a', {
        afterRead: async () => {
          markTx1Read();
          await tx2Entered;
          await new Promise((resolve) => setTimeout(resolve, 150));
          expect(tx2Finished).toBe(false);
        }
      });
      await tx1ReadDone;
      const tx2 = appendToolInTx('systemTool-concurrent-b', {
        beforeRead: () => markTx2Entered()
      }).then(() => {
        tx2Finished = true;
      });
      await Promise.all([tx1, tx2]);
    } else {
      await Promise.all([
        appendToolInTx('systemTool-concurrent-a'),
        appendToolInTx('systemTool-concurrent-b')
      ]);
    }
    const mergedAfterConcurrent = await repo.findByTeam({ teamId: concurrentTeamId });
    expect((mergedAfterConcurrent?.selectedTools ?? []).map((t) => t.pluginId).sort()).toEqual([
      'systemTool-concurrent-a',
      'systemTool-concurrent-b'
    ]);

    if (ctx.dialect === 'oceanbase') {
      // 通过真实事务验证：默认 findByTeam({ teamId, tx }) 不加 FOR UPDATE，显式 forUpdate: true 才加排他锁。
      const obDb = getDbRuntime('oceanbase').getOceanBaseExecutorResolver()({
        datasource: 'main'
      }) as Kysely<ChatSettingDatabase>;
      const { createOceanBaseExplainCapture } = await import('@fastgpt/dal/testing');
      const { captureRolledBackTx } = createOceanBaseExplainCapture({
        executor: obDb,
        repoToken: ChatSettingRepoToken
      });

      const defaultQueries = await captureRolledBackTx(async (tx) => {
        await repo.findByTeam({ teamId: concurrentTeamId, tx });
      });
      expect(defaultQueries.length).toBeGreaterThan(0);
      expect(defaultQueries.every((q) => !/\bfor\s+update\b/i.test(q.sql))).toBe(true);

      const lockedQueries = await captureRolledBackTx(async (tx) => {
        await repo.findByTeam({ teamId: concurrentTeamId, tx, forUpdate: true });
      });
      expect(lockedQueries.length).toBeGreaterThan(0);
      expect(lockedQueries.some((q) => /\bfor\s+update\b/i.test(q.sql))).toBe(true);
    }

    // 并发 findByTeam 与 updateByTeam（同时修改 slogan 与 quickAppIds）保持单条快照一致
    const writer = (async () => {
      for (let i = 0; i < 10; i += 1) {
        const state = i % 2 === 0 ? 'A' : 'B';
        const appRef = state === 'A' ? appHit1 : appHit2;
        await repo.updateByTeam({
          teamId,
          data: {
            slogan: `Slogan-${state}`,
            quickAppIds: [appRef]
          }
        });
      }
    })();
    const reader = (async () => {
      for (let i = 0; i < 20; i += 1) {
        const doc = await repo.findByTeam({ teamId });
        if (doc !== null && doc.slogan?.startsWith('Slogan-')) {
          const expectedApp = doc.slogan === 'Slogan-A' ? appHit1 : appHit2;
          expect(doc.quickAppIds).toEqual([expectedApp]);
        }
      }
    })();
    await Promise.all([writer, reader]);

    if (ctx.dialect === 'oceanbase') {
      const obDb = getDbRuntime('oceanbase').getOceanBaseExecutorResolver()({
        datasource: 'main'
      }) as Kysely<ChatSettingDatabase>;
      const noiseParents = Array.from({ length: 120 }, () => ({
        _id: createEntityId(),
        team_id: createEntityId(),
        app_id: createEntityId()
      }));
      await obDb.insertInto(ChatSettingTableName).values(noiseParents).execute();
      await obDb
        .insertInto(ChatSettingQuickAppTableName)
        .values(
          noiseParents.map((parent, i) => ({
            _id: createEntityId(),
            setting_id: parent._id,
            app_id: createEntityId(),
            seq: i
          }))
        )
        .execute();
      await sql.raw(`ANALYZE TABLE \`${ChatSettingTableName}\``).execute(obDb);
      await sql.raw(`ANALYZE TABLE \`${ChatSettingQuickAppTableName}\``).execute(obDb);

      const byTeamExplain = await sql
        .raw<Record<string, unknown>>(
          `EXPLAIN SELECT p._id, p.team_id, q.app_id AS quick_app_id
           FROM (SELECT _id, team_id FROM chat_settings WHERE team_id = '${teamId}' LIMIT 1) p
           LEFT JOIN chat_setting_quick_apps q ON q.setting_id = p._id
           ORDER BY q.seq ASC, q._id ASC`
        )
        .execute(obDb);
      const planText = JSON.stringify(byTeamExplain.rows);
      expect(planText).toContain('fg_cs_team_app');

      const quickAppsExplain = await sql
        .raw<Record<string, unknown>>(
          `EXPLAIN SELECT _id, setting_id, app_id, seq
           FROM chat_setting_quick_apps
           WHERE setting_id = '${created._id}'
           ORDER BY seq ASC, _id ASC`
        )
        .execute(obDb);
      const quickAppsPlanText = JSON.stringify(quickAppsExplain.rows);
      expect(quickAppsPlanText).toContain('fg_csqa_setting_seq');
      expect(quickAppsPlanText).not.toContain('TABLE FULL SCAN');

      const explainCapture = createOceanBaseExplainCapture<ChatSettingDatabase>({
        executor: obDb,
        repoToken: ChatSettingRepoToken
      });
      const countCaptured = await explainCapture.captureNonTx(() =>
        repo.countQuickAppsByTeamAndApps({ teamId, appIds: [appHit1, appHit2] })
      );
      const countPlans = await explainCapture.explainQueries(countCaptured);
      expect(countPlans).toHaveLength(1);
      const countPlanText = countPlans[0]!.plan;
      expect(countPlanText).toMatch(/fg_cs_team_app|fg_csqa_app_setting/);
      expect(countPlanText).not.toContain('TABLE FULL SCAN');
    }
  }, 60_000);
});

describe('ChatSettingRepository OceanBase DDL & L0 SQL behavior', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('declares native OceanBase utf8mb4_bin DDLs and executes subtable/JSON queries in L0 mock', async () => {
    expect(CHAT_SETTING_OCEANBASE_DDL).toContain('CREATE TABLE IF NOT EXISTS `chat_settings`');
    expect(CHAT_SETTING_OCEANBASE_DDL).toContain('`home_tab_title` TEXT NULL');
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
      if (q.sql.includes('left join `chat_setting_quick_apps`')) {
        return {
          rows: [
            {
              _id: settingId,
              team_id: teamId,
              app_id: appId,
              enable_home: 1,
              slogan: null,
              dialog_tips: null,
              selected_tools: JSON.stringify([{ pluginId: 'tool-a', inputs: { k: 'v' } }]),
              home_tab_title: null,
              wide_logo_url: null,
              square_logo_url: null,
              favourite_tags: JSON.stringify([{ id: 't1', name: 'T1' }]),
              quick_app_row_id: createEntityId(),
              quick_app_id: quickAppId
            }
          ]
        };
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

    const beforeReadCount = queries.length;
    const loaded = await repo.findByTeam({ teamId });
    expect(loaded?.quickAppIds).toEqual([quickAppId]);
    expect(queries.length - beforeReadCount).toBe(1);
    expect(queries.every((q) => !q.sql.toLowerCase().includes('select *'))).toBe(true);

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
