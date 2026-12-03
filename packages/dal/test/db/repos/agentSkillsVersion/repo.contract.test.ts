import fs from 'node:fs';
import path from 'node:path';
import { Schema, Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbRecordCorruptedError, DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { closeDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  assertPhase1APureOceanBaseFailClosed,
  captureAndExplainMongoQuery,
  createContractBackends,
  createHybridOceanBaseMongoTestHarness,
  createMongoTestHarness,
  type ContractBackendContext
} from '@fastgpt/dal/db/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbTransactionRunner } from '@fastgpt/dal/db/types';
import { AgentSkillsVersionRepoToken } from '@fastgpt/dal/db/repos/agentSkillsVersion/repo';
import { MAX_AGENT_SKILLS_VERSION_PAGE_LIMIT } from '@fastgpt/dal/db/repos/agentSkillsVersion/repo.type';
import {
  AgentSkillsVersionCollectionName,
  agentSkillsVersionMongoCollection,
  type AgentSkillsVersionMongoDoc
} from '../../../../db/repos/agentSkillsVersion/mongo/schema';

describe('AgentSkillsVersionRepository Phase 1A dialect, schema purity & contract guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('keeps repo.type.ts 100% database-driver independent', () => {
    const repoTypePath = path.resolve(
      import.meta.dirname,
      '../../../../db/repos/agentSkillsVersion/repo.type.ts'
    );
    const source = fs.readFileSync(repoTypePath, 'utf8');

    expect(source).not.toMatch(
      /\b(mongoose|mongodb|bson|kysely|mysql2|ObjectId|ClientSession|FilterQuery)\b/i
    );
    expect(source).not.toMatch(/\$set|\$pull|\$in|\$ne|\$regex/);
  });

  it('fails closed with DbConfigurationError under pure oceanbase dialect without fallbackMongo across all methods', async () => {
    const repo = injectRepo(AgentSkillsVersionRepoToken);
    const id = createEntityId();

    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () =>
          repo.create({
            data: {
              skillId: id,
              tmbId: id,
              storageKey: `agent-skills/${id}/${id}/v0.zip`
            }
          }),
        () => repo.findByIdAndSkillId({ id, skillId: id }),
        () => repo.findStorageByIds({ ids: [id] }),
        () => repo.findPageBySkillId({ skillId: id }),
        () => repo.listBySkillId({ skillId: id }),
        () => repo.updateVersionNameByIdAndSkillId({ id, skillId: id, versionName: 'v1' }),
        () => repo.deleteBySkillIds({ skillIds: [id] })
      ],
      expectedMessagePattern: /AgentSkillsVersionRepository/
    });
  });

  it('registers only mongo backend in Phase 1A even when FASTGPT_TEST_REQUIRED_OCEANBASE=1', () => {
    const backends = createContractBackends({
      mongoCollections: [agentSkillsVersionMongoCollection],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(backends.map((entry) => entry.name)).toEqual(['mongo']);
  });
});

