import type { CompiledQuery } from 'kysely';
import { sql } from 'kysely';
import { Schema, Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import z from 'zod';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { getOceanBaseExecutor } from '@fastgpt/dal/db/oceanbase/base';
import { coreOceanBaseDdls } from '@fastgpt/dal/db/repos/registry';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  createOceanBaseTestHarness,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { createOceanBaseExplainCapture } from '../oceanbaseExplainTestHelpers';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { AgentSkillsVersionRepoToken } from '@fastgpt/dal/db/repos/agentSkillsVersion/repo';
import { MAX_AGENT_SKILLS_VERSION_PAGE_LIMIT } from '@fastgpt/dal/db/repos/agentSkillsVersion/repo.type';
import {
  AgentSkillsVersionCollectionName,
  agentSkillsVersionMongoCollection,
  type AgentSkillsVersionMongoDoc
} from '../../../../db/repos/agentSkillsVersion/mongo/schema';
import {
  AGENT_SKILLS_VERSION_OCEANBASE_DDL,
  AgentSkillsVersionTableName,
  type AgentSkillsVersionDatabase
} from '../../../../db/repos/agentSkillsVersion/oceanbase/table';

describe('AgentSkillsVersionRepository OceanBase DDL & L0 SQL behavior', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('declares native OceanBase utf8mb4_bin DDL with fg_ index naming and registers OB backend', () => {
    expect(AGENT_SKILLS_VERSION_OCEANBASE_DDL).toContain(
      'CREATE TABLE IF NOT EXISTS `agent_skills_versions`'
    );
    expect(AGENT_SKILLS_VERSION_OCEANBASE_DDL).toContain('`version_name` MEDIUMTEXT NULL');
    expect(AGENT_SKILLS_VERSION_OCEANBASE_DDL).toContain('`created_at` DATETIME(3) NOT NULL');
    expect(AGENT_SKILLS_VERSION_OCEANBASE_DDL).toContain(
      'KEY `fg_asv_skill_ctime_id` (`skill_id`, `created_at`, `_id`)'
    );
    expect(AGENT_SKILLS_VERSION_OCEANBASE_DDL).toContain(
      'DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;'
    );

    const backends = createContractBackends({
      mongoCollections: [agentSkillsVersionMongoCollection],
      oceanBaseTables: [AgentSkillsVersionTableName],
      oceanBaseDdls: coreOceanBaseDdls,
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(backends.map((entry) => entry.name)).toEqual(['mongo', 'oceanbase']);
  });

  it('compiles Kysely queries, converts importSource.importedAt ISO timestamps, and isolates corrupted rows without Docker', async () => {
    const skillId = createEntityId();
    const tmbId = createEntityId();
    const id = createEntityId();
    const duplicateId = createEntityId();
    const corruptedId = createEntityId();
    const importedAtIso = '2026-06-01T10:00:00.123Z';
    const createdAt = new Date('2026-06-01T10:00:00.123Z');

    const { db, queries } = createMockOceanBaseKysely((q) => {
      if (q.sql.startsWith('insert into') && q.parameters[0] === duplicateId) {
        throw Object.assign(new Error('Duplicate entry for key PRIMARY'), {
          code: 'ER_DUP_ENTRY',
          errno: 1062
        });
      }
      if (q.sql.includes('count(*)')) {
        return { rows: [{ count: '2' }] };
      }
      if (q.sql.startsWith('update') || q.sql.startsWith('delete from')) {
        return { rows: [], numAffectedRows: 1n };
      }
      if (q.sql.includes('where `_id` = ? and `skill_id` = ?')) {
        if (q.parameters[0] === corruptedId) {
          return {
            rows: [
              {
                _id: corruptedId,
                skill_id: skillId,
                tmb_id: tmbId,
                version_name: 'corrupt-import-date',
                storage_key: 'k',
                runtime_skills_json: '[]',
                import_source_json: JSON.stringify({
                  originalFilename: 'bad.zip',
                  importedAt: 'not-an-iso-date'
                }),
                created_at: createdAt
              }
            ]
          };
        }
        return {
          rows: [
            {
              _id: id,
              skill_id: skillId,
              tmb_id: tmbId,
              version_name: null,
              storage_key: 'k',
              runtime_skills_json: JSON.stringify([{ name: 's1', description: null, path: 'p' }]),
              import_source_json: JSON.stringify({
                originalFilename: 'ok.zip',
                importedAt: importedAtIso
              }),
              created_at: createdAt
            }
          ]
        };
      }
      if (q.sql.includes('where `_id` in')) {
        return {
          rows: [
            { _id: id, skill_id: skillId, storage_key: 'k' },
            { _id: corruptedId, skill_id: skillId, storage_key: 'bad-row-ok-storage' }
          ]
        };
      }
      if (q.sql.includes('order by `created_at` desc, `_id` desc')) {
        return {
          rows: [
            {
              _id: id,
              skill_id: skillId,
              tmb_id: tmbId,
              version_name: null,
              created_at: createdAt
            },
            {
              _id: corruptedId,
              skill_id: skillId,
              tmb_id: 'bad-tmb-id',
              version_name: 'skipped',
              created_at: createdAt
            }
          ]
        };
      }
      return { rows: [] };
    });

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });

    const repo = injectRepo(AgentSkillsVersionRepoToken);
    const created = await repo.create({
      data: {
        id: id.toUpperCase(),
        skillId: skillId.toUpperCase(),
        tmbId: tmbId.toUpperCase(),
        storageKey: 'k',
        importSource: { originalFilename: 'ok.zip', importedAt: new Date(importedAtIso) },
        createdAt
      }
    });
    expect(created._id).toBe(id);
    expect(created.importSource).toEqual({
      originalFilename: 'ok.zip',
      importedAt: new Date(importedAtIso)
    });

    await expect(
      repo.create({ data: { id: duplicateId, skillId, tmbId, storageKey: 'dup' } })
    ).rejects.toBeInstanceOf(DbUniqueConflictError);

    const found = await repo.findByIdAndSkillId({ id, skillId });
    expect(found?.versionName).toBe('');
    expect(found?.runtimeSkills).toEqual([{ name: 's1', description: '', path: 'p' }]);
    expect(found?.importSource).toEqual({
      originalFilename: 'ok.zip',
      importedAt: new Date(importedAtIso)
    });

    await expect(repo.findByIdAndSkillId({ id: corruptedId, skillId })).rejects.toBeInstanceOf(
      DbRecordCorruptedError
    );

    const page = await repo.findPageBySkillId({ skillId });
    expect(page.total).toBe(2);
    expect(page.list.map((row) => row._id)).toEqual([id]);

    expect(await repo.findStorageByIds({ ids: [id, corruptedId] })).toHaveLength(2);
    expect(
      await repo.updateVersionNameByIdAndSkillId({ id, skillId, versionName: 'renamed' })
    ).toBe(true);
    expect(await repo.deleteBySkillIds({ skillIds: [skillId] })).toBe(1);

    // 非法 ID / 空数组早退分支仍必须先校验 foreign tx
    const foreignMongo = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: { engine: 'mongo-mock' }
    });
    try {
      await expect(
        repo.findByIdAndSkillId({ id: 'bad', skillId, tx: foreignMongo.session })
      ).rejects.toThrow(DbConfigurationError);
      await expect(
        repo.deleteBySkillIds({ skillIds: [], tx: foreignMongo.session })
      ).rejects.toThrow(DbConfigurationError);
    } finally {
      await foreignMongo.dispose();
    }

    expect(queries.length).toBeGreaterThanOrEqual(7);
  });

  it('rejects impossible calendar dates in importSource.importedAt and accepts valid leap day', async () => {
    const skillId = createEntityId();
    const tmbId = createEntityId();
    const createdAt = new Date('2026-06-01T10:00:00.123Z');
    const dateById = new Map<string, string>([
      [createEntityId(), '2026-02-30T10:00:00.123Z'],
      [createEntityId(), '2025-02-29T10:00:00.123Z'],
      [createEntityId(), '2026-04-31T10:00:00.123Z']
    ]);
    const validLeapId = createEntityId();
    const validLeapIso = '2024-02-29T10:00:00.123Z';
    const nullImportId = createEntityId();

    const { db } = createMockOceanBaseKysely((q) => {
      const targetId = String(q.parameters[0]);
      if (targetId === nullImportId) {
        return {
          rows: [
            {
              _id: nullImportId,
              skill_id: skillId,
              tmb_id: tmbId,
              version_name: '',
              storage_key: 'k',
              runtime_skills_json: '[]',
              import_source_json: null,
              created_at: createdAt
            }
          ]
        };
      }
      const importedAt = targetId === validLeapId ? validLeapIso : dateById.get(targetId);
      return {
        rows: [
          {
            _id: targetId,
            skill_id: skillId,
            tmb_id: tmbId,
            version_name: '',
            storage_key: 'k',
            runtime_skills_json: '[]',
            import_source_json: JSON.stringify({ originalFilename: 'leap.zip', importedAt }),
            created_at: createdAt
          }
        ]
      };
    });

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });

    const repo = injectRepo(AgentSkillsVersionRepoToken);
    for (const invalidId of dateById.keys()) {
      await expect(repo.findByIdAndSkillId({ id: invalidId, skillId })).rejects.toBeInstanceOf(
        DbRecordCorruptedError
      );
    }

    const validLeap = await repo.findByIdAndSkillId({ id: validLeapId, skillId });
    expect(validLeap?.importSource).toEqual({
      originalFilename: 'leap.zip',
      importedAt: new Date(validLeapIso)
    });

    const withoutImport = await repo.findByIdAndSkillId({ id: nullImportId, skillId });
    expect(withoutImport).not.toBeNull();
    expect(Object.hasOwn(withoutImport!, 'importSource')).toBe(false);
  });
});

