import { Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { parseRepoRow } from '@fastgpt/dal/db/parse';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  createOceanBaseExplainCapture,
  inspectMongoExplainResult,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { McpKeyRepoToken } from '@fastgpt/dal/db/repos/mcpKey/repo';
import {
  MAX_MCP_KEY_DELETE_IMPACT_APP_IDS,
  McpKeyReadSchema
} from '@fastgpt/dal/db/repos/mcpKey/repo.type';
import { DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE } from '@fastgpt/dal/db/oceanbase/base';
import {
  McpKeyCollectionName,
  mcpKeyMongoCollection,
  type McpKeyMongoDoc
} from '../../../../db/repos/mcpKey/mongo/schema';
import { sql, type Kysely } from 'kysely';
import {
  MCP_KEY_APP_OCEANBASE_DDL,
  MCP_KEY_OCEANBASE_DDL,
  McpKeyAppTableName,
  McpKeyTableName,
  type McpKeyDatabase
} from '../../../../db/repos/mcpKey/oceanbase/table';

describe('McpKeyRepository dialect, schema purity & OceanBase L0 SQL behavior', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('declares native OceanBase utf8mb4_bin DDLs, compiles subtable queries, and fails closed on wrong sessions', async () => {
    await closeDbRuntime();
    expect(MCP_KEY_OCEANBASE_DDL).toContain('CREATE TABLE IF NOT EXISTS `mcp_keys`');
    expect(MCP_KEY_OCEANBASE_DDL).toContain('UNIQUE KEY `fg_mcp_keys_key` (`key`)');
    expect(MCP_KEY_OCEANBASE_DDL).toContain('DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;');
    expect(MCP_KEY_APP_OCEANBASE_DDL).toContain('CREATE TABLE IF NOT EXISTS `mcp_key_apps`');
    expect(MCP_KEY_APP_OCEANBASE_DDL).toContain('KEY `fg_mka_app_key` (`app_id`, `mcp_key_id`)');
    expect(MCP_KEY_APP_OCEANBASE_DDL).toContain('DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;');

    const teamId = createEntityId();
    const tmbId = createEntityId();
    const appId = createEntityId();
    const keyId = createEntityId();

    const { db, queries } = createMockOceanBaseKysely((q) => {
      if (q.sql.includes('from `mcp_keys`') && q.sql.includes('for update')) {
        return { rows: [{ _id: keyId }] };
      }
      if (q.sql.includes('left join `mcp_key_apps`')) {
        return {
          rows: [
            {
              _id: keyId,
              name: 'OB Mock MCP',
              key: 'ob-mock-mcp-key',
              team_id: teamId,
              tmb_id: tmbId,
              auth_proxy: 0,
              app_row_id: createEntityId(),
              app_id: appId,
              app_name: null,
              tool_name: 'tool_1',
              description: 'desc'
            }
          ]
        };
      }
      if (q.sql.startsWith('delete from')) {
        return { rows: [], numAffectedRows: 1n };
      }
      return { rows: [] };
    });

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db,
      transactionRunner: async ({ execute }) => execute(db)
    });

    const repo = injectRepo(McpKeyRepoToken);
    const created = await repo.create({
      data: {
        name: 'OB Mock MCP',
        key: 'ob-mock-mcp-key',
        teamId: teamId.toUpperCase(),
        tmbId: tmbId.toUpperCase(),
        apps: [{ appId: appId.toUpperCase(), toolName: 'tool_1', description: 'desc' }]
      }
    });
    expect(created.teamId).toBe(teamId);
    expect(created.apps[0]?.appId).toBe(appId);
    expect(queries.some((q) => q.sql.includes('insert into `mcp_keys`'))).toBe(true);
    expect(queries.some((q) => q.sql.includes('insert into `mcp_key_apps`'))).toBe(true);

    const beforeReadCount = queries.length;
    const byId = await repo.findById({ id: keyId });
    expect(byId?.apps).toHaveLength(1);
    expect(queries.length - beforeReadCount).toBe(1);

    const byKey = await repo.findByKey({ key: 'ob-mock-mcp-key' });
    expect(byKey?.apps).toHaveLength(1);
    expect(queries.length - beforeReadCount).toBe(2);

    const scoped = await repo.listByScope({ teamId });
    expect(scoped).toHaveLength(1);
    expect(queries.length - beforeReadCount).toBe(3);

    expect(await repo.removeAppsFromTeam({ teamId, appIds: [appId] })).toBe(1);
    expect(queries.some((q) => q.sql.includes('delete from `mcp_key_apps`'))).toBe(true);
    expect(queries.every((q) => !q.sql.toLowerCase().includes('select *'))).toBe(true);

    // 非法 ID / 空数组短路路径在 line-1 仍必须拒绝跨方言或 log 数据源会话
    const mongoSession = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: undefined
    });
    const logObSession = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'log',
      nativeTx: db
    });
    try {
      await expect(repo.findById({ id: 'bad-id', tx: mongoSession.session })).rejects.toThrow(
        DbConfigurationError
      );
      await expect(repo.findByKey({ key: '', tx: logObSession.session })).rejects.toThrow(
        DbConfigurationError
      );
      await expect(
        repo.removeAppsFromTeam({ teamId, appIds: [], tx: mongoSession.session })
      ).rejects.toThrow(DbConfigurationError);
      await expect(
        repo.countByTeamAndApps({ teamId: 'bad', appIds: [], tx: mongoSession.session })
      ).rejects.toThrow(DbConfigurationError);
    } finally {
      mongoSession.dispose('aborted');
      logObSession.dispose('aborted');
    }
  });

  it('registers both mongo and oceanbase backends when FASTGPT_TEST_REQUIRED_OCEANBASE=1', () => {
    const backends = createContractBackends({
      mongoCollections: [mcpKeyMongoCollection],
      oceanBaseTables: [McpKeyTableName, McpKeyAppTableName],
      oceanBaseDdls: [MCP_KEY_OCEANBASE_DDL, MCP_KEY_APP_OCEANBASE_DDL],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(backends.map((entry) => entry.name)).toEqual(['mongo', 'oceanbase']);
  });
});

