import { sql } from 'kysely';
import { mongo, Schema, Types, type Model } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DEFAULT_MONGO_INSERT_CHUNK_SIZE } from '../../../../db/mongo/query';
import { getOceanBaseExecutor } from '../../../../db/oceanbase/base';
import {
  SystemPluginToolCollectionName,
  systemPluginToolMongoCollection,
  type SystemPluginToolMongoDoc
} from '../../../../db/repos/systemPluginTool/mongo/schema';
import {
  SYSTEM_PLUGIN_TOOL_OCEANBASE_DDL,
  SystemPluginToolTableName
} from '../../../../db/repos/systemPluginTool/oceanbase/table';
import { SystemPluginToolRepoToken } from '@fastgpt/dal/db/repos/systemPluginTool/repo';
import {
  SYSTEM_PLUGIN_TOOL_STATUS_CODE,
  decodeSystemPluginToolStatus,
  encodeSystemPluginToolStatus
} from '@fastgpt/dal/db/repos/systemPluginTool/repo.type';
import { systemPluginToolTagMongoCollection } from '../../../../db/repos/systemPluginToolTag/mongo/schema';
import {
  SYSTEM_PLUGIN_TOOL_TAG_OCEANBASE_DDL,
  SystemPluginToolTagTableName
} from '../../../../db/repos/systemPluginToolTag/oceanbase/table';
import { SystemPluginToolTagRepoToken } from '@fastgpt/dal/db/repos/systemPluginToolTag/repo';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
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
import { SystemToolCodec } from '@fastgpt/global/core/app/tool/systemTool/codec';
import { PluginStatusEnum } from '@fastgpt/global/core/plugin/type';

const legacySystemPluginToolIndexes = [{ key: { pluginId: 1 } }] as const;

