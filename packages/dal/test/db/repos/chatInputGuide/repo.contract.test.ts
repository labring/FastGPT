import { sql } from 'kysely';
import { Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbTransactionConflictError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { DEFAULT_MONGO_INSERT_CHUNK_SIZE } from '@fastgpt/dal/db/mongo/query';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { getOceanBaseExecutor } from '@fastgpt/dal/db/oceanbase/base';
import { parseRepoRow } from '@fastgpt/dal/db/parse';
import { coreOceanBaseDdls } from '@fastgpt/dal/db/repos/registry';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  captureOceanBaseExplainPlans,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  inspectMongoExplainResult,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { ChatInputGuideRepoToken } from '@fastgpt/dal/db/repos/chatInputGuide/repo';
import { ChatInputGuideReadSchema } from '@fastgpt/dal/db/repos/chatInputGuide/repo.type';
import {
  ChatInputGuideCollectionName,
  chatInputGuideMongoCollection,
  type ChatInputGuideMongoDoc
} from '../../../../db/repos/chatInputGuide/mongo/schema';
import {
  CHAT_INPUT_GUIDE_OCEANBASE_DDL,
  ChatInputGuideTableName
} from '../../../../db/repos/chatInputGuide/oceanbase/table';

describe('ChatInputGuideRepository OceanBase DDL & L0 SQL behavior', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('declares OceanBase DDL with text_sha256 generated column and registers dual backends', () => {
    expect(CHAT_INPUT_GUIDE_OCEANBASE_DDL).toContain(
      'CREATE TABLE IF NOT EXISTS `chat_input_guides`'
    );
    expect(CHAT_INPUT_GUIDE_OCEANBASE_DDL).toContain(
      "`text_sha256` CHAR(64) GENERATED ALWAYS AS (COALESCE(SHA2(`text`, 256), RPAD('NULL', 64, '_'))) STORED NOT NULL"
    );
    expect(CHAT_INPUT_GUIDE_OCEANBASE_DDL).toContain(
      'UNIQUE KEY `fg_input_guide_app_text_sha` (`app_id`, `text_sha256`)'
    );
    expect(CHAT_INPUT_GUIDE_OCEANBASE_DDL).toContain(
      'KEY `fg_chat_input_guide_app_id` (`app_id`, `_id` DESC)'
    );
    expect(CHAT_INPUT_GUIDE_OCEANBASE_DDL).toContain(
      'DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;'
    );

    const backends = createContractBackends({
      mongoCollections: [chatInputGuideMongoCollection],
      oceanBaseTables: [ChatInputGuideTableName],
      oceanBaseDdls: coreOceanBaseDdls,
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });
    expect(backends.map((entry) => entry.name)).toEqual(['mongo', 'oceanbase']);
  });

  it('compiles OceanBase Kysely queries, skips empty IN(), and rejects cross-dialect / log DbSessions', async () => {
    const appId = createEntityId();
    const id1 = createEntityId();

    const { db, queries } = createMockOceanBaseKysely((q) => {
      if (q.sql.includes('count(*)')) {
        return { rows: [{ count: '1' }] };
      }
      if (q.sql.startsWith('insert into')) {
        return { rows: [], numAffectedRows: 1n };
      }
      if (q.sql.startsWith('update')) {
        return { rows: [], numAffectedRows: 1n, numChangedRows: 0n };
      }
      if (q.sql.startsWith('select')) {
        return { rows: [{ _id: id1, app_id: appId, text: null }] };
      }
      return { rows: [], numAffectedRows: 1n };
    });

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });

    const repo = injectRepo(ChatInputGuideRepoToken);
    expect(
      await repo.createManyIgnoreDuplicates({
        data: { appId: appId.toUpperCase(), textList: ['a', 'a'] }
      })
    ).toBe(1);
    expect(queries[0].sql).toContain('select `text_sha256` from `chat_input_guides`');
    expect(queries[1].sql).toContain('insert into `chat_input_guides`');
    expect(queries[1].sql).not.toContain('insert ignore');
    expect(await repo.findPage({ appId, searchKey: 'A%B' })).toEqual({
      total: 1,
      list: [{ _id: id1, appId, text: '' }]
    });
    const searchCountSql = queries.find(
      (q) => q.sql.includes('count(*)') && q.sql.includes('REGEXP_LIKE')
    );
    const searchListSql = queries.find(
      (q) => q.sql.includes('select `_id`, `app_id`, `text`') && q.sql.includes('REGEXP_LIKE')
    );
    expect(searchCountSql?.sql).toContain(
      "REGEXP_LIKE(`text`, CONVERT(? USING utf8mb4) COLLATE utf8mb4_bin, 'c')"
    );
    expect(searchListSql?.sql).toContain(
      "REGEXP_LIKE(`text`, CONVERT(? USING utf8mb4) COLLATE utf8mb4_bin, 'c')"
    );
    expect(queries.some((q) => q.sql.includes('LOCATE(') || q.sql.includes('LOWER('))).toBe(false);
    expect(await repo.updateTextById({ id: id1, appId, data: { text: 'same' } })).toEqual({
      matchedCount: 1,
      modifiedCount: 0
    });
    expect(await repo.deleteByIds({ appId, ids: ['invalid'] })).toBe(0);
    expect(queries.some((q) => q.sql.includes('in ()'))).toBe(false);

    const foreignMongoSession = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: {}
    }).session;
    const logSession = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'log',
      nativeTx: {}
    }).session;

    await expect(repo.countByAppId({ appId: 'bad-id', tx: foreignMongoSession })).rejects.toThrow(
      /DbSession dialect mismatch/
    );
    await expect(repo.findPage({ appId: 'bad-id', tx: foreignMongoSession })).rejects.toThrow(
      /DbSession dialect mismatch/
    );
    await expect(
      repo.findRecentByAppId({ appId: 'bad-id', tx: foreignMongoSession })
    ).rejects.toThrow(/DbSession dialect mismatch/);
    await expect(
      repo.createManyIgnoreDuplicates({ data: { appId, textList: [] }, tx: foreignMongoSession })
    ).rejects.toThrow(/DbSession dialect mismatch/);
    await expect(
      repo.updateTextById({ id: 'bad-id', appId, data: { text: 'x' }, tx: foreignMongoSession })
    ).rejects.toThrow(/DbSession dialect mismatch/);
    await expect(repo.deleteByIds({ appId, ids: [], tx: foreignMongoSession })).rejects.toThrow(
      /DbSession dialect mismatch/
    );
    await expect(repo.deleteByAppId({ appId: 'bad-id', tx: foreignMongoSession })).rejects.toThrow(
      /DbSession dialect mismatch/
    );

    await expect(repo.countByAppId({ appId: 'bad-id', tx: logSession })).rejects.toThrow(
      /datasource mismatch/i
    );
    await expect(repo.findPage({ appId: 'bad-id', tx: logSession })).rejects.toThrow(
      /datasource mismatch/i
    );
    await expect(repo.findRecentByAppId({ appId: 'bad-id', tx: logSession })).rejects.toThrow(
      /datasource mismatch/i
    );
    await expect(
      repo.createManyIgnoreDuplicates({ data: { appId, textList: [] }, tx: logSession })
    ).rejects.toThrow(/datasource mismatch/i);
    await expect(
      repo.updateTextById({ id: 'bad-id', appId, data: { text: 'x' }, tx: logSession })
    ).rejects.toThrow(/datasource mismatch/i);
    await expect(repo.deleteByIds({ appId, ids: [], tx: logSession })).rejects.toThrow(
      /datasource mismatch/i
    );
    await expect(repo.deleteByAppId({ appId: 'bad-id', tx: logSession })).rejects.toThrow(
      /datasource mismatch/i
    );

    const cachedRepo = ChatInputGuideRepoToken.resolveFactory('oceanbase')(
      getDbRuntime('oceanbase')
    );
    await closeDbRuntime();
    await expect(cachedRepo.countByAppId({ appId })).rejects.toThrow(DbConfigurationError);
  });

  it('retries row-by-row strictly on concurrent 1062 and propagates non-1062 errors without INSERT IGNORE', async () => {
    const appId = createEntityId();
    let batchAttempted = false;
    const { db, queries } = createMockOceanBaseKysely((q) => {
      if (q.sql.startsWith('select')) {
        return { rows: [] };
      }
      if (q.sql.startsWith('insert into')) {
        if (!batchAttempted && q.parameters.includes('dup') && q.parameters.includes('fresh')) {
          batchAttempted = true;
          throw Object.assign(
            new Error("Duplicate entry 'hash' for key 'fg_input_guide_app_text_sha'"),
            { code: 'ER_DUP_ENTRY', errno: 1062 }
          );
        }
        if (q.parameters.includes('dup')) {
          throw Object.assign(
            new Error("Duplicate entry 'hash' for key 'fg_input_guide_app_text_sha'"),
            { code: 'ER_DUP_ENTRY', errno: 1062 }
          );
        }
        if (q.parameters.includes('too-long')) {
          throw Object.assign(new Error("Data too long for column 'text' at row 1"), {
            code: 'ER_DATA_TOO_LONG',
            errno: 1406
          });
        }
        return { rows: [], numAffectedRows: 1n };
      }
      return { rows: [] };
    });

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });

    const repo = injectRepo(ChatInputGuideRepoToken);
    expect(
      await repo.createManyIgnoreDuplicates({
        data: { appId, textList: ['dup', 'fresh'] }
      })
    ).toBe(1);
    expect(queries.some((q) => q.sql.includes('insert ignore'))).toBe(false);

    await expect(
      repo.createManyIgnoreDuplicates({
        data: { appId, textList: ['too-long'] }
      })
    ).rejects.toThrow(/Data too long/);
  });
});