describe('AgentSkillsVersionRepository live contract (Phase 1A MongoDB)', () => {
  // Phase 1A 显式省略 oceanBaseTables 与 oceanBaseDdls
  const backends = createContractBackends({
    mongoCollections: [agentSkillsVersionMongoCollection]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(AgentSkillsVersionRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      });

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      it('supports CRUD, strict write validation, narrow projections, pagination & chunked operations', async () => {
        const skillId1 = createEntityId();
        const skillId2 = createEntityId();
        const tmbId1 = createEntityId();
        const tmbId2 = createEntityId();
        const model = getDbRuntime().bindMongoModel<
          AgentSkillsVersionMongoDoc,
          Model<AgentSkillsVersionMongoDoc>
        >(agentSkillsVersionMongoCollection);

        // 1. 非法 ID 与空数组早退守卫
        expect(await repo.findByIdAndSkillId({ id: 'bad-id', skillId: skillId1 })).toBeNull();
        expect(await repo.findByIdAndSkillId({ id: skillId1, skillId: 'bad-id' })).toBeNull();
        expect(await repo.findStorageByIds({ ids: [] })).toEqual([]);
        expect(await repo.findStorageByIds({ ids: ['bad-id'] })).toEqual([]);
        expect(await repo.findPageBySkillId({ skillId: 'bad-id' })).toEqual({ total: 0, list: [] });
        expect(await repo.findPageBySkillId({ skillId: skillId1, isCurrent: true })).toEqual({
          total: 0,
          list: []
        });
        expect(
          await repo.findPageBySkillId({
            skillId: skillId1,
            currentVersionId: 'bad-id',
            isCurrent: true
          })
        ).toEqual({ total: 0, list: [] });
        expect(await repo.listBySkillId({ skillId: 'bad-id' })).toEqual([]);
        expect(
          await repo.updateVersionNameByIdAndSkillId({
            id: 'bad-id',
            skillId: skillId1,
            versionName: 'x'
          })
        ).toBe(false);
        expect(
          await repo.updateVersionNameByIdAndSkillId({
            id: skillId1,
            skillId: 'bad-id',
            versionName: 'x'
          })
        ).toBe(false);
        expect(await repo.deleteBySkillIds({ skillIds: [] })).toBe(0);
        expect(await repo.deleteBySkillIds({ skillIds: ['bad-id'] })).toBe(0);

        // 2. 写契约严格校验
        await expect(
          repo.create({
            data: { id: 'bad-id', skillId: skillId1, tmbId: tmbId1, storageKey: 'k' }
          })
        ).rejects.toThrow();
        await expect(
          repo.create({
            data: { skillId: 'bad-id', tmbId: tmbId1, storageKey: 'k' }
          })
        ).rejects.toThrow();
        await expect(
          repo.create({
            data: { skillId: skillId1, tmbId: 'bad-id', storageKey: 'k' }
          })
        ).rejects.toThrow();
        await expect(
          repo.create({
            data: { skillId: skillId1, tmbId: tmbId1, storageKey: '' }
          })
        ).rejects.toThrow();
        await expect(
          repo.create({
            data: {
              skillId: skillId1,
              tmbId: tmbId1,
              storageKey: 'k',
              importSource: { originalFilename: '', importedAt: new Date() }
            }
          })
        ).rejects.toThrow();

        // 3. 创建（预分配大写 ID 归一化、默认字段与完整可选字段）并验证原始 BSON 类型
        const preassignedId = createEntityId();
        const importedAt = new Date('2026-06-01T10:00:00.123Z');
        const createdAt1 = new Date('2026-06-01T10:00:00.123Z');
        const v1 = await repo.create({
          data: {
            id: preassignedId.toUpperCase(),
            skillId: skillId1.toUpperCase(),
            tmbId: tmbId1.toUpperCase(),
            storageKey: `agent-skills/t1/${skillId1}/${preassignedId}.zip`,
            runtimeSkills: [
              { name: 'alpha', description: 'Alpha skill', path: 'skills/alpha/SKILL.md' }
            ],
            importSource: { originalFilename: 'alpha.zip', importedAt },
            createdAt: createdAt1
          }
        });
        expect(v1).toEqual({
          _id: preassignedId,
          skillId: skillId1,
          tmbId: tmbId1,
          versionName: '',
          storageKey: `agent-skills/t1/${skillId1}/${preassignedId}.zip`,
          runtimeSkills: [
            { name: 'alpha', description: 'Alpha skill', path: 'skills/alpha/SKILL.md' }
          ],
          importSource: { originalFilename: 'alpha.zip', importedAt },
          createdAt: createdAt1
        });

        // 重复主键冲突统一映射 DbUniqueConflictError
        await expect(
          repo.create({
            data: {
              id: preassignedId,
              skillId: skillId1,
              tmbId: tmbId1,
              storageKey: 'dup-key'
            }
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);

        // 核对底层 BSON 存储形态：ObjectId、Date、无 __v、嵌套子结构无多余 _id
        const rawDoc = await model.collection.findOne({ _id: new Types.ObjectId(preassignedId) });
        expect(rawDoc).not.toBeNull();
        if (rawDoc === null) {
          throw new Error('Expected raw agent_skills_versions document to exist');
        }
        expect(rawDoc._id).toBeInstanceOf(Types.ObjectId);
        expect(rawDoc.skillId).toBeInstanceOf(Types.ObjectId);
        expect(rawDoc.tmbId).toBeInstanceOf(Types.ObjectId);
        expect(rawDoc.createdAt).toBeInstanceOf(Date);
        expect(rawDoc.importSource?.importedAt).toBeInstanceOf(Date);
        expect(Object.hasOwn(rawDoc, '__v')).toBe(false);
        expect(Object.hasOwn(rawDoc.importSource ?? {}, '_id')).toBe(false);
        expect(Object.hasOwn(rawDoc.runtimeSkills?.[0] ?? {}, '_id')).toBe(false);

        // 4. 创建同毫秒及跨 skill 记录，验证 findByIdAndSkillId 隔离与 listBySkillId / findPageBySkillId 排序分页
        const sameMs = new Date('2026-06-02T12:00:00.500Z');
        const v2Id = createEntityId(Date.now() - 2000);
        const v3Id = createEntityId(Date.now() + 2000);
        expect(v2Id < v3Id).toBe(true);

        const v2 = await repo.create({
          data: {
            id: v2Id,
            skillId: skillId1,
            tmbId: tmbId2,
            versionName: 'v2-name',
            storageKey: `agent-skills/t1/${skillId1}/${v2Id}.tar.zst`,
            createdAt: sameMs
          }
        });
        const v3 = await repo.create({
          data: {
            id: v3Id,
            skillId: skillId1,
            tmbId: tmbId1,
            versionName: 'v3-name',
            storageKey: `agent-skills/t1/${skillId1}/${v3Id}.tar.zst`,
            createdAt: sameMs
          }
        });
        const otherSkillVersion = await repo.create({
          data: {
            skillId: skillId2,
            tmbId: tmbId2,
            versionName: 'other-skill',
            storageKey: `agent-skills/t1/${skillId2}/other.tar.zst`
          }
        });

        expect(await repo.findByIdAndSkillId({ id: v2._id, skillId: skillId1 })).toEqual(v2);
        expect(await repo.findByIdAndSkillId({ id: v2._id, skillId: skillId2 })).toBeNull();

        // findStorageByIds 窄投影（排除 runtimeSkills/importSource/versionName/tmbId/createdAt）且保序去重
        const storageRows = await repo.findStorageByIds({
          ids: [v1._id, v1._id.toUpperCase(), 'bad-id', otherSkillVersion._id]
        });
        expect(storageRows).toHaveLength(2);
        expect(storageRows).toEqual(
          expect.arrayContaining([
            { _id: v1._id, skillId: skillId1, storageKey: v1.storageKey },
            {
              _id: otherSkillVersion._id,
              skillId: skillId2,
              storageKey: otherSkillVersion.storageKey
            }
          ])
        );
        for (const item of storageRows) {
          expect(Object.keys(item).sort()).toEqual(['_id', 'skillId', 'storageKey']);
        }

        // listBySkillId 升/降序（含同毫秒 _id 决胜）
        expect((await repo.listBySkillId({ skillId: skillId1 })).map((item) => item._id)).toEqual([
          v3._id,
          v2._id,
          v1._id
        ]);
        expect(
          (await repo.listBySkillId({ skillId: skillId1, sort: 'asc' })).map((item) => item._id)
        ).toEqual([v1._id, v2._id, v3._id]);

        // findPageBySkillId 分页、isCurrent 过滤与窄 DTO
        const pageAll = await repo.findPageBySkillId({
          skillId: skillId1,
          offset: -5,
          limit: MAX_AGENT_SKILLS_VERSION_PAGE_LIMIT + 100
        });
        expect(pageAll.total).toBe(3);
        expect(pageAll.list.map((item) => item._id)).toEqual([v3._id, v2._id, v1._id]);
        for (const item of pageAll.list) {
          expect(Object.keys(item).sort()).toEqual([
            '_id',
            'createdAt',
            'skillId',
            'tmbId',
            'versionName'
          ]);
        }

        const pageSlice = await repo.findPageBySkillId({
          skillId: skillId1,
          offset: 1,
          limit: 1
        });
        expect(pageSlice.total).toBe(3);
        expect(pageSlice.list.map((item) => item._id)).toEqual([v2._id]);

        const currentPage = await repo.findPageBySkillId({
          skillId: skillId1,
          currentVersionId: v2._id,
          isCurrent: true
        });
        expect(currentPage.total).toBe(1);
        expect(currentPage.list.map((item) => item._id)).toEqual([v2._id]);

        const nonCurrentPage = await repo.findPageBySkillId({
          skillId: skillId1,
          currentVersionId: v2._id,
          isCurrent: false
        });
        expect(nonCurrentPage.total).toBe(2);
        expect(nonCurrentPage.list.map((item) => item._id)).toEqual([v3._id, v1._id]);

        const nonCurrentInvalidIdPage = await repo.findPageBySkillId({
          skillId: skillId1,
          currentVersionId: 'bad-id',
          isCurrent: false
        });
        expect(nonCurrentInvalidIdPage.total).toBe(3);

        // 5. 更新版本名称（含相同值幂等更新返回 true 与空串，跨 skill 拦截返回 false）
        expect(
          await repo.updateVersionNameByIdAndSkillId({
            id: v2._id,
            skillId: skillId1,
            versionName: 'v2-renamed'
          })
        ).toBe(true);
        expect(
          await repo.updateVersionNameByIdAndSkillId({
            id: v2._id,
            skillId: skillId1,
            versionName: 'v2-renamed'
          })
        ).toBe(true);
        expect(
          (await repo.findByIdAndSkillId({ id: v2._id, skillId: skillId1 }))?.versionName
        ).toBe('v2-renamed');
        expect(
          await repo.updateVersionNameByIdAndSkillId({
            id: v2._id,
            skillId: skillId1,
            versionName: ''
          })
        ).toBe(true);
        expect(
          (await repo.findByIdAndSkillId({ id: v2._id, skillId: skillId1 }))?.versionName
        ).toBe('');
        expect(
          await repo.updateVersionNameByIdAndSkillId({
            id: v2._id,
            skillId: skillId2,
            versionName: 'tampered'
          })
        ).toBe(false);

        // 6. 单/多 skill 分片批量删除
        expect(await repo.deleteBySkillIds({ skillIds: [skillId1] })).toBe(3);
        expect(await repo.listBySkillId({ skillId: skillId1 })).toEqual([]);
        expect(await repo.listBySkillId({ skillId: skillId2 })).toHaveLength(1);
        expect(await repo.deleteBySkillIds({ skillIds: [skillId2, skillId2] })).toBe(1);
        expect(await repo.listBySkillId({ skillId: skillId2 })).toEqual([]);
      });

      it('chunks >500 ids in findStorageByIds and deleteBySkillIds', async () => {
        const tmbId = createEntityId();
        const skillIds = Array.from({ length: 505 }, () => createEntityId());
        const versionDocs = skillIds.map((skillId, idx) => ({
          _id: new Types.ObjectId(),
          skillId: new Types.ObjectId(skillId),
          tmbId: new Types.ObjectId(tmbId),
          versionName: `v-${idx}`,
          storageKey: `agent-skills/t1/${skillId}/v-${idx}.zip`,
          runtimeSkills: [],
          createdAt: new Date()
        }));

        const model = getDbRuntime().bindMongoModel<
          AgentSkillsVersionMongoDoc,
          Model<AgentSkillsVersionMongoDoc>
        >(agentSkillsVersionMongoCollection);
        await model.collection.insertMany(versionDocs);

        const versionIds = versionDocs.map((doc) => doc._id.toHexString());
        const found = await repo.findStorageByIds({ ids: versionIds });
        expect(found).toHaveLength(505);

        const deleted = await repo.deleteBySkillIds({ skillIds });
        expect(deleted).toBe(505);
        expect(await model.countDocuments({})).toBe(0);
      });

      it('normalizes legacy nullish fields and isolates corrupted rows by read policy', async () => {
        const skillId = createEntityId();
        const tmbId = createEntityId();
        const legacyMinimalId = createEntityId();
        const legacyNullsId = createEntityId();
        const corruptedDateId = createEntityId();
        const corruptedStorageId = createEntityId();

        await ctx.insertRawRow({
          table: AgentSkillsVersionCollectionName,
          row: {
            _id: new Types.ObjectId(legacyMinimalId),
            skillId: new Types.ObjectId(skillId),
            tmbId: new Types.ObjectId(tmbId),
            storageKey: 'legacy/minimal.zip',
            createdAt: new Date('2025-09-22T00:00:00.000Z'),
            __v: 0
          }
        });

        await ctx.insertRawRow({
          table: AgentSkillsVersionCollectionName,
          row: {
            _id: new Types.ObjectId(legacyNullsId),
            skillId: new Types.ObjectId(skillId),
            tmbId: new Types.ObjectId(tmbId),
            versionName: null,
            storageKey: 'legacy/nulls.zip',
            runtimeSkills: [{ name: 'legacy-sub', description: null, path: 'SKILL.md' }],
            importSource: null,
            createdAt: new Date('2025-09-23T00:00:00.000Z')
          }
        });

        await ctx.insertRawRow({
          table: AgentSkillsVersionCollectionName,
          row: {
            _id: new Types.ObjectId(corruptedDateId),
            skillId: new Types.ObjectId(skillId),
            tmbId: new Types.ObjectId(tmbId),
            versionName: 'corrupted-date',
            storageKey: 'legacy/corrupted.zip',
            createdAt: '2025-09-24T00:00:00.000Z'
          }
        });

        await ctx.insertRawRow({
          table: AgentSkillsVersionCollectionName,
          row: {
            _id: new Types.ObjectId(corruptedStorageId),
            skillId: new Types.ObjectId(skillId),
            tmbId: new Types.ObjectId(tmbId),
            versionName: 'corrupted-storage',
            storageKey: null,
            createdAt: new Date('2025-09-25T00:00:00.000Z')
          }
        });

        const minimal = await repo.findByIdAndSkillId({ id: legacyMinimalId, skillId });
        expect(minimal).toEqual({
          _id: legacyMinimalId,
          skillId,
          tmbId,
          versionName: '',
          storageKey: 'legacy/minimal.zip',
          runtimeSkills: [],
          importSource: undefined,
          createdAt: new Date('2025-09-22T00:00:00.000Z')
        });

        const withNulls = await repo.findByIdAndSkillId({ id: legacyNullsId, skillId });
        expect(withNulls).toEqual({
          _id: legacyNullsId,
          skillId,
          tmbId,
          versionName: '',
          storageKey: 'legacy/nulls.zip',
          runtimeSkills: [{ name: 'legacy-sub', description: '', path: 'SKILL.md' }],
          importSource: undefined,
          createdAt: new Date('2025-09-23T00:00:00.000Z')
        });

        // 单条读 Fail-Fast
        await expect(
          repo.findByIdAndSkillId({ id: corruptedDateId, skillId })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);

        // 列表读 Warn & Skip（按各自窄投影契约分别隔离坏字段）
        const list = await repo.listBySkillId({ skillId });
        expect(list.map((item) => item._id)).toEqual([legacyNullsId, legacyMinimalId]);

        const page = await repo.findPageBySkillId({ skillId });
        expect(page.total).toBe(4);
        expect(page.list.map((item) => item._id)).toEqual([
          corruptedStorageId,
          legacyNullsId,
          legacyMinimalId
        ]);

        const storages = await repo.findStorageByIds({
          ids: [legacyMinimalId, legacyNullsId, corruptedDateId, corruptedStorageId]
        });
        expect(storages).toHaveLength(3);
        expect(storages.map((item) => item._id)).not.toContain(corruptedStorageId);
      });

      it('commits with afterCommit, supports ordinary ClientSession, and rolls back active tx writes', async () => {
        const skillId = createEntityId();
        const tmbId = createEntityId();
        const model = getDbRuntime().bindMongoModel<
          AgentSkillsVersionMongoDoc,
          Model<AgentSkillsVersionMongoDoc>
        >(agentSkillsVersionMongoCollection);

        // 1. 普通非事务 ClientSession 透传
        const plainSession = await model.db.startSession();
        try {
          const { session: nonTxSession } = createManagedDbSession({
            dialect: 'mongo',
            datasource: 'main',
            nativeTx: plainSession
          });
          const created = await repo.create({
            data: {
              skillId,
              tmbId,
              versionName: 'plain-session',
              storageKey: 'plain/v0.zip'
            },
            tx: nonTxSession
          });
          expect(
            await repo.findByIdAndSkillId({ id: created._id, skillId, tx: nonTxSession })
          ).toEqual(created);
        } finally {
          await plainSession.endSession();
        }

        // 2. 活跃事务提交与事务内 findPageBySkillId 串行读（含 useReadReplica 忽略，保证读己之写）
        const events: string[] = [];
        const committedVersion = await runInTransaction(async (tx) => {
          const created = await repo.create({
            data: {
              skillId,
              tmbId,
              versionName: 'tx-committed',
              storageKey: 'tx/v1.zip'
            },
            tx
          });
          const inTxPage = await repo.findPageBySkillId({
            skillId,
            tx,
            useReadReplica: true
          });
          expect(inTxPage.total).toBe(2);
          expect(inTxPage.list.some((item) => item._id === created._id)).toBe(true);
          tx.afterCommit(() => {
            events.push(`committed:${created._id}`);
          });
          return created;
        });
        expect(events).toEqual([`committed:${committedVersion._id}`]);

        // 3. 活跃事务回滚：写/改/删全部撤销，afterCommit 不触发
        const abortedHook = vi.fn<() => void>();
        await expect(
          runInTransaction(async (tx) => {
            await repo.create({
              data: {
                skillId,
                tmbId,
                versionName: 'tx-rolled-back',
                storageKey: 'tx/v2.zip'
              },
              tx
            });
            await repo.updateVersionNameByIdAndSkillId({
              id: committedVersion._id,
              skillId,
              versionName: 'should-rollback',
              tx
            });
            await repo.deleteBySkillIds({ skillIds: [skillId], tx });
            tx.afterCommit(abortedHook);
            throw new Error('simulated agentSkillsVersion tx rollback');
          })
        ).rejects.toThrow('simulated agentSkillsVersion tx rollback');

        expect(abortedHook).not.toHaveBeenCalled();
        const afterRollback = await repo.listBySkillId({ skillId, useReadReplica: true });
        expect(afterRollback).toHaveLength(2);
        expect(afterRollback.find((item) => item._id === committedVersion._id)?.versionName).toBe(
          'tx-committed'
        );
      });
    });
  }
});

