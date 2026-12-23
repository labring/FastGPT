import { sql, type CompiledQuery } from 'kysely';
import { Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { hashStr } from '@fastgpt/global/common/string/tools';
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
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  createOceanBaseExplainCapture,
  inspectMongoExplainResult,
  withOceanBaseQueryInterceptor,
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
    const hasParam = (params: readonly unknown[], target: string) =>
      params.some(
        (param) =>
          param === target || (Buffer.isBuffer(param) && param.equals(Buffer.from(target, 'utf8')))
      );
    const { db, queries } = createMockOceanBaseKysely((q) => {
      if (q.sql.startsWith('select')) {
        return { rows: [] };
      }
      if (q.sql.startsWith('insert into')) {
        if (!batchAttempted && hasParam(q.parameters, 'dup') && hasParam(q.parameters, 'fresh')) {
          batchAttempted = true;
          throw Object.assign(
            new Error("Duplicate entry 'hash' for key 'fg_input_guide_app_text_sha'"),
            { code: 'ER_DUP_ENTRY', errno: 1062 }
          );
        }
        if (hasParam(q.parameters, 'dup')) {
          throw Object.assign(
            new Error("Duplicate entry 'hash' for key 'fg_input_guide_app_text_sha'"),
            { code: 'ER_DUP_ENTRY', errno: 1062 }
          );
        }
        if (hasParam(q.parameters, 'too-long')) {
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
    oceanBaseDdls: [CHAT_INPUT_GUIDE_OCEANBASE_DDL]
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

        const { captureNonTx, captureRolledBackTx, explainQueries } = createOceanBaseExplainCapture(
          {
            executor: obDb,
            repoToken: ChatInputGuideRepoToken
          }
        );

        const pageExplain = await explainQueries(
          await captureNonTx(() => repo.findPage({ appId: targetAppId, offset: 0, limit: 20 }))
        );
        expect(pageExplain).toHaveLength(2);
        for (const entry of pageExplain) {
          expect(entry.plan, entry.sql).toMatch(
            /chat_input_guides\((?:fg_chat_input_guide_app_id(?:,Reverse)?|fg_input_guide_app_text_sha)\)/
          );
          expect(entry.plan, entry.sql).not.toMatch(/TABLE FULL SCAN/i);
        }

        const countExplain = await explainQueries(
          await captureNonTx(() => repo.countByAppId({ appId: targetAppId }))
        );
        expect(countExplain).toHaveLength(1);
        expect(countExplain[0]?.plan, countExplain[0]?.sql).toMatch(
          /chat_input_guides\((?:fg_chat_input_guide_app_id(?:,Reverse)?|fg_input_guide_app_text_sha)\)/
        );
        expect(countExplain[0]?.plan, countExplain[0]?.sql).not.toMatch(/TABLE FULL SCAN/i);

        const recentExplain = await explainQueries(
          await captureNonTx(() => repo.findRecentByAppId({ appId: targetAppId, limit: 10 }))
        );
        expect(recentExplain).toHaveLength(1);
        expect(recentExplain[0]?.plan, recentExplain[0]?.sql).toMatch(
          /chat_input_guides\(fg_chat_input_guide_app_id(?:,Reverse)?\)/
        );
        expect(recentExplain[0]?.plan, recentExplain[0]?.sql).not.toMatch(/TABLE FULL SCAN/i);

        // 带 searchKey 时仍走 app_id 前导索引范围扫描 + REGEXP_LIKE 残差过滤
        // （COUNT(*) 无排序要求，SeekDB 可能选择 fg_chat_input_guide_app_id 或 fg_input_guide_app_text_sha）
        const [searchCountExplain, searchListExplain] = await explainQueries(
          await captureNonTx(() =>
            repo.findPage({
              appId: targetAppId,
              searchKey: 'noise-guide-1',
              offset: 0,
              limit: 20
            })
          )
        );
        expect(searchCountExplain?.plan, searchCountExplain?.sql).toMatch(
          /chat_input_guides\((?:fg_chat_input_guide_app_id(?:,Reverse)?|fg_input_guide_app_text_sha)\)/
        );
        expect(searchCountExplain?.plan, searchCountExplain?.sql).not.toMatch(/TABLE FULL SCAN/i);
        expect(searchCountExplain?.plan, searchCountExplain?.sql).toContain('REGEXP_LIKE');

        expect(searchListExplain?.plan, searchListExplain?.sql).toMatch(
          /chat_input_guides\(fg_chat_input_guide_app_id(?:,Reverse)?\)/
        );
        expect(searchListExplain?.plan, searchListExplain?.sql).not.toMatch(/TABLE FULL SCAN/i);
        expect(searchListExplain?.plan, searchListExplain?.sql).toContain('REGEXP_LIKE');

        const searchRecentExplain = await explainQueries(
          await captureNonTx(() =>
            repo.findRecentByAppId({
              appId: targetAppId,
              searchKey: 'noise-guide-1',
              limit: 10
            })
          )
        );
        expect(searchRecentExplain).toHaveLength(1);
        expect(searchRecentExplain[0]?.plan, searchRecentExplain[0]?.sql).toMatch(
          /chat_input_guides\(fg_chat_input_guide_app_id(?:,Reverse)?\)/
        );
        expect(searchRecentExplain[0]?.plan, searchRecentExplain[0]?.sql).not.toMatch(
          /TABLE FULL SCAN/i
        );
        expect(searchRecentExplain[0]?.plan, searchRecentExplain[0]?.sql).toContain('REGEXP_LIKE');

        // 写/删路径（命中真实噪声行并在事务结束时回滚）
        const createDedupExplain = await explainQueries(
          await captureRolledBackTx((tx) =>
            repo.createManyIgnoreDuplicates({
              data: { appId: targetAppId, textList: ['noise-guide-0', 'explain-new-guide'] },
              tx
            })
          )
        );
        expect(createDedupExplain).toHaveLength(1);
        expect(createDedupExplain[0]?.plan, createDedupExplain[0]?.sql).toMatch(
          /chat_input_guides\(fg_input_guide_app_text_sha\)/
        );
        expect(createDedupExplain[0]?.plan, createDedupExplain[0]?.sql).not.toMatch(
          /TABLE FULL SCAN/i
        );

        const updateExplain = await explainQueries(
          await captureRolledBackTx((tx) =>
            repo.updateTextById({
              id: noise[0]!._id,
              appId: targetAppId,
              data: { text: 'updated-explain-guide' },
              tx
            })
          )
        );
        expect(updateExplain).toHaveLength(1);
        expect(updateExplain[0]?.plan, updateExplain[0]?.sql).toMatch(
          /TABLE (?:GET|RANGE SCAN)[ \t]*\|[ \t]*chat_input_guides[ \t]*\|/i
        );
        expect(updateExplain[0]?.plan, updateExplain[0]?.sql).not.toMatch(/TABLE FULL SCAN/i);

        const deleteByIdsExplain = await explainQueries(
          await captureRolledBackTx((tx) =>
            repo.deleteByIds({
              appId: targetAppId,
              ids: [noise[0]!._id, noise[1]!._id],
              tx
            })
          )
        );
        expect(deleteByIdsExplain).toHaveLength(1);
        expect(deleteByIdsExplain[0]?.plan, deleteByIdsExplain[0]?.sql).toMatch(
          /TABLE (?:GET|RANGE SCAN)[ \t]*\|[ \t]*chat_input_guides[ \t]*\|/i
        );
        expect(deleteByIdsExplain[0]?.plan, deleteByIdsExplain[0]?.sql).not.toMatch(
          /TABLE FULL SCAN/i
        );

        const deleteByAppExplain = await explainQueries(
          await captureRolledBackTx((tx) => repo.deleteByAppId({ appId: targetAppId, tx }))
        );
        expect(deleteByAppExplain).toHaveLength(1);
        expect(deleteByAppExplain[0]?.plan, deleteByAppExplain[0]?.sql).toMatch(
          /chat_input_guides\((?:fg_chat_input_guide_app_id(?:,Reverse)?|fg_input_guide_app_text_sha)\)/
        );
        expect(deleteByAppExplain[0]?.plan, deleteByAppExplain[0]?.sql).not.toMatch(
          /TABLE FULL SCAN/i
        );
      });

      it('bounds hot single-app deleteByAppId with LIMIT 500 and preserves index scan for both tx and non-tx on OceanBase', async () => {
        if (ctx.dialect !== 'oceanbase') {
          return;
        }
        const obDb = getOceanBaseExecutor({ runtime: getDbRuntime() });
        const targetAppId = createEntityId();
        const siblingAppId = createEntityId();
        const rows = [
          ...Array.from({ length: 1001 }, (_, i) => ({
            _id: createEntityId(),
            app_id: targetAppId,
            text: `guide-batch-${i}`
          })),
          ...Array.from({ length: 10 }, (_, i) => ({
            _id: createEntityId(),
            app_id: siblingAppId,
            text: `guide-keep-${i}`
          })),
          ...Array.from({ length: 515 }, (_, i) => ({
            _id: createEntityId(),
            app_id: createEntityId(),
            text: `guide-noise-${i}`
          }))
        ];
        for (let i = 0; i < rows.length; i += 250) {
          await obDb
            .insertInto(ChatInputGuideTableName)
            .values(rows.slice(i, i + 250))
            .execute();
        }
        await sql.raw(`ANALYZE TABLE \`${ChatInputGuideTableName}\``).execute(obDb);

        const expectedPlanPattern =
          /chat_input_guides\((?:fg_chat_input_guide_app_id(?:,Reverse)?|fg_input_guide_app_text_sha)\)/;
        const { captureRolledBackTx, explainQueries } = createOceanBaseExplainCapture({
          executor: obDb,
          repoToken: ChatInputGuideRepoToken
        });

        // 1. 显式 tx：回滚事务内执行 1001 条删除（500 / 500 / 1），回滚后对完整夹具 EXPLAIN。
        const txDeletes = await captureRolledBackTx(async (tx) => {
          expect(await repo.deleteByAppId({ appId: targetAppId, tx })).toBe(1001);
        });
        expect(txDeletes).toHaveLength(3);
        for (const query of txDeletes) {
          expect(query.sql.toLowerCase()).toContain('limit ?');
          expect(query.parameters.at(-1)).toBe(500);
        }
        const txExplain = await explainQueries(txDeletes);
        for (const entry of txExplain) {
          expect(entry.plan, entry.sql).toMatch(expectedPlanPattern);
          expect(entry.plan, entry.sql).not.toMatch(/TABLE FULL SCAN/i);
        }

        // 2. 非 tx：在每批实际 DELETE 执行前捕获并 EXPLAIN，确保热门单应用在删前命中索引且无全表扫描。
        const nonTxDeletes: CompiledQuery[] = [];
        const preDeletePlans: Array<{ sql: string; plan: string }> = [];
        let deleted = 0;
        await withOceanBaseQueryInterceptor({
          runtime: getDbRuntime(),
          onQuery: async ({ query, execute }) => {
            if (query.sql.trimStart().toLowerCase().startsWith('delete from')) {
              nonTxDeletes.push(query);
              const [planEntry] = await explainQueries([query]);
              if (planEntry !== undefined) {
                preDeletePlans.push(planEntry);
              }
            }
            return execute();
          },
          run: async () => {
            deleted = await repo.deleteByAppId({ appId: targetAppId });
          }
        });

        expect(deleted).toBe(1001);
        expect(nonTxDeletes).toHaveLength(3);
        expect(preDeletePlans).toHaveLength(3);
        for (let i = 0; i < nonTxDeletes.length; i += 1) {
          expect(nonTxDeletes[i]?.sql.toLowerCase()).toContain('limit ?');
          expect(nonTxDeletes[i]?.parameters.at(-1)).toBe(500);
          expect(preDeletePlans[i]?.plan, preDeletePlans[i]?.sql).toMatch(expectedPlanPattern);
          expect(preDeletePlans[i]?.plan, preDeletePlans[i]?.sql).not.toMatch(/TABLE FULL SCAN/i);
        }
        expect(await repo.countByAppId({ appId: targetAppId })).toBe(0);
        expect(await repo.countByAppId({ appId: siblingAppId })).toBe(10);

        const totalRemaining = await obDb
          .selectFrom(ChatInputGuideTableName)
          .select((eb) => eb.fn.countAll<string>().as('cnt'))
          .executeTakeFirstOrThrow();
        expect(Number(totalRemaining.cnt)).toBe(525);
      });

      it('writes and updates backslash texts losslessly under SeekDB NO_BACKSLASH_ESCAPES enabled before writes', async () => {
        if (ctx.dialect !== 'oceanbase') {
          return;
        }
        const normalAppId = createEntityId();
        const escapeAppId = createEntityId();
        const singleText = 'guide\\path\\single';
        const batchTexts = ['batch\\one', 'batch\\two'];
        const updatedText = 'updated\\value';

        // 正常模式对照
        expect(
          await repo.createManyIgnoreDuplicates({
            data: { appId: normalAppId, textList: [singleText, ...batchTexts] }
          })
        ).toBe(3);

        // 先开启 NO_BACKSLASH_ESCAPES 再写入（单条与批量）
        await runInTransaction(
          async (tx) => {
            const txExec = getOceanBaseExecutor({ tx });
            const origMode =
              (await sql<{ mode: string }>`SELECT @@SESSION.sql_mode AS mode`.execute(txExec))
                .rows[0]?.mode ?? '';
            await sql`SET SESSION sql_mode = ${origMode ? `${origMode},NO_BACKSLASH_ESCAPES` : 'NO_BACKSLASH_ESCAPES'}`.execute(
              txExec
            );
            try {
              expect(
                await repo.createManyIgnoreDuplicates({
                  data: { appId: escapeAppId, textList: [singleText] },
                  tx
                })
              ).toBe(1);
              expect(
                await repo.createManyIgnoreDuplicates({
                  data: { appId: escapeAppId, textList: [singleText, ...batchTexts] },
                  tx
                })
              ).toBe(2);
            } finally {
              await sql`SET SESSION sql_mode = ${origMode}`.execute(txExec);
            }
          },
          { repos: [ChatInputGuideRepoToken] }
        );

        // 提交后无损回读与字节长度核验（与正常模式对照一致）
        const obDb = getOceanBaseExecutor({ runtime: getDbRuntime() });
        const [normalRaw, escapeRaw] = await Promise.all([
          sql<{ text: string; bytes: string | number; text_sha256: string }>`
            SELECT \`text\`, OCTET_LENGTH(\`text\`) AS bytes, \`text_sha256\`
            FROM \`chat_input_guides\` WHERE \`app_id\` = ${normalAppId} ORDER BY \`text\` ASC
          `.execute(obDb),
          sql<{ text: string; bytes: string | number; text_sha256: string }>`
            SELECT \`text\`, OCTET_LENGTH(\`text\`) AS bytes, \`text_sha256\`
            FROM \`chat_input_guides\` WHERE \`app_id\` = ${escapeAppId} ORDER BY \`text\` ASC
          `.execute(obDb)
        ]);
        expect(escapeRaw.rows).toEqual(normalRaw.rows);
        for (const text of [singleText, ...batchTexts]) {
          const matched = escapeRaw.rows.find((row) => row.text === text);
          expect(matched).toBeDefined();
          expect(Number(matched?.bytes)).toBe(Buffer.byteLength(text, 'utf8'));
          expect(matched?.text_sha256).toBe(hashStr(text));
        }

        const searchHit = await repo.findPage({ appId: escapeAppId, searchKey: singleText });
        expect(searchHit.total).toBe(1);
        expect(searchHit.list[0]?.text).toBe(singleText);

        // NO_BACKSLASH_ESCAPES 下条件更新同样无损
        const targetId = searchHit.list[0]!._id;
        await runInTransaction(
          async (tx) => {
            const txExec = getOceanBaseExecutor({ tx });
            const origMode =
              (await sql<{ mode: string }>`SELECT @@SESSION.sql_mode AS mode`.execute(txExec))
                .rows[0]?.mode ?? '';
            await sql`SET SESSION sql_mode = ${origMode ? `${origMode},NO_BACKSLASH_ESCAPES` : 'NO_BACKSLASH_ESCAPES'}`.execute(
              txExec
            );
            try {
              expect(
                await repo.updateTextById({
                  id: targetId,
                  appId: escapeAppId,
                  data: { text: updatedText },
                  tx
                })
              ).toEqual({ matchedCount: 1, modifiedCount: 1 });
            } finally {
              await sql`SET SESSION sql_mode = ${origMode}`.execute(txExec);
            }
          },
          { repos: [ChatInputGuideRepoToken] }
        );
        const afterUpdate = await repo.findPage({ appId: escapeAppId, searchKey: updatedText });
        expect(afterUpdate.total).toBe(1);
        expect(afterUpdate.list[0]?.text).toBe(updatedText);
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