describe('McpKeyRepository dual-engine live contract (MongoDB + OceanBase/SeekDB)', () => {
  const backends = createContractBackends({
    mongoCollections: [mcpKeyMongoCollection],
    oceanBaseTables: [McpKeyTableName, McpKeyAppTableName],
    oceanBaseDdls: [MCP_KEY_OCEANBASE_DDL, MCP_KEY_APP_OCEANBASE_DDL]
  });

  const readObjectProperty = (value: unknown, key: string): unknown => {
    if (typeof value !== 'object' || value === null || !(key in value)) {
      return undefined;
    }
    return Reflect.get(value, key);
  };

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(McpKeyRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      }, 120_000);

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      }, 120_000);

      /** 统计一次 countByTeamAndApps 调用实际发出的查询数与数据库回传给应用层的行数。 */
      const measureCountByTeamAndApps = async (
        run: () => Promise<{ keyCount: number; appRefCount: number }>
      ): Promise<{
        impact: { keyCount: number; appRefCount: number };
        queryCount: number;
        returnedRows: number;
      }> => {
        if (ctx.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<McpKeyMongoDoc, Model<McpKeyMongoDoc>>(
            mcpKeyMongoCollection
          );
          const aggregateSpy = vi.spyOn(model, 'aggregate');
          try {
            const impact = await run();
            const queryCount = aggregateSpy.mock.calls.length;
            let returnedRows = 0;
            for (const result of aggregateSpy.mock.results) {
              const rows: unknown = await result.value;
              if (Array.isArray(rows)) {
                returnedRows += rows.length;
              }
            }
            return { impact, queryCount, returnedRows };
          } finally {
            aggregateSpy.mockRestore();
          }
        }

        const obDb = getDbRuntime('oceanbase').getOceanBaseExecutorResolver()({
          datasource: 'main'
        }) as Kysely<McpKeyDatabase>;
        const executor = obDb.getExecutor();
        const executeSpy = vi.spyOn(executor, 'executeQuery');
        try {
          const impact = await run();
          const results: unknown[] = await Promise.all(
            executeSpy.mock.results.map((result) => result.value)
          );
          let returnedRows = 0;
          for (const result of results) {
            const rows = readObjectProperty(result, 'rows');
            if (Array.isArray(rows)) {
              returnedRows += rows.length;
            }
          }
          return { impact, queryCount: executeSpy.mock.calls.length, returnedRows };
        } finally {
          executeSpy.mockRestore();
        }
      };

      it('supports full CRUD, key generation, scoping, app removal, team cleanup & invalid-input guards', async () => {
        const teamId1 = createEntityId();
        const teamId2 = createEntityId();
        const tmbId1 = createEntityId();
        const tmbId2 = createEntityId();
        const appId1 = createEntityId();
        const appId2 = createEntityId();
        const appId3 = createEntityId();

        // 1. 非法输入与空列表早退守卫
        expect(await repo.findById({ id: 'bad-id' })).toBeNull();
        expect(await repo.findByKey({ key: '' })).toBeNull();
        expect(await repo.listByScope({ teamId: 'bad-id' })).toEqual([]);
        expect(await repo.listByScope({ teamId: teamId1, tmbId: 'bad-id' })).toEqual([]);
        expect(
          await repo.findNamesByTeamAppAndIds({
            teamId: 'bad-id',
            appId: appId1,
            ids: [createEntityId()]
          })
        ).toEqual([]);
        expect(
          await repo.findNamesByTeamAppAndIds({
            teamId: teamId1,
            appId: 'bad-id',
            ids: [createEntityId()]
          })
        ).toEqual([]);
        expect(
          await repo.findNamesByTeamAppAndIds({ teamId: teamId1, appId: appId1, ids: [] })
        ).toEqual([]);
        expect(
          await repo.findNamesByTeamAppAndIds({ teamId: teamId1, appId: appId1, ids: ['bad-id'] })
        ).toEqual([]);
        expect(await repo.countByMember({ teamId: 'bad-id', tmbId: tmbId1 })).toBe(0);
        expect(await repo.countByMember({ teamId: teamId1, tmbId: 'bad-id' })).toBe(0);
        expect(await repo.updateById({ id: 'bad-id', data: { name: 'x' } })).toEqual({
          matchedCount: 0,
          modifiedCount: 0
        });
        expect(
          await repo.updateById({ id: createEntityId(), teamId: 'bad-id', data: { name: 'x' } })
        ).toEqual({
          matchedCount: 0,
          modifiedCount: 0
        });
        expect(await repo.updateById({ id: createEntityId(), data: {} })).toEqual({
          matchedCount: 0,
          modifiedCount: 0
        });
        expect(await repo.deleteById({ id: 'bad-id' })).toBe(0);
        expect(await repo.deleteById({ id: createEntityId(), teamId: 'bad-id' })).toBe(0);
        expect(await repo.deleteByMember({ teamId: 'bad-id', tmbId: tmbId1 })).toBe(0);
        expect(await repo.deleteByMember({ teamId: teamId1, tmbId: 'bad-id' })).toBe(0);
        expect(await repo.removeAppsFromTeam({ teamId: 'bad-id', appIds: [appId1] })).toBe(0);
        expect(await repo.removeAppsFromTeam({ teamId: teamId1, appIds: [] })).toBe(0);
        expect(await repo.removeAppsFromTeam({ teamId: teamId1, appIds: ['bad-id'] })).toBe(0);
        expect(await repo.deleteByTeam({ teamId: 'bad-id' })).toBe(0);

        // 写契约拒绝非法外键、空名称或超长字符串，并允许合法最大长度边界
        await expect(
          repo.create({ data: { name: 'Bad', teamId: 'bad-id', tmbId: tmbId1 } })
        ).rejects.toThrow();
        await expect(
          repo.create({ data: { name: '', teamId: teamId1, tmbId: tmbId1 } })
        ).rejects.toThrow();
        await expect(
          repo.create({ data: { name: 'n'.repeat(101), teamId: teamId1, tmbId: tmbId1 } })
        ).rejects.toThrow();
        await expect(
          repo.create({
            data: {
              name: 'Bad Tool Length',
              teamId: teamId1,
              tmbId: tmbId1,
              apps: [{ appId: appId1, toolName: 't'.repeat(101), description: 'ok' }]
            }
          })
        ).rejects.toThrow();
        await expect(
          repo.create({
            data: {
              name: 'Bad Desc Length',
              teamId: teamId1,
              tmbId: tmbId1,
              apps: [{ appId: appId1, toolName: 'ok', description: 'd'.repeat(2001) }]
            }
          })
        ).rejects.toThrow();
        await expect(
          repo.create({
            data: {
              name: 'Bad AppName Length',
              teamId: teamId1,
              tmbId: tmbId1,
              apps: [{ appId: appId1, appName: 'a'.repeat(201), toolName: 'ok', description: 'ok' }]
            }
          })
        ).rejects.toThrow();
        await expect(
          repo.create({
            data: {
              name: 'Empty Desc',
              teamId: teamId1,
              tmbId: tmbId1,
              apps: [{ appId: appId1, toolName: 'ok', description: '' }]
            }
          })
        ).rejects.toThrow();
        await expect(
          repo.updateById({ id: createEntityId(), data: { name: '' } })
        ).rejects.toThrow();
        await expect(
          repo.updateById({
            id: createEntityId(),
            data: { apps: [{ appId: appId1, toolName: 't'.repeat(101), description: 'ok' }] }
          })
        ).rejects.toThrow();

        // 2. 创建（自动生成 key 与显式 key + 大写 ID 归一化 + 最大长度边界）
        const maxKeyName = 'n'.repeat(100);
        const maxToolName = 't'.repeat(100);
        const maxAppName = 'a'.repeat(200);
        const maxDescription = 'd'.repeat(2000);
        const created1 = await repo.create({
          data: {
            name: maxKeyName,
            teamId: teamId1.toUpperCase(),
            tmbId: tmbId1.toUpperCase(),
            apps: [
              {
                appId: appId1.toUpperCase(),
                appName: maxAppName,
                toolName: maxToolName,
                description: maxDescription
              },
              {
                appId: appId2,
                toolName: 'tool_two',
                description: 'desc two'
              }
            ]
          }
        });
        expect(created1.key).toHaveLength(24);
        expect(created1.teamId).toBe(teamId1);
        expect(created1.tmbId).toBe(tmbId1);
        expect(created1.authProxy).toBe(false);
        expect(created1.apps).toEqual([
          {
            appId: appId1,
            appName: maxAppName,
            toolName: maxToolName,
            description: maxDescription
          },
          { appId: appId2, appName: undefined, toolName: 'tool_two', description: 'desc two' }
        ]);

        if (ctx.dialect === 'mongo') {
          // 核对底层 Mongo BSON 类型：ObjectId、无 __v、保留工具子文档 _id，领域输出不暴露该字段
          const model = getDbRuntime().bindMongoModel<McpKeyMongoDoc, Model<McpKeyMongoDoc>>(
            mcpKeyMongoCollection
          );
          const rawDoc = await model.collection.findOne({ _id: new Types.ObjectId(created1._id) });
          expect(rawDoc).not.toBeNull();
          if (rawDoc === null) {
            throw new Error('Expected raw mcp_keys document to exist');
          }
          expect(rawDoc._id).toBeInstanceOf(Types.ObjectId);
          expect(rawDoc.teamId).toBeInstanceOf(Types.ObjectId);
          expect(rawDoc.tmbId).toBeInstanceOf(Types.ObjectId);
          expect(Object.hasOwn(rawDoc, '__v')).toBe(false);
          const rawFirstApp = rawDoc.apps?.[0];
          expect(rawFirstApp).toBeDefined();
          if (rawFirstApp === undefined) {
            throw new Error('Expected first raw app subdocument to exist');
          }
          expect(rawFirstApp.appId).toBeInstanceOf(Types.ObjectId);
          expect(rawFirstApp).toHaveProperty('_id', expect.any(Types.ObjectId));
          expect(created1.apps[0]).not.toHaveProperty('_id');
        } else {
          const obDb = getDbRuntime('oceanbase').getOceanBaseExecutorResolver()({
            datasource: 'main'
          }) as Kysely<McpKeyDatabase>;
          const childApps = await obDb
            .selectFrom(McpKeyAppTableName)
            .select(['app_id', 'seq', 'tool_name'])
            .where('mcp_key_id', '=', created1._id)
            .orderBy('seq', 'asc')
            .execute();
          expect(childApps).toEqual([
            { app_id: appId1, seq: 0, tool_name: maxToolName },
            { app_id: appId2, seq: 1, tool_name: 'tool_two' }
          ]);
        }

        const created2 = await repo.create({
          data: {
            name: 'Member 2 Proxy Server',
            key: 'explicit-mcp-key-002',
            teamId: teamId1,
            tmbId: tmbId2,
            authProxy: true,
            apps: [
              {
                appId: appId1,
                appName: 'App One',
                toolName: 'tool_one_m2',
                description: 'desc m2'
              }
            ]
          }
        });
        const foreignTeamKey = await repo.create({
          data: {
            name: 'Foreign Team Server',
            key: 'explicit-mcp-key-003',
            teamId: teamId2,
            tmbId: tmbId1,
            apps: [
              {
                appId: appId1,
                toolName: 'foreign_tool',
                description: 'foreign desc'
              }
            ]
          }
        });

        // 3. findById / findByKey / countByMember / listByScope（按 _id 降序）
        expect(
          await repo.findById({ id: created1._id.toUpperCase(), useReadReplica: true })
        ).toEqual(created1);
        expect(await repo.findByKey({ key: 'explicit-mcp-key-002', useReadReplica: true })).toEqual(
          created2
        );
        expect(await repo.findByKey({ key: 'non-existent' })).toBeNull();
        expect(
          await repo.countByMember({
            teamId: teamId1.toUpperCase(),
            tmbId: tmbId1.toUpperCase(),
            useReadReplica: true
          })
        ).toBe(1);

        const teamList = await repo.listByScope({
          teamId: teamId1.toUpperCase(),
          useReadReplica: true
        });
        expect(teamList.map((item) => item._id)).toEqual([created2._id, created1._id]);
        const memberList = await repo.listByScope({ teamId: teamId1, tmbId: tmbId1 });
        expect(memberList.map((item) => item._id)).toEqual([created1._id]);

        // 4. findNamesByTeamAppAndIds：仅投影 _id 与 name、严格团队+应用隔离、绝不泄露 key
        const names = await repo.findNamesByTeamAppAndIds({
          teamId: teamId1.toUpperCase(),
          appId: appId1.toUpperCase(),
          ids: [created1._id.toUpperCase(), created2._id, foreignTeamKey._id, 'bad-id'],
          useReadReplica: true
        });
        expect(names).toHaveLength(2);
        expect(names.sort((a, b) => a._id.localeCompare(b._id))).toEqual(
          [
            { _id: created1._id, name: maxKeyName },
            { _id: created2._id, name: 'Member 2 Proxy Server' }
          ].sort((a, b) => a._id.localeCompare(b._id))
        );
        expect(names.every((item) => !('key' in item))).toBe(true);

        // 5. updateById（局部更新 + 团队隔离）
        expect(
          await repo.updateById({
            id: created1._id,
            teamId: teamId2,
            data: { name: 'Cross Team Blocked' }
          })
        ).toEqual({ matchedCount: 0, modifiedCount: 0 });
        expect(
          await repo.updateById({
            id: created1._id.toUpperCase(),
            teamId: teamId1.toUpperCase(),
            data: { name: 'Member 1 Renamed', authProxy: true }
          })
        ).toEqual({ matchedCount: 1, modifiedCount: 1 });
        const afterUpdate = await repo.findById({ id: created1._id });
        expect(afterUpdate?.name).toBe('Member 1 Renamed');
        expect(afterUpdate?.authProxy).toBe(true);
        expect(afterUpdate?.apps).toEqual(created1.apps);

        // 6. removeAppsFromTeam：仅移除 team1 下目标 appId，保留同 key 其余 app 及其他 team 数据
        expect(
          await repo.removeAppsFromTeam({
            teamId: teamId1.toUpperCase(),
            appIds: [appId1.toUpperCase(), appId3]
          })
        ).toBe(2);
        expect((await repo.findById({ id: created1._id }))?.apps).toEqual([
          { appId: appId2, appName: undefined, toolName: 'tool_two', description: 'desc two' }
        ]);
        expect((await repo.findById({ id: created2._id }))?.apps).toEqual([]);
        expect((await repo.findById({ id: foreignTeamKey._id }))?.apps).toHaveLength(1);

        // 7. deleteById（团队隔离）、deleteByMember（成员与团队隔离）与 deleteByTeam
        expect(await repo.deleteById({ id: created1._id, teamId: teamId2 })).toBe(0);
        expect(
          await repo.deleteById({ id: created1._id.toUpperCase(), teamId: teamId1.toUpperCase() })
        ).toBe(1);
        expect(await repo.findById({ id: created1._id })).toBeNull();

        const extraTeam1Member1 = await repo.create({
          data: {
            name: 'Member 1 Remaining Server',
            teamId: teamId1,
            tmbId: tmbId1,
            apps: []
          }
        });
        expect(await repo.deleteByMember({ teamId: teamId2, tmbId: tmbId2 })).toBe(0);
        expect(
          await repo.deleteByMember({
            teamId: teamId1.toUpperCase(),
            tmbId: tmbId2.toUpperCase()
          })
        ).toBe(1);
        expect(await repo.findById({ id: created2._id })).toBeNull();
        expect(await repo.findById({ id: extraTeam1Member1._id })).not.toBeNull();
        expect(await repo.findById({ id: foreignTeamKey._id })).not.toBeNull();

        expect(await repo.deleteByTeam({ teamId: teamId1.toUpperCase() })).toBe(1);
        expect(await repo.listByScope({ teamId: teamId1 })).toEqual([]);
        expect(await repo.findById({ id: foreignTeamKey._id })).not.toBeNull();
      });

      it('maps duplicate key conflicts to DbUniqueConflictError (non-tx & active-tx without reusing aborted tx)', async () => {
        const teamId = createEntityId();
        const tmbId = createEntityId();

        await repo.create({
          data: { name: 'First Key', key: 'dup-mcp-key-1', teamId, tmbId }
        });

        let nonTxError: unknown;
        try {
          await repo.create({
            data: { name: 'Second Key', key: 'dup-mcp-key-1', teamId, tmbId }
          });
        } catch (error) {
          nonTxError = error;
        }
        expect(nonTxError).toBeInstanceOf(DbUniqueConflictError);
        if (nonTxError instanceof DbUniqueConflictError) {
          expect(nonTxError.code).toBe('DB_UNIQUE_CONFLICT');
          expect(nonTxError.table).toBe(
            ctx.dialect === 'mongo' ? McpKeyCollectionName : McpKeyTableName
          );
        }

        // 活跃事务内命中 E11000：中止事务并映射 DbUniqueConflictError，不复用已中止 tx
        await expect(
          runInTransaction(async (tx) => {
            await repo.create({
              data: { name: 'Tx Valid Key', key: 'tx-valid-key', teamId, tmbId },
              tx
            });
            await repo.create({
              data: { name: 'Tx Dup Key', key: 'dup-mcp-key-1', teamId, tmbId },
              tx
            });
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);

        expect(await repo.findByKey({ key: 'tx-valid-key' })).toBeNull();
      });

      it('fails fast on corrupted single rows (parseRepoRow) and warns-and-skips corrupted rows in lists while normalizing legacy nulls', async () => {
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const appId = createEntityId();
        const legacyId = createEntityId();
        const corruptedId = createEntityId();

        if (ctx.dialect === 'mongo') {
          await ctx.insertRawRow({
            table: McpKeyCollectionName,
            row: {
              _id: new Types.ObjectId(legacyId),
              name: 'Legacy Missing Fields',
              key: 'legacy-key-1',
              teamId: new Types.ObjectId(teamId),
              tmbId: new Types.ObjectId(tmbId),
              authProxy: null,
              apps: null,
              __v: 0
            }
          });
          await ctx.insertRawRow({
            table: McpKeyCollectionName,
            row: {
              _id: new Types.ObjectId(corruptedId),
              name: 12345,
              key: 'corrupted-key-1',
              teamId: new Types.ObjectId(teamId),
              tmbId: new Types.ObjectId(tmbId)
            }
          });
        } else {
          await ctx.insertRawRow({
            table: McpKeyTableName,
            row: {
              _id: legacyId,
              name: 'Legacy Missing Fields',
              key: 'legacy-key-1',
              team_id: teamId,
              tmb_id: tmbId,
              auth_proxy: null
            }
          });
          await ctx.insertRawRow({
            table: McpKeyTableName,
            row: {
              _id: corruptedId,
              name: 'Corrupted Tmb',
              key: 'corrupted-key-1',
              team_id: teamId,
              tmb_id: 'corrupted-tmb-id',
              auth_proxy: 0
            }
          });
        }

        await expect(repo.findById({ id: corruptedId })).rejects.toBeInstanceOf(
          DbRecordCorruptedError
        );
        expect(() =>
          parseRepoRow({
            table: McpKeyCollectionName,
            schema: McpKeyReadSchema,
            row: {
              _id: new Types.ObjectId(corruptedId),
              name: 'ok',
              key: 'k',
              teamId: new Types.ObjectId(teamId),
              tmbId: new Types.ObjectId(tmbId),
              apps: [
                { _id: new Types.ObjectId(), appId: 'bad-app-id', toolName: 't', description: 'd' }
              ]
            }
          })
        ).toThrow(DbRecordCorruptedError);

        const legacyMissingAppsId = createEntityId();
        if (ctx.dialect === 'mongo') {
          await ctx.insertRawRow({
            table: McpKeyCollectionName,
            row: {
              _id: new Types.ObjectId(legacyMissingAppsId),
              name: 'Legacy Subdoc _id & null appName & missing description',
              key: 'legacy-key-2',
              teamId: new Types.ObjectId(teamId),
              tmbId: new Types.ObjectId(tmbId),
              apps: [
                {
                  _id: new Types.ObjectId(),
                  appId: new Types.ObjectId(appId),
                  appName: null,
                  toolName: 'legacy_tool_missing_desc'
                },
                {
                  _id: new Types.ObjectId(),
                  appId: new Types.ObjectId(appId),
                  toolName: 'legacy_tool_null_desc',
                  description: null
                }
              ]
            }
          });
        } else {
          await ctx.insertRawRow({
            table: McpKeyTableName,
            row: {
              _id: legacyMissingAppsId,
              name: 'Legacy Subdoc _id & null appName & missing description',
              key: 'legacy-key-2',
              team_id: teamId,
              tmb_id: tmbId
            }
          });
          await ctx.insertRawRow({
            table: McpKeyAppTableName,
            row: {
              _id: createEntityId(),
              mcp_key_id: legacyMissingAppsId,
              app_id: appId,
              seq: 0,
              app_name: null,
              tool_name: 'legacy_tool_missing_desc',
              description: null
            }
          });
          await ctx.insertRawRow({
            table: McpKeyAppTableName,
            row: {
              _id: createEntityId(),
              mcp_key_id: legacyMissingAppsId,
              app_id: appId,
              seq: 1,
              app_name: null,
              tool_name: 'legacy_tool_null_desc',
              description: null
            }
          });
        }

        await expect(repo.findById({ id: legacyMissingAppsId })).resolves.toEqual({
          _id: legacyMissingAppsId,
          name: 'Legacy Subdoc _id & null appName & missing description',
          key: 'legacy-key-2',
          teamId,
          tmbId,
          authProxy: false,
          apps: [
            {
              appId,
              appName: undefined,
              toolName: 'legacy_tool_missing_desc',
              description: ''
            },
            {
              appId,
              appName: undefined,
              toolName: 'legacy_tool_null_desc',
              description: ''
            }
          ]
        });
        await expect(repo.findByKey({ key: 'legacy-key-2' })).resolves.toMatchObject({
          _id: legacyMissingAppsId,
          apps: [
            { appId, toolName: 'legacy_tool_missing_desc', description: '' },
            { appId, toolName: 'legacy_tool_null_desc', description: '' }
          ]
        });

        expect(() =>
          parseRepoRow({
            table: McpKeyCollectionName,
            schema: McpKeyReadSchema,
            row: {
              _id: new Types.ObjectId(corruptedId),
              name: 'ok',
              key: 'k',
              teamId: new Types.ObjectId(teamId),
              tmbId: new Types.ObjectId(tmbId),
              apps: [{ appId: new Types.ObjectId(appId), toolName: 't', description: 123 }]
            }
          })
        ).toThrow(DbRecordCorruptedError);

        // v4.9.6 历史记录允许缺省或 null 的 apps[].toolName，读边界归一为空串避免阻塞管理与删除。
        expect(
          parseRepoRow({
            table: McpKeyCollectionName,
            schema: McpKeyReadSchema,
            row: {
              _id: new Types.ObjectId(legacyId),
              name: 'Legacy Missing ToolName',
              key: 'legacy-key-toolname',
              teamId: new Types.ObjectId(teamId),
              tmbId: new Types.ObjectId(tmbId),
              apps: [
                { appId: new Types.ObjectId(appId) },
                { appId: new Types.ObjectId(appId), toolName: null, description: null }
              ]
            }
          }).apps
        ).toEqual([
          { appId, appName: undefined, toolName: '', description: '' },
          { appId, appName: undefined, toolName: '', description: '' }
        ]);

        const errorSpy = vi.spyOn(getDbRuntime().getLogger(), 'error');
        try {
          const list = await repo.listByScope({ teamId });
          expect(list).toEqual([
            {
              _id: legacyMissingAppsId,
              name: 'Legacy Subdoc _id & null appName & missing description',
              key: 'legacy-key-2',
              teamId,
              tmbId,
              authProxy: false,
              apps: [
                {
                  appId,
                  appName: undefined,
                  toolName: 'legacy_tool_missing_desc',
                  description: ''
                },
                {
                  appId,
                  appName: undefined,
                  toolName: 'legacy_tool_null_desc',
                  description: ''
                }
              ]
            },
            {
              _id: legacyId,
              name: 'Legacy Missing Fields',
              key: 'legacy-key-1',
              teamId,
              tmbId,
              authProxy: false,
              apps: []
            }
          ]);
          expect(errorSpy).toHaveBeenCalledTimes(1);
        } finally {
          errorSpy.mockRestore();
        }

        // 历史空值/非数组 apps 形态不阻断计数：仅命中带有效绑定的旧 Key
        expect(await repo.countByTeamAndApps({ teamId, appIds: [appId] })).toEqual({
          keyCount: 1,
          appRefCount: 2
        });
      });

      it('skips nullable or non-array apps rows safely when removing apps via $pull guard', async () => {
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const targetAppId = createEntityId();
        const nullAppsId = createEntityId();
        const nonArrayAppsId = createEntityId();
        const validAppsId = createEntityId();

        if (ctx.dialect === 'mongo') {
          await ctx.insertRawRow({
            table: McpKeyCollectionName,
            row: {
              _id: new Types.ObjectId(nullAppsId),
              name: 'Null Apps Row',
              key: 'null-apps-key',
              teamId: new Types.ObjectId(teamId),
              tmbId: new Types.ObjectId(tmbId),
              apps: null
            }
          });
          await ctx.insertRawRow({
            table: McpKeyCollectionName,
            row: {
              _id: new Types.ObjectId(nonArrayAppsId),
              name: 'Corrupted Object Apps Row',
              key: 'non-array-apps-key',
              teamId: new Types.ObjectId(teamId),
              tmbId: new Types.ObjectId(tmbId),
              apps: {
                appId: new Types.ObjectId(targetAppId),
                toolName: 'corrupted_object_tool',
                description: 'non-array legacy corruption'
              }
            }
          });
          await ctx.insertRawRow({
            table: McpKeyCollectionName,
            row: {
              _id: new Types.ObjectId(validAppsId),
              name: 'Valid Array Apps Row',
              key: 'valid-array-apps-key',
              teamId: new Types.ObjectId(teamId),
              tmbId: new Types.ObjectId(tmbId),
              apps: [
                {
                  appId: new Types.ObjectId(targetAppId),
                  toolName: 'valid_tool',
                  description: 'valid desc'
                }
              ]
            }
          });
        } else {
          await ctx.insertRawRow({
            table: McpKeyTableName,
            row: {
              _id: nullAppsId,
              name: 'Null Apps Row',
              key: 'null-apps-key',
              team_id: teamId,
              tmb_id: tmbId
            }
          });
          await ctx.insertRawRow({
            table: McpKeyTableName,
            row: {
              _id: validAppsId,
              name: 'Valid Array Apps Row',
              key: 'valid-array-apps-key',
              team_id: teamId,
              tmb_id: tmbId
            }
          });
          await ctx.insertRawRow({
            table: McpKeyAppTableName,
            row: {
              _id: createEntityId(),
              mcp_key_id: validAppsId,
              app_id: targetAppId,
              seq: 0,
              tool_name: 'valid_tool',
              description: 'valid desc'
            }
          });
        }

        await expect(repo.removeAppsFromTeam({ teamId, appIds: [targetAppId] })).resolves.toBe(1);
        expect((await repo.findById({ id: validAppsId }))?.apps).toEqual([]);
        expect((await repo.findById({ id: nullAppsId }))?.apps).toEqual([]);
      });

      it('commits with afterCommit, supports ClientSession/DbSession, and rolls back active tx writes on error', async () => {
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const appId1 = createEntityId();
        const appId2 = createEntityId();

        if (ctx.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<McpKeyMongoDoc, Model<McpKeyMongoDoc>>(
            mcpKeyMongoCollection
          );

          const plainSession = await model.db.startSession();
          try {
            const { session: nonTxSession } = createManagedDbSession({
              dialect: 'mongo',
              datasource: 'main',
              nativeTx: plainSession
            });
            const created = await repo.create({
              data: {
                name: 'Plain Session Key',
                key: 'plain-session-key',
                teamId,
                tmbId,
                apps: [
                  { appId: appId1, toolName: 't1', description: 'd1' },
                  { appId: appId2, toolName: 't2', description: 'd2' }
                ]
              },
              tx: nonTxSession
            });
            expect(await repo.findById({ id: created._id, tx: nonTxSession })).toEqual(created);
          } finally {
            await plainSession.endSession();
          }
        } else {
          const created = await repo.create({
            data: {
              name: 'Plain Session Key',
              key: 'plain-session-key',
              teamId,
              tmbId,
              apps: [
                { appId: appId1, toolName: 't1', description: 'd1' },
                { appId: appId2, toolName: 't2', description: 'd2' }
              ]
            }
          });
          expect(await repo.findById({ id: created._id })).toEqual(created);
        }

        // 活跃事务提交与 afterCommit
        const events: string[] = [];
        await runInTransaction(async (tx) => {
          await repo.removeAppsFromTeam({ teamId, appIds: [appId1], tx });
          const inTxList = await repo.listByScope({ teamId, tx, useReadReplica: true });
          expect(inTxList[0]?.apps).toEqual([
            { appId: appId2, appName: undefined, toolName: 't2', description: 'd2' }
          ]);
          tx.afterCommit(() => {
            events.push(`committed:${teamId}`);
          });
        });
        expect(events).toEqual([`committed:${teamId}`]);

        // 活跃事务回滚：保留 removeAppsFromTeam / deleteByMember / deleteByTeam 前状态且不触发 afterCommit
        const abortedHook = vi.fn();
        await expect(
          runInTransaction(async (tx) => {
            await repo.removeAppsFromTeam({ teamId, appIds: [appId2], tx });
            await repo.deleteByMember({ teamId, tmbId, tx });
            await repo.deleteByTeam({ teamId, tx });
            tx.afterCommit(abortedHook);
            throw new Error('simulated mcpKey tx rollback');
          })
        ).rejects.toThrow('simulated mcpKey tx rollback');

        expect(abortedHook).not.toHaveBeenCalled();
        const afterRollback = await repo.findByKey({ key: 'plain-session-key' });
        expect(afterRollback?.apps).toEqual([
          { appId: appId2, appName: undefined, toolName: 't2', description: 'd2' }
        ]);
      });

      it('counts matched MCP keys and app bindings by team and appIds symmetrically', async () => {
        const teamId = createEntityId();
        const otherTeamId = createEntityId();
        const tmbId = createEntityId();
        const app1 = createEntityId();
        const app2 = createEntityId();
        const otherApp = createEntityId();

        expect(await repo.countByTeamAndApps({ teamId: 'bad-id', appIds: [] })).toEqual({
          keyCount: 0,
          appRefCount: 0
        });

        const key1 = await repo.create({
          data: {
            name: 'Impact Key 1',
            key: 'impact-key-1',
            teamId,
            tmbId,
            apps: [
              { appId: app1, toolName: 'tool-a', description: 'A' },
              { appId: app1, toolName: 'tool-b', description: 'B' },
              { appId: otherApp, toolName: 'tool-c', description: 'C' }
            ]
          }
        });
        await repo.create({
          data: {
            name: 'Impact Key 2',
            key: 'impact-key-2',
            teamId,
            tmbId,
            apps: [{ appId: app1, toolName: 'tool-a', description: 'A' }]
          }
        });
        await repo.create({
          data: {
            name: 'Impact Key Other Team',
            key: 'impact-key-3',
            teamId: otherTeamId,
            tmbId,
            apps: [{ appId: app1, toolName: 'tool-a', description: 'A' }]
          }
        });

        expect(
          await repo.countByTeamAndApps({
            teamId: teamId.toUpperCase(),
            appIds: [app1.toUpperCase(), app1, app2, 'bad-id']
          })
        ).toEqual({ keyCount: 2, appRefCount: 3 });
        expect(await repo.countByTeamAndApps({ teamId, appIds: [otherApp] })).toEqual({
          keyCount: 1,
          appRefCount: 1
        });
        expect(await repo.countByTeamAndApps({ teamId: otherTeamId, appIds: [app1] })).toEqual({
          keyCount: 1,
          appRefCount: 1
        });

        expect(await repo.removeAppsFromTeam({ teamId, appIds: [app1] })).toBe(2);
        expect(await repo.countByTeamAndApps({ teamId, appIds: [app1] })).toEqual({
          keyCount: 0,
          appRefCount: 0
        });
        expect(await repo.findById({ id: key1._id })).toMatchObject({
          apps: [{ appId: otherApp }]
        });
      });

      it('enforces the 1000 appId contract cap and keeps cross-chunk rebind and high-association counts in one grouped row', async () => {
        const teamId = createEntityId();
        const tmbId = createEntityId();

        // 1) 有效去重 appId 超过上限抛 RangeError；重复/非法 ID 不占上限
        await expect(
          repo.countByTeamAndApps({
            teamId,
            appIds: Array.from({ length: MAX_MCP_KEY_DELETE_IMPACT_APP_IDS + 1 }, () =>
              createEntityId()
            )
          })
        ).rejects.toThrow(RangeError);
        const cappedAppIds = Array.from({ length: MAX_MCP_KEY_DELETE_IMPACT_APP_IDS }, () =>
          createEntityId()
        );
        expect(
          await repo.countByTeamAndApps({
            teamId,
            appIds: [...cappedAppIds, cappedAppIds[0]!.toUpperCase(), 'bad-id']
          })
        ).toEqual({ keyCount: 0, appRefCount: 0 });

        // 2) 501 个 appIds 双向跨 500 分片换绑：单次聚合只回传 1 行，任一位置均为 1 父 1 子
        const crossChunkAppIds = [
          createEntityId(),
          ...Array.from({ length: DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE - 1 }, () =>
            createEntityId()
          ),
          createEntityId()
        ];
        expect(crossChunkAppIds).toHaveLength(DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE + 1);
        const firstChunkAppId = crossChunkAppIds[0]!;
        const secondChunkAppId = crossChunkAppIds[crossChunkAppIds.length - 1]!;
        const rebindKey = await repo.create({
          data: {
            name: 'Cross-Chunk Rebind Key',
            key: 'cross-chunk-rebind-key',
            teamId,
            tmbId,
            apps: [{ appId: firstChunkAppId, toolName: 'tool-first', description: 'first' }]
          }
        });

        const firstState = await measureCountByTeamAndApps(() =>
          repo.countByTeamAndApps({ teamId, appIds: crossChunkAppIds })
        );
        expect(firstState).toEqual({
          impact: { keyCount: 1, appRefCount: 1 },
          queryCount: 1,
          returnedRows: 1
        });

        await repo.updateById({
          id: rebindKey._id,
          teamId,
          data: {
            apps: [{ appId: secondChunkAppId, toolName: 'tool-second', description: 'second' }]
          }
        });
        const secondState = await measureCountByTeamAndApps(() =>
          repo.countByTeamAndApps({ teamId, appIds: crossChunkAppIds })
        );
        expect(secondState).toEqual({
          impact: { keyCount: 1, appRefCount: 1 },
          queryCount: 1,
          returnedRows: 1
        });

        await repo.updateById({
          id: rebindKey._id,
          teamId,
          data: {
            apps: [{ appId: firstChunkAppId, toolName: 'tool-first', description: 'first' }]
          }
        });
        const backState = await measureCountByTeamAndApps(() =>
          repo.countByTeamAndApps({ teamId, appIds: crossChunkAppIds })
        );
        expect(backState).toEqual({
          impact: { keyCount: 1, appRefCount: 1 },
          queryCount: 1,
          returnedRows: 1
        });

        // 3) 单应用高关联量：1 个应用关联 1200 个 Key，只回传 1 行聚合计数（不逐 Key 回传）
        const highAssocAppId = createEntityId();
        const highAssocKeyCount = 1200;
        if (ctx.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<McpKeyMongoDoc, Model<McpKeyMongoDoc>>(
            mcpKeyMongoCollection
          );
          await model.insertMany(
            Array.from({ length: highAssocKeyCount }, (_, index) => ({
              _id: new Types.ObjectId(),
              name: `High Assoc Key ${index}`,
              key: `high-assoc-key-${index}`,
              teamId: new Types.ObjectId(teamId),
              tmbId: new Types.ObjectId(tmbId),
              authProxy: false,
              apps: [
                {
                  appId: new Types.ObjectId(highAssocAppId),
                  toolName: 'tool',
                  description: 'desc'
                }
              ]
            }))
          );
        } else {
          const obDb = getDbRuntime('oceanbase').getOceanBaseExecutorResolver()({
            datasource: 'main'
          }) as Kysely<McpKeyDatabase>;
          const parents = Array.from({ length: highAssocKeyCount }, (_, index) => ({
            _id: createEntityId(),
            name: `High Assoc Key ${index}`,
            key: `high-assoc-key-${index}`,
            team_id: teamId,
            tmb_id: tmbId,
            auth_proxy: 0
          }));
          const children = parents.map((parent) => ({
            _id: createEntityId(),
            mcp_key_id: parent._id,
            app_id: highAssocAppId,
            seq: 0,
            app_name: null,
            tool_name: 'tool',
            description: 'desc'
          }));
          for (let i = 0; i < parents.length; i += DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE) {
            await obDb
              .insertInto(McpKeyTableName)
              .values(parents.slice(i, i + DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE))
              .execute();
          }
          for (let i = 0; i < children.length; i += DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE) {
            await obDb
              .insertInto(McpKeyAppTableName)
              .values(children.slice(i, i + DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE))
              .execute();
          }
        }
        const highAssoc = await measureCountByTeamAndApps(() =>
          repo.countByTeamAndApps({ teamId, appIds: [highAssocAppId] })
        );
        expect(highAssoc).toEqual({
          impact: { keyCount: highAssocKeyCount, appRefCount: highAssocKeyCount },
          queryCount: 1,
          returnedRows: 1
        });
      }, 60_000);

      it('keeps parent/child impact counts snapshot-consistent under concurrent commits', async () => {
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const app1 = createEntityId();
        const app2 = createEntityId();
        const allowed = new Set(['0:0', '1:2']);

        const writer = (async () => {
          for (let i = 0; i < 6; i += 1) {
            await runInTransaction(
              async (tx) => {
                await repo.create({
                  data: {
                    name: `Snapshot Key ${i}`,
                    key: `snapshot-key-${i}`,
                    teamId,
                    tmbId,
                    apps: [
                      { appId: app1, toolName: 't1', description: 'd1' },
                      { appId: app2, toolName: 't2', description: 'd2' }
                    ]
                  },
                  tx
                });
              },
              { repos: [McpKeyRepoToken] }
            );
            await runInTransaction(
              async (tx) => {
                await repo.deleteByTeam({ teamId, tx });
              },
              { repos: [McpKeyRepoToken] }
            );
          }
        })();
        const reader = (async () => {
          for (let i = 0; i < 40; i += 1) {
            const impact = await repo.countByTeamAndApps({ teamId, appIds: [app1, app2] });
            expect(allowed.has(`${impact.keyCount}:${impact.appRefCount}`)).toBe(true);
          }
        })();

        await Promise.all([writer, reader]);
      });

      it('aligns updateById modifiedCount parity, 501-app cross-chunk removal count, findByKey snapshot consistency, and OceanBase EXPLAIN', async () => {
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const app1 = createEntityId();
        const app2 = createEntityId();
        const initialApps = [{ appId: app1, toolName: 'tool_one', description: 'desc one' }];

        const nonEmptyKey = await repo.create({
          data: {
            name: 'Count Parity Key',
            key: 'count-parity-key',
            teamId,
            tmbId,
            apps: initialApps
          }
        });

        // 1) 原样重提非空 apps：Mongo 会重新生成子文档 _id 实测 modifiedCount=1，OB 保持 1:1 等价
        expect(
          await repo.updateById({
            id: nonEmptyKey._id,
            teamId,
            data: { apps: initialApps }
          })
        ).toEqual({ matchedCount: 1, modifiedCount: 1 });

        // 2) 非空 -> [] -> []：首次清空返回 1，再次清空返回 0；纯标量同值返回 0，改值返回 1
        expect(
          await repo.updateById({
            id: nonEmptyKey._id,
            teamId,
            data: { apps: [] }
          })
        ).toEqual({ matchedCount: 1, modifiedCount: 1 });
        expect(
          await repo.updateById({
            id: nonEmptyKey._id,
            teamId,
            data: { apps: [] }
          })
        ).toEqual({ matchedCount: 1, modifiedCount: 0 });
        expect(
          await repo.updateById({
            id: nonEmptyKey._id,
            teamId,
            data: { name: 'Count Parity Key' }
          })
        ).toEqual({ matchedCount: 1, modifiedCount: 0 });
        expect(
          await repo.updateById({
            id: nonEmptyKey._id,
            teamId,
            data: { name: 'Count Parity Key Updated' }
          })
        ).toEqual({ matchedCount: 1, modifiedCount: 1 });

        // 3) 501 个 appIds 首尾同时命中同一 MCP Key（分片 1 与分片 2）仍仅返回 1（对齐 Mongo 单次 updateMany）
        const crossChunkAppIds = [
          app1,
          ...Array.from({ length: DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE - 1 }, () =>
            createEntityId()
          ),
          app2
        ];
        const multiAppKey = await repo.create({
          data: {
            name: 'Cross Chunk Remove Key',
            key: 'cross-chunk-remove-key',
            teamId,
            tmbId,
            apps: [
              { appId: app1, toolName: 't1', description: 'd1' },
              { appId: app2, toolName: 't2', description: 'd2' }
            ]
          }
        });
        // 同片命中与跨片命中均按唯一父 Key 统计（与 removeAppsFromTeam 返回 1 一致），子引用按实际绑定条数累计
        expect(await repo.countByTeamAndApps({ teamId, appIds: [app1, app2] })).toEqual({
          keyCount: 1,
          appRefCount: 2
        });
        expect(await repo.countByTeamAndApps({ teamId, appIds: crossChunkAppIds })).toEqual({
          keyCount: 1,
          appRefCount: 2
        });
        expect(
          await repo.removeAppsFromTeam({
            teamId,
            appIds: crossChunkAppIds
          })
        ).toBe(1);
        expect(await repo.countByTeamAndApps({ teamId, appIds: crossChunkAppIds })).toEqual({
          keyCount: 0,
          appRefCount: 0
        });
        expect((await repo.findById({ id: multiAppKey._id }))?.apps).toEqual([]);

        // 4) findByKey 无外部 tx 并发 updateById（同时更改 name 与 apps）：绝不读到旧名+新应用的撕裂快照
        const raceKeyStr = 'race-snapshot-mcp-key';
        const raceKey = await repo.create({
          data: {
            name: 'State-A',
            key: raceKeyStr,
            teamId,
            tmbId,
            apps: [{ appId: app1, toolName: 'tool-A', description: 'desc-A' }]
          }
        });

        const writer = (async () => {
          for (let i = 0; i < 10; i += 1) {
            const state = i % 2 === 0 ? 'B' : 'A';
            await repo.updateById({
              id: raceKey._id,
              teamId,
              data: {
                name: `State-${state}`,
                apps: [{ appId: app1, toolName: `tool-${state}`, description: `desc-${state}` }]
              }
            });
          }
        })();
        const reader = (async () => {
          for (let i = 0; i < 20; i += 1) {
            const doc = await repo.findByKey({ key: raceKeyStr });
            if (doc !== null) {
              const suffix = doc.name.slice('State-'.length);
              expect(doc.apps[0]?.toolName).toBe(`tool-${suffix}`);
              expect(doc.apps[0]?.description).toBe(`desc-${suffix}`);
            }
          }
        })();
        await Promise.all([writer, reader]);

        if (ctx.dialect === 'oceanbase') {
          const obDb = getDbRuntime('oceanbase').getOceanBaseExecutorResolver()({
            datasource: 'main'
          }) as Kysely<McpKeyDatabase>;
          const noiseParents = Array.from({ length: 120 }, (_, i) => ({
            _id: createEntityId(),
            name: `Noise-${i}`,
            key: `noise-mcp-key-${i}`,
            team_id: createEntityId(),
            tmb_id: createEntityId(),
            auth_proxy: 0
          }));
          await obDb.insertInto(McpKeyTableName).values(noiseParents).execute();
          await obDb
            .insertInto(McpKeyAppTableName)
            .values(
              noiseParents.map((parent) => ({
                _id: createEntityId(),
                mcp_key_id: parent._id,
                app_id: createEntityId(),
                seq: 0,
                app_name: null,
                tool_name: 'n',
                description: 'd'
              }))
            )
            .execute();
          await sql.raw(`ANALYZE TABLE \`${McpKeyTableName}\``).execute(obDb);
          await sql.raw(`ANALYZE TABLE \`${McpKeyAppTableName}\``).execute(obDb);

          const byKeyExplain = await sql
            .raw<Record<string, unknown>>(
              `EXPLAIN SELECT mcp_keys._id, mcp_keys.name, mcp_key_apps.tool_name
               FROM mcp_keys
               LEFT JOIN mcp_key_apps ON mcp_key_apps.mcp_key_id = mcp_keys._id
               WHERE mcp_keys.\`key\` = '${raceKeyStr}'
               ORDER BY mcp_key_apps.seq ASC, mcp_key_apps._id ASC`
            )
            .execute(obDb);
          const byKeyPlanText = JSON.stringify(byKeyExplain.rows);
          expect(byKeyPlanText).toContain('fg_mcp_keys_key');

          const childExplain = await sql
            .raw<Record<string, unknown>>(
              `EXPLAIN SELECT _id, mcp_key_id, app_id, seq, tool_name
               FROM mcp_key_apps
               WHERE mcp_key_id = '${raceKey._id}'
               ORDER BY seq ASC, _id ASC`
            )
            .execute(obDb);
          const childPlanText = JSON.stringify(childExplain.rows);
          expect(childPlanText).toContain('fg_mka_key_seq');
          expect(childPlanText).not.toContain('TABLE FULL SCAN');

          const scopeExplain = await sql
            .raw<Record<string, unknown>>(
              `EXPLAIN SELECT _id, name
               FROM mcp_keys
               WHERE team_id = '${teamId}' AND tmb_id = '${tmbId}'
               ORDER BY _id DESC`
            )
            .execute(obDb);
          expect(JSON.stringify(scopeExplain.rows)).toContain('fg_mcp_keys_team_tmb_id');

          const explainCapture = createOceanBaseExplainCapture<McpKeyDatabase>({
            executor: obDb,
            repoToken: McpKeyRepoToken
          });
          const countCaptured = await explainCapture.captureNonTx(() =>
            repo.countByTeamAndApps({ teamId, appIds: [app1, app2] })
          );
          const countPlans = await explainCapture.explainQueries(countCaptured);
          expect(countPlans).toHaveLength(1);
          const keyCountPlanText = countPlans[0]!.plan;
          expect(keyCountPlanText).toMatch(/fg_mcp_keys_team_id|fg_mka_app_key/);
          expect(keyCountPlanText).not.toContain('TABLE FULL SCAN');
        }
      }, 60_000);
    });
  }
});