describe('AgentSkillsVersionRepository MongoDB legacy upgrade, bidirectional compat, explain & hybrid mode', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('upgrades legacy index in place with zero drift, supports bidirectional old/new reads, and uses indexes cleanly', async () => {
    const harness = await createMongoTestHarness({ collections: [] });

    try {
      const db = harness.client.connection.db;
      expect(db).toBeDefined();
      if (db === undefined) {
        return;
      }

      // 1. 按旧 schema.ts 精确构造旧版 Mongoose 模型并写入存量文档（含 __v: 0）
      const LegacyRuntimeSkillSchema = new Schema(
        {
          name: { type: String, required: true },
          description: { type: String, default: '' },
          path: { type: String, required: true }
        },
        { _id: false }
      );
      const LegacyAgentSkillsVersionSchema = new Schema({
        skillId: { type: Schema.Types.ObjectId, required: true },
        tmbId: { type: Schema.Types.ObjectId, required: true },
        versionName: { type: String, default: '' },
        storageKey: { type: String, required: true },
        runtimeSkills: { type: [LegacyRuntimeSkillSchema], default: [] },
        importSource: {
          originalFilename: String,
          importedAt: Date
        },
        createdAt: { type: Date, default: () => new Date() }
      });

      const legacyModel = harness.client.model(
        'LegacyAgentSkillsVersionForUpgradeTest',
        LegacyAgentSkillsVersionSchema,
        AgentSkillsVersionCollectionName
      );

      const legacySkillId = createEntityId();
      const legacyTmbId = createEntityId();
      const legacyId = createEntityId();
      const legacyCreatedAt = new Date('2025-10-01T08:00:00.000Z');
      const legacyImportedAt = new Date('2025-10-01T07:59:00.000Z');
      await legacyModel.create({
        _id: new Types.ObjectId(legacyId),
        skillId: new Types.ObjectId(legacySkillId),
        tmbId: new Types.ObjectId(legacyTmbId),
        versionName: 'Legacy v0',
        storageKey: `agent-skills/t1/${legacySkillId}/v0.zip`,
        runtimeSkills: [{ name: 'legacy', description: 'desc', path: 'SKILL.md' }],
        importSource: { originalFilename: 'legacy.zip', importedAt: legacyImportedAt },
        createdAt: legacyCreatedAt
      });

      // 2. 原位只增索引升级：零错误、零漂移告警、零新建，原索引名 `skillId_1_createdAt_-1__id_-1` 原样保留
      const { report: syncReport, liveIndexes } = await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: agentSkillsVersionMongoCollection,
        legacyIndexes: [{ key: { skillId: 1, createdAt: -1, _id: -1 } }]
      });
      expect(syncReport.created).toEqual([]);
      expect(syncReport.skippedExisting.map((item) => item.matchedLiveName)).toEqual([
        'skillId_1_createdAt_-1__id_-1'
      ]);

      const inspect = await inspectMongoIndexes({
        client: harness.client,
        collections: [agentSkillsVersionMongoCollection]
      });
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);
      expect(inspect.extraManagedIndexes).toEqual([]);

      const legacyIdx = liveIndexes.find((idx) => idx.name === 'skillId_1_createdAt_-1__id_-1');
      expect(legacyIdx?.key).toEqual({ skillId: 1, createdAt: -1, _id: -1 });

      // 3. 双向兼容验证：旧写新读 + 新写旧读
      const repo = injectRepo(AgentSkillsVersionRepoToken);
      const readByNew = await repo.findByIdAndSkillId({ id: legacyId, skillId: legacySkillId });
      expect(readByNew).toEqual({
        _id: legacyId,
        skillId: legacySkillId,
        tmbId: legacyTmbId,
        versionName: 'Legacy v0',
        storageKey: `agent-skills/t1/${legacySkillId}/v0.zip`,
        runtimeSkills: [{ name: 'legacy', description: 'desc', path: 'SKILL.md' }],
        importSource: { originalFilename: 'legacy.zip', importedAt: legacyImportedAt },
        createdAt: legacyCreatedAt
      });

      const newCreated = await repo.create({
        data: {
          skillId: legacySkillId,
          tmbId: legacyTmbId,
          versionName: 'New v1',
          storageKey: `agent-skills/t1/${legacySkillId}/v1.tar.zst`,
          runtimeSkills: [
            { name: 'modern', description: 'Modern desc', path: 'skills/m/SKILL.md' }
          ],
          importSource: {
            originalFilename: 'modern.zip',
            importedAt: new Date('2026-06-01T00:00:00Z')
          },
          createdAt: new Date('2026-06-01T00:00:01Z')
        }
      });

      const readByLegacy = await legacyModel
        .findOne({
          _id: new Types.ObjectId(newCreated._id),
          skillId: new Types.ObjectId(legacySkillId)
        })
        .lean();
      expect(readByLegacy).not.toBeNull();
      expect(String(readByLegacy?._id)).toBe(newCreated._id);
      expect(readByLegacy?.versionName).toBe('New v1');
      expect(readByLegacy?.storageKey).toBe(newCreated.storageKey);
      expect(readByLegacy?.runtimeSkills).toEqual([
        { name: 'modern', description: 'Modern desc', path: 'skills/m/SKILL.md' }
      ]);
      expect(readByLegacy?.importSource).toEqual({
        originalFilename: 'modern.zip',
        importedAt: new Date('2026-06-01T00:00:00Z')
      });

      // 4. 写入样本数据后捕获真实查询验证显式投影与 explain 索引命中（零 COLLSCAN / 零内存 SORT）
      const extraVersions = Array.from({ length: 25 }, (_, index) => ({
        _id: new Types.ObjectId(),
        skillId: new Types.ObjectId(index < 8 ? legacySkillId : createEntityId()),
        tmbId: new Types.ObjectId(legacyTmbId),
        versionName: `sample-${index}`,
        storageKey: `agent-skills/t1/sample/v-${index}.zip`,
        runtimeSkills: [],
        createdAt: new Date(Date.UTC(2026, 5, 2, 0, 0, index))
      }));
      await db.collection(AgentSkillsVersionCollectionName).insertMany(extraVersions);

      const model = getDbRuntime().bindMongoModel<
        AgentSkillsVersionMongoDoc,
        Model<AgentSkillsVersionMongoDoc>
      >(agentSkillsVersionMongoCollection);

      // 验证显式窄投影
      const findSpy = vi.spyOn(model, 'find');
      try {
        await repo.findPageBySkillId({ skillId: legacySkillId, offset: 0, limit: 5 });
        const pageQuery = findSpy.mock.results[0];
        if (pageQuery?.type === 'return') {
          expect(pageQuery.value.projection()).toEqual({
            _id: 1,
            skillId: 1,
            tmbId: 1,
            versionName: 1,
            createdAt: 1
          });
        }
        await repo.findStorageByIds({ ids: [legacyId, newCreated._id] });
        const storageQuery = findSpy.mock.results[1];
        if (storageQuery?.type === 'return') {
          expect(storageQuery.value.projection()).toEqual({
            _id: 1,
            skillId: 1,
            storageKey: 1
          });
        }
      } finally {
        findSpy.mockRestore();
      }

      const byIdPlan = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () => repo.findByIdAndSkillId({ id: newCreated._id, skillId: legacySkillId })
      });
      expect(byIdPlan.explain.hasCollscan).toBe(false);
      expect(byIdPlan.explain.usesIndex('_id_')).toBe(true);

      const storageIdsPlan = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.findStorageByIds({ ids: [legacyId, newCreated._id] })
      });
      expect(storageIdsPlan.explain.hasCollscan).toBe(false);
      expect(storageIdsPlan.explain.usesIndex('_id_')).toBe(true);

      const pageAllPlan = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.findPageBySkillId({ skillId: legacySkillId, offset: 0, limit: 5 })
      });
      expect(pageAllPlan.explain.hasCollscan).toBe(false);
      expect(pageAllPlan.explain.hasSort).toBe(false);
      expect(pageAllPlan.explain.usesIndex('skillId_1_createdAt_-1__id_-1')).toBe(true);

      const pageNonCurrentPlan = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repo.findPageBySkillId({
            skillId: legacySkillId,
            currentVersionId: newCreated._id,
            isCurrent: false
          })
      });
      expect(pageNonCurrentPlan.explain.hasCollscan).toBe(false);
      expect(pageNonCurrentPlan.explain.hasSort).toBe(false);
      expect(pageNonCurrentPlan.explain.usesIndex('skillId_1_createdAt_-1__id_-1')).toBe(true);

      const listDescPlan = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listBySkillId({ skillId: legacySkillId, sort: 'desc' })
      });
      expect(listDescPlan.explain.hasCollscan).toBe(false);
      expect(listDescPlan.explain.hasSort).toBe(false);
      expect(listDescPlan.explain.usesIndex('skillId_1_createdAt_-1__id_-1')).toBe(true);

      const listAscPlan = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listBySkillId({ skillId: legacySkillId, sort: 'asc' })
      });
      expect(listAscPlan.explain.hasCollscan).toBe(false);
      expect(listAscPlan.explain.hasSort).toBe(false);
      expect(listAscPlan.explain.usesIndex('skillId_1_createdAt_-1__id_-1')).toBe(true);

      const updatePlan = await captureAndExplainMongoQuery({
        model,
        method: 'updateOne',
        run: () =>
          repo.updateVersionNameByIdAndSkillId({
            id: newCreated._id,
            skillId: legacySkillId,
            versionName: 'Updated via IXSCAN'
          })
      });
      expect(updatePlan.explain.hasCollscan).toBe(false);
      expect(updatePlan.explain.usesIndex('_id_')).toBe(true);

      const deletePlan = await captureAndExplainMongoQuery({
        model,
        method: 'deleteMany',
        run: () => repo.deleteBySkillIds({ skillIds: [legacySkillId] })
      });
      expect(deletePlan.explain.hasCollscan).toBe(false);
      expect(deletePlan.explain.usesIndex('skillId_1_createdAt_-1__id_-1')).toBe(true);
    } finally {
      await harness.close();
    }
  });

  it('routes to fallbackMongo in OceanBase hybrid mode, derives mongo tx via repos, and rejects OceanBase/log DbSessions', async () => {
    const obTxRunner = vi.fn<DbTransactionRunner>(async ({ execute }) =>
      execute({ engine: 'oceanbase-mock' })
    );
    const harness = await createHybridOceanBaseMongoTestHarness({
      collections: [agentSkillsVersionMongoCollection],
      oceanBaseTransactionRunner: obTxRunner
    });

    try {
      const repo = injectRepo(AgentSkillsVersionRepoToken);
      const skillId = createEntityId();
      const tmbId = createEntityId();

      // 1. 混合模式下通过 repos: [AgentSkillsVersionRepoToken] 自动推导 mongo 事务方言
      const createdInTx = await runInTransaction(
        async (mongoTx) =>
          repo.create({
            data: {
              skillId,
              tmbId,
              versionName: 'Hybrid Mode Version',
              storageKey: `agent-skills/t1/${skillId}/hybrid.zip`
            },
            tx: mongoTx
          }),
        { repos: [AgentSkillsVersionRepoToken] }
      );
      expect(createdInTx.versionName).toBe('Hybrid Mode Version');
      expect(obTxRunner).not.toHaveBeenCalled();

      // 回滚验证
      await expect(
        runInTransaction(
          async (mongoTx) => {
            await repo.deleteBySkillIds({ skillIds: [skillId], tx: mongoTx });
            throw new Error('simulated hybrid rollback');
          },
          { repos: [AgentSkillsVersionRepoToken] }
        )
      ).rejects.toThrow('simulated hybrid rollback');
      expect(await repo.listBySkillId({ skillId })).toHaveLength(1);
      expect(obTxRunner).not.toHaveBeenCalled();

      // 2. 混合模式下默认主方言事务走 oceanbase：传入所有 7 个仓储方法（含早退分支）均须 fail-closed
      const expectRejectsOceanBaseTx = async (
        fn: (obTx: Parameters<Parameters<typeof runInTransaction>[0]>[0]) => Promise<unknown>
      ) => {
        await expect(runInTransaction(fn)).rejects.toThrow(/DbSession dialect mismatch/);
      };

      await expectRejectsOceanBaseTx((obTx) =>
        repo.create({
          data: { skillId, tmbId, storageKey: 'ob-rejected.zip' },
          tx: obTx
        })
      );
      await expectRejectsOceanBaseTx((obTx) =>
        repo.findByIdAndSkillId({ id: 'bad-id', skillId, tx: obTx })
      );
      await expectRejectsOceanBaseTx((obTx) => repo.findStorageByIds({ ids: [], tx: obTx }));
      await expectRejectsOceanBaseTx((obTx) =>
        repo.findPageBySkillId({ skillId: 'bad-id', tx: obTx })
      );
      await expectRejectsOceanBaseTx((obTx) => repo.listBySkillId({ skillId: 'bad-id', tx: obTx }));
      await expectRejectsOceanBaseTx((obTx) =>
        repo.updateVersionNameByIdAndSkillId({
          id: 'bad-id',
          skillId,
          versionName: 'x',
          tx: obTx
        })
      );
      await expectRejectsOceanBaseTx((obTx) => repo.deleteBySkillIds({ skillIds: [], tx: obTx }));
      expect(obTxRunner).toHaveBeenCalledTimes(7);

      // 3. datasource: 'log' 的 DbSession 传入 main 仓储同样 fail-closed
      const expectRejectsLogTx = async (
        fn: (logTx: Parameters<Parameters<typeof runInTransaction>[0]>[0]) => Promise<unknown>
      ) => {
        await expect(runInTransaction(fn, { dialect: 'mongo', datasource: 'log' })).rejects.toThrow(
          /datasource mismatch/i
        );
      };

      await expectRejectsLogTx((logTx) =>
        repo.create({
          data: { skillId, tmbId, storageKey: 'log-rejected.zip' },
          tx: logTx
        })
      );
      await expectRejectsLogTx((logTx) =>
        repo.findByIdAndSkillId({ id: 'bad-id', skillId, tx: logTx })
      );
      await expectRejectsLogTx((logTx) => repo.findStorageByIds({ ids: [], tx: logTx }));
      await expectRejectsLogTx((logTx) => repo.findPageBySkillId({ skillId: 'bad-id', tx: logTx }));
      await expectRejectsLogTx((logTx) => repo.listBySkillId({ skillId: 'bad-id', tx: logTx }));
      await expectRejectsLogTx((logTx) =>
        repo.updateVersionNameByIdAndSkillId({
          id: 'bad-id',
          skillId,
          versionName: 'x',
          tx: logTx
        })
      );
      await expectRejectsLogTx((logTx) => repo.deleteBySkillIds({ skillIds: [], tx: logTx }));
    } finally {
      await harness.close();
    }
  });
});