describe('AgentSkillsVersionRepository live contract (MongoDB & OceanBase)', () => {
  const backends = createContractBackends({
    mongoCollections: [agentSkillsVersionMongoCollection],
    oceanBaseTables: [AgentSkillsVersionTableName],
    // 全量注册表幂等建表由 schema-drift-guard.test.ts 覆盖，单域契约仅建本表避免共享 SeekDB 启动超时。
    oceanBaseDdls: [AGENT_SKILLS_VERSION_OCEANBASE_DDL]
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

        // 2b. 子技能非空 name/path 写校验 & 缺省 importSource 不产出 undefined 键
        const emptyNameErr = await repo
          .create({
            data: {
              skillId: skillId1,
              tmbId: tmbId1,
              storageKey: 'bad-child-name.zip',
              runtimeSkills: [{ name: '', description: '', path: 'p' }]
            }
          })
          .catch((error: unknown) => error);
        expect(emptyNameErr).toBeInstanceOf(z.ZodError);
        expect((emptyNameErr as z.ZodError).issues[0]).toMatchObject({
          code: 'too_small',
          path: ['runtimeSkills', 0, 'name']
        });

        const emptyPathErr = await repo
          .create({
            data: {
              skillId: skillId1,
              tmbId: tmbId1,
              storageKey: 'bad-child-path.zip',
              runtimeSkills: [{ name: 'ok', description: '', path: '' }]
            }
          })
          .catch((error: unknown) => error);
        expect(emptyPathErr).toBeInstanceOf(z.ZodError);
        expect((emptyPathErr as z.ZodError).issues[0]).toMatchObject({
          code: 'too_small',
          path: ['runtimeSkills', 0, 'path']
        });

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

        // 核对底层存储形态（MongoDB BSON vs OceanBase 毫秒 DATETIME(3) 与 JSON 列）
        if (ctx.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<
            AgentSkillsVersionMongoDoc,
            Model<AgentSkillsVersionMongoDoc>
          >(agentSkillsVersionMongoCollection);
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
        } else {
          const obExecutor = getOceanBaseExecutor<AgentSkillsVersionDatabase>({
            datasource: 'main'
          });
          const rawRow = await obExecutor
            .selectFrom(AgentSkillsVersionTableName)
            .selectAll()
            .where('_id', '=', preassignedId)
            .executeTakeFirst();
          expect(rawRow).toBeDefined();
          expect(rawRow?.created_at.getTime()).toBe(createdAt1.getTime());
        }

        // >512 字符版本名（如复制拼接 `Copied from ...`）在双引擎均可完整写入与重命名
        const longVersionName = `Copied from ${'v'.repeat(620)}`;
        const longVersion = await repo.create({
          data: {
            skillId: skillId2,
            tmbId: tmbId2,
            versionName: longVersionName,
            storageKey: `agent-skills/t1/${skillId2}/long.zip`
          }
        });
        expect(longVersion.versionName).toBe(longVersionName);
        expect(
          await repo.updateVersionNameByIdAndSkillId({
            id: longVersion._id,
            skillId: skillId2,
            versionName: `${longVersionName}-updated`
          })
        ).toBe(true);
        expect(
          (await repo.findByIdAndSkillId({ id: longVersion._id, skillId: skillId2 }))?.versionName
        ).toBe(`${longVersionName}-updated`);
        expect(await repo.deleteBySkillIds({ skillIds: [skillId2] })).toBe(1);

        // 4. 创建同毫秒及跨 skill 记录，验证 findByIdAndSkillId 隔离与 findPageBySkillId 排序分页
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
        expect(Object.hasOwn(v2, 'importSource')).toBe(false);
        const reloadedV2 = await repo.findByIdAndSkillId({ id: v2._id, skillId: skillId1 });
        expect(reloadedV2).not.toBeNull();
        expect(Object.hasOwn(reloadedV2!, 'importSource')).toBe(false);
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
        expect((await repo.findPageBySkillId({ skillId: skillId1 })).total).toBe(0);
        expect((await repo.findPageBySkillId({ skillId: skillId2 })).total).toBe(1);
        expect(await repo.deleteBySkillIds({ skillIds: [skillId2, skillId2] })).toBe(1);
        expect((await repo.findPageBySkillId({ skillId: skillId2 })).total).toBe(0);
      });

      it('chunks >500 ids in findStorageByIds and deleteBySkillIds', async () => {
        const tmbId = createEntityId();
        const skillIds = Array.from({ length: 505 }, () => createEntityId());
        const versionIds = Array.from({ length: 505 }, () => createEntityId());

        if (ctx.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<
            AgentSkillsVersionMongoDoc,
            Model<AgentSkillsVersionMongoDoc>
          >(agentSkillsVersionMongoCollection);
          await model.collection.insertMany(
            skillIds.map((skillId, idx) => ({
              _id: new Types.ObjectId(versionIds[idx]),
              skillId: new Types.ObjectId(skillId),
              tmbId: new Types.ObjectId(tmbId),
              versionName: `v-${idx}`,
              storageKey: `agent-skills/t1/${skillId}/v-${idx}.zip`,
              runtimeSkills: [],
              createdAt: new Date()
            }))
          );
          const found = await repo.findStorageByIds({ ids: versionIds });
          expect(found).toHaveLength(505);

          const deleted = await repo.deleteBySkillIds({ skillIds });
          expect(deleted).toBe(505);
          expect(await model.countDocuments({})).toBe(0);
          return;
        }

        const obExecutor = getOceanBaseExecutor<AgentSkillsVersionDatabase>({
          datasource: 'main'
        });
        const now = new Date();
        for (let offset = 0; offset < skillIds.length; offset += 250) {
          const batch = skillIds.slice(offset, offset + 250);
          await obExecutor
            .insertInto(AgentSkillsVersionTableName)
            .values(
              batch.map((skillId, idx) => ({
                _id: versionIds[offset + idx],
                skill_id: skillId,
                tmb_id: tmbId,
                version_name: `v-${offset + idx}`,
                storage_key: `agent-skills/t1/${skillId}/v-${offset + idx}.zip`,
                runtime_skills_json: '[]',
                import_source_json: null,
                created_at: now
              }))
            )
            .execute();
        }
        const found = await repo.findStorageByIds({ ids: versionIds });
        expect(found).toHaveLength(505);

        const deleted = await repo.deleteBySkillIds({ skillIds });
        expect(deleted).toBe(505);
        const remaining = await obExecutor
          .selectFrom(AgentSkillsVersionTableName)
          .select((eb) => eb.fn.countAll<string>().as('count'))
          .executeTakeFirstOrThrow();
        expect(Number(remaining.count)).toBe(0);
      });

      it('normalizes legacy nullish fields and isolates corrupted rows by read policy', async () => {
        const skillId = createEntityId();
        const tmbId = createEntityId();
        const legacyMinimalId = createEntityId();
        const legacyNullsId = createEntityId();

        if (ctx.dialect === 'mongo') {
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
          await expect(
            repo.findByIdAndSkillId({ id: corruptedStorageId, skillId })
          ).rejects.toBeInstanceOf(DbRecordCorruptedError);

          // 列表读 Warn & Skip（按各自窄投影契约分别隔离坏字段）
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
          return;
        }

        const corruptedImportDateId = createEntityId();
        const corruptedTmbId = createEntityId();
        const corruptedRuntimeId = createEntityId();

        await ctx.insertRawRow({
          table: AgentSkillsVersionTableName,
          row: {
            _id: legacyMinimalId,
            skill_id: skillId,
            tmb_id: tmbId,
            version_name: null,
            storage_key: 'legacy/minimal.zip',
            runtime_skills_json: null,
            import_source_json: null,
            created_at: new Date('2025-09-22T00:00:00.000Z')
          }
        });
        await ctx.insertRawRow({
          table: AgentSkillsVersionTableName,
          row: {
            _id: legacyNullsId,
            skill_id: skillId,
            tmb_id: tmbId,
            version_name: null,
            storage_key: 'legacy/nulls.zip',
            runtime_skills_json: JSON.stringify([
              { name: 'legacy-sub', description: null, path: 'SKILL.md' }
            ]),
            import_source_json: null,
            created_at: new Date('2025-09-23T00:00:00.000Z')
          }
        });
        await ctx.insertRawRow({
          table: AgentSkillsVersionTableName,
          row: {
            _id: corruptedImportDateId,
            skill_id: skillId,
            tmb_id: tmbId,
            version_name: 'bad-import-date',
            storage_key: 'legacy/bad-import.zip',
            runtime_skills_json: '[]',
            import_source_json: JSON.stringify({
              originalFilename: 'a.zip',
              importedAt: 'not-a-date'
            }),
            created_at: new Date('2025-09-24T00:00:00.000Z')
          }
        });
        await ctx.insertRawRow({
          table: AgentSkillsVersionTableName,
          row: {
            _id: corruptedTmbId,
            skill_id: skillId,
            tmb_id: 'invalid-tmb-id',
            version_name: 'bad-tmb',
            storage_key: 'legacy/bad-tmb.zip',
            runtime_skills_json: '[]',
            import_source_json: null,
            created_at: new Date('2025-09-25T00:00:00.000Z')
          }
        });
        await ctx.insertRawRow({
          table: AgentSkillsVersionTableName,
          row: {
            _id: corruptedRuntimeId,
            skill_id: skillId,
            tmb_id: tmbId,
            version_name: 'bad-runtime',
            storage_key: 'legacy/bad-runtime.zip',
            runtime_skills_json: JSON.stringify([{ name: 999, path: null }]),
            import_source_json: null,
            created_at: new Date('2025-09-26T00:00:00.000Z')
          }
        });

        expect(await repo.findByIdAndSkillId({ id: legacyMinimalId, skillId })).toEqual({
          _id: legacyMinimalId,
          skillId,
          tmbId,
          versionName: '',
          storageKey: 'legacy/minimal.zip',
          runtimeSkills: [],
          importSource: undefined,
          createdAt: new Date('2025-09-22T00:00:00.000Z')
        });
        expect(await repo.findByIdAndSkillId({ id: legacyNullsId, skillId })).toEqual({
          _id: legacyNullsId,
          skillId,
          tmbId,
          versionName: '',
          storageKey: 'legacy/nulls.zip',
          runtimeSkills: [{ name: 'legacy-sub', description: '', path: 'SKILL.md' }],
          importSource: undefined,
          createdAt: new Date('2025-09-23T00:00:00.000Z')
        });

        await expect(
          repo.findByIdAndSkillId({ id: corruptedImportDateId, skillId })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);
        await expect(
          repo.findByIdAndSkillId({ id: corruptedTmbId, skillId })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);
        await expect(
          repo.findByIdAndSkillId({ id: corruptedRuntimeId, skillId })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);

        const page = await repo.findPageBySkillId({ skillId });
        expect(page.total).toBe(5);
        expect(page.list.map((item) => item._id)).toEqual([
          corruptedRuntimeId,
          corruptedImportDateId,
          legacyNullsId,
          legacyMinimalId
        ]);

        const storages = await repo.findStorageByIds({
          ids: [
            legacyMinimalId,
            legacyNullsId,
            corruptedImportDateId,
            corruptedTmbId,
            corruptedRuntimeId
          ]
        });
        expect(storages).toHaveLength(5);
      });

      it('commits with afterCommit, supports ordinary ClientSession, rejects foreign tx, and rolls back active tx writes', async () => {
        const skillId = createEntityId();
        const tmbId = createEntityId();

        // 1. 普通非事务 ClientSession 透传（MongoDB）
        if (ctx.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<
            AgentSkillsVersionMongoDoc,
            Model<AgentSkillsVersionMongoDoc>
          >(agentSkillsVersionMongoCollection);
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
        }

        // 跨方言与 log 数据源 DbSession 均 fail-closed 拒绝（含无效 ID / 空数组早退分支）
        const oppositeDialect = ctx.dialect === 'mongo' ? 'oceanbase' : 'mongo';
        const foreignDialectManaged = createManagedDbSession({
          dialect: oppositeDialect,
          datasource: 'main',
          nativeTx: { engine: `${oppositeDialect}-mock` }
        });
        const foreignLogManaged = createManagedDbSession({
          dialect: ctx.dialect,
          datasource: 'log',
          nativeTx: { engine: `${ctx.dialect}-log-mock` }
        });
        try {
          for (const badTx of [foreignDialectManaged.session, foreignLogManaged.session]) {
            await expect(
              repo.create({
                data: { skillId, tmbId, storageKey: 'bad-tx.zip' },
                tx: badTx
              })
            ).rejects.toThrow(DbConfigurationError);
            await expect(
              repo.findByIdAndSkillId({ id: 'bad-id', skillId, tx: badTx })
            ).rejects.toThrow(DbConfigurationError);
            await expect(repo.findStorageByIds({ ids: [], tx: badTx })).rejects.toThrow(
              DbConfigurationError
            );
            await expect(repo.findPageBySkillId({ skillId: 'bad-id', tx: badTx })).rejects.toThrow(
              DbConfigurationError
            );
            await expect(
              repo.updateVersionNameByIdAndSkillId({
                id: 'bad-id',
                skillId,
                versionName: 'x',
                tx: badTx
              })
            ).rejects.toThrow(DbConfigurationError);
            await expect(repo.deleteBySkillIds({ skillIds: [], tx: badTx })).rejects.toThrow(
              DbConfigurationError
            );
          }
        } finally {
          await foreignDialectManaged.dispose();
          await foreignLogManaged.dispose();
        }

        if (ctx.dialect !== 'mongo') {
          await repo.create({
            data: {
              skillId,
              tmbId,
              versionName: 'baseline',
              storageKey: 'baseline/v0.zip'
            }
          });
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
        const afterRollbackPage = await repo.findPageBySkillId({ skillId, useReadReplica: true });
        expect(afterRollbackPage.total).toBe(2);
        expect(
          (
            await repo.findByIdAndSkillId({
              id: committedVersion._id,
              skillId,
              useReadReplica: true
            })
          )?.versionName
        ).toBe('tx-committed');
      });
    });
  }
});