describe('McpKeyRepository MongoDB legacy upgrade indexes and query plans', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('upgrades legacy mcp_keys unique index in place with zero drift and hits IXSCAN on key_1 and _id_', async () => {
    const harness = await createMongoTestHarness({ collections: [] });

    try {
      const db = harness.client.connection.db;
      expect(db).toBeDefined();
      if (db === undefined) {
        return;
      }

      // 1 & 2. 模拟旧版 support/mcp/schema.ts 预建索引并执行只增升级：原索引名 `key_1` 100% 保留，并补建团队/成员查询索引
      const collection = db.collection(McpKeyCollectionName);
      const { report: syncReport } = await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: mcpKeyMongoCollection,
        legacyIndexes: [{ key: { key: 1 }, options: { unique: true } }],
        expectedCreatedIndexNames: ['fg_mcp_keys_team_tmb_id', 'fg_mcp_keys_team_id']
      });
      expect(syncReport.created.map((item) => item.indexName).sort()).toEqual([
        'fg_mcp_keys_team_id',
        'fg_mcp_keys_team_tmb_id'
      ]);
      expect(syncReport.skippedExisting.map((item) => item.matchedLiveName)).toEqual(['key_1']);

      const legacyId = createEntityId();
      const teamId = createEntityId();
      const tmbId = createEntityId();
      const appId = createEntityId();
      await collection.insertOne({
        _id: new Types.ObjectId(legacyId),
        name: 'Legacy MCP Server',
        key: 'legacy-unique-key',
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        authProxy: false,
        apps: [
          {
            _id: new Types.ObjectId(),
            appId: new Types.ObjectId(appId),
            appName: 'Legacy App',
            toolName: 'legacy_tool',
            description: 'legacy description'
          }
        ],
        __v: 0
      });

      const inspect = await inspectMongoIndexes({
        client: harness.client,
        collections: [mcpKeyMongoCollection]
      });
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);
      expect(inspect.extraManagedIndexes).toEqual([]);

      const afterIndexes = await collection.indexes();
      const uniqueIndex = afterIndexes.find((idx) => idx.name === 'key_1');
      expect(uniqueIndex?.key).toEqual({ key: 1 });
      expect(uniqueIndex?.unique).toBe(true);

      const repo = injectRepo(McpKeyRepoToken);
      const loaded = await repo.findByKey({ key: 'legacy-unique-key' });
      expect(loaded).toEqual({
        _id: legacyId,
        name: 'Legacy MCP Server',
        key: 'legacy-unique-key',
        teamId,
        tmbId,
        authProxy: false,
        apps: [
          {
            appId,
            appName: 'Legacy App',
            toolName: 'legacy_tool',
            description: 'legacy description'
          }
        ]
      });

      // 3. 捕获仓储真实发出的查询并验证执行计划：findByKey 命中 key_1，findById 命中 _id_，均无 COLLSCAN
      const model = getDbRuntime().bindMongoModel<McpKeyMongoDoc, Model<McpKeyMongoDoc>>(
        mcpKeyMongoCollection
      );

      const { explain: keyPlan } = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: async () => {
          expect((await repo.findByKey({ key: 'legacy-unique-key' }))?._id).toBe(legacyId);
        }
      });
      expect(keyPlan.hasCollscan).toBe(false);
      expect(keyPlan.usesIndex('key_1')).toBe(true);

      const { explain: idPlan } = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: async () => {
          expect((await repo.findById({ id: legacyId }))?.key).toBe('legacy-unique-key');
        }
      });
      expect(idPlan.hasCollscan).toBe(false);
      expect(idPlan.usesIndex('_id_')).toBe(true);

      const { explain: memberListPlan } = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listByScope({ teamId, tmbId })
      });
      expect(memberListPlan.hasCollscan).toBe(false);
      expect(memberListPlan.hasSort).toBe(false);
      expect(memberListPlan.usesIndex('fg_mcp_keys_team_tmb_id')).toBe(true);

      const { explain: teamListPlan } = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listByScope({ teamId })
      });
      expect(teamListPlan.hasCollscan).toBe(false);
      expect(teamListPlan.hasSort).toBe(false);
      expect(teamListPlan.usesIndex('fg_mcp_keys_team_id')).toBe(true);

      const countSpy = vi.spyOn(model, 'countDocuments');
      try {
        await repo.countByMember({ teamId, tmbId });
        const countFilter = countSpy.mock.calls[0]?.[0];
        const countExplain = inspectMongoExplainResult(
          await model.find(countFilter ?? {}, { _id: 1 }).explain('executionStats')
        );
        expect(countExplain.hasCollscan).toBe(false);
        expect(countExplain.hasSort).toBe(false);
        expect(countExplain.usesIndex('fg_mcp_keys_team_tmb_id')).toBe(true);
      } finally {
        countSpy.mockRestore();
      }

      const { explain: removeAppsPlan } = await captureAndExplainMongoQuery({
        model,
        method: 'updateMany',
        run: () => repo.removeAppsFromTeam({ teamId, appIds: [appId] })
      });
      expect(removeAppsPlan.hasCollscan).toBe(false);
      expect(removeAppsPlan.hasSort).toBe(false);
      expect(removeAppsPlan.usesIndex('fg_mcp_keys_team_id')).toBe(true);

      const { explain: deleteTeamPlan } = await captureAndExplainMongoQuery({
        model,
        method: 'deleteMany',
        run: () => repo.deleteByTeam({ teamId })
      });
      expect(deleteTeamPlan.hasCollscan).toBe(false);
      expect(deleteTeamPlan.hasSort).toBe(false);
      expect(deleteTeamPlan.usesIndex('fg_mcp_keys_team_id')).toBe(true);
    } finally {
      await harness.close();
    }
  });
});