describe('SystemPluginToolRepository OceanBase DDL & L0 SQL behavior', () => {
  it('declares native OceanBase utf8mb4_bin DDL with associated_plugin_id index and fg_ naming', () => {
    expect(SYSTEM_PLUGIN_TOOL_OCEANBASE_DDL).toContain(
      'CREATE TABLE IF NOT EXISTS `system_plugin_tools`'
    );
    expect(SYSTEM_PLUGIN_TOOL_OCEANBASE_DDL).toContain('`status` TINYINT NULL DEFAULT 1');
    expect(SYSTEM_PLUGIN_TOOL_OCEANBASE_DDL).toContain(
      '`secrets_disabled` TINYINT(1) NOT NULL DEFAULT 0'
    );
    expect(SYSTEM_PLUGIN_TOOL_OCEANBASE_DDL).toContain('`plugin_id` VARBINARY(1020) NOT NULL');
    expect(SYSTEM_PLUGIN_TOOL_OCEANBASE_DDL).toContain(
      '`associated_plugin_id` VARBINARY(512) NULL'
    );
    expect(SYSTEM_PLUGIN_TOOL_OCEANBASE_DDL).not.toContain('plugin_id_key');
    expect(SYSTEM_PLUGIN_TOOL_OCEANBASE_DDL).not.toContain('associated_plugin_id_key');
    expect(SYSTEM_PLUGIN_TOOL_OCEANBASE_DDL).toContain('KEY `fg_sys_tool_plugin_id` (`plugin_id`)');
    expect(SYSTEM_PLUGIN_TOOL_OCEANBASE_DDL).toContain(
      'KEY `fg_sys_tool_plugin_order` (`plugin_order`)'
    );
    expect(SYSTEM_PLUGIN_TOOL_OCEANBASE_DDL).toContain(
      'KEY `fg_sys_tool_assoc_plugin` (`associated_plugin_id`)'
    );
    expect(SYSTEM_PLUGIN_TOOL_OCEANBASE_DDL).toContain(
      'DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;'
    );
  });

  it('compiles OceanBase Kysely queries, preserves secrets_disabled three-state, and escapes LIKE wildcards', async () => {
    const id = new Types.ObjectId().toHexString();
    const mock = createMockOceanBaseKysely(async (compiled) => {
      if (compiled.sql.startsWith('update')) {
        return { rows: [], numAffectedRows: 1n, numChangedRows: 1n };
      }
      return {
        rows: [
          {
            _id: id,
            plugin_id: 'systemTool-a',
            status: 3,
            origin_cost: 0,
            current_cost: 0,
            has_token_fee: 0,
            system_key_cost: 0,
            plugin_order: null,
            promote_tags: null,
            hide_tags: null,
            secrets_val: null,
            secrets_disabled: 1,
            input_list_val: { apiKey: 'legacy' },
            associated_plugin_id: 'app-1',
            custom_config: { name: 'Tool A' }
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
      const repo = injectRepo(SystemPluginToolRepoToken);
      const found = await repo.findByPluginId({ pluginId: 'systemTool-a' });
      expect(found?.status).toBe(PluginStatusEnum.Offline);
      expect(found?.secretsVal).toBeNull();
      expect(found?.customConfig?.associatedPluginId).toBe('app-1');

      await repo.updateChildrenByParentPrefix({
        parentPluginId: 'tool_100%\\x',
        data: { status: PluginStatusEnum.Hidden }
      });
      const updateQuery = mock.queries.find(
        (q) => q.sql.includes("ESCAPE '!'") && q.sql.startsWith('update')
      );
      expect(updateQuery).toBeDefined();
      const likePattern = (updateQuery?.parameters ?? []).find((parameter) =>
        Buffer.isBuffer(parameter)
      );
      expect(likePattern).toBeDefined();
      expect(Buffer.from(likePattern as Buffer).toString('utf8')).toBe('tool!_100!%\\x/%');
    } finally {
      await closeDbRuntime();
    }
  });
});

describe.each(
  createContractBackends({
    mongoCollections: [systemPluginToolMongoCollection, systemPluginToolTagMongoCollection],
    oceanBaseTables: [SystemPluginToolTableName, SystemPluginToolTagTableName],
    oceanBaseDdls: [SYSTEM_PLUGIN_TOOL_OCEANBASE_DDL, SYSTEM_PLUGIN_TOOL_TAG_OCEANBASE_DDL]
  })
)('SystemPluginToolRepository contract (%s backend)', (backend) => {
  const repo = injectRepo(SystemPluginToolRepoToken);
  const tagRepo = injectRepo(SystemPluginToolTagRepoToken);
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

  it('encodes and decodes all four status TINYINT values symmetrically across persistence and reads', async () => {
    expect(encodeSystemPluginToolStatus(PluginStatusEnum.Normal)).toBe(1);
    expect(encodeSystemPluginToolStatus(PluginStatusEnum.SoonOffline)).toBe(2);
    expect(encodeSystemPluginToolStatus(PluginStatusEnum.Offline)).toBe(3);
    expect(encodeSystemPluginToolStatus(PluginStatusEnum.Hidden)).toBe(4);
    expect(decodeSystemPluginToolStatus(1)).toBe(PluginStatusEnum.Normal);
    expect(decodeSystemPluginToolStatus(2)).toBe(PluginStatusEnum.SoonOffline);
    expect(decodeSystemPluginToolStatus(3)).toBe(PluginStatusEnum.Offline);
    expect(decodeSystemPluginToolStatus(4)).toBe(PluginStatusEnum.Hidden);
    expect(decodeSystemPluginToolStatus('1')).toBe(PluginStatusEnum.Normal);
    expect(decodeSystemPluginToolStatus('2')).toBe(PluginStatusEnum.SoonOffline);
    expect(decodeSystemPluginToolStatus('3')).toBe(PluginStatusEnum.Offline);
    expect(decodeSystemPluginToolStatus(' 3 ')).toBe(PluginStatusEnum.Offline);
    expect(decodeSystemPluginToolStatus('3.0')).toBe(PluginStatusEnum.Offline);
    expect(decodeSystemPluginToolStatus('4')).toBe(PluginStatusEnum.Hidden);
    expect(decodeSystemPluginToolStatus(undefined)).toBe(PluginStatusEnum.Normal);
    expect(decodeSystemPluginToolStatus(null)).toBe(PluginStatusEnum.Normal);
    expect(decodeSystemPluginToolStatus(99)).toBe(PluginStatusEnum.Normal);
    expect(decodeSystemPluginToolStatus('')).toBe(PluginStatusEnum.Normal);
    expect(decodeSystemPluginToolStatus('0x3')).toBe(PluginStatusEnum.Normal);
    expect(decodeSystemPluginToolStatus('Offline')).toBe(PluginStatusEnum.Normal);

    for (const status of [
      PluginStatusEnum.Normal,
      PluginStatusEnum.SoonOffline,
      PluginStatusEnum.Offline,
      PluginStatusEnum.Hidden
    ] as const) {
      const pluginId = `systemTool-status-${status}`;
      const created = await repo.create({
        data: { pluginId, status }
      });
      expect(created.status).toBe(status);

      const loaded = await repo.findByPluginId({ pluginId, useReadReplica: true });
      expect(loaded?.status).toBe(status);
    }

    // 校验底层 MongoDB 物理存储为数字 TINYINT（1/2/3/4）以保证滚动升级兼容
    if (ctx.dialect === 'mongo') {
      const model = getDbRuntime('mongo').bindMongoModel<
        SystemPluginToolMongoDoc,
        Model<SystemPluginToolMongoDoc>
      >(systemPluginToolMongoCollection);
      const rawHidden = await model.collection.findOne({ pluginId: 'systemTool-status-Hidden' });
      expect(rawHidden?.status).toBe(SYSTEM_PLUGIN_TOOL_STATUS_CODE.Hidden);
      const rawOffline = await model.collection.findOne({ pluginId: 'systemTool-status-Offline' });
      expect(rawOffline?.status).toBe(SYSTEM_PLUGIN_TOOL_STATUS_CODE.Offline);
    }
  });

  it('preserves secretsVal three-state semantics (absent vs null vs object) with legacy inputListVal fallback', async () => {
    // 1. 仅存在历史 inputListVal 且 secretsVal 缺省 -> 允许回退读取 inputListVal
    const rawTable =
      ctx.dialect === 'mongo' ? SystemPluginToolCollectionName : SystemPluginToolTableName;
    await ctx.insertRawRow({
      table: rawTable,
      row:
        ctx.dialect === 'mongo'
          ? {
              _id: new Types.ObjectId(),
              pluginId: 'systemTool-legacy-secret',
              status: 1,
              inputListVal: { apiKey: 'legacy-token' }
            }
          : {
              _id: new Types.ObjectId().toHexString(),
              plugin_id: 'systemTool-legacy-secret',
              status: 1,
              secrets_disabled: 0,
              input_list_val: JSON.stringify({ apiKey: 'legacy-token' })
            }
    });
    const legacyRow = await repo.findByPluginId({ pluginId: 'systemTool-legacy-secret' });
    expect(legacyRow).not.toBeNull();
    expect(legacyRow?.secretsVal).toBeUndefined();
    expect(legacyRow?.inputListVal).toEqual({ apiKey: 'legacy-token' });
    expect(SystemToolCodec.getConfiguredSecretsVal(legacyRow)).toEqual({ apiKey: 'legacy-token' });

    // 2. 显式写入 secretsVal: null -> 保留 null 语义并阻断回退到 inputListVal
    await repo.upsertByPluginId({
      pluginId: 'systemTool-legacy-secret',
      data: { secretsVal: null }
    });
    const disabledRow = await repo.findByPluginId({ pluginId: 'systemTool-legacy-secret' });
    expect(disabledRow?.secretsVal).toBeNull();
    expect(SystemToolCodec.getConfiguredSecretsVal(disabledRow)).toBeUndefined();

    // 3. 局部更新其他字段（省略 secretsVal）不覆盖既有 secretsVal: null
    await repo.upsertByPluginId({
      pluginId: 'systemTool-legacy-secret',
      data: { currentCost: 5, promoteTags: ['wecom'], hideTags: ['wecom'] }
    });
    const afterPartialUpdate = await repo.findByPluginId({ pluginId: 'systemTool-legacy-secret' });
    expect(afterPartialUpdate?.currentCost).toBe(5);
    expect(afterPartialUpdate?.secretsVal).toBeNull();
    expect(afterPartialUpdate?.promoteTags).toEqual(['wecom']);
    expect(afterPartialUpdate?.hideTags).toEqual(['wecom']);

    // 4. 显式传入 promoteTags: null / hideTags: null 清空已有标签，读回归一为 undefined
    await repo.updateByPluginId({
      pluginId: 'systemTool-legacy-secret',
      data: { promoteTags: null, hideTags: null }
    });
    const afterClearTags = await repo.findByPluginId({ pluginId: 'systemTool-legacy-secret' });
    expect(afterClearTags?.promoteTags).toBeUndefined();
    expect(afterClearTags?.hideTags).toBeUndefined();
    expect(afterClearTags?.secretsVal).toBeNull();
  });

  it('tolerates historical dirty non-core fields in authoritative reads without silently dropping valid tools', async () => {
    const rawTable =
      ctx.dialect === 'mongo' ? SystemPluginToolCollectionName : SystemPluginToolTableName;
    await ctx.insertRawRow({
      table: rawTable,
      row:
        ctx.dialect === 'mongo'
          ? {
              _id: new Types.ObjectId(),
              pluginId: 'systemTool-dirty-noncore',
              status: 99,
              originCost: 'not-a-number',
              currentCost: null,
              hasTokenFee: 'invalid',
              systemKeyCost: Number.NaN,
              pluginOrder: null,
              promoteTags: ['wecom', 'unknown-future-tag'],
              hideTags: 'not-an-array',
              customConfig: {
                tags: ['search', 123],
                avatar: null
              }
            }
          : {
              _id: new Types.ObjectId().toHexString(),
              plugin_id: 'systemTool-dirty-noncore',
              status: 99,
              origin_cost: null,
              current_cost: null,
              has_token_fee: null,
              system_key_cost: null,
              plugin_order: null,
              promote_tags: JSON.stringify(['wecom', 'unknown-future-tag']),
              hide_tags: JSON.stringify('not-an-array'),
              custom_config: JSON.stringify({
                tags: ['search', 123],
                avatar: null
              })
            }
    });
    await ctx.insertRawRow({
      table: rawTable,
      row:
        ctx.dialect === 'mongo'
          ? {
              _id: new Types.ObjectId(),
              pluginId: '',
              status: 1
            }
          : {
              _id: new Types.ObjectId().toHexString(),
              plugin_id: '',
              status: 1
            }
    });

    const all = await repo.listAll();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({
      pluginId: 'systemTool-dirty-noncore',
      status: PluginStatusEnum.Normal,
      originCost: 0,
      currentCost: 0,
      hasTokenFee: false,
      systemKeyCost: 0,
      promoteTags: ['wecom'],
      customConfig: {
        tags: ['search']
      }
    });
    expect(all[0]?.pluginOrder).toBeUndefined();
    expect(all[0]?.hideTags).toBeUndefined();
    expect(all[0]?.customConfig).not.toHaveProperty('avatar');
  });

  it('matches legacy Mongoose read semantics for string status/cost/boolean/pluginOrder and keeps findMinPluginOrder symmetric', async () => {
    if (ctx.dialect !== 'mongo') {
      return;
    }

    await ctx.insertRawRow({
      table: SystemPluginToolCollectionName,
      row: {
        _id: new Types.ObjectId(),
        pluginId: 'systemTool-legacy-coerced',
        status: '3',
        originCost: '1.5',
        currentCost: '3.5',
        systemKeyCost: '2',
        hasTokenFee: 'true',
        pluginOrder: '-7'
      }
    });
    await ctx.insertRawRow({
      table: SystemPluginToolCollectionName,
      row: {
        _id: new Types.ObjectId(),
        pluginId: 'systemTool-legacy-bool-variants',
        status: '4',
        originCost: ' 0 ',
        currentCost: '1e2',
        systemKeyCost: ' ',
        hasTokenFee: 'yes',
        pluginOrder: '1e500'
      }
    });
    await ctx.insertRawRow({
      table: SystemPluginToolCollectionName,
      row: {
        _id: new Types.ObjectId(),
        pluginId: 'systemTool-legacy-bool-false',
        status: '2',
        hasTokenFee: '0',
        pluginOrder: Number.NaN
      }
    });
    await ctx.insertRawRow({
      table: SystemPluginToolCollectionName,
      row: {
        _id: new Types.ObjectId(),
        pluginId: 'systemTool-legacy-object-dirty',
        status: { bad: true },
        hasTokenFee: 0,
        pluginOrder: { bad: true }
      }
    });

    const coerced = await repo.findByPluginId({ pluginId: 'systemTool-legacy-coerced' });
    expect(coerced).toMatchObject({
      pluginId: 'systemTool-legacy-coerced',
      status: PluginStatusEnum.Offline,
      originCost: 1.5,
      currentCost: 3.5,
      systemKeyCost: 2,
      hasTokenFee: true,
      pluginOrder: -7
    });

    const variants = await repo.findByPluginId({ pluginId: 'systemTool-legacy-bool-variants' });
    expect(variants).toMatchObject({
      pluginId: 'systemTool-legacy-bool-variants',
      status: PluginStatusEnum.Hidden,
      originCost: 0,
      currentCost: 100,
      systemKeyCost: 0,
      hasTokenFee: true
    });
    expect(variants?.pluginOrder).toBeUndefined();

    const falseRow = await repo.findByPluginId({ pluginId: 'systemTool-legacy-bool-false' });
    expect(falseRow).toMatchObject({
      pluginId: 'systemTool-legacy-bool-false',
      status: PluginStatusEnum.SoonOffline,
      hasTokenFee: false
    });
    expect(falseRow?.pluginOrder).toBeUndefined();

    // findMinPluginOrder 与 ReadSchema 对称：识别字符串 "-7" 为 -7，溢出/NaN 归约为 0
    expect(await repo.findMinPluginOrder()).toBe(-7);

    // 同一原始 BSON 记录对照基线 Mongoose Schema 读取语义
    if (ctx.dialect === 'mongo') {
      const model = getDbRuntime('mongo').bindMongoModel<
        SystemPluginToolMongoDoc,
        Model<SystemPluginToolMongoDoc>
      >(systemPluginToolMongoCollection);
      const rawDoc = await model.collection.findOne({ pluginId: 'systemTool-legacy-coerced' });
      expect(rawDoc).not.toBeNull();

      const legacySchema = new Schema({
        pluginId: { type: String, required: true },
        status: {
          type: Number,
          get(val: number) {
            switch (val) {
              case 1:
                return 'Normal';
              case 2:
                return 'SoonOffline';
              case 3:
                return 'Offline';
              case 4:
                return 'Hidden';
              default:
                return 'Normal';
            }
          }
        },
        originCost: { type: Number, default: 0 },
        currentCost: { type: Number, default: 0 },
        hasTokenFee: { type: Boolean, default: false },
        pluginOrder: { type: Number },
        systemKeyCost: { type: Number, default: 0 }
      });
      const LegacyModel =
        model.db.models.__LegacySysToolParityCheck ||
        model.db.model('__LegacySysToolParityCheck', legacySchema, SystemPluginToolCollectionName);
      const legacyDoc = await LegacyModel.findOne({ pluginId: 'systemTool-legacy-coerced' });
      expect(legacyDoc).not.toBeNull();
      expect(coerced?.status).toBe(legacyDoc?.status);
      expect(coerced?.originCost).toBe(legacyDoc?.originCost);
      expect(coerced?.currentCost).toBe(legacyDoc?.currentCost);
      expect(coerced?.systemKeyCost).toBe(legacyDoc?.systemKeyCost);
      expect(coerced?.hasTokenFee).toBe(legacyDoc?.hasTokenFee);
      expect(coerced?.pluginOrder).toBe(legacyDoc?.pluginOrder);
    }
  });

  it('normalizes BSON Decimal128 numeric fields identically across DTO reads, findMinPluginOrder, and restoreOfflineByPluginPrefixes', async () => {
    if (ctx.dialect !== 'mongo') {
      return;
    }

    const { Decimal128 } = mongo.BSON;
    await ctx.insertRawRow({
      table: SystemPluginToolCollectionName,
      row: {
        _id: new Types.ObjectId(),
        pluginId: 'systemTool-decimal128-record',
        status: Decimal128.fromString('3'),
        originCost: Decimal128.fromString('1.5'),
        currentCost: Decimal128.fromString('3.5'),
        systemKeyCost: Decimal128.fromString('2'),
        pluginOrder: Decimal128.fromString('-7.5')
      }
    });
    // 同步插入非有限/溢出 Decimal128 记录，验证不干扰 DTO 宽容归约，也不抢占/破坏 findMinPluginOrder 的有限最小值
    await ctx.insertRawRow({
      table: SystemPluginToolCollectionName,
      row: {
        _id: new Types.ObjectId(),
        pluginId: 'systemTool-decimal128-overflow',
        status: Decimal128.fromString('NaN'),
        originCost: Decimal128.fromString('1E+400'),
        currentCost: Decimal128.fromString('Infinity'),
        systemKeyCost: Decimal128.fromString('-0'),
        pluginOrder: Decimal128.fromString('-1E+400')
      }
    });
    await ctx.insertRawRow({
      table: SystemPluginToolCollectionName,
      row: {
        _id: new Types.ObjectId(),
        pluginId: 'systemTool-decimal128-nan-order',
        status: Decimal128.fromString('1'),
        pluginOrder: Decimal128.fromString('NaN')
      }
    });

    const single = await repo.findByPluginId({ pluginId: 'systemTool-decimal128-record' });
    const byIds = await repo.findByPluginIds({ pluginIds: ['systemTool-decimal128-record'] });
    const listed = (await repo.listAll()).find(
      (item) => item.pluginId === 'systemTool-decimal128-record'
    );

    for (const loaded of [single, byIds[0], listed]) {
      expect(loaded).toMatchObject({
        pluginId: 'systemTool-decimal128-record',
        status: PluginStatusEnum.Offline,
        originCost: 1.5,
        currentCost: 3.5,
        systemKeyCost: 2,
        pluginOrder: -7.5
      });
    }

    const overflow = await repo.findByPluginId({ pluginId: 'systemTool-decimal128-overflow' });
    expect(overflow).toMatchObject({
      pluginId: 'systemTool-decimal128-overflow',
      status: PluginStatusEnum.Normal,
      originCost: 0,
      currentCost: 0,
      systemKeyCost: 0
    });
    expect(Object.is(overflow?.systemKeyCost, 0)).toBe(true);
    expect(overflow?.pluginOrder).toBeUndefined();

    // 同一原始记录的最小排序返回有限 JS number -7.5，管理员新建工作流工具计算下一排序得 -8.5
    const minOrder = await repo.findMinPluginOrder();
    expect(minOrder).toBe(-7.5);
    expect(minOrder !== null ? minOrder - 1 : 0).toBe(-8.5);

    // 同一原始 Decimal128 记录与基线 Mongoose Schema 读取语义逐字段对照
    const model = getDbRuntime('mongo').bindMongoModel<
      SystemPluginToolMongoDoc,
      Model<SystemPluginToolMongoDoc>
    >(systemPluginToolMongoCollection);
    const legacySchema = new Schema({
      pluginId: { type: String, required: true },
      status: {
        type: Number,
        get(val: number) {
          switch (val) {
            case 1:
              return 'Normal';
            case 2:
              return 'SoonOffline';
            case 3:
              return 'Offline';
            case 4:
              return 'Hidden';
            default:
              return 'Normal';
          }
        }
      },
      originCost: { type: Number, default: 0 },
      currentCost: { type: Number, default: 0 },
      pluginOrder: { type: Number },
      systemKeyCost: { type: Number, default: 0 }
    });
    const LegacyModel =
      model.db.models.__LegacySysToolDecimal128Parity ||
      model.db.model(
        '__LegacySysToolDecimal128Parity',
        legacySchema,
        SystemPluginToolCollectionName
      );
    const legacyDoc = await LegacyModel.findOne({ pluginId: 'systemTool-decimal128-record' });
    expect(legacyDoc).not.toBeNull();
    expect(single?.status).toBe(legacyDoc?.status);
    expect(single?.originCost).toBe(legacyDoc?.originCost);
    expect(single?.currentCost).toBe(legacyDoc?.currentCost);
    expect(single?.systemKeyCost).toBe(legacyDoc?.systemKeyCost);
    expect(single?.pluginOrder).toBe(legacyDoc?.pluginOrder);

    // 对称校验：status 为 Decimal128("3") 时 restoreOfflineByPluginPrefixes 正常恢复为规范数字 1
    expect(
      await repo.restoreOfflineByPluginPrefixes({
        pluginPrefixes: ['systemTool-decimal128-record']
      })
    ).toBe(1);
    expect((await repo.findByPluginId({ pluginId: 'systemTool-decimal128-record' }))?.status).toBe(
      PluginStatusEnum.Normal
    );
    const rawRestored = await model.collection.findOne({
      pluginId: 'systemTool-decimal128-record'
    });
    expect(rawRestored?.status).toBe(SYSTEM_PLUGIN_TOOL_STATUS_CODE.Normal);
  });

  it('merges customConfig partially without dropping legacy keys and handles missing/null/corrupted parent customConfig', async () => {
    const rawTable =
      ctx.dialect === 'mongo' ? SystemPluginToolCollectionName : SystemPluginToolTableName;
    await ctx.insertRawRow({
      table: rawTable,
      row:
        ctx.dialect === 'mongo'
          ? {
              _id: new Types.ObjectId(),
              pluginId: 'systemTool-legacy-extra-keys',
              status: 1,
              currentCost: 1,
              customConfig: {
                tags: ['old-tag'],
                toolDescription: 'v4.14.6 legacy tool description',
                legacyExtra: { nested: true }
              }
            }
          : {
              _id: new Types.ObjectId().toHexString(),
              plugin_id: 'systemTool-legacy-extra-keys',
              status: 1,
              current_cost: 1,
              custom_config: JSON.stringify({
                tags: ['old-tag'],
                toolDescription: 'v4.14.6 legacy tool description',
                legacyExtra: { nested: true }
              })
            }
    });

    // 1. 仅更新价格（省略 customConfig）-> 原始 BSON 的 customConfig 与未知历史键完整保留
    await repo.upsertByPluginId({
      pluginId: 'systemTool-legacy-extra-keys',
      data: { currentCost: 8 }
    });

    // 2. 仅更新 tags（含 '$' 前缀字面量防表达式注入）-> 局部合并 customConfig.tags，保留 toolDescription 等历史键，且不篡改已有缺失字段
    await repo.upsertByPluginId({
      pluginId: 'systemTool-legacy-extra-keys',
      data: {
        customConfig: { tags: ['new-tag', '$status'] },
        secretsVal: { token: '$pluginId' }
      }
    });

    const updated = await repo.findByPluginId({ pluginId: 'systemTool-legacy-extra-keys' });
    expect(updated?.currentCost).toBe(8);
    expect(updated?.customConfig?.tags).toEqual(['new-tag', '$status']);
    expect(updated?.secretsVal).toEqual({ token: '$pluginId' });

    if (ctx.dialect === 'mongo') {
      const model = getDbRuntime('mongo').bindMongoModel<
        SystemPluginToolMongoDoc,
        Model<SystemPluginToolMongoDoc>
      >(systemPluginToolMongoCollection);
      const rawDoc = await model.collection.findOne({ pluginId: 'systemTool-legacy-extra-keys' });
      expect(rawDoc?.customConfig).toEqual({
        tags: ['new-tag', '$status'],
        toolDescription: 'v4.14.6 legacy tool description',
        legacyExtra: { nested: true }
      });
      // 已有文档原本未落库 originCost，upsert 合并路径不得凭空写入默认字段覆盖
      expect(Object.prototype.hasOwnProperty.call(rawDoc, 'originCost')).toBe(false);
    }

    // 3. 历史父字段 customConfig 缺失 / null / 非对象脏值时局部更新均安全不报错
    await ctx.insertRawRow({
      table: rawTable,
      row:
        ctx.dialect === 'mongo'
          ? { _id: new Types.ObjectId(), pluginId: 'systemTool-missing-cc', status: 1 }
          : {
              _id: new Types.ObjectId().toHexString(),
              plugin_id: 'systemTool-missing-cc',
              status: 1
            }
    });
    await ctx.insertRawRow({
      table: rawTable,
      row:
        ctx.dialect === 'mongo'
          ? {
              _id: new Types.ObjectId(),
              pluginId: 'systemTool-null-cc',
              status: 1,
              customConfig: null
            }
          : {
              _id: new Types.ObjectId().toHexString(),
              plugin_id: 'systemTool-null-cc',
              status: 1,
              custom_config: null
            }
    });
    await ctx.insertRawRow({
      table: rawTable,
      row:
        ctx.dialect === 'mongo'
          ? {
              _id: new Types.ObjectId(),
              pluginId: 'systemTool-bad-cc',
              status: 1,
              customConfig: 'not-an-object'
            }
          : {
              _id: new Types.ObjectId().toHexString(),
              plugin_id: 'systemTool-bad-cc',
              status: 1,
              custom_config: JSON.stringify('not-an-object')
            }
    });

    await repo.upsertByPluginId({
      pluginId: 'systemTool-missing-cc',
      data: { customConfig: { tags: ['a'] } }
    });
    await repo.upsertByPluginId({
      pluginId: 'systemTool-null-cc',
      data: { customConfig: { tags: ['b'] } }
    });
    await repo.updateByPluginId({
      pluginId: 'systemTool-bad-cc',
      data: { customConfig: { tags: ['c'] } }
    });

    expect(
      (await repo.findByPluginId({ pluginId: 'systemTool-missing-cc' }))?.customConfig
    ).toEqual({ tags: ['a'] });
    expect((await repo.findByPluginId({ pluginId: 'systemTool-null-cc' }))?.customConfig).toEqual({
      tags: ['b']
    });
    expect((await repo.findByPluginId({ pluginId: 'systemTool-bad-cc' }))?.customConfig).toEqual({
      tags: ['c']
    });

    // 4. upsertByPluginId 新建文档同时传 customConfig 时正确补全默认标量字段
    await repo.upsertByPluginId({
      pluginId: 'systemTool-fresh-upsert-cc',
      data: { customConfig: { tags: ['fresh'] } }
    });
    const fresh = await repo.findByPluginId({ pluginId: 'systemTool-fresh-upsert-cc' });
    expect(fresh).toMatchObject({
      pluginId: 'systemTool-fresh-upsert-cc',
      status: PluginStatusEnum.Normal,
      originCost: 0,
      currentCost: 0,
      hasTokenFee: false,
      systemKeyCost: 0,
      customConfig: { tags: ['fresh'] }
    });
    if (ctx.dialect === 'mongo') {
      const model = getDbRuntime('mongo').bindMongoModel<
        SystemPluginToolMongoDoc,
        Model<SystemPluginToolMongoDoc>
      >(systemPluginToolMongoCollection);
      const rawFresh = await model.collection.findOne({ pluginId: 'systemTool-fresh-upsert-cc' });
      expect(rawFresh?.status).toBe(SYSTEM_PLUGIN_TOOL_STATUS_CODE.Normal);
      expect(rawFresh?.originCost).toBe(0);
      expect(rawFresh?.currentCost).toBe(0);
      expect(rawFresh?.hasTokenFee).toBe(false);
      expect(rawFresh?.systemKeyCost).toBe(0);
    }
  });

  it('updates children and restores offline tools by escaped prefix boundaries without regex leakage', async () => {
    await repo.create({
      data: {
        pluginId: 'systemTool-a.b+c(1)',
        status: PluginStatusEnum.Offline,
        secretsVal: { k: 'parent-old' }
      }
    });
    await repo.create({
      data: {
        pluginId: 'systemTool-a.b+c(1)/child',
        status: PluginStatusEnum.Offline,
        secretsVal: { k: 'child-old' }
      }
    });
    await repo.create({
      data: {
        pluginId: 'systemTool-a.b+c(1)/nested/sub',
        status: PluginStatusEnum.Offline,
        secretsVal: { k: 'nested-old' }
      }
    });
    await repo.create({
      data: {
        pluginId: 'systemTool-aXb+c(1)/child',
        status: PluginStatusEnum.Offline,
        secretsVal: { k: 'wildcard-sibling' }
      }
    });
    await repo.create({
      data: {
        pluginId: 'systemTool-a.b+c(1)2/child',
        status: PluginStatusEnum.Offline,
        secretsVal: { k: 'prefix-collision' }
      }
    });
    await repo.create({
      data: {
        pluginId: 'systemTool-a.b+c(1)/hidden-child',
        status: PluginStatusEnum.Hidden
      }
    });

    // 1. updateChildrenByParentPrefix 仅更新子工具（`${parent}/...`），不改父工具及相似前缀工具
    const updatedChildren = await repo.updateChildrenByParentPrefix({
      parentPluginId: 'systemTool-a.b+c(1)',
      data: { secretsVal: null }
    });
    expect(updatedChildren).toBe(3);
    expect((await repo.findByPluginId({ pluginId: 'systemTool-a.b+c(1)' }))?.secretsVal).toEqual({
      k: 'parent-old'
    });
    expect(
      (await repo.findByPluginId({ pluginId: 'systemTool-a.b+c(1)/child' }))?.secretsVal
    ).toBeNull();
    expect(
      (await repo.findByPluginId({ pluginId: 'systemTool-a.b+c(1)/nested/sub' }))?.secretsVal
    ).toBeNull();
    expect(
      (await repo.findByPluginId({ pluginId: 'systemTool-aXb+c(1)/child' }))?.secretsVal
    ).toEqual({ k: 'wildcard-sibling' });
    expect(
      (await repo.findByPluginId({ pluginId: 'systemTool-a.b+c(1)2/child' }))?.secretsVal
    ).toEqual({ k: 'prefix-collision' });

    // 2. SQL LIKE 通配符边界测试（含 %、_、\ 字面量不误匹配相似前缀工具），并在 Mongo 测试遗留字符串状态码
    await repo.create({
      data: {
        pluginId: 'systemTool-like_100%\\a',
        status: PluginStatusEnum.Offline
      }
    });
    await repo.create({
      data: {
        pluginId: 'systemTool-like_100%\\a/child',
        status: PluginStatusEnum.Offline
      }
    });
    await repo.create({
      data: {
        pluginId: 'systemTool-likeX1005\\a/child',
        status: PluginStatusEnum.Offline
      }
    });
    expect(
      await repo.updateChildrenByParentPrefix({
        parentPluginId: 'systemTool-like_100%\\a',
        data: { secretsVal: null }
      })
    ).toBe(1);
    expect(
      (await repo.findByPluginId({ pluginId: 'systemTool-like_100%\\a/child' }))?.secretsVal
    ).toBeNull();
    expect(
      (await repo.findByPluginId({ pluginId: 'systemTool-likeX1005\\a/child' }))?.secretsVal
    ).toBeUndefined();

    if (ctx.dialect === 'mongo') {
      await ctx.insertRawRow({
        table: SystemPluginToolCollectionName,
        row: {
          _id: new Types.ObjectId(),
          pluginId: 'systemTool-a.b+c(1)/legacy-str-offline',
          status: '3'
        }
      });
      await ctx.insertRawRow({
        table: SystemPluginToolCollectionName,
        row: {
          _id: new Types.ObjectId(),
          pluginId: 'systemTool-a.b+c(1)/legacy-trimmed-offline',
          status: ' 3 '
        }
      });
      await ctx.insertRawRow({
        table: SystemPluginToolCollectionName,
        row: {
          _id: new Types.ObjectId(),
          pluginId: 'systemTool-a.b+c(1)/string-status',
          status: 'Offline'
        }
      });
    }

    // 3. restoreOfflineByPluginPrefixes 仅将精确匹配及 `${prefix}/...` 下 Offline 恢复为 Normal
    const restored = await repo.restoreOfflineByPluginPrefixes({
      pluginPrefixes: ['systemTool-a.b+c(1)', '']
    });
    expect(restored).toBe(ctx.dialect === 'mongo' ? 5 : 3);
    expect((await repo.findByPluginId({ pluginId: 'systemTool-a.b+c(1)' }))?.status).toBe(
      PluginStatusEnum.Normal
    );
    expect((await repo.findByPluginId({ pluginId: 'systemTool-a.b+c(1)/child' }))?.status).toBe(
      PluginStatusEnum.Normal
    );
    expect(
      (await repo.findByPluginId({ pluginId: 'systemTool-a.b+c(1)/nested/sub' }))?.status
    ).toBe(PluginStatusEnum.Normal);
    if (ctx.dialect === 'mongo') {
      expect(
        (await repo.findByPluginId({ pluginId: 'systemTool-a.b+c(1)/legacy-str-offline' }))?.status
      ).toBe(PluginStatusEnum.Normal);
      expect(
        (await repo.findByPluginId({ pluginId: 'systemTool-a.b+c(1)/legacy-trimmed-offline' }))
          ?.status
      ).toBe(PluginStatusEnum.Normal);
      const model = getDbRuntime('mongo').bindMongoModel<
        SystemPluginToolMongoDoc,
        Model<SystemPluginToolMongoDoc>
      >(systemPluginToolMongoCollection);
      const rawRecovered = await model.collection.findOne({
        pluginId: 'systemTool-a.b+c(1)/legacy-str-offline'
      });
      expect(rawRecovered?.status).toBe(SYSTEM_PLUGIN_TOOL_STATUS_CODE.Normal);
      const rawUntouchedInvalid = await model.collection.findOne({
        pluginId: 'systemTool-a.b+c(1)/string-status'
      });
      expect(rawUntouchedInvalid?.status).toBe('Offline');
    }
    expect(
      (await repo.findByPluginId({ pluginId: 'systemTool-a.b+c(1)/hidden-child' }))?.status
    ).toBe(PluginStatusEnum.Hidden);
    expect((await repo.findByPluginId({ pluginId: 'systemTool-aXb+c(1)/child' }))?.status).toBe(
      PluginStatusEnum.Offline
    );
    expect((await repo.findByPluginId({ pluginId: 'systemTool-a.b+c(1)2/child' }))?.status).toBe(
      PluginStatusEnum.Offline
    );
  });

  it('safely pulls tags with array type guard and clears associatedPluginId while keeping tool metadata', async () => {
    await repo.create({
      data: {
        pluginId: 'commercial-wf-1',
        customConfig: {
          name: 'Workflow Tool 1',
          version: 'v1',
          tags: ['tag-remove', 'tag-keep'],
          associatedPluginId: 'app-1'
        }
      }
    });
    // 插入 customConfig.tags 为非数组字符串（且值恰好等于目标 tagId）的脏行，验证安全跳过不报错
    await ctx.insertRawRow({
      table: ctx.dialect === 'mongo' ? SystemPluginToolCollectionName : SystemPluginToolTableName,
      row:
        ctx.dialect === 'mongo'
          ? {
              _id: new Types.ObjectId(),
              pluginId: 'systemTool-non-array-tags',
              status: 1,
              customConfig: {
                tags: 'tag-remove'
              }
            }
          : {
              _id: new Types.ObjectId().toHexString(),
              plugin_id: 'systemTool-non-array-tags',
              status: 1,
              custom_config: JSON.stringify({
                tags: 'tag-remove'
              })
            }
    });

    expect(await repo.removeTagFromAll({ tagId: 'tag-remove' })).toBe(1);
    expect(
      (await repo.findByPluginId({ pluginId: 'commercial-wf-1' }))?.customConfig?.tags
    ).toEqual(['tag-keep']);

    // 跨分片清理 associatedPluginId（> 500 IDs，首片与尾片均有命中）
    expect(await repo.countByAssociatedPluginIds({ associatedPluginIds: [] })).toBe(0);
    expect(
      await repo.countByAssociatedPluginIds({
        associatedPluginIds: ['app-1', 'missing-app', 'app-1']
      })
    ).toBe(1);
    const extraIds = Array.from(
      { length: DEFAULT_MONGO_INSERT_CHUNK_SIZE + 5 },
      (_, idx) => `extra-app-${idx}`
    );
    const crossChunkAssociatedAppId = extraIds[extraIds.length - 1]!;
    await repo.create({
      data: {
        pluginId: 'commercial-wf-2',
        customConfig: {
          name: 'Workflow Tool 2',
          version: 'v1',
          tags: ['tag-keep'],
          associatedPluginId: crossChunkAssociatedAppId
        }
      }
    });
    const crossChunkAssociatedPluginIds = ['app-1', ...extraIds, crossChunkAssociatedAppId];
    expect(crossChunkAssociatedPluginIds).toHaveLength(DEFAULT_MONGO_INSERT_CHUNK_SIZE + 7);
    expect(
      await repo.countByAssociatedPluginIds({
        associatedPluginIds: crossChunkAssociatedPluginIds
      })
    ).toBe(2);
    expect(
      await repo.clearAssociatedPluginIds({
        associatedPluginIds: crossChunkAssociatedPluginIds
      })
    ).toBe(2);
    expect(
      await repo.countByAssociatedPluginIds({
        associatedPluginIds: crossChunkAssociatedPluginIds
      })
    ).toBe(0);
    expect(await repo.countByAssociatedPluginIds({ associatedPluginIds: ['app-1'] })).toBe(0);

    const afterUnlink = await repo.findByPluginId({ pluginId: 'commercial-wf-1' });
    expect(afterUnlink?.customConfig?.associatedPluginId).toBeUndefined();
    expect(afterUnlink?.customConfig?.name).toBe('Workflow Tool 1');
    expect(afterUnlink?.customConfig?.tags).toEqual(['tag-keep']);
  });

  it('aligns omitted vs explicit null tag semantics and preserves duplicate pluginId create/update/upsert behavior', async () => {
    const omitted = await repo.create({ data: { pluginId: 'tag-defaults-omitted' } });
    expect(omitted.promoteTags).toEqual([]);
    expect(omitted.hideTags).toEqual([]);
    const omittedRead = await repo.findByPluginId({ pluginId: 'tag-defaults-omitted' });
    expect(omittedRead?.promoteTags).toEqual([]);
    expect(omittedRead?.hideTags).toEqual([]);

    const explicitNull = await repo.create({
      data: { pluginId: 'tag-defaults-null', promoteTags: null, hideTags: null }
    });
    expect(explicitNull.promoteTags).toBeUndefined();
    expect(explicitNull.hideTags).toBeUndefined();
    const nullRead = await repo.findByPluginId({ pluginId: 'tag-defaults-null' });
    expect(nullRead?.promoteTags).toBeUndefined();
    expect(nullRead?.hideTags).toBeUndefined();

    const explicit = await repo.create({
      data: { pluginId: 'tag-defaults-array', promoteTags: ['wecom'], hideTags: ['wecom'] }
    });
    expect(explicit.promoteTags).toEqual(['wecom']);
    expect((await repo.findByPluginId({ pluginId: 'tag-defaults-array' }))?.hideTags).toEqual([
      'wecom'
    ]);

    const dup1 = await repo.create({ data: { pluginId: 'duplicate-plugin', currentCost: 1 } });
    const dup2 = await repo.create({ data: { pluginId: 'duplicate-plugin', currentCost: 2 } });
    expect(dup1._id).not.toBe(dup2._id);
    const dupRows = (await repo.findByPluginIds({ pluginIds: ['duplicate-plugin'] })).filter(
      (item) => item._id === dup1._id || item._id === dup2._id
    );
    expect(dupRows).toHaveLength(2);

    const updateResult = await repo.updateByPluginId({
      pluginId: 'duplicate-plugin',
      data: { currentCost: 9 }
    });
    expect(updateResult).toEqual({ matchedCount: 1, modifiedCount: 1 });
    const afterUpdate = (await repo.findByPluginIds({ pluginIds: ['duplicate-plugin'] })).filter(
      (item) => item._id === dup1._id || item._id === dup2._id
    );
    expect(afterUpdate).toHaveLength(2);
    expect(afterUpdate.filter((item) => item.currentCost === 9)).toHaveLength(1);
    expect(afterUpdate.filter((item) => item.currentCost !== 9)).toHaveLength(1);

    await repo.upsertByPluginId({ pluginId: 'duplicate-plugin', data: { currentCost: 11 } });
    const afterUpsert = (await repo.findByPluginIds({ pluginIds: ['duplicate-plugin'] })).filter(
      (item) => item._id === dup1._id || item._id === dup2._id
    );
    expect(afterUpsert).toHaveLength(2);
    expect(afterUpsert.filter((item) => item.currentCost === 11)).toHaveLength(1);

    await repo.upsertByPluginId({ pluginId: 'tag-defaults-upsert-new', data: {} });
    const upsertedNew = await repo.findByPluginId({ pluginId: 'tag-defaults-upsert-new' });
    expect(upsertedNew?.promoteTags).toEqual([]);
    expect(upsertedNew?.hideTags).toEqual([]);
  });

  it('computes findMinPluginOrder symmetrically, supports updateByPluginId/upsertByPluginId, and chunks bulk operations', async () => {
    expect(await repo.findMinPluginOrder()).toBeNull();

    // 仅存在无 pluginOrder 记录 -> 归约为 0
    await repo.upsertByPluginId({
      pluginId: 'systemTool-no-order',
      data: {}
    });
    expect(await repo.findMinPluginOrder()).toBe(0);

    // 新增正排序记录 -> 与缺失排序记录并存时最小有效值为 0
    await repo.upsertByPluginId({
      pluginId: 'systemTool-pos-order',
      data: { pluginOrder: 10, currentCost: 3 }
    });
    expect(await repo.findMinPluginOrder()).toBe(0);

    // 新增负排序记录 -> 最小有效值为 -5
    await repo.updateByPluginId({
      pluginId: 'systemTool-pos-order',
      data: { pluginOrder: -5 }
    });
    expect(await repo.findMinPluginOrder()).toBe(-5);

    // updateByPluginId 空 patch 与不存在记录
    expect(await repo.updateByPluginId({ pluginId: 'systemTool-pos-order', data: {} })).toEqual({
      matchedCount: 1,
      modifiedCount: 0
    });
    expect(
      await repo.updateByPluginId({ pluginId: 'missing-tool', data: { currentCost: 1 } })
    ).toEqual({
      matchedCount: 0,
      modifiedCount: 0
    });

    // 跨分片 upsertPluginOrders、findByPluginIds、listAll（> 500）与 restoreOfflineByPluginPrefixes（> 100）
    const total = DEFAULT_MONGO_INSERT_CHUNK_SIZE + 5;
    const bulkPlugins = Array.from({ length: total }, (_, idx) => ({
      pluginId: `systemTool-bulk-${idx}`,
      pluginOrder: idx
    }));
    await repo.upsertPluginOrders({ data: { plugins: bulkPlugins } });

    if (ctx.dialect === 'oceanbase') {
      const obDb = getOceanBaseExecutor({ datasource: 'main' });
      const capture = createOceanBaseExplainCapture({
        executor: obDb,
        repoToken: SystemPluginToolRepoToken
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

    const allTools = await repo.listAll();
    expect(allTools.length).toBeGreaterThanOrEqual(total);

    const byIds = await repo.findByPluginIds({
      pluginIds: bulkPlugins.map((item) => item.pluginId)
    });
    expect(byIds).toHaveLength(total);

    // 验证 restoreOfflineByPluginPrefixes 超过 100 条分片边界
    await repo.upsertByPluginId({
      pluginId: 'systemTool-chunk-105',
      data: { status: PluginStatusEnum.Offline }
    });
    const manyPrefixes = Array.from({ length: 106 }, (_, idx) => `systemTool-chunk-${idx}`);
    expect(await repo.restoreOfflineByPluginPrefixes({ pluginPrefixes: manyPrefixes })).toBe(1);
    expect((await repo.findByPluginId({ pluginId: 'systemTool-chunk-105' }))?.status).toBe(
      PluginStatusEnum.Normal
    );
  });

  it('commits and rolls back shared transactions across SystemPluginToolTag and SystemPluginTool repos', async () => {
    await tagRepo.create({
      data: { tagId: 'tx-tag', tagName: 'Tx Tag', tagOrder: 0 }
    });
    await repo.create({
      data: {
        pluginId: 'systemTool-tx-tagged',
        customConfig: { tags: ['tx-tag', 'keep-tag'] }
      }
    });

    // 共享事务回滚：删标签后强制抛错，标签与工具 tags 均保持原样
    await expect(
      runInTransaction(
        async (tx) => {
          expect(await repo.findMinPluginOrder({ tx })).toBe(0);
          await tagRepo.deleteByTagId({ tagId: 'tx-tag', tx });
          await repo.removeTagFromAll({ tagId: 'tx-tag', tx });
          throw new Error('abort shared tag delete tx');
        },
        { repos: [SystemPluginToolTagRepoToken, SystemPluginToolRepoToken] }
      )
    ).rejects.toThrow('abort shared tag delete tx');

    expect((await tagRepo.listAll()).map((t) => t.tagId)).toEqual(['tx-tag']);
    expect(
      (await repo.findByPluginId({ pluginId: 'systemTool-tx-tagged' }))?.customConfig?.tags
    ).toEqual(['tx-tag', 'keep-tag']);

    // 共享事务提交：标签删除且工具 tags 同步移除
    await runInTransaction(
      async (tx) => {
        await tagRepo.deleteByTagId({ tagId: 'tx-tag', tx });
        await repo.removeTagFromAll({ tagId: 'tx-tag', tx });
      },
      { repos: [SystemPluginToolTagRepoToken, SystemPluginToolRepoToken] }
    );
    expect(await tagRepo.listAll()).toEqual([]);
    expect(
      (await repo.findByPluginId({ pluginId: 'systemTool-tx-tagged' }))?.customConfig?.tags
    ).toEqual(['keep-tag']);

    // 跨方言 foreign tx 在空数组/早退路径也必须第一时间拒绝
    const foreignManaged = createManagedDbSession({
      dialect: ctx.dialect === 'mongo' ? 'oceanbase' : 'mongo',
      datasource: 'main',
      nativeTx: { engine: 'foreign-mock' }
    });
    const foreignTx = foreignManaged.session;
    try {
      await expect(repo.findByPluginId({ pluginId: '', tx: foreignTx })).rejects.toThrow(
        DbConfigurationError
      );
      await expect(repo.findByPluginIds({ pluginIds: [], tx: foreignTx })).rejects.toThrow(
        DbConfigurationError
      );
      await expect(
        repo.restoreOfflineByPluginPrefixes({ pluginPrefixes: [], tx: foreignTx })
      ).rejects.toThrow(DbConfigurationError);
      await expect(
        repo.clearAssociatedPluginIds({ associatedPluginIds: [], tx: foreignTx })
      ).rejects.toThrow(DbConfigurationError);
      await expect(repo.removeTagFromAll({ tagId: '', tx: foreignTx })).rejects.toThrow(
        DbConfigurationError
      );
      await expect(
        repo.upsertPluginOrders({ data: { plugins: [] }, tx: foreignTx })
      ).rejects.toThrow(DbConfigurationError);
      await expect(
        repo.updateChildrenByParentPrefix({ parentPluginId: '', data: {}, tx: foreignTx })
      ).rejects.toThrow(DbConfigurationError);
    } finally {
      foreignManaged.dispose('aborted');
    }
  });

  it('preserves NO-PAD trailing-space semantics for pluginId, associatedPluginId, and prefix boundaries', async () => {
    const base = await repo.create({
      data: {
        pluginId: 'tool-nopad',
        status: PluginStatusEnum.Offline,
        customConfig: { name: 'Base', associatedPluginId: 'app-nopad' }
      }
    });
    const spaced = await repo.create({
      data: {
        pluginId: 'tool-nopad ',
        status: PluginStatusEnum.Offline,
        customConfig: { name: 'Spaced', associatedPluginId: 'app-nopad ' }
      }
    });
    const child = await repo.create({
      data: { pluginId: 'tool-nopad/child', status: PluginStatusEnum.Offline }
    });

    expect((await repo.findByPluginId({ pluginId: 'tool-nopad' }))?._id).toBe(base._id);
    expect((await repo.findByPluginId({ pluginId: 'tool-nopad ' }))?._id).toBe(spaced._id);
    expect((await repo.findByPluginId({ pluginId: 'tool-nopad/child' }))?._id).toBe(child._id);
    expect((await repo.findByPluginIds({ pluginIds: ['tool-nopad'] })).map((i) => i._id)).toEqual([
      base._id
    ]);

    // 精确前缀仅命中自身与 '/' 子工具，不因 PAD SPACE 误命中尾空格工具
    expect(await repo.restoreOfflineByPluginPrefixes({ pluginPrefixes: ['tool-nopad'] })).toBe(2);
    expect((await repo.findByPluginId({ pluginId: 'tool-nopad' }))?.status).toBe(
      PluginStatusEnum.Normal
    );
    expect((await repo.findByPluginId({ pluginId: 'tool-nopad/child' }))?.status).toBe(
      PluginStatusEnum.Normal
    );
    expect((await repo.findByPluginId({ pluginId: 'tool-nopad ' }))?.status).toBe(
      PluginStatusEnum.Offline
    );

    expect(
      await repo.updateChildrenByParentPrefix({
        parentPluginId: 'tool-nopad',
        data: { status: PluginStatusEnum.Hidden }
      })
    ).toBe(1);
    expect((await repo.findByPluginId({ pluginId: 'tool-nopad/child' }))?.status).toBe(
      PluginStatusEnum.Hidden
    );
    expect((await repo.findByPluginId({ pluginId: 'tool-nopad ' }))?.status).toBe(
      PluginStatusEnum.Offline
    );

    expect(
      await repo.updateByPluginId({
        pluginId: 'tool-nopad',
        data: { status: PluginStatusEnum.Hidden }
      })
    ).toEqual({ matchedCount: 1, modifiedCount: 1 });
    expect((await repo.findByPluginId({ pluginId: 'tool-nopad' }))?.status).toBe(
      PluginStatusEnum.Hidden
    );
    expect((await repo.findByPluginId({ pluginId: 'tool-nopad ' }))?.status).toBe(
      PluginStatusEnum.Offline
    );

    await repo.upsertByPluginId({
      pluginId: 'tool-nopad ',
      data: { status: PluginStatusEnum.Normal }
    });
    expect((await repo.findByPluginId({ pluginId: 'tool-nopad ' }))?.status).toBe(
      PluginStatusEnum.Normal
    );
    expect((await repo.findByPluginId({ pluginId: 'tool-nopad' }))?.status).toBe(
      PluginStatusEnum.Hidden
    );

    await repo.upsertPluginOrders({
      data: { plugins: [{ pluginId: 'tool-nopad ', pluginOrder: 42 }] }
    });
    expect((await repo.findByPluginId({ pluginId: 'tool-nopad ' }))?.pluginOrder).toBe(42);
    expect((await repo.findByPluginId({ pluginId: 'tool-nopad' }))?.pluginOrder).toBeUndefined();

    expect(await repo.clearAssociatedPluginIds({ associatedPluginIds: ['app-nopad'] })).toBe(1);
    expect(
      (await repo.findByPluginId({ pluginId: 'tool-nopad' }))?.customConfig?.associatedPluginId
    ).toBeUndefined();
    expect(
      (await repo.findByPluginId({ pluginId: 'tool-nopad ' }))?.customConfig?.associatedPluginId
    ).toBe('app-nopad ');
    expect(await repo.countByAssociatedPluginIds({ associatedPluginIds: ['app-nopad'] })).toBe(0);
    expect(await repo.countByAssociatedPluginIds({ associatedPluginIds: ['app-nopad '] })).toBe(1);
  });

  if (backend.dialect === 'oceanbase') {
    it('scans tools by bounded primary-key batches before locking only tag-matched rows for removeTagFromAll', async () => {
      const repo = injectRepo(SystemPluginToolRepoToken);
      const obDb = getOceanBaseExecutor({ datasource: 'main' });
      const targetIds = ['fffffffffffffffffffffffe', 'ffffffffffffffffffffffff'];
      const rows = [
        ...Array.from({ length: 505 }, (_, i) => ({
          _id: i.toString(16).padStart(24, '0'),
          plugin_id: Buffer.from(`remove-tag-bulk-${i}`, 'utf8'),
          status: 1,
          origin_cost: 0,
          current_cost: 0,
          has_token_fee: 0,
          system_key_cost: 0,
          plugin_order: i,
          promote_tags: null,
          hide_tags: null,
          secrets_val: null,
          secrets_disabled: 0,
          input_list_val: null,
          associated_plugin_id: null,
          custom_config: JSON.stringify({ name: `Tool ${i}`, tags: ['tag-other'] })
        })),
        ...targetIds.map((id, index) => ({
          _id: id,
          plugin_id: Buffer.from(`remove-tag-target-${index}`, 'utf8'),
          status: 1,
          origin_cost: 0,
          current_cost: 0,
          has_token_fee: 0,
          system_key_cost: 0,
          plugin_order: 505 + index,
          promote_tags: null,
          hide_tags: null,
          secrets_val: null,
          secrets_disabled: 0,
          input_list_val: null,
          associated_plugin_id: null,
          custom_config: JSON.stringify({
            name: `Target ${index}`,
            tags: ['tag-late', 'tag-keep']
          })
        }))
      ];
      for (let offset = 0; offset < rows.length; offset += 500) {
        await obDb
          .insertInto(SystemPluginToolTableName)
          .values(rows.slice(offset, offset + 500))
          .execute();
      }
      await sql`ANALYZE TABLE system_plugin_tools`.execute(obDb);

      const capture = createOceanBaseExplainCapture({
        executor: obDb,
        repoToken: SystemPluginToolRepoToken
      });
      const captured = await capture.captureRolledBackTx((tx) =>
        repo.removeTagFromAll({ tagId: 'tag-late', tx })
      );
      expect(captured).toHaveLength(4);
      expect(captured[0]?.sql).toContain('where `_id` > ? order by `_id` asc limit ?');
      expect(captured[1]?.sql).toContain('where `_id` > ? order by `_id` asc limit ?');
      expect(captured[0]?.parameters[0]).toBe('');
      expect(captured[1]?.parameters[0]).toMatch(/^[0-9a-f]{24}$/);
      const lockQuery = captured[2];
      expect(lockQuery?.sql).toContain('where `_id` in (?, ?) order by `_id` asc for update');
      expect(lockQuery?.parameters).toEqual(targetIds);
      expect(lockQuery?.parameters).not.toContain('000000000000000000000000');
      expect(captured[3]?.sql).toContain('set `custom_config` = CASE `_id`');
      expect(captured[3]?.sql).toContain('where `_id` in (?, ?)');

      expect(await repo.removeTagFromAll({ tagId: 'tag-late' })).toBe(2);
      expect(
        (await repo.findByPluginId({ pluginId: 'remove-tag-target-0' }))?.customConfig?.tags
      ).toEqual(['tag-keep']);
      expect(
        (await repo.findByPluginId({ pluginId: 'remove-tag-target-1' }))?.customConfig?.tags
      ).toEqual(['tag-keep']);
      expect(
        (await repo.findByPluginId({ pluginId: 'remove-tag-bulk-0' }))?.customConfig?.tags
      ).toEqual(['tag-other']);
    });

    it('uses fg_ and PRIMARY index plans without TABLE FULL SCAN on OceanBase core queries', async () => {
      const repo = injectRepo(SystemPluginToolRepoToken);
      const obDb = getOceanBaseExecutor({ datasource: 'main' });
      const noiseRows = Array.from({ length: 505 }, (_, i) => ({
        _id: i.toString(16).padStart(24, '0'),
        plugin_id: Buffer.from(`systemTool-explain-noise-${i}`, 'utf8'),
        status: 1,
        origin_cost: 0,
        current_cost: 0,
        has_token_fee: 0,
        system_key_cost: 0,
        plugin_order: i,
        promote_tags: null,
        hide_tags: null,
        secrets_val: null,
        secrets_disabled: 0,
        input_list_val: null,
        associated_plugin_id: null,
        custom_config: null
      }));
      const parentId = 'fffffffffffffffffffffff0';
      const childId = 'fffffffffffffffffffffff1';
      const targetRows = [
        {
          _id: parentId,
          plugin_id: Buffer.from('systemTool-explain', 'utf8'),
          status: 3,
          origin_cost: 0,
          current_cost: 0,
          has_token_fee: 0,
          system_key_cost: 0,
          plugin_order: 2,
          promote_tags: null,
          hide_tags: null,
          secrets_val: null,
          secrets_disabled: 0,
          input_list_val: null,
          associated_plugin_id: Buffer.from('app-explain', 'utf8'),
          custom_config: JSON.stringify({
            name: 'Explain',
            version: 'v1',
            tags: ['tag-explain'],
            associatedPluginId: 'app-explain'
          })
        },
        {
          _id: childId,
          plugin_id: Buffer.from('systemTool-explain/child', 'utf8'),
          status: 3,
          origin_cost: 0,
          current_cost: 0,
          has_token_fee: 0,
          system_key_cost: 0,
          plugin_order: null,
          promote_tags: null,
          hide_tags: null,
          secrets_val: null,
          secrets_disabled: 0,
          input_list_val: null,
          associated_plugin_id: null,
          custom_config: null
        }
      ];
      await obDb
        .insertInto(SystemPluginToolTableName)
        .values([...noiseRows.slice(0, 500)])
        .execute();
      await obDb
        .insertInto(SystemPluginToolTableName)
        .values([...noiseRows.slice(500), ...targetRows])
        .execute();
      await sql`ANALYZE TABLE system_plugin_tools`.execute(obDb);
      const capture = createOceanBaseExplainCapture({
        executor: obDb,
        repoToken: SystemPluginToolRepoToken
      });

      const findByPluginIdCaptured = await capture.captureNonTx(() =>
        repo.findByPluginId({ pluginId: 'systemTool-explain' })
      );
      await assertOceanBaseExplainEntries({
        captured: findByPluginIdCaptured,
        explainQueries: capture.explainQueries,
        label: 'systemPluginTool.findByPluginId',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [{ table: SystemPluginToolTableName, index: 'fg_sys_tool_plugin_id' }],
            sqlIncludes: /where `plugin_id` = /,
            label: 'findByPluginId'
          }
        ]
      });

      const findByPluginIdsCaptured = await capture.captureNonTx(() =>
        repo.findByPluginIds({ pluginIds: ['systemTool-explain', 'systemTool-explain/child'] })
      );
      await assertOceanBaseExplainEntries({
        captured: findByPluginIdsCaptured,
        explainQueries: capture.explainQueries,
        label: 'systemPluginTool.findByPluginIds',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [{ table: SystemPluginToolTableName, index: 'fg_sys_tool_plugin_id' }],
            label: 'findByPluginIds'
          }
        ]
      });

      const listAllCaptured = await capture.captureNonTx(() => repo.listAll());
      await assertOceanBaseExplainEntries({
        captured: listAllCaptured,
        explainQueries: capture.explainQueries,
        label: 'systemPluginTool.listAll',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [{ table: SystemPluginToolTableName, index: 'PRIMARY' }],
            sqlIncludes: /where `_id` > \? order by `_id` asc limit \?/,
            label: 'listAll(page1)'
          },
          {
            sqlPrefix: 'select',
            scans: [{ table: SystemPluginToolTableName, index: 'PRIMARY' }],
            sqlIncludes: /where `_id` > \? order by `_id` asc limit \?/,
            label: 'listAll(page2)'
          }
        ]
      });

      const minOrderCaptured = await capture.captureNonTx(() => repo.findMinPluginOrder());
      await assertOceanBaseExplainEntries({
        captured: minOrderCaptured,
        explainQueries: capture.explainQueries,
        label: 'systemPluginTool.findMinPluginOrder',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [{ table: SystemPluginToolTableName, index: 'fg_sys_tool_plugin_order' }],
            sqlIncludes: /where `plugin_order` >= \? order by `plugin_order` asc limit \?/,
            label: 'findMinPluginOrder(min nonnull)'
          },
          {
            sqlPrefix: 'select',
            scans: [{ table: SystemPluginToolTableName, index: 'fg_sys_tool_plugin_order' }],
            sqlIncludes: /where `plugin_order` is null limit \?/,
            label: 'findMinPluginOrder(null existence)'
          }
        ]
      });

      const updateCaptured = await capture.captureRolledBackTx((tx) =>
        repo.updateByPluginId({
          pluginId: 'systemTool-explain',
          data: { currentCost: 5 },
          tx
        })
      );
      await assertOceanBaseExplainEntries({
        captured: updateCaptured,
        explainQueries: capture.explainQueries,
        label: 'systemPluginTool.updateByPluginId',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [{ table: SystemPluginToolTableName, index: 'fg_sys_tool_plugin_id' }],
            sqlIncludes: /for update/,
            label: 'updateByPluginId(lock)'
          },
          {
            sqlPrefix: 'update',
            scans: [{ table: SystemPluginToolTableName, index: 'PRIMARY' }],
            sqlIncludes: /where `_id` = \?/,
            label: 'updateByPluginId(update)'
          }
        ]
      });

      const upsertCaptured = await capture.captureRolledBackTx((tx) =>
        repo.upsertByPluginId({
          pluginId: 'systemTool-explain',
          data: { currentCost: 6 },
          tx
        })
      );
      await assertOceanBaseExplainEntries({
        captured: upsertCaptured,
        explainQueries: capture.explainQueries,
        label: 'systemPluginTool.upsertByPluginId',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [{ table: SystemPluginToolTableName, index: 'fg_sys_tool_plugin_id' }],
            sqlIncludes: /for update/,
            label: 'upsertByPluginId(lock)'
          },
          {
            sqlPrefix: 'update',
            scans: [{ table: SystemPluginToolTableName, index: 'PRIMARY' }],
            sqlIncludes: /where `_id` = \?/,
            label: 'upsertByPluginId(update)'
          }
        ]
      });

      const childrenCaptured = await capture.captureRolledBackTx((tx) =>
        repo.updateChildrenByParentPrefix({
          parentPluginId: 'systemTool-explain',
          data: { status: PluginStatusEnum.Hidden },
          tx
        })
      );
      await assertOceanBaseExplainEntries({
        captured: childrenCaptured,
        explainQueries: capture.explainQueries,
        label: 'systemPluginTool.updateChildrenByParentPrefix',
        rules: [
          {
            sqlPrefix: 'update',
            scans: [{ table: SystemPluginToolTableName, index: 'fg_sys_tool_plugin_id' }],
            sqlIncludes: /`plugin_id` like .* escape '!'/i,
            label: 'updateChildrenByParentPrefix'
          }
        ]
      });

      const ordersCaptured = await capture.captureRolledBackTx((tx) =>
        repo.upsertPluginOrders({
          data: {
            plugins: [
              { pluginId: 'systemTool-explain', pluginOrder: 10 },
              { pluginId: 'systemTool-order-new', pluginOrder: 11 }
            ]
          },
          tx
        })
      );
      await assertOceanBaseExplainEntries({
        captured: ordersCaptured,
        explainQueries: capture.explainQueries,
        label: 'systemPluginTool.upsertPluginOrders',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [{ table: SystemPluginToolTableName, index: 'fg_sys_tool_plugin_id' }],
            label: 'upsertPluginOrders(select existing)'
          },
          {
            sqlPrefix: 'update',
            scans: [{ table: SystemPluginToolTableName, index: 'PRIMARY' }],
            sqlIncludes: /where `_id` = \?/,
            label: 'upsertPluginOrders(update)'
          }
        ]
      });

      const removeTagCaptured = await capture.captureRolledBackTx((tx) =>
        repo.removeTagFromAll({ tagId: 'tag-explain', tx })
      );
      await assertOceanBaseExplainEntries({
        captured: removeTagCaptured,
        explainQueries: capture.explainQueries,
        label: 'systemPluginTool.removeTagFromAll',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [{ table: SystemPluginToolTableName, index: 'PRIMARY' }],
            sqlIncludes: /where `_id` > \? order by `_id` asc limit \?/,
            label: 'removeTagFromAll(scan page1)'
          },
          {
            sqlPrefix: 'select',
            scans: [{ table: SystemPluginToolTableName, index: 'PRIMARY' }],
            sqlIncludes: /where `_id` > \? order by `_id` asc limit \?/,
            label: 'removeTagFromAll(scan page2)'
          },
          {
            sqlPrefix: 'select',
            scans: [{ table: SystemPluginToolTableName, index: 'PRIMARY' }],
            sqlIncludes: /for update/,
            label: 'removeTagFromAll(lock matched)'
          },
          {
            sqlPrefix: 'update',
            scans: [{ table: SystemPluginToolTableName, index: 'PRIMARY' }],
            sqlIncludes: /case `_id`/i,
            label: 'removeTagFromAll(update matched)'
          }
        ]
      });

      const clearAssocCaptured = await capture.captureRolledBackTx((tx) =>
        repo.clearAssociatedPluginIds({ associatedPluginIds: ['app-explain'], tx })
      );
      await assertOceanBaseExplainEntries({
        captured: clearAssocCaptured,
        explainQueries: capture.explainQueries,
        label: 'systemPluginTool.clearAssociatedPluginIds',
        rules: [
          {
            sqlPrefix: 'update',
            scans: [{ table: SystemPluginToolTableName, index: 'fg_sys_tool_assoc_plugin' }],
            sqlIncludes: /where `associated_plugin_id` = /,
            label: 'clearAssociatedPluginIds'
          }
        ]
      });

      const countAssocCaptured = await capture.captureNonTx(() =>
        repo.countByAssociatedPluginIds({ associatedPluginIds: ['app-explain'] })
      );
      await assertOceanBaseExplainEntries({
        captured: countAssocCaptured,
        explainQueries: capture.explainQueries,
        label: 'systemPluginTool.countByAssociatedPluginIds',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [{ table: SystemPluginToolTableName, index: 'fg_sys_tool_assoc_plugin' }],
            sqlIncludes: /where `associated_plugin_id` = /,
            label: 'countByAssociatedPluginIds'
          }
        ]
      });

      const restoreCaptured = await capture.captureRolledBackTx((tx) =>
        repo.restoreOfflineByPluginPrefixes({ pluginPrefixes: ['systemTool-explain'], tx })
      );
      await assertOceanBaseExplainEntries({
        captured: restoreCaptured,
        explainQueries: capture.explainQueries,
        label: 'systemPluginTool.restoreOfflineByPluginPrefixes',
        rules: [
          {
            sqlPrefix: 'update',
            scans: [{ table: SystemPluginToolTableName, index: 'fg_sys_tool_plugin_id' }],
            sqlIncludes: /`plugin_id` like .* escape '!'/i,
            label: 'restoreOfflineByPluginPrefixes'
          }
        ]
      });
    });

    it('round-trips backslash, JSON and escaped prefix LIKE under NO_BACKSLASH_ESCAPES', async () => {
      const repo = injectRepo(SystemPluginToolRepoToken);
      const parentPluginId = 'nbs\\parent_%!';
      const childPluginId = `${parentPluginId}/child\\1_%!`;
      const tagId = 'tag\\nbs_%!';
      const associatedPluginId = 'app\\nbs_%!';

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
            await repo.create({
              data: {
                pluginId: parentPluginId,
                status: PluginStatusEnum.Offline,
                promoteTags: ['wecom'],
                hideTags: null,
                secretsVal: { token: 'a\\b"c' },
                customConfig: {
                  name: 'Parent\\"x',
                  associatedPluginId,
                  tags: [tagId, 'tag-keep']
                }
              },
              tx
            });
            await repo.create({
              data: {
                pluginId: childPluginId,
                status: PluginStatusEnum.Offline,
                customConfig: { name: 'Child\\x', tags: [tagId] }
              },
              tx
            });

            const parent = await repo.findByPluginId({ pluginId: parentPluginId, tx });
            expect(parent).toMatchObject({
              pluginId: parentPluginId,
              status: PluginStatusEnum.Offline,
              promoteTags: ['wecom'],
              secretsVal: { token: 'a\\b"c' },
              customConfig: {
                name: 'Parent\\"x',
                associatedPluginId,
                tags: [tagId, 'tag-keep']
              }
            });
            expect(parent?.hideTags).toBeUndefined();

            expect(
              await repo.restoreOfflineByPluginPrefixes({
                pluginPrefixes: [parentPluginId],
                tx
              })
            ).toBe(2);
            expect((await repo.findByPluginId({ pluginId: childPluginId, tx }))?.status).toBe(
              PluginStatusEnum.Normal
            );

            expect(
              await repo.updateChildrenByParentPrefix({
                parentPluginId,
                data: { status: PluginStatusEnum.Hidden, secretsVal: { token: 'c\\d"e' } },
                tx
              })
            ).toBe(1);
            const parentAfterChildUpdate = await repo.findByPluginId({
              pluginId: parentPluginId,
              tx
            });
            expect(parentAfterChildUpdate?.status).toBe(PluginStatusEnum.Normal);
            expect(parentAfterChildUpdate?.secretsVal).toEqual({ token: 'a\\b"c' });
            expect(await repo.findByPluginId({ pluginId: childPluginId, tx })).toMatchObject({
              status: PluginStatusEnum.Hidden,
              secretsVal: { token: 'c\\d"e' }
            });

            expect(await repo.removeTagFromAll({ tagId, tx })).toBe(2);
            expect(
              (await repo.findByPluginId({ pluginId: parentPluginId, tx }))?.customConfig?.tags
            ).toEqual(['tag-keep']);
            expect(
              (await repo.findByPluginId({ pluginId: childPluginId, tx }))?.customConfig?.tags
            ).toEqual([]);

            expect(
              await repo.clearAssociatedPluginIds({
                associatedPluginIds: [associatedPluginId],
                tx
              })
            ).toBe(1);
            const clearedParent = await repo.findByPluginId({ pluginId: parentPluginId, tx });
            expect(clearedParent?.customConfig?.associatedPluginId).toBeUndefined();
            expect(clearedParent?.customConfig?.name).toBe('Parent\\"x');
          } finally {
            await sql`SET SESSION sql_mode = ${originalMode}`.execute(db);
          }
        },
        { dialect: 'oceanbase' }
      );
    });
  }
});