describe('ChatInputGuideRepository dual-engine live contract (MongoDB + OceanBase/SeekDB)', () => {
  const backends = createContractBackends({
    mongoCollections: [chatInputGuideMongoCollection],
    oceanBaseTables: [ChatInputGuideTableName],
    oceanBaseDdls: coreOceanBaseDdls
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(ChatInputGuideRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      }, 120_000);

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      }, 60_000);

      it('supports CRUD, deduplicated batch inserts, literal regex search, pagination, app isolation & invalid-input guards', async () => {
        const appId1 = createEntityId();
        const appId2 = createEntityId();

        expect(await repo.countByAppId({ appId: 'bad-id' })).toBe(0);
        expect(await repo.findPage({ appId: 'bad-id' })).toEqual({ list: [], total: 0 });
        expect(await repo.findRecentByAppId({ appId: 'bad-id' })).toEqual([]);
        expect(
          await repo.createManyIgnoreDuplicates({
            data: { appId: appId1, textList: [] }
          })
        ).toBe(0);
        expect(await repo.deleteByIds({ appId: appId1, ids: [] })).toBe(0);
        expect(await repo.deleteByIds({ appId: 'bad-id', ids: [createEntityId()] })).toBe(0);
        expect(await repo.deleteByIds({ appId: appId1, ids: ['bad-id'] })).toBe(0);
        expect(await repo.deleteByAppId({ appId: 'bad-id' })).toBe(0);

        // 写契约拒绝非法 appId 或空更新文本
        await expect(
          repo.createManyIgnoreDuplicates({
            data: { appId: 'bad-id', textList: ['guide'] }
          })
        ).rejects.toThrow();
        await expect(
          repo.updateTextById({
            id: createEntityId(),
            appId: appId1,
            data: { text: '' }
          })
        ).rejects.toThrow();

        // 1. 批量创建：批内去重并返回真实插入数量
        const firstInsert = await repo.createManyIgnoreDuplicates({
          data: {
            appId: appId1.toUpperCase(),
            textList: ['A+B', 'A+B', 'ABC', 'A+B 使用方式', 'foo(bar)?[1].*']
          }
        });
        expect(firstInsert).toBe(4);
        expect(await repo.countByAppId({ appId: appId1.toUpperCase(), useReadReplica: true })).toBe(
          4
        );

        if (ctx.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<
            ChatInputGuideMongoDoc,
            Model<ChatInputGuideMongoDoc>
          >(chatInputGuideMongoCollection);
          // 核对底层 MongoDB BSON 类型：ObjectId、无 __v
          const rawOne = await model.collection.findOne({
            appId: new Types.ObjectId(appId1),
            text: 'A+B'
          });
          expect(rawOne?._id).toBeInstanceOf(Types.ObjectId);
          expect(rawOne?.appId).toBeInstanceOf(Types.ObjectId);
          expect(Object.hasOwn(rawOne!, '__v')).toBe(false);
        } else {
          // OceanBase 验证长文本（>10KB，仅末尾差异）通过 text_sha256 区分且去重
          const longPrefix = 'x'.repeat(12_000);
          const longA = `${longPrefix}-A`;
          const longB = `${longPrefix}-B`;
          const longAppId = createEntityId();
          expect(
            await repo.createManyIgnoreDuplicates({
              data: { appId: longAppId, textList: [longA, longB, longA] }
            })
          ).toBe(2);
          const longItems = await repo.findRecentByAppId({ appId: longAppId, limit: 10 });
          expect(longItems).toHaveLength(2);
          await expect(
            repo.updateTextById({
              id: longItems[0]!._id,
              appId: longAppId,
              data: { text: longItems[1]!.text }
            })
          ).rejects.toBeInstanceOf(DbUniqueConflictError);
        }

        // 2. 再次批量写入：忽略已存在重复项，只计数新增项
        const secondInsert = await repo.createManyIgnoreDuplicates({
          data: {
            appId: appId1,
            textList: ['A+B', '新增引导词', 'ABC', 'a+b 小写变体']
          }
        });
        expect(secondInsert).toBe(2);
        expect(await repo.countByAppId({ appId: appId1 })).toBe(6);

        // 全部重复时返回 0
        expect(
          await repo.createManyIgnoreDuplicates({
            data: { appId: appId1, textList: ['A+B', 'ABC'] }
          })
        ).toBe(0);

        // 跨应用允许相同 text
        expect(
          await repo.createManyIgnoreDuplicates({
            data: { appId: appId2, textList: ['A+B', '其他应用引导词'] }
          })
        ).toBe(2);

        // 3. 分页与大小写不敏感字面子串匹配（特殊正则字符必须安全转义）
        const pageAll = await repo.findPage({
          appId: appId1.toUpperCase(),
          offset: 1,
          limit: 2,
          useReadReplica: true
        });
        expect(pageAll.total).toBe(6);
        expect(pageAll.list).toHaveLength(2);
        expect(pageAll.list.every((item) => item.appId === appId1)).toBe(true);

        const searchPlus = await repo.findPage({
          appId: appId1,
          searchKey: 'a+b'
        });
        expect(searchPlus.total).toBe(3);
        expect(searchPlus.list.map((item) => item.text).sort()).toEqual([
          'A+B',
          'A+B 使用方式',
          'a+b 小写变体'
        ]);

        const searchMeta = await repo.findRecentByAppId({
          appId: appId1,
          searchKey: 'FOO(BAR)?[1].*',
          limit: 6,
          useReadReplica: true
        });
        expect(searchMeta.map((item) => item.text)).toEqual(['foo(bar)?[1].*']);

        // 4. 按 { _id, appId } 更新与跨应用隔离
        const targetId = searchMeta[0]!._id;
        expect(
          await repo.updateTextById({
            id: targetId.toUpperCase(),
            appId: appId1.toUpperCase(),
            data: { text: '已更新的引导词' }
          })
        ).toEqual({ matchedCount: 1, modifiedCount: 1 });
        expect(
          await repo.updateTextById({
            id: targetId,
            appId: appId1,
            data: { text: '已更新的引导词' }
          })
        ).toEqual({ matchedCount: 1, modifiedCount: 0 });
        expect(
          await repo.updateTextById({
            id: targetId,
            appId: appId2,
            data: { text: '越权篡改' }
          })
        ).toEqual({ matchedCount: 0, modifiedCount: 0 });
        expect(
          await repo.updateTextById({
            id: 'bad-id',
            appId: appId1,
            data: { text: '无效 ID' }
          })
        ).toEqual({ matchedCount: 0, modifiedCount: 0 });

        // 5. 按 IDs 删除（过滤非法 ID、去重、跨应用隔离）及全量按 appId 删除
        const app2Items = await repo.findRecentByAppId({ appId: appId2 });
        expect(
          await repo.deleteByIds({
            appId: appId1.toUpperCase(),
            ids: [targetId.toUpperCase(), targetId, app2Items[0]!._id, 'invalid-id']
          })
        ).toBe(1);
        expect(await repo.countByAppId({ appId: appId1 })).toBe(5);
        expect(await repo.countByAppId({ appId: appId2 })).toBe(2);

        expect(await repo.deleteByAppId({ appId: appId1.toUpperCase() })).toBe(5);
        expect(await repo.countByAppId({ appId: appId1 })).toBe(0);
        expect(await repo.countByAppId({ appId: appId2 })).toBe(2);
      });

      it('matches MongoDB /i Unicode 14.0.0 case folding and literal metacharacters identically across findPage and findRecentByAppId', async () => {
        const appId = createEntityId();
        const guides = [
          'İstanbul guide',
          'ΚΟΣΜΟΣ guide',
          'London guide',
          'a+b[1](x).?*^$\\!%_ guide'
        ];
        expect(
          await repo.createManyIgnoreDuplicates({
            data: { appId, textList: guides }
          })
        ).toBe(4);

        const cases: ReadonlyArray<{ searchKey: string; expected: readonly string[] }> = [
          { searchKey: 'İstanbul', expected: ['İstanbul guide'] },
          { searchKey: 'ΚΟΣΜΟΣ', expected: ['ΚΟΣΜΟΣ guide'] },
          { searchKey: 'London', expected: ['London guide'] },
          // 土耳其语 İ 不得与 ASCII i 互折（SQL LOWER 会误匹配）
          { searchKey: 'istanbul', expected: [] },
          // 希腊语 Σ/ς/σ 同属一个 Unicode 14.0.0 简单折合等价类
          { searchKey: 'κοσμος', expected: ['ΚΟΣΜΟΣ guide'] },
          { searchKey: 'ΚΟΣΜΟς', expected: ['ΚΟΣΜΟΣ guide'] },
          { searchKey: 'london', expected: ['London guide'] },
          // 正则与 LIKE 元字符（含单反斜杠）按字面量匹配
          { searchKey: '+', expected: ['a+b[1](x).?*^$\\!%_ guide'] },
          { searchKey: '[1]', expected: ['a+b[1](x).?*^$\\!%_ guide'] },
          { searchKey: '\\!%_', expected: ['a+b[1](x).?*^$\\!%_ guide'] }
        ];

        for (const testCase of cases) {
          const page = await repo.findPage({ appId, searchKey: testCase.searchKey });
          expect(page.total, `findPage total for "${testCase.searchKey}"`).toBe(
            testCase.expected.length
          );
          expect(
            page.list.map((item) => item.text),
            `findPage list for "${testCase.searchKey}"`
          ).toEqual(testCase.expected);

          // limit: 1 在筛选之后生效，确保即使最新行不匹配仍能返回命中记录
          const recent = await repo.findRecentByAppId({
            appId,
            searchKey: testCase.searchKey,
            limit: 1
          });
          expect(
            recent.map((item) => item.text),
            `findRecentByAppId for "${testCase.searchKey}"`
          ).toEqual(testCase.expected);
        }

        // 验证筛选发生在计数与分页之前
        const pagedFiltered = await repo.findPage({
          appId,
          searchKey: 'guide',
          offset: 1,
          limit: 2
        });
        expect(pagedFiltered.total).toBe(4);
        expect(pagedFiltered.list).toHaveLength(2);
      });

      it('handles multi-chunk batch inserts (>500) with duplicates and preserves error propagation', async () => {
        const appId = createEntityId();

        await repo.createManyIgnoreDuplicates({
          data: {
            appId,
            textList: ['bulk-0', 'bulk-10', `bulk-${DEFAULT_MONGO_INSERT_CHUNK_SIZE + 2}`]
          }
        });

        const largeBatch = [
          ...Array.from(
            { length: DEFAULT_MONGO_INSERT_CHUNK_SIZE + 10 },
            (_, idx) => `bulk-${idx}`
          ),
          'bulk-1',
          'bulk-2'
        ];
        const inserted = await repo.createManyIgnoreDuplicates({
          data: { appId, textList: largeBatch }
        });
        expect(inserted).toBe(DEFAULT_MONGO_INSERT_CHUNK_SIZE + 10 - 3);
        expect(await repo.countByAppId({ appId })).toBe(DEFAULT_MONGO_INSERT_CHUNK_SIZE + 10);

        if (ctx.dialect !== 'mongo') {
          return;
        }

        const model = getDbRuntime().bindMongoModel<
          ChatInputGuideMongoDoc,
          Model<ChatInputGuideMongoDoc>
        >(chatInputGuideMongoCollection);

        // 非重复键异常（例如网络/校验/混合 writeErrors 含非 11000 或 writeConcernErrors）严禁被静默吞掉
        const insertManySpy = vi.spyOn(model, 'insertMany');
        try {
          insertManySpy.mockRejectedValueOnce(new Error('Simulated network write failure'));
          await expect(
            repo.createManyIgnoreDuplicates({
              data: { appId, textList: ['should-throw-network'] }
            })
          ).rejects.toThrow('Simulated network write failure');

          insertManySpy.mockRejectedValueOnce({
            code: 11000,
            writeErrors: [{ err: { code: 11000 } }, { err: { code: 121 } }]
          });
          await expect(
            repo.createManyIgnoreDuplicates({
              data: { appId, textList: ['dup', 'doc-validation-err'] }
            })
          ).rejects.toMatchObject({ code: 11000 });

          insertManySpy.mockRejectedValueOnce({
            code: 11000,
            writeErrors: [{ err: { code: 11000 } }],
            result: {
              insertedCount: 0,
              getWriteConcernError: () => ({
                code: 64,
                errmsg: 'waiting for replication timed out'
              })
            }
          });
          await expect(
            repo.createManyIgnoreDuplicates({
              data: { appId, textList: ['write-concern-err'] }
            })
          ).rejects.toMatchObject({ code: 11000 });

          // 活跃事务内并发命中 (appId, text) 唯一冲突须转为可重试 DbTransactionConflictError（不抛不可重试的 DbUniqueConflictError）
          insertManySpy.mockRejectedValueOnce({
            code: 11000,
            writeErrors: [{ err: { code: 11000, keyPattern: { appId: 1, text: 1 } } }]
          });
          await expect(
            runInTransaction(
              async (tx) =>
                repo.createManyIgnoreDuplicates({
                  data: { appId, textList: ['concurrent-tx-race'] },
                  tx
                }),
              { maxConflictRetries: 0 }
            )
          ).rejects.toBeInstanceOf(DbTransactionConflictError);
        } finally {
          insertManySpy.mockRestore();
        }
      });

      it('maps update unique conflict to DbUniqueConflictError (non-tx & active-tx without reusing aborted tx)', async () => {
        const appId = createEntityId();
        await repo.createManyIgnoreDuplicates({
          data: { appId, textList: ['guide-alpha', 'guide-beta'] }
        });
        const items = await repo.findRecentByAppId({ appId });
        const betaItem = items.find((item) => item.text === 'guide-beta')!;

        // 1. 非事务更新冲突 -> DbUniqueConflictError
        let nonTxError: unknown;
        try {
          await repo.updateTextById({
            id: betaItem._id,
            appId,
            data: { text: 'guide-alpha' }
          });
        } catch (error) {
          nonTxError = error;
        }
        expect(nonTxError).toBeInstanceOf(DbUniqueConflictError);
        if (nonTxError instanceof DbUniqueConflictError) {
          expect(nonTxError.code).toBe('DB_UNIQUE_CONFLICT');
          expect(nonTxError.table).toBe(ChatInputGuideCollectionName);
        }

        // 2. 活跃事务内更新命中唯一冲突：中止事务并立即抛 DbUniqueConflictError，绝不复用已中止 tx
        await expect(
          runInTransaction(async (tx) => {
            await repo.createManyIgnoreDuplicates({
              data: { appId, textList: ['guide-in-tx-temp'] },
              tx
            });
            await repo.updateTextById({
              id: betaItem._id,
              appId,
              data: { text: 'guide-alpha' },
              tx
            });
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);

        const afterRollback = await repo.findRecentByAppId({ appId });
        expect(afterRollback.map((item) => item.text).sort()).toEqual([
          'guide-alpha',
          'guide-beta'
        ]);
      });

      it('fails fast on corrupted single rows (parseRepoRow) and warns-and-skips corrupted rows in lists while normalizing legacy nulls', async () => {
        const appId = createEntityId();
        const appMissingId = createEntityId();
        const nullTextId = createEntityId();
        const missingTextId = createEntityId();
        const validId = createEntityId();
        const corruptedId = createEntityId();

        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: ChatInputGuideCollectionName,
                row: {
                  _id: new Types.ObjectId(nullTextId),
                  appId: new Types.ObjectId(appId),
                  text: null,
                  __v: 0
                }
              }
            : {
                table: ChatInputGuideTableName,
                row: {
                  _id: nullTextId,
                  app_id: appId,
                  text: null
                }
              }
        );
        // 唯一索引将缺失字段与 null 均视作 NULL，因此将第二条缺失 text 样本放在独立 appId 下验证。
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: ChatInputGuideCollectionName,
                row: {
                  _id: new Types.ObjectId(missingTextId),
                  appId: new Types.ObjectId(appMissingId)
                }
              }
            : {
                table: ChatInputGuideTableName,
                row: {
                  _id: missingTextId,
                  app_id: appMissingId,
                  text: null
                }
              }
        );
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: ChatInputGuideCollectionName,
                row: {
                  _id: new Types.ObjectId(validId),
                  appId: new Types.ObjectId(appId),
                  text: 'healthy-guide'
                }
              }
            : {
                table: ChatInputGuideTableName,
                row: {
                  _id: validId,
                  app_id: appId,
                  text: 'healthy-guide'
                }
              }
        );
        if (ctx.dialect === 'mongo') {
          await ctx.insertRawRow({
            table: ChatInputGuideCollectionName,
            row: {
              _id: new Types.ObjectId(corruptedId),
              appId: new Types.ObjectId(appId),
              text: { bad: 'not-a-string' }
            }
          });
        }

        // 单行读取解析边界：对非字符串损坏记录 Fail-Fast 抛 DbRecordCorruptedError
        expect(() =>
          parseRepoRow({
            table: ctx.dialect === 'mongo' ? ChatInputGuideCollectionName : ChatInputGuideTableName,
            schema: ChatInputGuideReadSchema,
            row: {
              _id: ctx.dialect === 'mongo' ? new Types.ObjectId(corruptedId) : corruptedId,
              appId: ctx.dialect === 'mongo' ? new Types.ObjectId(appId) : appId,
              text: 12345
            }
          })
        ).toThrow(DbRecordCorruptedError);

        // 缺失 text 的历史记录归一为 ''
        expect(await repo.findPage({ appId: appMissingId })).toEqual({
          total: 1,
          list: [{ _id: missingTextId, appId: appMissingId, text: '' }]
        });

        // 列表查询边界：历史 null text 归一为 ''；Mongo 损坏行 Warn & Skip 不阻断列表
        const errorSpy = vi.spyOn(getDbRuntime().getLogger(), 'error');
        try {
          const page = await repo.findPage({ appId });
          expect(page.total).toBe(ctx.dialect === 'mongo' ? 3 : 2);
          expect(page.list).toHaveLength(2);
          expect(page.list).toEqual(
            expect.arrayContaining([
              { _id: validId, appId, text: 'healthy-guide' },
              { _id: nullTextId, appId, text: '' }
            ])
          );

          const recent = await repo.findRecentByAppId({ appId });
          expect(recent).toEqual(
            expect.arrayContaining([
              { _id: validId, appId, text: 'healthy-guide' },
              { _id: nullTextId, appId, text: '' }
            ])
          );
          if (ctx.dialect === 'mongo') {
            expect(errorSpy).toHaveBeenCalledTimes(2);
          }
        } finally {
          errorSpy.mockRestore();
        }
      });

      it('commits with afterCommit, safely runs createManyIgnoreDuplicates and runReadPair inside active tx, and rolls back on error', async () => {
        const appId = createEntityId();

        await repo.createManyIgnoreDuplicates({
          data: { appId, textList: ['existing-before-tx'] }
        });

        if (ctx.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<
            ChatInputGuideMongoDoc,
            Model<ChatInputGuideMongoDoc>
          >(chatInputGuideMongoCollection);
          // 1. 普通非事务 ClientSession（inTransaction === false）透传
          const plainSession = await model.db.startSession();
          try {
            const { session: nonTxSession } = createManagedDbSession({
              dialect: 'mongo',
              datasource: 'main',
              nativeTx: plainSession
            });
            expect(
              await repo.createManyIgnoreDuplicates({
                data: { appId, textList: ['existing-before-tx', 'plain-session-item'] },
                tx: nonTxSession
              })
            ).toBe(1);
            expect(await repo.countByAppId({ appId, tx: nonTxSession })).toBe(2);
          } finally {
            await plainSession.endSession();
          }
        } else {
          // OceanBase 下无需普通会话，直接保持同口径 2 条基线以与后续事务断言对齐
          await repo.createManyIgnoreDuplicates({
            data: { appId, textList: ['existing-before-tx', 'plain-session-item'] }
          });
        }

        // 2. 活跃事务：createManyIgnoreDuplicates 对已存在项先排查不触发 E11000 中止，runReadPair（findPage）串行读己之写，afterCommit 顺序触发
        const events: string[] = [];
        await runInTransaction(async (tx) => {
          const insertedInTx = await repo.createManyIgnoreDuplicates({
            data: {
              appId,
              textList: ['existing-before-tx', 'tx-committed-1', 'tx-committed-2', 'tx-committed-1']
            },
            tx
          });
          expect(insertedInTx).toBe(2);

          // 活跃事务内并发安全（runReadPair 强制串行化 + 忽略 useReadReplica 走主库读己之写）
          const pageInTx = await repo.findPage({
            appId,
            offset: 0,
            limit: 10,
            tx,
            useReadReplica: true
          });
          expect(pageInTx.total).toBe(4);
          expect(pageInTx.list.slice(0, 2).map((item) => item.text)).toEqual([
            'tx-committed-2',
            'tx-committed-1'
          ]);

          tx.afterCommit(() => {
            events.push(`committed:${appId}`);
          });
        });

        expect(events).toEqual([`committed:${appId}`]);
        expect(await repo.countByAppId({ appId })).toBe(4);

        // 3. 活跃事务异常回滚：全部写入撤销，afterCommit 不触发
        const abortedHook = vi.fn();
        await expect(
          runInTransaction(async (tx) => {
            await repo.createManyIgnoreDuplicates({
              data: { appId, textList: ['tx-rolled-back'] },
              tx
            });
            await repo.deleteByAppId({ appId, tx });
            tx.afterCommit(abortedHook);
            throw new Error('simulated chatInputGuide tx failure');
          })
        ).rejects.toThrow('simulated chatInputGuide tx failure');

        expect(abortedHook).not.toHaveBeenCalled();
        expect(await repo.countByAppId({ appId })).toBe(4);

        if (ctx.dialect !== 'mongo') {
          const longDup = `${'z'.repeat(12_000)}-dup-tx`;
          await repo.createManyIgnoreDuplicates({ data: { appId, textList: [longDup] } });
          const txInserted = await runInTransaction(async (tx) =>
            repo.createManyIgnoreDuplicates({
              data: { appId, textList: [longDup, `${longDup}-new`] },
              tx
            })
          );
          expect(txInserted).toBe(1);
          return;
        }

        const model = getDbRuntime().bindMongoModel<
          ChatInputGuideMongoDoc,
          Model<ChatInputGuideMongoDoc>
        >(chatInputGuideMongoCollection);

        // 4. 真实 MongoDB insertMany E11000 回放至活跃事务分支：
        //    - 普通文本与含未转义双引号文本（How many cm in 12"?）命中 appId_1_text_1 -> 均转 DbTransactionConflictError；
        //    - 主键 `_id_` 重复键 -> 保持 DbUniqueConflictError（不可误判为业务键竞争）。
        const quoteText = 'How many cm in 12"?';
        const seededId = new Types.ObjectId();
        await ctx.insertRawRow({
          table: ChatInputGuideCollectionName,
          row: { _id: seededId, appId: new Types.ObjectId(appId), text: quoteText }
        });

        for (const dupText of ['existing-before-tx', quoteText]) {
          let realInsertManyBusinessErr: unknown;
          try {
            await model.insertMany([{ appId: new Types.ObjectId(appId), text: dupText }], {
              ordered: true
            });
          } catch (err) {
            realInsertManyBusinessErr = err;
          }
          expect(realInsertManyBusinessErr).toBeDefined();

          const insertSpy = vi
            .spyOn(model, 'insertMany')
            .mockRejectedValueOnce(realInsertManyBusinessErr);
          try {
            await expect(
              runInTransaction(
                async (tx) => {
                  await repo.createManyIgnoreDuplicates({
                    data: { appId, textList: [`race-${dupText}`] },
                    tx
                  });
                },
                { maxConflictRetries: 0 }
              )
            ).rejects.toBeInstanceOf(DbTransactionConflictError);
          } finally {
            insertSpy.mockRestore();
          }
        }

        let realInsertManyIdErr: unknown;
        try {
          await model.insertMany(
            [{ _id: seededId, appId: new Types.ObjectId(appId), text: 'different-text-for-pk' }],
            { ordered: true }
          );
        } catch (err) {
          realInsertManyIdErr = err;
        }
        expect(realInsertManyIdErr).toBeDefined();

        const idInsertSpy = vi
          .spyOn(model, 'insertMany')
          .mockRejectedValueOnce(realInsertManyIdErr);
        try {
          await expect(
            runInTransaction(
              async (tx) => {
                await repo.createManyIgnoreDuplicates({
                  data: { appId, textList: ['race-pk-conflict'] },
                  tx
                });
              },
              { maxConflictRetries: 0 }
            )
          ).rejects.toBeInstanceOf(DbUniqueConflictError);
        } finally {
          idInsertSpy.mockRestore();
        }
      });

      it('uses fg_chat_input_guide_app_id index in live SeekDB EXPLAIN plans', async () => {
        if (ctx.dialect !== 'oceanbase') {
          return;
        }
        const obDb = getOceanBaseExecutor({ runtime: getDbRuntime() });
        const targetAppId = createEntityId();
        const noise = Array.from({ length: 240 }, (_, i) => ({
          _id: createEntityId(),
          app_id: i < 40 ? targetAppId : createEntityId(),
          text: `noise-guide-${i}`
        }));
        await obDb.insertInto(ChatInputGuideTableName).values(noise).execute();
        await sql.raw(`ANALYZE TABLE \`${ChatInputGuideTableName}\``).execute(obDb);

        const runtime = getDbRuntime();
        const pagePlans = await captureOceanBaseExplainPlans({
          db: obDb,
          runtime,
          requireNonEmpty: true,
          run: () => repo.findPage({ appId: targetAppId, offset: 0, limit: 20 })
        });
        expect(pagePlans).toHaveLength(2);
        for (const plan of pagePlans) {
          expect(plan).toMatch(/chat_input_guides\(fg_chat_input_guide_app_id(?:,Reverse)?\)/);
          expect(plan).not.toMatch(/TABLE FULL SCAN\s*\|\s*chat_input_guides/);
        }

        const [recentPlan] = await captureOceanBaseExplainPlans({
          db: obDb,
          runtime,
          requireNonEmpty: true,
          run: () => repo.findRecentByAppId({ appId: targetAppId, limit: 10 })
        });
        expect(recentPlan).toMatch(/chat_input_guides\(fg_chat_input_guide_app_id(?:,Reverse)?\)/);
        expect(recentPlan).not.toMatch(/TABLE FULL SCAN\s*\|\s*chat_input_guides/);

        // 带 searchKey 时仍走 app_id 前导索引范围扫描 + REGEXP_LIKE 残差过滤
        // （COUNT(*) 无排序要求，SeekDB 可能选择 fg_chat_input_guide_app_id 或 fg_input_guide_app_text_sha）
        const [searchCountPlan, searchListPlan] = await captureOceanBaseExplainPlans({
          db: obDb,
          runtime,
          requireNonEmpty: true,
          run: () =>
            repo.findPage({
              appId: targetAppId,
              searchKey: 'noise-guide-1',
              offset: 0,
              limit: 20
            })
        });
        expect(searchCountPlan).toMatch(
          /chat_input_guides\((?:fg_chat_input_guide_app_id(?:,Reverse)?|fg_input_guide_app_text_sha)\)/
        );
        expect(searchCountPlan).not.toMatch(/TABLE FULL SCAN\s*\|\s*chat_input_guides/);
        expect(searchCountPlan).toContain('REGEXP_LIKE');

        expect(searchListPlan).toMatch(
          /chat_input_guides\(fg_chat_input_guide_app_id(?:,Reverse)?\)/
        );
        expect(searchListPlan).not.toMatch(/TABLE FULL SCAN\s*\|\s*chat_input_guides/);
        expect(searchListPlan).toContain('REGEXP_LIKE');

        const [searchRecentPlan] = await captureOceanBaseExplainPlans({
          db: obDb,
          runtime,
          requireNonEmpty: true,
          run: () =>
            repo.findRecentByAppId({
              appId: targetAppId,
              searchKey: 'noise-guide-1',
              limit: 10
            })
        });
        expect(searchRecentPlan).toMatch(
          /chat_input_guides\(fg_chat_input_guide_app_id(?:,Reverse)?\)/
        );
        expect(searchRecentPlan).not.toMatch(/TABLE FULL SCAN\s*\|\s*chat_input_guides/);
        expect(searchRecentPlan).toContain('REGEXP_LIKE');
      });
    });
  }
});

