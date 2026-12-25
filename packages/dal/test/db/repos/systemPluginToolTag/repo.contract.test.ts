import { sql } from 'kysely';
import { mongo, Schema, Types, type Model } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError, DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { DEFAULT_MONGO_INSERT_CHUNK_SIZE } from '../../../../db/mongo/query';
import { getOceanBaseExecutor } from '../../../../db/oceanbase/base';
import {
  SystemPluginToolTagCollectionName,
  systemPluginToolTagMongoCollection,
  type SystemPluginToolTagMongoDoc
} from '../../../../db/repos/systemPluginToolTag/mongo/schema';
import {
  SYSTEM_PLUGIN_TOOL_TAG_OCEANBASE_DDL,
  SystemPluginToolTagTableName
} from '../../../../db/repos/systemPluginToolTag/oceanbase/table';
import { SystemPluginToolTagRepoToken } from '@fastgpt/dal/db/repos/systemPluginToolTag/repo';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  assertOceanBaseExplainEntries,
  captureAndExplainMongoQuery,
  createContractBackends,
  createOceanBaseExplainCapture,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';

const legacySystemPluginToolTagIndexes = [
  { key: { tagId: 1 }, options: { unique: true } },
  { key: { tagOrder: 1 } }
] as const;

describe('SystemPluginToolTagRepository OceanBase DDL & L0 SQL behavior', () => {
  it('declares native OceanBase utf8mb4_bin DDL with fg_ index naming', () => {
    expect(SYSTEM_PLUGIN_TOOL_TAG_OCEANBASE_DDL).toContain(
      'CREATE TABLE IF NOT EXISTS `system_plugin_tool_tags`'
    );
    expect(SYSTEM_PLUGIN_TOOL_TAG_OCEANBASE_DDL).toContain('`tag_order` DOUBLE NULL DEFAULT 0');
    expect(SYSTEM_PLUGIN_TOOL_TAG_OCEANBASE_DDL).toContain('`tag_id` VARBINARY(1020) NOT NULL');
    expect(SYSTEM_PLUGIN_TOOL_TAG_OCEANBASE_DDL).not.toContain('tag_id_key');
    expect(SYSTEM_PLUGIN_TOOL_TAG_OCEANBASE_DDL).toContain(
      'UNIQUE KEY `fg_spt_tag_id_uniq` (`tag_id`)'
    );
    expect(SYSTEM_PLUGIN_TOOL_TAG_OCEANBASE_DDL).toContain(
      'KEY `fg_spt_tag_order` (`tag_order`, `_id`)'
    );
    expect(SYSTEM_PLUGIN_TOOL_TAG_OCEANBASE_DDL).toContain(
      'DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;'
    );
  });

  it('compiles OceanBase Kysely queries and isolates corrupted rows without requiring live DB', async () => {
    const validId = new Types.ObjectId().toHexString();
    const emptyTagRowId = new Types.ObjectId().toHexString();
    const mock = createMockOceanBaseKysely(async (compiled) => {
      if (compiled.sql.includes('where `tag_order` >= ?')) {
        return { rows: [{ tag_order: -2.5 }] };
      }
      if (compiled.sql.includes('where `tag_order` is null')) {
        return { rows: [] };
      }
      return {
        rows: [
          {
            _id: validId,
            tag_id: 'search',
            tag_name: { en: 'Search' },
            tag_order: null,
            is_system: 1
          },
          {
            _id: emptyTagRowId,
            tag_id: '',
            tag_name: 'Corrupted',
            tag_order: 1,
            is_system: 0
          }
        ]
      };
    });

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => mock.db
    });
    try {
      const repo = injectRepo(SystemPluginToolTagRepoToken);
      const list = await repo.listAll();
      expect(list).toEqual([
        {
          _id: validId,
          tagId: 'search',
          tagName: { en: 'Search', 'zh-CN': 'Search' },
          tagOrder: 0,
          isSystem: true
        }
      ]);
      expect(await repo.findMinTagOrder()).toBe(-2.5);
    } finally {
      await closeDbRuntime();
    }
  });
});