describe('SystemPluginToolRepository MongoDB index & explain verification', () => {
  it('preserves legacy pluginId_1 index in-place and adds sparse fg_sys_tool_assoc_plugin with zero drift', async () => {
    const harness = await createMongoTestHarness({ collections: [] });
    try {
      const legacyModel = harness.client.model(
        SystemPluginToolCollectionName,
        new Schema({ pluginId: String, status: Number, customConfig: Object })
      );
      expect(legacyModel.collection.name).toBe(SystemPluginToolCollectionName);

      const { liveIndexes } = await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: systemPluginToolMongoCollection,
        legacyIndexes: legacySystemPluginToolIndexes,
        expectedCreatedIndexNames: ['fg_sys_tool_assoc_plugin']
      });

      expect(liveIndexes.map((idx) => idx.name).sort()).toEqual([
        '_id_',
        'fg_sys_tool_assoc_plugin',
        'pluginId_1'
      ]);
    } finally {
      await harness.close();
    }
  });

  it('uses IXSCAN on pluginId_1 and fg_sys_tool_assoc_plugin without COLLSCAN across core queries', async () => {
    const harness = await createMongoTestHarness({
      collections: [systemPluginToolMongoCollection]
    });
    try {
      const repo = injectRepo(SystemPluginToolRepoToken);
      const model = getDbRuntime('mongo').bindMongoModel<
        SystemPluginToolMongoDoc,
        Model<SystemPluginToolMongoDoc>
      >(systemPluginToolMongoCollection);

      await repo.create({
        data: {
          pluginId: 'systemTool-weather',
          status: PluginStatusEnum.Offline
        }
      });
      await repo.create({
        data: {
          pluginId: 'systemTool-weather/forecast',
          status: PluginStatusEnum.Offline
        }
      });
      await repo.create({
        data: {
          pluginId: 'commercial-wf-explain',
          customConfig: {
            name: 'WF',
            version: 'v1',
            associatedPluginId: '507f1f77bcf86cd799439011'
          }
        }
      });

      const byPluginIdExplain = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () => repo.findByPluginId({ pluginId: 'systemTool-weather' })
      });
      expect(byPluginIdExplain.explain.usesIndex('pluginId_1')).toBe(true);
      expect(byPluginIdExplain.explain.hasCollscan).toBe(false);

      const prefixChildrenExplain = await captureAndExplainMongoQuery({
        model,
        method: 'updateMany',
        run: () =>
          repo.updateChildrenByParentPrefix({
            parentPluginId: 'systemTool-weather',
            data: { secretsVal: null }
          })
      });
      expect(prefixChildrenExplain.explain.usesIndex('pluginId_1')).toBe(true);
      expect(prefixChildrenExplain.explain.hasCollscan).toBe(false);

      const restorePrefixExplain = await captureAndExplainMongoQuery({
        model,
        method: 'updateMany',
        run: () =>
          repo.restoreOfflineByPluginPrefixes({
            pluginPrefixes: ['systemTool-weather']
          })
      });
      expect(restorePrefixExplain.explain.usesIndex('pluginId_1')).toBe(true);
      expect(restorePrefixExplain.explain.hasCollscan).toBe(false);

      const assocExplain = await captureAndExplainMongoQuery({
        model,
        method: 'updateMany',
        run: () =>
          repo.clearAssociatedPluginIds({
            associatedPluginIds: ['507f1f77bcf86cd799439011']
          })
      });
      expect(assocExplain.explain.usesIndex('fg_sys_tool_assoc_plugin')).toBe(true);
      expect(assocExplain.explain.hasCollscan).toBe(false);
    } finally {
      await harness.close();
    }
  });
});