describe('AgentSkillsVersionRepository MongoDB legacy upgrade, bidirectional compat & explain', () => {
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

      const legacyConnection = harness.client.connection.useDb(harness.client.connection.name, {
        noListener: true
      });
      const legacyModel = legacyConnection.model(
        'agent_skills_versions',
        LegacyAgentSkillsVersionSchema
      );
      // 模拟旧 getMongoModel('agent_skills_versions', schema) 两参数调用，验证物理集合名与新声明严格一致
      expect(legacyModel.collection.name).toBe('agent_skills_versions');
      expect(legacyModel.collection.name).toBe(agentSkillsVersionMongoCollection.name);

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

  it('verifies OceanBase live SHOW INDEX, EXPLAIN index plans, MEDIUMTEXT capacity, and NO_BACKSLASH_ESCAPES writes', async () => {
    const obUri = process.env.FASTGPT_TEST_OCEANBASE_URI?.trim() ?? '';
    if (obUri.length === 0) {
      return;
    }

    const harness = await createOceanBaseTestHarness({
      uri: obUri,
      tables: [AgentSkillsVersionTableName],
      ddls: [AGENT_SKILLS_VERSION_OCEANBASE_DDL]
    });

    try {
      const repo = injectRepo(AgentSkillsVersionRepoToken);
      const executor = getOceanBaseExecutor<AgentSkillsVersionDatabase>({
        datasource: 'main'
      });

      const showIndexes = await sql<{ Key_name?: string }>`
        SHOW INDEX FROM agent_skills_versions
      `.execute(executor);
      expect(new Set(showIndexes.rows.map((row) => row.Key_name))).toEqual(
        new Set(['PRIMARY', 'fg_asv_skill_ctime_id'])
      );

      const targetSkillId = createEntityId();
      const tmbId = createEntityId();
      const targetCreated = await repo.create({
        data: {
          skillId: targetSkillId,
          tmbId,
          versionName: 'v-target',
          storageKey: 'agent-skills/target/v1.zip',
          runtimeSkills: [{ name: 's1', description: 'desc', path: 'SKILL.md' }],
          createdAt: new Date('2026-06-01T00:00:00.000Z')
        }
      });

      // 写入跨多 skill 的噪声行并刷新统计信息，确保 CBO 基于真实分布选择 fg_asv_skill_ctime_id
      const noiseRows = Array.from({ length: 60 }, (_, idx) => ({
        _id: createEntityId(),
        skill_id: idx < 5 ? targetSkillId : createEntityId(),
        tmb_id: tmbId,
        version_name: `noise-${idx}`,
        storage_key: `agent-skills/noise/${idx}.zip`,
        runtime_skills_json: '[]',
        import_source_json: null,
        created_at: new Date(Date.UTC(2026, 5, 2, 0, 0, idx))
      }));
      await executor.insertInto(AgentSkillsVersionTableName).values(noiseRows).execute();
      await sql`ANALYZE TABLE agent_skills_versions`.execute(executor);

      const { captureNonTx, captureRolledBackTx, explainQueries } = createOceanBaseExplainCapture({
        executor,
        repoToken: AgentSkillsVersionRepoToken
      });

      type ExpectedPlanRule = {
        sqlPrefix: 'select' | 'update' | 'delete';
        expectedIndex: string;
        sqlIncludes?: RegExp;
        label: string;
      };
      const assertExplainEntries = async ({
        captured,
        rules,
        label
      }: {
        captured: readonly CompiledQuery[];
        rules: readonly ExpectedPlanRule[];
        label: string;
      }) => {
        const plans = await explainQueries(captured);
        expect(
          plans.length,
          `Expected ${label} to capture ${rules.length} non-INSERT SQL statements, got ${plans.length}:\n${plans.map((p) => p.sql).join('\n---\n')}`
        ).toBe(rules.length);
        for (const [idx, rule] of rules.entries()) {
          const entry = plans[idx];
          expect(
            entry.sql.trimStart().toLowerCase().startsWith(rule.sqlPrefix),
            `Expected ${rule.label} SQL to start with ${rule.sqlPrefix}, got:\n${entry.sql}`
          ).toBe(true);
          if (rule.sqlIncludes !== undefined) {
            expect(
              entry.sql,
              `Expected ${rule.label} SQL to match ${rule.sqlIncludes}, got:\n${entry.sql}`
            ).toMatch(rule.sqlIncludes);
          }
          expect(
            entry.plan,
            `Expected ${rule.label} EXPLAIN to avoid TABLE FULL SCAN, got:\n${entry.plan}`
          ).not.toMatch(/TABLE FULL SCAN/i);
          const obPlanRegex =
            rule.expectedIndex === 'PRIMARY'
              ? /(?:TABLE (?:GET|RANGE SCAN|SKIP SCAN)\s*\|\s*agent_skills_versions(?:\s|\||$)|TABLE (?:RANGE|SKIP|GET) SCAN\s*\|[^|\n]*\(PRIMARY(?:,[^)]*)?\))/
              : new RegExp(
                  `TABLE (?:RANGE|SKIP|GET) SCAN\\s*\\|[^|\\n]*\\(${rule.expectedIndex}(?:,[^)]*)?\\)`
                );
          expect(
            obPlanRegex.test(entry.plan),
            `Expected ${rule.label} EXPLAIN to select ${rule.expectedIndex}, got:\n${entry.plan}`
          ).toBe(true);
        }
      };

      const pageQueries = await captureNonTx(async () => {
        const res = await repo.findPageBySkillId({ skillId: targetSkillId, offset: 0, limit: 5 });
        expect(res.total).toBe(6);
        expect(res.list).toHaveLength(5);
      });
      await assertExplainEntries({
        captured: pageQueries,
        label: 'findPageBySkillId',
        rules: [
          {
            sqlPrefix: 'select',
            expectedIndex: 'fg_asv_skill_ctime_id',
            sqlIncludes: /count\(\*\)/i,
            label: 'findPageBySkillId(count)'
          },
          {
            sqlPrefix: 'select',
            expectedIndex: 'fg_asv_skill_ctime_id',
            sqlIncludes: /order by/i,
            label: 'findPageBySkillId(list)'
          }
        ]
      });

      const pageNonCurrentQueries = await captureNonTx(async () => {
        const res = await repo.findPageBySkillId({
          skillId: targetSkillId,
          currentVersionId: targetCreated._id,
          isCurrent: false,
          offset: 0,
          limit: 5
        });
        expect(res.total).toBe(5);
        expect(res.list).toHaveLength(5);
        expect(res.list.every((item) => item._id !== targetCreated._id)).toBe(true);
      });
      await assertExplainEntries({
        captured: pageNonCurrentQueries,
        label: 'findPageBySkillId(isCurrent=false)',
        rules: [
          {
            sqlPrefix: 'select',
            expectedIndex: 'fg_asv_skill_ctime_id',
            sqlIncludes: /count\(\*\).*NOT\s*\(`_id`\s*<=>\s*\?\)/is,
            label: 'findPageBySkillId(isCurrent=false,count)'
          },
          {
            sqlPrefix: 'select',
            expectedIndex: 'fg_asv_skill_ctime_id',
            sqlIncludes: /NOT\s*\(`_id`\s*<=>\s*\?\).*order by/is,
            label: 'findPageBySkillId(isCurrent=false,list)'
          }
        ]
      });

      const pageCurrentQueries = await captureNonTx(async () => {
        const res = await repo.findPageBySkillId({
          skillId: targetSkillId,
          currentVersionId: targetCreated._id,
          isCurrent: true,
          offset: 0,
          limit: 5
        });
        expect(res.total).toBe(1);
        expect(res.list.map((item) => item._id)).toEqual([targetCreated._id]);
      });
      await assertExplainEntries({
        captured: pageCurrentQueries,
        label: 'findPageBySkillId(isCurrent=true)',
        rules: [
          {
            sqlPrefix: 'select',
            expectedIndex: 'PRIMARY',
            sqlIncludes: /count\(\*\)/i,
            label: 'findPageBySkillId(isCurrent=true,count)'
          },
          {
            sqlPrefix: 'select',
            expectedIndex: 'PRIMARY',
            sqlIncludes: /order by/i,
            label: 'findPageBySkillId(isCurrent=true,list)'
          }
        ]
      });

      const byIdQueries = await captureNonTx(async () => {
        expect(
          (await repo.findByIdAndSkillId({ id: targetCreated._id, skillId: targetSkillId }))?._id
        ).toBe(targetCreated._id);
      });
      await assertExplainEntries({
        captured: byIdQueries,
        label: 'findByIdAndSkillId',
        rules: [
          {
            sqlPrefix: 'select',
            expectedIndex: 'PRIMARY',
            label: 'findByIdAndSkillId'
          }
        ]
      });

      const storageQueries = await captureNonTx(async () => {
        const rows = await repo.findStorageByIds({ ids: [targetCreated._id] });
        expect(rows.map((item) => item._id)).toEqual([targetCreated._id]);
      });
      await assertExplainEntries({
        captured: storageQueries,
        label: 'findStorageByIds',
        rules: [
          {
            sqlPrefix: 'select',
            expectedIndex: 'PRIMARY',
            label: 'findStorageByIds'
          }
        ]
      });

      const updateQueries = await captureRolledBackTx(async (tx) => {
        expect(
          await repo.updateVersionNameByIdAndSkillId({
            id: targetCreated._id,
            skillId: targetSkillId,
            versionName: 'v-plan-updated',
            tx
          })
        ).toBe(true);
      });
      await assertExplainEntries({
        captured: updateQueries,
        label: 'updateVersionNameByIdAndSkillId',
        rules: [
          {
            sqlPrefix: 'update',
            expectedIndex: 'PRIMARY',
            label: 'updateVersionNameByIdAndSkillId'
          }
        ]
      });

      const deleteQueries = await captureRolledBackTx(async (tx) => {
        expect(await repo.deleteBySkillIds({ skillIds: [targetSkillId], tx })).toBe(6);
      });
      await assertExplainEntries({
        captured: deleteQueries,
        label: 'deleteBySkillIds',
        rules: [
          {
            sqlPrefix: 'delete',
            expectedIndex: 'fg_asv_skill_ctime_id',
            label: 'deleteBySkillIds'
          }
        ]
      });

      // 验证 MEDIUMTEXT 容量（> 64KB UTF-8 不会触发 TEXT 截断报错）
      const largeVersionName = '版'.repeat(27_000) + 'end';
      const largeVer = await repo.create({
        data: {
          skillId: targetSkillId,
          tmbId,
          versionName: largeVersionName,
          storageKey: 'agent-skills/target/large.zip'
        }
      });
      expect(
        (await repo.findByIdAndSkillId({ id: largeVer._id, skillId: targetSkillId }))?.versionName
      ).toBe(largeVersionName);

      // NO_BACKSLASH_ESCAPES 会话下验证字符串与 JSON 写路径无损往返
      await executor.transaction().execute(async (trx) => {
        const origModeRow = await sql<{ mode: string }>`SELECT @@SESSION.sql_mode AS mode`.execute(
          trx
        );
        const origMode = origModeRow.rows[0]?.mode ?? '';
        await sql`SET SESSION sql_mode = ${origMode ? `${origMode},NO_BACKSLASH_ESCAPES` : 'NO_BACKSLASH_ESCAPES'}`.execute(
          trx
        );
        try {
          const { session: txSession } = createManagedDbSession({
            dialect: 'oceanbase',
            datasource: 'main',
            nativeTx: trx
          });
          const importedAt = new Date('2026-07-01T12:34:56.789Z');
          const createdInMode = await repo.create({
            data: {
              skillId: targetSkillId,
              tmbId,
              versionName: 'v\\1 "quoted" \'single\' %_! 😀',
              storageKey: 'dir\\sub\\archive.zip',
              runtimeSkills: [
                {
                  name: 'skill\\one',
                  description: 'line1\nline2\\q"w %_! 😀',
                  path: 'pkg\\SKILL.md'
                }
              ],
              importSource: {
                originalFilename: 'a\\b "c".zip',
                importedAt
              }
            },
            tx: txSession
          });
          const readBack = await repo.findByIdAndSkillId({
            id: createdInMode._id,
            skillId: targetSkillId,
            tx: txSession
          });
          expect(readBack).toMatchObject({
            versionName: 'v\\1 "quoted" \'single\' %_! 😀',
            storageKey: 'dir\\sub\\archive.zip',
            runtimeSkills: [
              {
                name: 'skill\\one',
                description: 'line1\nline2\\q"w %_! 😀',
                path: 'pkg\\SKILL.md'
              }
            ],
            importSource: {
              originalFilename: 'a\\b "c".zip',
              importedAt
            }
          });

          expect(
            await repo.updateVersionNameByIdAndSkillId({
              id: createdInMode._id,
              skillId: targetSkillId,
              versionName: 'updated\\name "2"',
              tx: txSession
            })
          ).toBe(true);
          expect(
            (
              await repo.findByIdAndSkillId({
                id: createdInMode._id,
                skillId: targetSkillId,
                tx: txSession
              })
            )?.versionName
          ).toBe('updated\\name "2"');
        } finally {
          await sql`SET SESSION sql_mode = ${origMode}`.execute(trx);
        }
      });
    } finally {
      await harness.close();
    }
  }, 90_000);
});
