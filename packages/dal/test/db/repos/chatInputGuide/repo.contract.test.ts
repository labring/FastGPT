import fs from 'node:fs';
import path from 'node:path';
import { Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbRecordCorruptedError,
  DbTransactionConflictError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { DEFAULT_MONGO_INSERT_CHUNK_SIZE } from '@fastgpt/dal/db/mongo/base';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { parseRepoRow } from '@fastgpt/dal/db/parse';
import { closeDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  assertPhase1APureOceanBaseFailClosed,
  createContractBackends,
  createHybridOceanBaseMongoTestHarness,
  createMongoTestHarness,
  inspectMongoExplainResult,
  type ContractBackendContext
} from '@fastgpt/dal/db/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { ChatInputGuideRepoToken } from '@fastgpt/dal/db/repos/chatInputGuide/repo';
import { ChatInputGuideReadSchema } from '@fastgpt/dal/db/repos/chatInputGuide/repo.type';
import {
  ChatInputGuideCollectionName,
  chatInputGuideMongoCollection,
  type ChatInputGuideMongoDoc
} from '../../../../db/repos/chatInputGuide/mongo/schema';

describe('ChatInputGuideRepository Phase 1A dialect, schema purity & contract guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('keeps repo.type.ts 100% database-driver independent', () => {
    const repoTypePath = path.resolve(
      import.meta.dirname,
      '../../../../db/repos/chatInputGuide/repo.type.ts'
    );
    const source = fs.readFileSync(repoTypePath, 'utf8');

    expect(source).not.toMatch(
      /\b(mongoose|mongodb|bson|kysely|mysql2|ObjectId|ClientSession|FilterQuery)\b/i
    );
    expect(source).not.toMatch(/\$set|\$setOnInsert|\$in|\$regex/);
  });

  it('fails closed with DbConfigurationError under pure oceanbase dialect without fallbackMongo across all methods', async () => {
    const repo = injectRepo(ChatInputGuideRepoToken);
    const id = createEntityId();

    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () => repo.countByAppId({ appId: id }),
        () => repo.findPage({ appId: id }),
        () => repo.findRecentByAppId({ appId: id }),
        () => repo.createManyIgnoreDuplicates({ data: { appId: id, textList: ['hello'] } }),
        () => repo.updateTextById({ id, appId: id, data: { text: 'updated' } }),
        () => repo.deleteByIds({ appId: id, ids: [id] }),
        () => repo.deleteByAppId({ appId: id })
      ],
      expectedMessagePattern: /ChatInputGuideRepository/
    });
  });

  it('registers only mongo backend in Phase 1A even when FASTGPT_TEST_REQUIRED_OCEANBASE=1', () => {
    const backends = createContractBackends({
      mongoCollections: [chatInputGuideMongoCollection],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(backends.map((entry) => entry.name)).toEqual(['mongo']);
  });
});

