import { Schema, Types, type Model } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DEFAULT_MONGO_INSERT_CHUNK_SIZE } from '../../../../db/mongo/query';
import {
  SystemPluginToolCollectionName,
  systemPluginToolMongoCollection,
  type SystemPluginToolMongoDoc
} from '../../../../db/repos/systemPluginTool/mongo/schema';
import { SystemPluginToolRepoToken } from '@fastgpt/dal/db/repos/systemPluginTool/repo';
import {
  SYSTEM_PLUGIN_TOOL_STATUS_CODE,
  decodeSystemPluginToolStatus,
  encodeSystemPluginToolStatus
} from '@fastgpt/dal/db/repos/systemPluginTool/repo.type';
import { systemPluginToolTagMongoCollection } from '../../../../db/repos/systemPluginToolTag/mongo/schema';
import { SystemPluginToolTagRepoToken } from '@fastgpt/dal/db/repos/systemPluginToolTag/repo';
import { getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  assertPhase1APureOceanBaseFailClosed,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMongoTestHarness,
  runPhase1AHybridVerification,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { SystemToolCodec } from '@fastgpt/global/core/app/tool/systemTool/codec';
import { PluginStatusEnum } from '@fastgpt/global/core/plugin/type';

const legacySystemPluginToolIndexes = [{ key: { pluginId: 1 } }] as const;

describe.each(
  createContractBackends({
    mongoCollections: [systemPluginToolMongoCollection, systemPluginToolTagMongoCollection]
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
    expect(decodeSystemPluginToolStatus(undefined)).toBe(PluginStatusEnum.Normal);
    expect(decodeSystemPluginToolStatus(null)).toBe(PluginStatusEnum.Normal);
    expect(decodeSystemPluginToolStatus(99)).toBe(PluginStatusEnum.Normal);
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
    await ctx.insertRawRow({
      table: SystemPluginToolCollectionName,
      row: {
        _id: new Types.ObjectId(),
        pluginId: 'systemTool-legacy-secret',
        status: 1,
        inputListVal: { apiKey: 'legacy-token' }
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
    await ctx.insertRawRow({
      table: SystemPluginToolCollectionName,
      row: {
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
    });
    await ctx.insertRawRow({
      table: SystemPluginToolCollectionName,
      row: {
        _id: new Types.ObjectId(),
        pluginId: '',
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

    // 2. 非法/脏状态行（字符串 'Offline'）与 ReadSchema 解码对称（均视作 Normal），不被 restoreOffline 命中
    await ctx.insertRawRow({
      table: SystemPluginToolCollectionName,
      row: {
        _id: new Types.ObjectId(),
        pluginId: 'systemTool-a.b+c(1)/string-status',
        status: 'Offline'
      }
    });

    // 3. restoreOfflineByPluginPrefixes 仅将精确匹配及 `${prefix}/...` 下 Offline(3) 恢复为 Normal(1)
    const restored = await repo.restoreOfflineByPluginPrefixes({
      pluginPrefixes: ['systemTool-a.b+c(1)', '']
    });
    expect(restored).toBe(3);
    expect((await repo.findByPluginId({ pluginId: 'systemTool-a.b+c(1)' }))?.status).toBe(
      PluginStatusEnum.Normal
    );
    expect((await repo.findByPluginId({ pluginId: 'systemTool-a.b+c(1)/child' }))?.status).toBe(
      PluginStatusEnum.Normal
    );
    expect(
      (await repo.findByPluginId({ pluginId: 'systemTool-a.b+c(1)/nested/sub' }))?.status
    ).toBe(PluginStatusEnum.Normal);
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
    // 插入 customConfig.tags 为非数组字符串（且值恰好等于目标 tagId）的脏行，验证不抛 Mongo 16837
    await ctx.insertRawRow({
      table: SystemPluginToolCollectionName,
      row: {
        _id: new Types.ObjectId(),
        pluginId: 'systemTool-non-array-tags',
        status: 1,
        customConfig: {
          tags: 'tag-remove'
        }
      }
    });

    expect(await repo.removeTagFromAll({ tagId: 'tag-remove' })).toBe(1);
    expect(
      (await repo.findByPluginId({ pluginId: 'commercial-wf-1' }))?.customConfig?.tags
    ).toEqual(['tag-keep']);

    // 跨分片清理 associatedPluginId（> 500 IDs）
    const extraIds = Array.from(
      { length: DEFAULT_MONGO_INSERT_CHUNK_SIZE + 5 },
      (_, idx) => `extra-app-${idx}`
    );
    expect(
      await repo.clearAssociatedPluginIds({ associatedPluginIds: ['app-1', ...extraIds, ''] })
    ).toBe(1);

    const afterUnlink = await repo.findByPluginId({ pluginId: 'commercial-wf-1' });
    expect(afterUnlink?.customConfig?.associatedPluginId).toBeUndefined();
    expect(afterUnlink?.customConfig?.name).toBe('Workflow Tool 1');
    expect(afterUnlink?.customConfig?.tags).toEqual(['tag-keep']);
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
  });
});

describe('SystemPluginToolRepository MongoDB index, explain, and Phase 1A runtime guardrails', () => {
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

  it('supports hybrid OceanBase+Mongo tx isolation and rejects foreign OceanBase sessions even on early returns', async () => {
    await runPhase1AHybridVerification({
      collections: [systemPluginToolMongoCollection],
      verify: async ({ harness, assertRejectsOceanBaseTx }) => {
        const repo = injectRepo(SystemPluginToolRepoToken);

        await runInTransaction(
          async (tx) => {
            await repo.upsertByPluginId({
              pluginId: 'systemTool-hybrid',
              data: { status: PluginStatusEnum.Hidden, currentCost: 2 },
              tx
            });
          },
          { repos: [SystemPluginToolRepoToken] }
        );
        expect((await repo.findByPluginId({ pluginId: 'systemTool-hybrid' }))?.status).toBe(
          PluginStatusEnum.Hidden
        );

        await assertRejectsOceanBaseTx((obTx) => repo.findByPluginId({ pluginId: '', tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) => repo.findByPluginIds({ pluginIds: [], tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) =>
          repo.restoreOfflineByPluginPrefixes({ pluginPrefixes: [], tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.clearAssociatedPluginIds({ associatedPluginIds: [], tx: obTx })
        );

        const activeSession = await harness.client.startSession();
        try {
          await expect(
            activeSession.withTransaction(async () => {
              const managed = createManagedDbSession({
                dialect: 'mongo',
                datasource: 'main',
                nativeTx: activeSession
              });
              try {
                await repo.upsertByPluginId({
                  pluginId: 'systemTool-hybrid-aborted',
                  data: { status: PluginStatusEnum.Offline },
                  tx: managed.session
                });
                throw new Error('abort native session');
              } finally {
                managed.dispose('aborted');
              }
            })
          ).rejects.toThrow('abort native session');
          expect(await repo.findByPluginId({ pluginId: 'systemTool-hybrid-aborted' })).toBeNull();
        } finally {
          await activeSession.endSession();
        }
      }
    });
  });

  it('fails closed across all operations in Phase 1A pure OceanBase mode', async () => {
    const repo = injectRepo(SystemPluginToolRepoToken);

    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () => repo.findByPluginId({ pluginId: 'systemTool-a' }),
        () => repo.findByPluginIds({ pluginIds: ['systemTool-a'] }),
        () => repo.listAll(),
        () => repo.findMinPluginOrder(),
        () => repo.create({ data: { pluginId: 'systemTool-a' } }),
        () => repo.updateByPluginId({ pluginId: 'systemTool-a', data: { currentCost: 1 } }),
        () => repo.upsertByPluginId({ pluginId: 'systemTool-a', data: { currentCost: 1 } }),
        () =>
          repo.updateChildrenByParentPrefix({
            parentPluginId: 'systemTool-a',
            data: { status: PluginStatusEnum.Offline }
          }),
        () =>
          repo.upsertPluginOrders({
            data: { plugins: [{ pluginId: 'systemTool-a', pluginOrder: 0 }] }
          }),
        () => repo.removeTagFromAll({ tagId: 'tag-a' }),
        () => repo.clearAssociatedPluginIds({ associatedPluginIds: ['app-1'] }),
        () => repo.restoreOfflineByPluginPrefixes({ pluginPrefixes: ['systemTool-a'] })
      ]
    });
  });
});