describe('ChatInputGuideRepository MongoDB legacy upgrade indexes, query plans & OceanBase mixed mode', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('upgrades legacy chat_input_guides unique index in place with zero drift and hits IXSCAN on appId_1_text_1', async () => {
    const harness = await createMongoTestHarness({ collections: [] });

    try {
      const db = harness.client.connection.db;
      expect(db).toBeDefined();
      if (db === undefined) {
        return;
      }

      // 1. 模拟旧版 inputGuide/schema.ts 预置存量文档（含 __v: 0）并验证存量唯一索引原地只增升级
      const collection = db.collection(ChatInputGuideCollectionName);
      const legacyAppId = createEntityId();
      const legacyDocId = createEntityId();
      await collection.insertOne({
        _id: new Types.ObjectId(legacyDocId),
        appId: new Types.ObjectId(legacyAppId),
        text: 'legacy-guide-question',
        __v: 0
      });

      const { report: syncReport, liveIndexes: afterIndexes } =
        await assertLegacyMongoIndexUpgradeInPlace({
          client: harness.client,
          collection: chatInputGuideMongoCollection,
          legacyIndexes: [{ key: { appId: 1, text: 1 }, options: { unique: true } }],
          expectedCreatedIndexNames: ['fg_chat_input_guide_app_id']
        });
      expect(syncReport.created).toEqual([
        { collection: ChatInputGuideCollectionName, indexName: 'fg_chat_input_guide_app_id' }
      ]);
      expect(syncReport.skippedExisting.map((item) => item.matchedLiveName)).toEqual([
        'appId_1_text_1'
      ]);

      const inspect = await inspectMongoIndexes({
        client: harness.client,
        collections: [chatInputGuideMongoCollection]
      });
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);
      expect(inspect.extraManagedIndexes).toEqual([]);

      expect(afterIndexes.length).toBe(3);
      const uniqueIndex = afterIndexes.find((idx) => idx.name === 'appId_1_text_1');
      expect(uniqueIndex?.key).toEqual({ appId: 1, text: 1 });
      expect(uniqueIndex?.unique).toBe(true);
      const sortIndex = afterIndexes.find((idx) => idx.name === 'fg_chat_input_guide_app_id');
      expect(sortIndex?.key).toEqual({ appId: 1, _id: -1 });

      const repo = injectRepo(ChatInputGuideRepoToken);
      expect(await repo.findPage({ appId: legacyAppId })).toEqual({
        total: 1,
        list: [{ _id: legacyDocId, appId: legacyAppId, text: 'legacy-guide-question' }]
      });

      // 3. 写入多应用样本并捕获真实仓储 Query 验证显式投影、排序副键与 explain 索引命中
      const targetAppId = createEntityId();
      await collection.insertMany(
        Array.from({ length: 60 }, (_, index) => ({
          _id: new Types.ObjectId(),
          appId: new Types.ObjectId(index < 12 ? targetAppId : createEntityId()),
          text: `sample-guide-${index}`
        }))
      );

      const model = harness.getModel(chatInputGuideMongoCollection);
      const findSpy = vi.spyOn(model, 'find');
      const countSpy = vi.spyOn(model, 'countDocuments');
      let capturedPageFindQuery: ReturnType<typeof model.find> | undefined;
      let capturedRecentFindQuery: ReturnType<typeof model.find> | undefined;
      let capturedCountQuery: ReturnType<typeof model.countDocuments> | undefined;

      try {
        await repo.findPage({ appId: targetAppId, searchKey: 'sample-guide', offset: 0, limit: 5 });
        const pageFindResult = findSpy.mock.results[0];
        if (pageFindResult?.type === 'return') {
          capturedPageFindQuery = pageFindResult.value;
        }
        const countResult = countSpy.mock.results[0];
        if (countResult?.type === 'return') {
          capturedCountQuery = countResult.value;
        }

        await repo.findRecentByAppId({ appId: targetAppId, searchKey: 'sample', limit: 6 });
        const recentFindResult = findSpy.mock.results[1];
        if (recentFindResult?.type === 'return') {
          capturedRecentFindQuery = recentFindResult.value;
        }
      } finally {
        findSpy.mockRestore();
        countSpy.mockRestore();
      }

      expect(capturedPageFindQuery).toBeDefined();
      expect(capturedPageFindQuery!.projection()).toEqual({ _id: 1, appId: 1, text: 1 });
      expect(capturedPageFindQuery!.getOptions().sort).toEqual({ _id: -1 });

      expect(capturedRecentFindQuery).toBeDefined();
      expect(capturedRecentFindQuery!.projection()).toEqual({ _id: 1, appId: 1, text: 1 });
      expect(capturedRecentFindQuery!.getOptions().sort).toEqual({ _id: -1 });
      expect(capturedRecentFindQuery!.getOptions().limit).toBe(6);

      expect(capturedCountQuery).toBeDefined();

      const pagePlan = inspectMongoExplainResult(
        await capturedPageFindQuery!.clone().explain('executionStats')
      );
      expect(pagePlan.hasCollscan).toBe(false);
      expect(pagePlan.hasSort).toBe(false);
      expect(pagePlan.usesIndex('fg_chat_input_guide_app_id')).toBe(true);

      const recentPlan = inspectMongoExplainResult(
        await capturedRecentFindQuery!.clone().explain('executionStats')
      );
      expect(recentPlan.hasCollscan).toBe(false);
      expect(recentPlan.hasSort).toBe(false);
      expect(recentPlan.usesIndex('fg_chat_input_guide_app_id')).toBe(true);
    } finally {
      await harness.close();
    }
  });
});