describe('ChatInputGuideRepository live contract (Phase 1A MongoDB)', () => {
  // Phase 1A 显式省略 oceanBaseTables 与 oceanBaseDdls
  const backends = createContractBackends({
    mongoCollections: [chatInputGuideMongoCollection]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(ChatInputGuideRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      });

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      it('supports CRUD, deduplicated batch inserts, literal regex search, pagination, app isolation & invalid-input guards', async () => {
        const appId1 = createEntityId();
        const appId2 = createEntityId();
        const model = getDbRuntime().bindMongoModel<
          ChatInputGuideMongoDoc,
          Model<ChatInputGuideMongoDoc>
        >(chatInputGuideMongoCollection);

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

        // 核对底层 MongoDB BSON 类型：ObjectId、无 __v
        const rawOne = await model.collection.findOne({
          appId: new Types.ObjectId(appId1),
          text: 'A+B'
        });
        expect(rawOne?._id).toBeInstanceOf(Types.ObjectId);
        expect(rawOne?.appId).toBeInstanceOf(Types.ObjectId);
        expect(Object.hasOwn(rawOne!, '__v')).toBe(false);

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

      it('handles multi-chunk batch inserts (>500) with duplicates and never swallows non-duplicate write errors', async () => {
        const appId = createEntityId();
        const model = getDbRuntime().bindMongoModel<
          ChatInputGuideMongoDoc,
          Model<ChatInputGuideMongoDoc>
        >(chatInputGuideMongoCollection);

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

        await ctx.insertRawRow({
          table: ChatInputGuideCollectionName,
          row: {
            _id: new Types.ObjectId(nullTextId),
            appId: new Types.ObjectId(appId),
            text: null,
            __v: 0
          }
        });
        // MongoDB 唯一索引将缺失字段与 null 均视作 null，因此将缺失 text 样本放在独立 appId 下验证。
        await ctx.insertRawRow({
          table: ChatInputGuideCollectionName,
          row: {
            _id: new Types.ObjectId(missingTextId),
            appId: new Types.ObjectId(appMissingId)
          }
        });
        await ctx.insertRawRow({
          table: ChatInputGuideCollectionName,
          row: {
            _id: new Types.ObjectId(validId),
            appId: new Types.ObjectId(appId),
            text: 'healthy-guide'
          }
        });
        await ctx.insertRawRow({
          table: ChatInputGuideCollectionName,
          row: {
            _id: new Types.ObjectId(corruptedId),
            appId: new Types.ObjectId(appId),
            text: { bad: 'not-a-string' }
          }
        });

        // 单行读取解析边界：对非字符串损坏记录 Fail-Fast 抛 DbRecordCorruptedError
        expect(() =>
          parseRepoRow({
            table: ChatInputGuideCollectionName,
            schema: ChatInputGuideReadSchema,
            row: {
              _id: new Types.ObjectId(corruptedId),
              appId: new Types.ObjectId(appId),
              text: 12345
            }
          })
        ).toThrow(DbRecordCorruptedError);

        // 缺失 text 的历史记录归一为 ''
        expect(await repo.findPage({ appId: appMissingId })).toEqual({
          total: 1,
          list: [{ _id: missingTextId, appId: appMissingId, text: '' }]
        });

        // 列表查询边界：历史 null text 归一为 ''，损坏行 Warn & Skip 不阻断列表
        const errorSpy = vi.spyOn(getDbRuntime().getLogger(), 'error');
        try {
          const page = await repo.findPage({ appId });
          expect(page.total).toBe(3);
          expect(page.list).toEqual([
            { _id: validId, appId, text: 'healthy-guide' },
            { _id: nullTextId, appId, text: '' }
          ]);

          const recent = await repo.findRecentByAppId({ appId });
          expect(recent).toEqual([
            { _id: validId, appId, text: 'healthy-guide' },
            { _id: nullTextId, appId, text: '' }
          ]);
          expect(errorSpy).toHaveBeenCalledTimes(2);
        } finally {
          errorSpy.mockRestore();
        }
      });

      it('commits with afterCommit, safely runs createManyIgnoreDuplicates and runReadPair inside active tx, supports ordinary ClientSession, and rolls back on error', async () => {
        const appId = createEntityId();
        const model = getDbRuntime().bindMongoModel<
          ChatInputGuideMongoDoc,
          Model<ChatInputGuideMongoDoc>
        >(chatInputGuideMongoCollection);

        await repo.createManyIgnoreDuplicates({
          data: { appId, textList: ['existing-before-tx'] }
        });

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

  it('routes to fallbackMongo in OceanBase hybrid mode, derives mongo tx via repos, and rejects OceanBase/log DbSessions', async () => {
    const obTxRunner = vi.fn(async ({ execute }) => execute({ engine: 'oceanbase-mock' }));
    const harness = await createHybridOceanBaseMongoTestHarness({
      collections: [chatInputGuideMongoCollection],
      oceanBaseTransactionRunner: obTxRunner
    });

    try {
      const repo = injectRepo(ChatInputGuideRepoToken);
      const appId = createEntityId();

      // 1. 混合模式下优先通过 repos: [ChatInputGuideRepoToken] 自动推导 mongo 事务方言
      const insertedViaRepos = await runInTransaction(
        async (mongoTx) =>
          repo.createManyIgnoreDuplicates({
            data: { appId, textList: ['hybrid-1', 'hybrid-2'] },
            tx: mongoTx
          }),
        { repos: [ChatInputGuideRepoToken] }
      );
      expect(insertedViaRepos).toBe(2);
      expect(obTxRunner).not.toHaveBeenCalled();

      // 回滚验证
      await expect(
        runInTransaction(
          async (mongoTx) => {
            await repo.deleteByAppId({ appId, tx: mongoTx });
            throw new Error('simulated hybrid rollback');
          },
          { repos: [ChatInputGuideRepoToken] }
        )
      ).rejects.toThrow('simulated hybrid rollback');
      expect(await repo.countByAppId({ appId })).toBe(2);
      expect(obTxRunner).not.toHaveBeenCalled();

      // 2. 混合模式下默认主方言事务走 oceanbase：传入所有 7 个仓储方法（含早退分支）均须 fail-closed
      const expectRejectsOceanBaseTx = async (
        fn: (obTx: Parameters<Parameters<typeof runInTransaction>[0]>[0]) => Promise<unknown>
      ) => {
        await expect(runInTransaction(fn)).rejects.toThrow(/DbSession dialect mismatch/);
      };

      await expectRejectsOceanBaseTx((obTx) => repo.countByAppId({ appId: 'bad-id', tx: obTx }));
      await expectRejectsOceanBaseTx((obTx) => repo.findPage({ appId: 'bad-id', tx: obTx }));
      await expectRejectsOceanBaseTx((obTx) =>
        repo.findRecentByAppId({ appId: 'bad-id', tx: obTx })
      );
      await expectRejectsOceanBaseTx((obTx) =>
        repo.createManyIgnoreDuplicates({ data: { appId, textList: [] }, tx: obTx })
      );
      await expectRejectsOceanBaseTx((obTx) =>
        repo.updateTextById({ id: 'bad-id', appId, data: { text: 'x' }, tx: obTx })
      );
      await expectRejectsOceanBaseTx((obTx) => repo.deleteByIds({ appId, ids: [], tx: obTx }));
      await expectRejectsOceanBaseTx((obTx) => repo.deleteByAppId({ appId: 'bad-id', tx: obTx }));
      expect(obTxRunner).toHaveBeenCalledTimes(7);

      // 3. datasource: 'log' 的 DbSession 传入 main 仓储同样 fail-closed
      const expectRejectsLogTx = async (
        fn: (logTx: Parameters<Parameters<typeof runInTransaction>[0]>[0]) => Promise<unknown>
      ) => {
        await expect(runInTransaction(fn, { dialect: 'mongo', datasource: 'log' })).rejects.toThrow(
          /datasource mismatch/i
        );
      };

      await expectRejectsLogTx((logTx) => repo.countByAppId({ appId: 'bad-id', tx: logTx }));
      await expectRejectsLogTx((logTx) => repo.findPage({ appId: 'bad-id', tx: logTx }));
      await expectRejectsLogTx((logTx) => repo.findRecentByAppId({ appId: 'bad-id', tx: logTx }));
      await expectRejectsLogTx((logTx) =>
        repo.createManyIgnoreDuplicates({ data: { appId, textList: [] }, tx: logTx })
      );
      await expectRejectsLogTx((logTx) =>
        repo.updateTextById({ id: 'bad-id', appId, data: { text: 'x' }, tx: logTx })
      );
      await expectRejectsLogTx((logTx) => repo.deleteByIds({ appId, ids: [], tx: logTx }));
      await expectRejectsLogTx((logTx) => repo.deleteByAppId({ appId: 'bad-id', tx: logTx }));
    } finally {
      await harness.close();
    }
  });
});