describe.each(
  createContractBackends({
    mongoCollections: [systemPluginToolTagMongoCollection],
    oceanBaseTables: [SystemPluginToolTagTableName],
    oceanBaseDdls: [SYSTEM_PLUGIN_TOOL_TAG_OCEANBASE_DDL]
  })
)('SystemPluginToolTagRepository contract (%s backend)', (backend) => {
  const repo = injectRepo(SystemPluginToolTagRepoToken);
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

  it('creates, lists ordered by (tagOrder, _id), updates name/order, upserts, and deletes cleanly', async () => {
    expect(await repo.findMinTagOrder()).toBeNull();

    const first = await repo.create({
      data: {
        tagId: 'search',
        tagName: { en: 'Search', 'zh-CN': '搜索', 'zh-Hant': '搜尋' },
        tagOrder: 10,
        isSystem: true
      }
    });
    const second = await repo.create({
      data: {
        tagId: 'custom',
        tagName: 'Custom Tag',
        tagOrder: 5
      }
    });

    expect(first.isSystem).toBe(true);
    expect(second.isSystem).toBe(false);
    expect(await repo.findMinTagOrder()).toBe(5);

    // 重复 tagId 映射到 DbUniqueConflictError
    await expect(
      repo.create({
        data: {
          tagId: 'search',
          tagName: 'Duplicate',
          tagOrder: 0
        }
      })
    ).rejects.toBeInstanceOf(DbUniqueConflictError);

    const listed = await repo.listAll({ useReadReplica: true });
    expect(listed.map((item) => item.tagId)).toEqual(['custom', 'search']);

    // 更新名称（含不存在与空 tagId 边界）
    expect(
      await repo.updateNameByTagId({
        tagId: 'custom',
        data: { tagName: '  Renamed Tag  ' }
      })
    ).toEqual({ matchedCount: 1, modifiedCount: 1 });
    // 幂等更新相同名称时 matched=1、modified=0
    expect(
      await repo.updateNameByTagId({
        tagId: 'custom',
        data: { tagName: 'Renamed Tag' }
      })
    ).toEqual({ matchedCount: 1, modifiedCount: 0 });
    expect(
      await repo.updateNameByTagId({
        tagId: 'non-existent',
        data: { tagName: 'Ghost' }
      })
    ).toEqual({ matchedCount: 0, modifiedCount: 0 });
    expect(
      await repo.updateNameByTagId({
        tagId: '',
        data: { tagName: 'Empty' }
      })
    ).toEqual({ matchedCount: 0, modifiedCount: 0 });

    // 批量更新顺序（同批重复 tagId 以最后一项为准）
    await repo.updateOrders({
      data: {
        tags: [
          { tagId: 'search', tagOrder: 100 },
          { tagId: 'search', tagOrder: -2 },
          { tagId: 'custom', tagOrder: 3 }
        ]
      }
    });
    expect(await repo.findMinTagOrder()).toBe(-2);
    const afterReorder = await repo.listAll();
    expect(afterReorder.map((item) => ({ tagId: item.tagId, tagOrder: item.tagOrder }))).toEqual([
      { tagId: 'search', tagOrder: -2 },
      { tagId: 'custom', tagOrder: 3 }
    ]);
    expect(afterReorder.find((item) => item.tagId === 'custom')?.tagName).toBe('Renamed Tag');

    // 批量幂等 upsert（更新已有并插入新项）
    await repo.upsertMany({
      data: {
        tags: [
          {
            tagId: 'search',
            tagName: { en: 'Web Search', 'zh-CN': '联网搜索' },
            tagOrder: 0,
            isSystem: true
          },
          {
            tagId: 'finance',
            tagName: { en: 'Finance', 'zh-CN': '金融' },
            tagOrder: 1,
            isSystem: true
          }
        ]
      }
    });
    const afterUpsert = await repo.listAll();
    expect(afterUpsert.map((item) => item.tagId)).toEqual(['search', 'finance', 'custom']);
    expect(afterUpsert[0]?.tagName).toEqual({ en: 'Web Search', 'zh-CN': '联网搜索' });
    expect(afterUpsert[0]?._id).toBe(first._id);

    // 删除标签
    expect(await repo.deleteByTagId({ tagId: 'custom' })).toBe(1);
    expect(await repo.deleteByTagId({ tagId: 'custom' })).toBe(0);
    expect(await repo.deleteByTagId({ tagId: '' })).toBe(0);
  });

  it('normalizes legacy null/missing tagOrder, isSystem, partial i18n tagName, and keeps findMinTagOrder symmetric', async () => {
    // 插入带缺失/null tagOrder、部分语言 tagName、空 tagId 的历史脏文档
    const rawTable =
      ctx.dialect === 'mongo' ? SystemPluginToolTagCollectionName : SystemPluginToolTagTableName;
    await ctx.insertRawRow({
      table: rawTable,
      row:
        ctx.dialect === 'mongo'
          ? {
              _id: new Types.ObjectId(),
              tagId: 'legacy-null-order',
              tagName: { 'zh-CN': '历史标签', 'zh-Hant': null },
              tagOrder: null,
              isSystem: null
            }
          : {
              _id: new Types.ObjectId().toHexString(),
              tag_id: 'legacy-null-order',
              tag_name: JSON.stringify({ 'zh-CN': '历史标签', 'zh-Hant': null }),
              tag_order: null,
              is_system: null
            }
    });
    await ctx.insertRawRow({
      table: rawTable,
      row:
        ctx.dialect === 'mongo'
          ? {
              _id: new Types.ObjectId(),
              tagId: 'positive-order',
              tagName: 'Positive',
              tagOrder: 5,
              isSystem: true
            }
          : {
              _id: new Types.ObjectId().toHexString(),
              tag_id: 'positive-order',
              tag_name: JSON.stringify('Positive'),
              tag_order: 5,
              is_system: 1
            }
    });
    await ctx.insertRawRow({
      table: rawTable,
      row:
        ctx.dialect === 'mongo'
          ? {
              _id: new Types.ObjectId(),
              tagId: '',
              tagName: 'Corrupted Empty TagId',
              tagOrder: 1
            }
          : {
              _id: new Types.ObjectId().toHexString(),
              tag_id: '',
              tag_name: JSON.stringify('Corrupted Empty TagId'),
              tag_order: 1,
              is_system: 0
            }
    });

    const list = await repo.listAll();
    expect(list.map((item) => item.tagId)).toEqual(['legacy-null-order', 'positive-order']);
    expect(list[0]).toMatchObject({
      tagId: 'legacy-null-order',
      tagName: { en: '', 'zh-CN': '历史标签' },
      tagOrder: 0,
      isSystem: false
    });
    // ReadSchema 将 null tagOrder 归约为 0，findMinTagOrder 须保持对称返回 0 而非 5
    expect(await repo.findMinTagOrder()).toBe(0);

    // 插入负排序后，findMinTagOrder 应返回 -4
    await repo.create({
      data: {
        tagId: 'negative-order',
        tagName: 'Negative',
        tagOrder: -4
      }
    });
    expect(await repo.findMinTagOrder()).toBe(-4);
  });

  it('normalizes BSON Decimal128 tagOrder symmetrically across listAll and findMinTagOrder', async () => {
    if (ctx.dialect !== 'mongo') {
      return;
    }

    const { Decimal128 } = mongo.BSON;
    await ctx.insertRawRow({
      table: SystemPluginToolTagCollectionName,
      row: {
        _id: new Types.ObjectId(),
        tagId: 'decimal-min-tag',
        tagName: 'Decimal Min',
        tagOrder: Decimal128.fromString('-3.5'),
        isSystem: true
      }
    });
    await ctx.insertRawRow({
      table: SystemPluginToolTagCollectionName,
      row: {
        _id: new Types.ObjectId(),
        tagId: 'decimal-overflow-tag',
        tagName: 'Decimal Overflow',
        tagOrder: Decimal128.fromString('-1E+400'),
        isSystem: false
      }
    });
    await repo.create({
      data: {
        tagId: 'regular-tag',
        tagName: 'Regular',
        tagOrder: 5
      }
    });

    const list = await repo.listAll();
    expect(list.map((item) => ({ tagId: item.tagId, tagOrder: item.tagOrder }))).toEqual([
      { tagId: 'decimal-min-tag', tagOrder: -3.5 },
      { tagId: 'regular-tag', tagOrder: 5 }
    ]);
    expect(await repo.findMinTagOrder()).toBe(-3.5);
  });

  it('preserves fractional negative tagOrder across listAll and findMinTagOrder on OceanBase', async () => {
    if (ctx.dialect !== 'oceanbase') {
      return;
    }

    await repo.create({
      data: { tagId: 'double-min-tag', tagName: 'Double Min', tagOrder: -3.5, isSystem: true }
    });
    await repo.create({
      data: { tagId: 'regular-tag', tagName: 'Regular', tagOrder: 5 }
    });

    const list = await repo.listAll();
    expect(list.map((item) => ({ tagId: item.tagId, tagOrder: item.tagOrder }))).toEqual([
      { tagId: 'double-min-tag', tagOrder: -3.5 },
      { tagId: 'regular-tag', tagOrder: 5 }
    ]);
    expect(await repo.findMinTagOrder()).toBe(-3.5);
  });

  it('preserves English fallback when zh-CN is missing while honoring explicit empty translations and omitting null optional locales', async () => {
    const rawTable =
      ctx.dialect === 'mongo' ? SystemPluginToolTagCollectionName : SystemPluginToolTagTableName;
    await ctx.insertRawRow({
      table: rawTable,
      row:
        ctx.dialect === 'mongo'
          ? {
              _id: new Types.ObjectId(),
              tagId: 'en-only',
              tagName: { en: 'Search' },
              tagOrder: 1,
              isSystem: true
            }
          : {
              _id: new Types.ObjectId().toHexString(),
              tag_id: 'en-only',
              tag_name: JSON.stringify({ en: 'Search' }),
              tag_order: 1,
              is_system: 1
            }
    });
    await ctx.insertRawRow({
      table: rawTable,
      row:
        ctx.dialect === 'mongo'
          ? {
              _id: new Types.ObjectId(),
              tagId: 'explicit-empty-zh',
              tagName: { en: 'Search', 'zh-CN': '' },
              tagOrder: 2,
              isSystem: true
            }
          : {
              _id: new Types.ObjectId().toHexString(),
              tag_id: 'explicit-empty-zh',
              tag_name: JSON.stringify({ en: 'Search', 'zh-CN': '' }),
              tag_order: 2,
              is_system: 1
            }
    });
    await ctx.insertRawRow({
      table: rawTable,
      row:
        ctx.dialect === 'mongo'
          ? {
              _id: new Types.ObjectId(),
              tagId: 'null-optional-locales',
              tagName: { en: 'Tools', 'zh-CN': '工具', 'ko-KR': null, 'tr-TR': null, ar: null },
              tagOrder: 3,
              isSystem: true
            }
          : {
              _id: new Types.ObjectId().toHexString(),
              tag_id: 'null-optional-locales',
              tag_name: JSON.stringify({
                en: 'Tools',
                'zh-CN': '工具',
                'ko-KR': null,
                'tr-TR': null,
                ar: null
              }),
              tag_order: 3,
              is_system: 1
            }
    });
    await ctx.insertRawRow({
      table: rawTable,
      row:
        ctx.dialect === 'mongo'
          ? {
              _id: new Types.ObjectId(),
              tagId: 'valid-optional-locales',
              tagName: {
                en: 'Tools',
                'zh-CN': '工具',
                'zh-Hant': '工具',
                'ko-KR': '도구',
                'tr-TR': 'Araçlar',
                ar: 'أدوات'
              },
              tagOrder: 4,
              isSystem: true
            }
          : {
              _id: new Types.ObjectId().toHexString(),
              tag_id: 'valid-optional-locales',
              tag_name: JSON.stringify({
                en: 'Tools',
                'zh-CN': '工具',
                'zh-Hant': '工具',
                'ko-KR': '도구',
                'tr-TR': 'Araçlar',
                ar: 'أدوات'
              }),
              tag_order: 4,
              is_system: 1
            }
    });

    const list = await repo.listAll();
    const byId = new Map(list.map((item) => [item.tagId, item]));

    const enOnly = byId.get('en-only');
    expect(enOnly?.tagName).toEqual({ en: 'Search', 'zh-CN': 'Search' });

    const explicitEmpty = byId.get('explicit-empty-zh');
    expect(explicitEmpty?.tagName).toEqual({ en: 'Search', 'zh-CN': '' });

    const nullOptionals = byId.get('null-optional-locales');
    expect(nullOptionals?.tagName).toEqual({ en: 'Tools', 'zh-CN': '工具' });
    expect(typeof nullOptionals?.tagName === 'object' && 'ko-KR' in nullOptionals.tagName).toBe(
      false
    );
    expect(typeof nullOptionals?.tagName === 'object' && 'tr-TR' in nullOptionals.tagName).toBe(
      false
    );
    expect(typeof nullOptionals?.tagName === 'object' && 'ar' in nullOptionals.tagName).toBe(false);

    const validOptionals = byId.get('valid-optional-locales');
    expect(validOptionals?.tagName).toEqual({
      en: 'Tools',
      'zh-CN': '工具',
      'zh-Hant': '工具',
      'ko-KR': '도구',
      'tr-TR': 'Araçlar',
      ar: 'أدوات'
    });
  });

  it('preserves plain-string tagName literals without double JSON.parse corruption', async () => {
    const literalStrings = [
      { tagId: 'str-true', tagName: 'true', tagOrder: 1 },
      { tagId: 'str-false', tagName: 'false', tagOrder: 2 },
      { tagId: 'str-null', tagName: 'null', tagOrder: 3 },
      { tagId: 'str-quoted', tagName: '"quoted"', tagOrder: 4 },
      { tagId: 'str-json-like', tagName: '{"en":"Search"}', tagOrder: 5 },
      { tagId: 'str-num', tagName: '123', tagOrder: 6 }
    ] as const;

    const createdFirst = await repo.create({
      data: literalStrings[0]
    });
    expect(createdFirst.tagName).toBe('true');

    await repo.upsertMany({
      data: {
        tags: literalStrings.slice(1).map((item) => ({
          ...item,
          isSystem: false
        }))
      }
    });

    const listed = await repo.listAll();
    expect(listed.map((item) => ({ tagId: item.tagId, tagName: item.tagName }))).toEqual(
      literalStrings.map((item) => ({ tagId: item.tagId, tagName: item.tagName }))
    );
  });

  it('handles chunk boundaries (> 500) for upsertMany, updateOrders, and listAll without truncation', async () => {
    const count = DEFAULT_MONGO_INSERT_CHUNK_SIZE + 5;
    const bulkTags = Array.from({ length: count }, (_, idx) => ({
      tagId: `tag-${idx}`,
      tagName: `Tag ${idx}`,
      tagOrder: count - idx,
      isSystem: idx % 2 === 0
    }));

    await repo.upsertMany({ data: { tags: bulkTags } });
    if (ctx.dialect === 'oceanbase') {
      const obDb = getOceanBaseExecutor({ datasource: 'main' });
      const capture = createOceanBaseExplainCapture({
        executor: obDb,
        repoToken: SystemPluginToolTagRepoToken
      });
      const capturedQueries = await capture.captureNonTx(() => repo.listAll());
      expect(capturedQueries).toHaveLength(2);
      for (const query of capturedQueries) {
        expect(query.sql).toContain('where `_id` > ? order by `_id` asc limit ?');
        expect(query.parameters).toHaveLength(2);
        expect(query.parameters[1]).toBe(500);
      }
      expect(capturedQueries[0]?.parameters[0]).toBe('');
      expect(capturedQueries[1]?.parameters[0]).toMatch(/^[0-9a-f]{24}$/);
    }
    const allBefore = await repo.listAll();
    expect(allBefore).toHaveLength(count);
    expect(allBefore[0]?.tagId).toBe(`tag-${count - 1}`);

    await repo.updateOrders({
      data: {
        tags: bulkTags.map((item, idx) => ({ tagId: item.tagId, tagOrder: idx }))
      }
    });
    const allAfter = await repo.listAll();
    expect(allAfter).toHaveLength(count);
    expect(allAfter[0]?.tagId).toBe('tag-0');
    expect(allAfter[count - 1]?.tagId).toBe(`tag-${count - 1}`);
  });

  it('commits and rolls back transactions cleanly and serializes findMinTagOrder inside active tx', async () => {
    await runInTransaction(
      async (tx) => {
        await repo.create({
          data: { tagId: 'tx-committed', tagName: 'Committed', tagOrder: 2 },
          tx
        });
        expect(await repo.findMinTagOrder({ tx })).toBe(2);
      },
      { repos: [SystemPluginToolTagRepoToken] }
    );
    expect((await repo.listAll()).map((item) => item.tagId)).toEqual(['tx-committed']);

    await expect(
      runInTransaction(
        async (tx) => {
          await repo.create({
            data: { tagId: 'tx-rolled-back', tagName: 'RolledBack', tagOrder: -10 },
            tx
          });
          throw new Error('force rollback');
        },
        { repos: [SystemPluginToolTagRepoToken] }
      )
    ).rejects.toThrow('force rollback');

    expect((await repo.listAll()).map((item) => item.tagId)).toEqual(['tx-committed']);
    expect(await repo.findMinTagOrder()).toBe(2);

    // 校验跨方言 foreign tx 即使在空参数/早退路径也会被第一时间拦截
    const foreignManaged = createManagedDbSession({
      dialect: ctx.dialect === 'mongo' ? 'oceanbase' : 'mongo',
      datasource: 'main',
      nativeTx: { engine: 'foreign-mock' }
    });
    try {
      await expect(repo.listAll({ tx: foreignManaged.session })).rejects.toBeInstanceOf(
        DbConfigurationError
      );
      await expect(
        repo.deleteByTagId({ tagId: '', tx: foreignManaged.session })
      ).rejects.toBeInstanceOf(DbConfigurationError);
      await expect(
        repo.updateOrders({ data: { tags: [] }, tx: foreignManaged.session })
      ).rejects.toBeInstanceOf(DbConfigurationError);
      await expect(
        repo.upsertMany({ data: { tags: [] }, tx: foreignManaged.session })
      ).rejects.toBeInstanceOf(DbConfigurationError);
    } finally {
      foreignManaged.dispose('aborted');
    }
  });

  it('preserves NO-PAD trailing-space semantics for tagId uniqueness, updates, and deletes', async () => {
    const base = await repo.create({
      data: { tagId: 'tag-nopad', tagName: 'Base', tagOrder: 1 }
    });
    const spaced = await repo.create({
      data: { tagId: 'tag-nopad ', tagName: 'Spaced', tagOrder: 2 }
    });
    expect(spaced._id).not.toBe(base._id);
    await expect(
      repo.create({ data: { tagId: 'tag-nopad', tagName: 'Dup', tagOrder: 3 } })
    ).rejects.toBeInstanceOf(DbUniqueConflictError);

    expect(
      await repo.updateNameByTagId({ tagId: 'tag-nopad ', data: { tagName: 'Spaced Updated' } })
    ).toEqual({ matchedCount: 1, modifiedCount: 1 });
    await repo.updateOrders({ data: { tags: [{ tagId: 'tag-nopad', tagOrder: 9 }] } });

    const listed = await repo.listAll();
    expect(
      listed.map((item) => ({ tagId: item.tagId, tagName: item.tagName, tagOrder: item.tagOrder }))
    ).toEqual([
      { tagId: 'tag-nopad ', tagName: 'Spaced Updated', tagOrder: 2 },
      { tagId: 'tag-nopad', tagName: 'Base', tagOrder: 9 }
    ]);

    expect(await repo.deleteByTagId({ tagId: 'tag-nopad ' })).toBe(1);
    expect((await repo.listAll()).map((item) => item.tagId)).toEqual(['tag-nopad']);
  });

  if (backend.dialect === 'oceanbase') {
    it('uses fg_ and PRIMARY index plans without TABLE FULL SCAN on OceanBase core queries', async () => {
      const repo = injectRepo(SystemPluginToolTagRepoToken);
      const obDb = getOceanBaseExecutor({ datasource: 'main' });
      const noiseRows = Array.from({ length: 505 }, (_, i) => ({
        _id: i.toString(16).padStart(24, '0'),
        tag_id: Buffer.from(`noise-tag-${i}`, 'utf8'),
        tag_name: JSON.stringify(`Noise ${i}`),
        tag_order: i === 500 ? null : i,
        is_system: 0
      }));
      const targetRow = {
        _id: 'fffffffffffffffffffffff0',
        tag_id: Buffer.from('tag-explain', 'utf8'),
        tag_name: JSON.stringify('Explain Tag'),
        tag_order: 1,
        is_system: 0
      };
      await obDb.insertInto(SystemPluginToolTagTableName).values(noiseRows.slice(0, 500)).execute();
      await obDb
        .insertInto(SystemPluginToolTagTableName)
        .values([...noiseRows.slice(500), targetRow])
        .execute();
      await sql`ANALYZE TABLE system_plugin_tool_tags`.execute(obDb);
      const capture = createOceanBaseExplainCapture({
        executor: obDb,
        repoToken: SystemPluginToolTagRepoToken
      });

      const listAllCaptured = await capture.captureNonTx(() => repo.listAll());
      await assertOceanBaseExplainEntries({
        captured: listAllCaptured,
        explainQueries: capture.explainQueries,
        label: 'systemPluginToolTag.listAll',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [{ table: SystemPluginToolTagTableName, index: 'PRIMARY' }],
            sqlIncludes: /where `_id` > \? order by `_id` asc limit \?/,
            label: 'listAll(page1)'
          },
          {
            sqlPrefix: 'select',
            scans: [{ table: SystemPluginToolTagTableName, index: 'PRIMARY' }],
            sqlIncludes: /where `_id` > \? order by `_id` asc limit \?/,
            label: 'listAll(page2)'
          }
        ]
      });

      const minOrderCaptured = await capture.captureNonTx(() => repo.findMinTagOrder());
      await assertOceanBaseExplainEntries({
        captured: minOrderCaptured,
        explainQueries: capture.explainQueries,
        label: 'systemPluginToolTag.findMinTagOrder',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [{ table: SystemPluginToolTagTableName, index: 'fg_spt_tag_order' }],
            sqlIncludes: /where `tag_order` >= \? order by `tag_order` asc limit \?/,
            label: 'findMinTagOrder(min nonnull)'
          },
          {
            sqlPrefix: 'select',
            scans: [{ table: SystemPluginToolTagTableName, index: 'fg_spt_tag_order' }],
            sqlIncludes: /where `tag_order` is null limit \?/,
            label: 'findMinTagOrder(null existence)'
          }
        ]
      });

      const updateNameCaptured = await capture.captureRolledBackTx((tx) =>
        repo.updateNameByTagId({ tagId: 'tag-explain', data: { tagName: 'Renamed' }, tx })
      );
      await assertOceanBaseExplainEntries({
        captured: updateNameCaptured,
        explainQueries: capture.explainQueries,
        label: 'systemPluginToolTag.updateNameByTagId',
        rules: [
          {
            sqlPrefix: 'update',
            scans: [{ table: SystemPluginToolTagTableName, index: 'fg_spt_tag_id_uniq' }],
            sqlIncludes: /where `tag_id` = /,
            label: 'updateNameByTagId'
          }
        ]
      });

      const updateOrdersCaptured = await capture.captureRolledBackTx((tx) =>
        repo.updateOrders({
          data: { tags: [{ tagId: 'tag-explain', tagOrder: 4 }] },
          tx
        })
      );
      await assertOceanBaseExplainEntries({
        captured: updateOrdersCaptured,
        explainQueries: capture.explainQueries,
        label: 'systemPluginToolTag.updateOrders',
        rules: [
          {
            sqlPrefix: 'update',
            scans: [{ table: SystemPluginToolTagTableName, index: 'fg_spt_tag_id_uniq' }],
            sqlIncludes: /case when `tag_id` = /i,
            label: 'updateOrders'
          }
        ]
      });

      const deleteCaptured = await capture.captureRolledBackTx((tx) =>
        repo.deleteByTagId({ tagId: 'tag-explain', tx })
      );
      await assertOceanBaseExplainEntries({
        captured: deleteCaptured,
        explainQueries: capture.explainQueries,
        label: 'systemPluginToolTag.deleteByTagId',
        rules: [
          {
            sqlPrefix: 'delete',
            scans: [{ table: SystemPluginToolTagTableName, index: 'fg_spt_tag_id_uniq' }],
            sqlIncludes: /where `tag_id` = /,
            label: 'deleteByTagId'
          }
        ]
      });
    });

    it('round-trips backslash and JSON values under NO_BACKSLASH_ESCAPES', async () => {
      const repo = injectRepo(SystemPluginToolTagRepoToken);
      await runInTransaction(
        async (tx) => {
          const db = getOceanBaseExecutor({ datasource: 'main', tx });
          const modeRow = await sql<{ mode: string }>`
            SELECT @@SESSION.sql_mode AS mode
          `.execute(db);
          const originalMode = modeRow.rows[0]?.mode ?? '';
          try {
            await sql`
              SET SESSION sql_mode = CONCAT_WS(',', NULLIF(@@SESSION.sql_mode, ''), 'NO_BACKSLASH_ESCAPES')
            `.execute(db);
            const tagId = 'tag\\nbs_%!';
            const tagName = { en: 'Name\\"x', 'zh-CN': '中文\\x' };
            const created = await repo.create({
              data: { tagId, tagName, tagOrder: 3, isSystem: true },
              tx
            });
            expect(created).toMatchObject({ tagId, tagName, tagOrder: 3, isSystem: true });
            const found = (await repo.listAll({ tx })).find((item) => item.tagId === tagId);
            expect(found).toMatchObject({ _id: created._id, tagName });
            const updated = await repo.updateNameByTagId({
              tagId,
              data: { tagName: 'Upd\\name' },
              tx
            });
            expect(updated).toEqual({ matchedCount: 1, modifiedCount: 1 });
            expect(
              (await repo.listAll({ tx })).find((item) => item._id === created._id)?.tagName
            ).toBe('Upd\\name');
            expect(await repo.deleteByTagId({ tagId, tx })).toBe(1);
          } finally {
            await sql`SET SESSION sql_mode = ${originalMode}`.execute(db);
          }
        },
        { dialect: 'oceanbase' }
      );
    });
  }
});

describe('SystemPluginToolTagRepository MongoDB index & explain verification', () => {
  it('preserves legacy physical collection name and indexes in-place with zero drift', async () => {
    const harness = await createMongoTestHarness({ collections: [] });
    try {
      const legacyModel = harness.client.model(
        SystemPluginToolTagCollectionName,
        new Schema({ tagId: String, tagName: Schema.Types.Mixed, tagOrder: Number })
      );
      expect(legacyModel.collection.name).toBe(SystemPluginToolTagCollectionName);

      const { liveIndexes } = await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: systemPluginToolTagMongoCollection,
        legacyIndexes: legacySystemPluginToolTagIndexes,
        expectedCreatedIndexNames: []
      });

      expect(liveIndexes.map((idx) => idx.name).sort()).toEqual(['_id_', 'tagId_1', 'tagOrder_1']);
    } finally {
      await harness.close();
    }
  });

  it('uses IXSCAN on tagOrder_1 and tagId_1 without COLLSCAN on core queries', async () => {
    const harness = await createMongoTestHarness({
      collections: [systemPluginToolTagMongoCollection]
    });
    try {
      const repo = injectRepo(SystemPluginToolTagRepoToken);
      const model = getDbRuntime('mongo').bindMongoModel<
        SystemPluginToolTagMongoDoc,
        Model<SystemPluginToolTagMongoDoc>
      >(systemPluginToolTagMongoCollection);

      await repo.create({
        data: { tagId: 'search', tagName: 'Search', tagOrder: 1 }
      });

      const minOrderExplain = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () => repo.findMinTagOrder()
      });
      expect(minOrderExplain.explain.usesIndex('tagOrder_1')).toBe(true);
      expect(minOrderExplain.explain.hasCollscan).toBe(false);
      expect(minOrderExplain.explain.hasSort).toBe(false);

      const updateExplain = await captureAndExplainMongoQuery({
        model,
        method: 'updateOne',
        run: () => repo.updateNameByTagId({ tagId: 'search', data: { tagName: 'Updated' } })
      });
      expect(updateExplain.explain.usesIndex('tagId_1')).toBe(true);
      expect(updateExplain.explain.hasCollscan).toBe(false);
    } finally {
      await harness.close();
    }
  });
});
