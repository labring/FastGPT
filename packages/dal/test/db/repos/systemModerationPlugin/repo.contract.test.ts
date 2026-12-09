import { Schema, Types } from 'mongoose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError, DbRecordCorruptedError } from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { closeDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  assertPhase1APureOceanBaseFailClosed,
  captureAndExplainMongoQuery,
  createContractBackends,
  createHybridOceanBaseMongoTestHarness,
  createMongoTestHarness,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { SystemModerationPluginRepoToken } from '@fastgpt/dal/db/repos/systemModerationPlugin/repo';
import {
  DEFAULT_MODERATION_PLUGIN_SOURCE,
  SystemModerationPluginDomainReadSchema,
  normalizeModerationPluginSource
} from '@fastgpt/dal/db/repos/systemModerationPlugin/repo.type';
import {
  SystemModerationPluginCollectionName,
  systemModerationPluginMongoCollection
} from '../../../../db/repos/systemModerationPlugin/mongo/schema';

describe('SystemModerationPluginRepository Phase 1A purity, schema & OceanBase guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('normalizes source and nullish legacy fields in ReadSchema', () => {
    expect(normalizeModerationPluginSource()).toBe(DEFAULT_MODERATION_PLUGIN_SOURCE);
    expect(normalizeModerationPluginSource('')).toBe(DEFAULT_MODERATION_PLUGIN_SOURCE);
    expect(normalizeModerationPluginSource('   ')).toBe(DEFAULT_MODERATION_PLUGIN_SOURCE);
    expect(normalizeModerationPluginSource('marketplace')).toBe('marketplace');

    const oid = new Types.ObjectId();
    const parsed = SystemModerationPluginDomainReadSchema.parse({
      _id: oid,
      pluginId: 'keyword',
      source: null,
      version: null,
      enabled: null,
      secretsVal: null,
      deleted: undefined,
      deletedAt: null,
      deletedByTmbId: null,
      createTime: null,
      updateTime: undefined
    });

    expect(parsed).toEqual({
      _id: oid.toHexString(),
      pluginId: 'keyword',
      source: 'system',
      version: undefined,
      enabled: false,
      secretsVal: undefined,
      deleted: false,
      deletedAt: undefined,
      deletedByTmbId: undefined,
      createTime: undefined,
      updateTime: undefined
    });
  });

  it('fails closed in pure OceanBase mode without fallbackMongo across all repo operations', async () => {
    const repo = injectRepo(SystemModerationPluginRepoToken);
    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () => repo.findByPluginAndSource({ pluginId: 'keyword' }),
        () => repo.listAll(),
        () => repo.findEnabled(),
        () => repo.upsertConfig({ data: { pluginId: 'keyword' } }),
        () => repo.disableOthers({ exceptId: '000000000000000000000001' }),
        () => repo.disableAll(),
        () => repo.enableSingle({ data: { pluginId: 'keyword' } }),
        () => repo.softDelete({ data: { pluginId: 'keyword' } }),
        () => repo.restoreDeleted({ data: { pluginIds: ['keyword'] } })
      ],
      expectedMessagePattern:
        /OceanBase SystemModerationPluginRepository is not yet implemented|does not support dialect "oceanbase"|requires MongoDB runtime/i
    });
  });
});

describe('SystemModerationPluginRepository contract suite', () => {
  const contractBackends = createContractBackends({
    mongoCollections: [systemModerationPluginMongoCollection]
  });

  for (const backend of contractBackends) {
    describe(`${backend.name} backend`, () => {
      let ctx: ContractBackendContext;

      const setupBackend = async () => {
        ctx = await backend.setup();
      };

      const cleanupBackend = async () => {
        await backend.teardown();
      };

      it('normalizes missing/empty source to system, reads legacy null/missing docs with _id tie-breaker, and enforces single enabled plugin', async () => {
        await setupBackend();
        try {
          const repo = injectRepo(SystemModerationPluginRepoToken);
          const olderTime = new Date('2026-10-01T10:00:00.000Z');
          const tiedTime = new Date('2026-10-02T10:00:00.000Z');
          const olderId = new Types.ObjectId('000000000000000000000101');
          const newerId = new Types.ObjectId('000000000000000000000102');

          await ctx.insertRawRow({
            table: SystemModerationPluginCollectionName,
            row: {
              _id: olderId,
              pluginId: 'legacy-kw',
              source: null,
              enabled: true,
              secretsVal: { token: 'legacy-token' },
              createTime: olderTime,
              updateTime: tiedTime
            }
          });
          await ctx.insertRawRow({
            table: SystemModerationPluginCollectionName,
            row: {
              _id: newerId,
              pluginId: 'legacy-kw',
              source: 'system',
              enabled: false,
              secretsVal: { token: 'system-token' },
              createTime: olderTime,
              updateTime: tiedTime
            }
          });

          // 共存别名中若存在当前实际启用记录，findByPluginAndSource 必须优先返回启用记录（与 findEnabled 一致）
          const foundEnabledAlias = await repo.findByPluginAndSource({ pluginId: 'legacy-kw' });
          expect(foundEnabledAlias).toMatchObject({
            _id: olderId.toHexString(),
            pluginId: 'legacy-kw',
            source: 'system',
            enabled: true,
            secretsVal: { token: 'legacy-token' }
          });

          // 当同一逻辑来源下所有别名均处于停用状态且 updateTime 相同时，按 _id 降序决胜
          await ctx.insertRawRow({
            table: SystemModerationPluginCollectionName,
            row: {
              _id: new Types.ObjectId('000000000000000000000111'),
              pluginId: 'legacy-disabled-tie',
              source: null,
              enabled: false,
              secretsVal: { token: 'older-disabled-token' },
              createTime: olderTime,
              updateTime: tiedTime
            }
          });
          const newerDisabledId = new Types.ObjectId('000000000000000000000112');
          await ctx.insertRawRow({
            table: SystemModerationPluginCollectionName,
            row: {
              _id: newerDisabledId,
              pluginId: 'legacy-disabled-tie',
              source: 'system',
              enabled: false,
              secretsVal: { token: 'newer-disabled-token' },
              createTime: olderTime,
              updateTime: tiedTime
            }
          });
          const foundDisabledTie = await repo.findByPluginAndSource({
            pluginId: 'legacy-disabled-tie'
          });
          expect(foundDisabledTie).toMatchObject({
            _id: newerDisabledId.toHexString(),
            pluginId: 'legacy-disabled-tie',
            source: 'system',
            enabled: false,
            secretsVal: { token: 'newer-disabled-token' }
          });

          const upsertedEmptySource = await repo.upsertConfig({
            data: {
              pluginId: 'new-plugin',
              source: '',
              version: '1.0.0',
              enabled: true,
              secretsVal: { apiKey: 'cipher-1' }
            }
          });
          expect(upsertedEmptySource.source).toBe('system');
          expect(upsertedEmptySource.enabled).toBe(true);
          expect(upsertedEmptySource.deleted).toBe(false);

          await repo.disableOthers({ exceptId: upsertedEmptySource._id });
          const enabled = await repo.findEnabled();
          expect(enabled?.pluginId).toBe('new-plugin');

          await repo.enableSingle({ data: { pluginId: 'legacy-kw' } });
          expect((await repo.findEnabled())?.pluginId).toBe('legacy-kw');

          // 未传 source 启用已存在的团队来源插件时，沿用原记录（保留 source/version/secretsVal），不新建 system 副本且全表仅 1 条 enabled
          const teamPlugin = await repo.upsertConfig({
            data: {
              pluginId: 'shared-plugin',
              source: 'team-custom',
              version: '2.4.0',
              enabled: true,
              secretsVal: { token: 'team-secret' }
            }
          });
          await repo.disableOthers({ exceptId: teamPlugin._id });
          await repo.enableSingle({ data: { pluginId: 'shared-plugin' } });
          const allAfterTeamEnable = await repo.listAll();
          expect(
            allAfterTeamEnable.filter((item) => item.pluginId === 'shared-plugin')
          ).toHaveLength(1);
          expect(allAfterTeamEnable.filter((item) => item.enabled)).toHaveLength(1);
          expect(await repo.findEnabled()).toMatchObject({
            _id: teamPlugin._id,
            pluginId: 'shared-plugin',
            source: 'team-custom',
            version: '2.4.0',
            secretsVal: { token: 'team-secret' }
          });

          // 同 pluginId 同时存在 system 与 team 两条记录时，显式启用 system 须按 _id 停用同 pluginId 的 team 记录
          const systemPlugin = await repo.upsertConfig({
            data: {
              pluginId: 'shared-plugin',
              source: 'system',
              version: '1.0.0',
              enabled: false
            }
          });
          await repo.enableSingle({ data: { pluginId: 'shared-plugin', source: 'system' } });
          expect(
            (await repo.listAll()).filter((item) => item.enabled).map((item) => item._id)
          ).toEqual([systemPlugin._id]);

          await repo.disableAll();
          expect(await repo.findEnabled()).toBeNull();
        } finally {
          await cleanupBackend();
        }
      });

      it('updates legacy enabled source-less system plugins cleanly without disabled aliases overtaking newer saves', async () => {
        await setupBackend();
        try {
          const repo = injectRepo(SystemModerationPluginRepoToken);
          const t1 = new Date('2026-10-01T10:00:00.000Z');
          const t2 = new Date('2026-10-01T11:00:00.000Z');
          const t3 = new Date('2026-10-01T12:00:00.000Z');

          // 1. 仅存在一条已启用且缺省 source 的历史记录时，按 source='system' 保存必须原地更新而非分裂出第二条记录
          await ctx.insertRawRow({
            table: SystemModerationPluginCollectionName,
            row: {
              _id: new Types.ObjectId('000000000000000000000201'),
              pluginId: 'legacy-single-plugin',
              enabled: true,
              version: '1.0.0',
              secretsVal: { token: 'legacy-old' },
              createTime: t1,
              updateTime: t1
            }
          });
          const updatedSingle = await repo.upsertConfig({
            data: {
              pluginId: 'legacy-single-plugin',
              source: 'system',
              version: '2.0.0',
              enabled: true,
              secretsVal: { token: 'system-new' },
              now: t2
            }
          });
          await repo.disableOthers({ exceptId: updatedSingle._id });

          const singleRows = (await repo.listAll()).filter(
            (item) => item.pluginId === 'legacy-single-plugin'
          );
          expect(singleRows).toHaveLength(1);
          expect(singleRows[0]).toMatchObject({
            _id: '000000000000000000000201',
            source: 'system',
            version: '2.0.0',
            enabled: true,
            secretsVal: { token: 'system-new' }
          });
          expect(await repo.findEnabled()).toMatchObject({
            _id: updatedSingle._id,
            secretsVal: { token: 'system-new' }
          });

          // 2. 共存场景（历史 source=null 更大 _id 且已启用 + 显式 source='system' 更新时间更新但已停用）：
          // 统一按权威选主规则更新当前实际启用的记录，不把停用别名激活，且被停用的其余别名保持停用且 updateTime 不被刷新。
          const legacyAliasId = new Types.ObjectId('0000000000000000000003ff');
          const explicitSystemId = new Types.ObjectId('000000000000000000000301');
          await ctx.insertRawRow({
            table: SystemModerationPluginCollectionName,
            row: {
              _id: legacyAliasId,
              pluginId: 'coexisting-plugin',
              source: null,
              enabled: true,
              version: '1.0.0',
              secretsVal: { token: 'stale-alias-secret' },
              createTime: t1,
              updateTime: t1
            }
          });
          await ctx.insertRawRow({
            table: SystemModerationPluginCollectionName,
            row: {
              _id: explicitSystemId,
              pluginId: 'coexisting-plugin',
              source: 'system',
              enabled: false,
              version: '1.5.0',
              secretsVal: { token: 'prev-system-secret' },
              createTime: t1,
              updateTime: t2
            }
          });

          const savedExplicit = await repo.upsertConfig({
            data: {
              pluginId: 'coexisting-plugin',
              source: 'system',
              version: '2.0.0',
              enabled: true,
              secretsVal: { token: 'fresh-system-secret' },
              now: t3
            }
          });
          expect(savedExplicit._id).toBe(legacyAliasId.toHexString());
          await repo.disableOthers({ exceptId: savedExplicit._id });

          // enableSingle({ source: 'system' }) 同样保持更新当前启用记录，不切走至较新停用别名
          await repo.enableSingle({
            data: { pluginId: 'coexisting-plugin', source: 'system', now: t3 }
          });

          expect(await repo.findByPluginAndSource({ pluginId: 'coexisting-plugin' })).toMatchObject(
            {
              _id: legacyAliasId.toHexString(),
              enabled: true,
              version: '2.0.0',
              secretsVal: { token: 'fresh-system-secret' }
            }
          );
          expect(await repo.findEnabled()).toMatchObject({
            _id: legacyAliasId.toHexString(),
            secretsVal: { token: 'fresh-system-secret' }
          });
          const coexistingAll = (await repo.listAll()).filter(
            (item) => item.pluginId === 'coexisting-plugin'
          );
          expect(coexistingAll[0]).toMatchObject({
            _id: legacyAliasId.toHexString(),
            enabled: true,
            secretsVal: { token: 'fresh-system-secret' }
          });
          expect(coexistingAll[1]).toMatchObject({
            _id: explicitSystemId.toHexString(),
            enabled: false,
            updateTime: t2
          });

          // 3. 镜像共存场景：较旧显式 source='system' 已启用 + 较新 source=null 已停用时，
          // 普通编辑（不传 enabled）以及显式 enableSingle({ source: 'system' }) / upsertConfig({ source: 'system', enabled: true }) 均更新启用行
          const olderEnabledSystemId = new Types.ObjectId('0000000000000000000003a1');
          const newerDisabledNullId = new Types.ObjectId('0000000000000000000003af');
          await ctx.insertRawRow({
            table: SystemModerationPluginCollectionName,
            row: {
              _id: olderEnabledSystemId,
              pluginId: 'mirror-coexisting-plugin',
              source: 'system',
              enabled: true,
              version: '1.0.0',
              secretsVal: { token: 'active-old-secret' },
              createTime: t1,
              updateTime: t1
            }
          });
          await ctx.insertRawRow({
            table: SystemModerationPluginCollectionName,
            row: {
              _id: newerDisabledNullId,
              pluginId: 'mirror-coexisting-plugin',
              source: null,
              enabled: false,
              version: '1.0.0',
              secretsVal: { token: 'disabled-newer-secret' },
              createTime: t1,
              updateTime: t2
            }
          });

          const plainEdited = await repo.upsertConfig({
            data: {
              pluginId: 'mirror-coexisting-plugin',
              source: 'system',
              version: '2.0.0',
              secretsVal: { token: 'active-updated-secret' },
              now: t3
            }
          });
          expect(plainEdited._id).toBe(olderEnabledSystemId.toHexString());
          expect(plainEdited.enabled).toBe(true);
          await repo.enableSingle({
            data: { pluginId: 'mirror-coexisting-plugin', source: 'system', now: t3 }
          });
          const explicitEnabledMirror = await repo.upsertConfig({
            data: {
              pluginId: 'mirror-coexisting-plugin',
              source: 'system',
              enabled: true,
              now: t3
            }
          });
          expect(explicitEnabledMirror._id).toBe(olderEnabledSystemId.toHexString());
          expect(
            await repo.findByPluginAndSource({ pluginId: 'mirror-coexisting-plugin' })
          ).toMatchObject({
            _id: olderEnabledSystemId.toHexString(),
            enabled: true,
            secretsVal: { token: 'active-updated-secret' }
          });
          expect(await repo.findEnabled()).toMatchObject({
            _id: olderEnabledSystemId.toHexString(),
            secretsVal: { token: 'active-updated-secret' }
          });

          // 3b. 无任何启用别名时，普通编辑按既有顺序（updateTime DESC, _id DESC）更新最新记录
          const allDisabledOlderId = new Types.ObjectId('0000000000000000000003b1');
          const allDisabledNewerId = new Types.ObjectId('0000000000000000000003bf');
          await ctx.insertRawRow({
            table: SystemModerationPluginCollectionName,
            row: {
              _id: allDisabledOlderId,
              pluginId: 'all-disabled-alias',
              source: 'system',
              enabled: false,
              secretsVal: { token: 'old-disabled' },
              createTime: t1,
              updateTime: t1
            }
          });
          await ctx.insertRawRow({
            table: SystemModerationPluginCollectionName,
            row: {
              _id: allDisabledNewerId,
              pluginId: 'all-disabled-alias',
              source: null,
              enabled: false,
              secretsVal: { token: 'newer-disabled' },
              createTime: t1,
              updateTime: t2
            }
          });
          const updatedLatestDisabled = await repo.upsertConfig({
            data: {
              pluginId: 'all-disabled-alias',
              secretsVal: { token: 'edited-latest-disabled' },
              now: t3
            }
          });
          expect(updatedLatestDisabled._id).toBe(allDisabledNewerId.toHexString());
          expect(updatedLatestDisabled.enabled).toBe(false);

          // 4. 当历史别名仍处于启用态且对新记录执行停用或软删除时，须同步关停历史别名上的启用态
          await ctx.insertRawRow({
            table: SystemModerationPluginCollectionName,
            row: {
              _id: new Types.ObjectId('0000000000000000000004ff'),
              pluginId: 'soft-delete-alias',
              source: null,
              enabled: true,
              createTime: t1,
              updateTime: t1
            }
          });
          await ctx.insertRawRow({
            table: SystemModerationPluginCollectionName,
            row: {
              _id: new Types.ObjectId('000000000000000000000401'),
              pluginId: 'soft-delete-alias',
              source: 'system',
              enabled: false,
              createTime: t1,
              updateTime: t2
            }
          });
          await repo.softDelete({ data: { pluginId: 'soft-delete-alias', source: 'system' } });
          const softDeletedRows = (await repo.listAll()).filter(
            (item) => item.pluginId === 'soft-delete-alias'
          );
          expect(softDeletedRows.every((item) => !item.enabled)).toBe(true);
          expect(softDeletedRows.filter((item) => item.deleted)).toHaveLength(1);
        } finally {
          await cleanupBackend();
        }
      });

      it('preserves canonical alias priority across disableOthers, disableAll, and re-enable', async () => {
        await setupBackend();
        try {
          const repo = injectRepo(SystemModerationPluginRepoToken);
          const t1 = new Date('2026-10-01T10:00:00.000Z');
          const t2 = new Date(Date.now() + 60_000);
          const t3 = new Date(Date.now() + 120_000);

          // 1. 切换插件再切回：A 较旧 system 行（alpha）启用，较新 source=null 行（beta，含时钟偏移）停用；切去 B 再切回 A 须保留 alpha。
          const pluginAActiveId = new Types.ObjectId('000000000000000000000501');
          const pluginADisabledAliasId = new Types.ObjectId('0000000000000000000005ff');
          const pluginBId = new Types.ObjectId('000000000000000000000502');
          const pluginBRedundantAliasId = new Types.ObjectId('0000000000000000000005fe');

          await ctx.insertRawRow({
            table: SystemModerationPluginCollectionName,
            row: {
              _id: pluginAActiveId,
              pluginId: 'switch-plugin-a',
              source: 'system',
              enabled: true,
              secretsVal: { customKeywords: 'alpha' },
              createTime: t1,
              updateTime: t1
            }
          });
          await ctx.insertRawRow({
            table: SystemModerationPluginCollectionName,
            row: {
              _id: pluginADisabledAliasId,
              pluginId: 'switch-plugin-a',
              source: null,
              enabled: false,
              secretsVal: { customKeywords: 'beta' },
              createTime: t1,
              updateTime: t2
            }
          });
          await ctx.insertRawRow({
            table: SystemModerationPluginCollectionName,
            row: {
              _id: pluginBId,
              pluginId: 'switch-plugin-b',
              source: 'system',
              enabled: true,
              secretsVal: { customKeywords: 'gamma' },
              createTime: t1,
              updateTime: t1
            }
          });
          await ctx.insertRawRow({
            table: SystemModerationPluginCollectionName,
            row: {
              _id: pluginBRedundantAliasId,
              pluginId: 'switch-plugin-b',
              source: null,
              enabled: true,
              secretsVal: { customKeywords: 'gamma-stale' },
              createTime: t1,
              updateTime: t1
            }
          });

          // 显式按 B 主键执行 disableOthers：关闭 B 的冗余同源别名（不改其 updateTime），且停用 A 时保留 A 原启用行优先级。
          await repo.disableOthers({ exceptId: pluginBId.toHexString() });

          const afterSwitchToB = (await repo.listAll()).filter(
            (item) => item.pluginId === 'switch-plugin-a'
          );
          expect(afterSwitchToB[0]).toMatchObject({
            _id: pluginAActiveId.toHexString(),
            enabled: false,
            secretsVal: { customKeywords: 'alpha' }
          });
          expect((afterSwitchToB[0].updateTime?.getTime() ?? 0) > t2.getTime()).toBe(true);
          expect(afterSwitchToB[1]).toMatchObject({
            _id: pluginADisabledAliasId.toHexString(),
            enabled: false,
            secretsVal: { customKeywords: 'beta' },
            updateTime: t2
          });
          expect(await repo.findByPluginAndSource({ pluginId: 'switch-plugin-a' })).toMatchObject({
            _id: pluginAActiveId.toHexString(),
            secretsVal: { customKeywords: 'alpha' }
          });
          const bRows = (await repo.listAll()).filter(
            (item) => item.pluginId === 'switch-plugin-b'
          );
          expect(
            bRows.find((item) => item._id === pluginBRedundantAliasId.toHexString())
          ).toMatchObject({
            enabled: false,
            updateTime: t1
          });

          await repo.enableSingle({ data: { pluginId: 'switch-plugin-a' } });
          expect(await repo.findEnabled()).toMatchObject({
            _id: pluginAActiveId.toHexString(),
            pluginId: 'switch-plugin-a',
            secretsVal: { customKeywords: 'alpha' }
          });

          // 2. 全量停用再重开（镜像：source=null 较旧启用 + source='system' 较新停用 + 脏已删仍启用别名）。
          const mirrorActiveId = new Types.ObjectId('000000000000000000000601');
          const mirrorDisabledId = new Types.ObjectId('0000000000000000000006af');
          const mirrorDeletedEnabledId = new Types.ObjectId('0000000000000000000006ff');
          await ctx.insertRawRow({
            table: SystemModerationPluginCollectionName,
            row: {
              _id: mirrorActiveId,
              pluginId: 'disable-all-mirror',
              source: null,
              enabled: true,
              secretsVal: { customKeywords: 'mirror-alpha' },
              createTime: t1,
              updateTime: t1
            }
          });
          await ctx.insertRawRow({
            table: SystemModerationPluginCollectionName,
            row: {
              _id: mirrorDisabledId,
              pluginId: 'disable-all-mirror',
              source: 'system',
              enabled: false,
              secretsVal: { customKeywords: 'mirror-beta' },
              createTime: t1,
              updateTime: t2
            }
          });
          await ctx.insertRawRow({
            table: SystemModerationPluginCollectionName,
            row: {
              _id: mirrorDeletedEnabledId,
              pluginId: 'disable-all-mirror',
              source: '',
              enabled: true,
              deleted: true,
              secretsVal: { customKeywords: 'mirror-tombstone' },
              createTime: t1,
              updateTime: t3
            }
          });

          await repo.disableAll();
          expect(await repo.findEnabled()).toBeNull();

          const mirrorRows = (await repo.listAll()).filter(
            (item) => item.pluginId === 'disable-all-mirror'
          );
          expect(mirrorRows.every((item) => !item.enabled)).toBe(true);
          expect(mirrorRows[0]).toMatchObject({
            _id: mirrorActiveId.toHexString(),
            secretsVal: { customKeywords: 'mirror-alpha' }
          });
          expect((mirrorRows[0].updateTime?.getTime() ?? 0) > t3.getTime()).toBe(true);
          expect(
            mirrorRows.find((item) => item._id === mirrorDisabledId.toHexString())?.updateTime
          ).toEqual(t2);
          expect(
            mirrorRows.find((item) => item._id === mirrorDeletedEnabledId.toHexString())?.updateTime
          ).toEqual(t3);

          await repo.enableSingle({ data: { pluginId: 'disable-all-mirror' } });
          expect(await repo.findEnabled()).toMatchObject({
            _id: mirrorActiveId.toHexString(),
            secretsVal: { customKeywords: 'mirror-alpha' }
          });

          // 3. upsertConfig 未传 now 直接停用时，同样保持原启用行领先于带未来偏移时间戳的停用别名。
          const directActiveId = new Types.ObjectId('000000000000000000000701');
          const directNewerDisabledId = new Types.ObjectId('0000000000000000000007ff');
          await ctx.insertRawRow({
            table: SystemModerationPluginCollectionName,
            row: {
              _id: directActiveId,
              pluginId: 'direct-disable-plugin',
              source: 'system',
              enabled: true,
              secretsVal: { customKeywords: 'direct-alpha' },
              createTime: t1,
              updateTime: t1
            }
          });
          await ctx.insertRawRow({
            table: SystemModerationPluginCollectionName,
            row: {
              _id: directNewerDisabledId,
              pluginId: 'direct-disable-plugin',
              source: null,
              enabled: false,
              secretsVal: { customKeywords: 'direct-beta' },
              createTime: t1,
              updateTime: t2
            }
          });

          const disabledViaUpsert = await repo.upsertConfig({
            data: { pluginId: 'direct-disable-plugin', enabled: false }
          });
          expect(disabledViaUpsert._id).toBe(directActiveId.toHexString());
          expect((disabledViaUpsert.updateTime?.getTime() ?? 0) > t2.getTime()).toBe(true);
          expect(
            await repo.findByPluginAndSource({ pluginId: 'direct-disable-plugin' })
          ).toMatchObject({
            _id: directActiveId.toHexString(),
            secretsVal: { customKeywords: 'direct-alpha' }
          });
        } finally {
          await cleanupBackend();
        }
      });

      it('preserves active source priority for the same pluginId when multiple sources are concurrently enabled across disableAll, disableOthers, and re-enable', async () => {
        await setupBackend();
        try {
          const repo = injectRepo(SystemModerationPluginRepoToken);
          const olderTime = new Date('2026-10-01T10:00:00.000Z');
          const newerTime = new Date('2026-10-02T10:00:00.000Z');

          // 1. 同 pluginId 下 system 较新启用 + team-custom 较旧启用（更大 _id）：disableAll 后重开必须保留 system（alpha）
          const systemPrimaryId = new Types.ObjectId('000000000000000000000801');
          const teamSecondaryId = new Types.ObjectId('0000000000000000000008ff');
          await ctx.insertRawRow({
            table: SystemModerationPluginCollectionName,
            row: {
              _id: systemPrimaryId,
              pluginId: 'multi-source-disable-all',
              source: 'system',
              enabled: true,
              secretsVal: { customKeywords: 'alpha' },
              createTime: olderTime,
              updateTime: newerTime
            }
          });
          await ctx.insertRawRow({
            table: SystemModerationPluginCollectionName,
            row: {
              _id: teamSecondaryId,
              pluginId: 'multi-source-disable-all',
              source: 'team-custom',
              enabled: true,
              secretsVal: { customKeywords: 'beta' },
              createTime: olderTime,
              updateTime: olderTime
            }
          });

          expect(await repo.findEnabled()).toMatchObject({
            _id: systemPrimaryId.toHexString(),
            pluginId: 'multi-source-disable-all',
            source: 'system',
            secretsVal: { customKeywords: 'alpha' }
          });

          await repo.disableAll();
          expect(await repo.findEnabled()).toBeNull();

          const allDisabledRows = (await repo.listAll()).filter(
            (item) => item.pluginId === 'multi-source-disable-all'
          );
          expect(allDisabledRows.every((item) => !item.enabled)).toBe(true);
          expect(allDisabledRows[0]).toMatchObject({
            _id: systemPrimaryId.toHexString(),
            source: 'system',
            secretsVal: { customKeywords: 'alpha' }
          });
          expect((allDisabledRows[0].updateTime?.getTime() ?? 0) > olderTime.getTime()).toBe(true);
          expect(
            allDisabledRows.find((item) => item._id === teamSecondaryId.toHexString())?.updateTime
          ).toEqual(olderTime);

          await repo.enableSingle({ data: { pluginId: 'multi-source-disable-all' } });
          expect(await repo.findEnabled()).toMatchObject({
            _id: systemPrimaryId.toHexString(),
            pluginId: 'multi-source-disable-all',
            source: 'system',
            secretsVal: { customKeywords: 'alpha' }
          });

          // 2. 镜像方向：team-custom 较新启用 + system 较旧启用（更大 _id），切到其他插件（disableOthers）再切回必须保留 team-custom
          await repo.disableAll();
          const teamPrimaryId = new Types.ObjectId('000000000000000000000811');
          const systemSecondaryId = new Types.ObjectId('0000000000000000000008fe');
          await ctx.insertRawRow({
            table: SystemModerationPluginCollectionName,
            row: {
              _id: teamPrimaryId,
              pluginId: 'multi-source-disable-others',
              source: 'team-custom',
              enabled: true,
              secretsVal: { customKeywords: 'alpha' },
              createTime: olderTime,
              updateTime: newerTime
            }
          });
          await ctx.insertRawRow({
            table: SystemModerationPluginCollectionName,
            row: {
              _id: systemSecondaryId,
              pluginId: 'multi-source-disable-others',
              source: 'system',
              enabled: true,
              secretsVal: { customKeywords: 'beta' },
              createTime: olderTime,
              updateTime: olderTime
            }
          });
          const otherPlugin = await repo.upsertConfig({
            data: {
              pluginId: 'multi-source-other',
              source: 'system',
              enabled: true,
              now: olderTime
            }
          });

          expect(await repo.findEnabled()).toMatchObject({
            _id: teamPrimaryId.toHexString(),
            pluginId: 'multi-source-disable-others',
            source: 'team-custom',
            secretsVal: { customKeywords: 'alpha' }
          });

          await repo.disableOthers({ exceptId: otherPlugin._id });
          const afterDisableOthers = (await repo.listAll()).filter(
            (item) => item.pluginId === 'multi-source-disable-others'
          );
          expect(afterDisableOthers.every((item) => !item.enabled)).toBe(true);
          expect(afterDisableOthers[0]).toMatchObject({
            _id: teamPrimaryId.toHexString(),
            source: 'team-custom',
            secretsVal: { customKeywords: 'alpha' }
          });
          expect((afterDisableOthers[0].updateTime?.getTime() ?? 0) > olderTime.getTime()).toBe(
            true
          );
          expect(
            afterDisableOthers.find((item) => item._id === systemSecondaryId.toHexString())
              ?.updateTime
          ).toEqual(olderTime);

          await repo.enableSingle({ data: { pluginId: 'multi-source-disable-others' } });
          expect(await repo.findEnabled()).toMatchObject({
            _id: teamPrimaryId.toHexString(),
            pluginId: 'multi-source-disable-others',
            source: 'team-custom',
            secretsVal: { customKeywords: 'alpha' }
          });
        } finally {
          await cleanupBackend();
        }
      });

      it('treats explicit now identically to default clock without bypassing peer-order preservation', async () => {
        await setupBackend();
        try {
          const repo = injectRepo(SystemModerationPluginRepoToken);
          const olderTime = new Date('2026-10-01T10:00:00.000Z');
          const sameMs = new Date('2026-10-05T12:00:00.123Z');
          const nextMs = new Date(sameMs.getTime() + 1);

          // 1. 同一毫秒对照：默认时钟与显式传入 now 在 upsertConfig({ enabled: false }) 后必须选出完全一致的权威别名
          const defaultActiveId = new Types.ObjectId('000000000000000000000901');
          const defaultPeerId = new Types.ObjectId('0000000000000000000009ff');
          const explicitActiveId = new Types.ObjectId('000000000000000000000911');
          const explicitPeerId = new Types.ObjectId('0000000000000000000009ef');

          await ctx.insertRawRow({
            table: SystemModerationPluginCollectionName,
            row: {
              _id: defaultActiveId,
              pluginId: 'default-clock-disable',
              source: 'system',
              enabled: true,
              secretsVal: { customKeywords: 'alpha' },
              createTime: olderTime,
              updateTime: olderTime
            }
          });
          await ctx.insertRawRow({
            table: SystemModerationPluginCollectionName,
            row: {
              _id: defaultPeerId,
              pluginId: 'default-clock-disable',
              source: null,
              enabled: false,
              secretsVal: { customKeywords: 'beta' },
              createTime: olderTime,
              updateTime: sameMs
            }
          });
          await ctx.insertRawRow({
            table: SystemModerationPluginCollectionName,
            row: {
              _id: explicitActiveId,
              pluginId: 'explicit-now-disable',
              source: 'system',
              enabled: true,
              secretsVal: { customKeywords: 'alpha' },
              createTime: olderTime,
              updateTime: olderTime
            }
          });
          await ctx.insertRawRow({
            table: SystemModerationPluginCollectionName,
            row: {
              _id: explicitPeerId,
              pluginId: 'explicit-now-disable',
              source: null,
              enabled: false,
              secretsVal: { customKeywords: 'beta' },
              createTime: olderTime,
              updateTime: sameMs
            }
          });

          let defaultResult;
          vi.useFakeTimers({ toFake: ['Date'] });
          try {
            vi.setSystemTime(sameMs);
            defaultResult = await repo.upsertConfig({
              data: { pluginId: 'default-clock-disable', enabled: false }
            });
          } finally {
            vi.useRealTimers();
          }

          const explicitResult = await repo.upsertConfig({
            data: { pluginId: 'explicit-now-disable', enabled: false, now: sameMs }
          });

          expect(defaultResult).toMatchObject({
            _id: defaultActiveId.toHexString(),
            enabled: false,
            secretsVal: { customKeywords: 'alpha' },
            updateTime: nextMs
          });
          expect(explicitResult).toMatchObject({
            _id: explicitActiveId.toHexString(),
            enabled: false,
            secretsVal: { customKeywords: 'alpha' },
            updateTime: nextMs
          });
          expect(
            await repo.findByPluginAndSource({ pluginId: 'default-clock-disable' })
          ).toMatchObject({
            _id: defaultActiveId.toHexString(),
            source: 'system',
            secretsVal: { customKeywords: 'alpha' },
            updateTime: nextMs
          });
          expect(
            await repo.findByPluginAndSource({ pluginId: 'explicit-now-disable' })
          ).toMatchObject({
            _id: explicitActiveId.toHexString(),
            source: 'system',
            secretsVal: { customKeywords: 'alpha' },
            updateTime: nextMs
          });

          // 2. enableSingle（显式 source='system' 与省略 source）与 softDelete 显式传 now 时同样保持领先顺序
          const enableSysActiveId = new Types.ObjectId('000000000000000000000921');
          const enableNoSrcActiveId = new Types.ObjectId('000000000000000000000931');
          const softDelActiveId = new Types.ObjectId('000000000000000000000941');

          await ctx.insertRawRow({
            table: SystemModerationPluginCollectionName,
            row: {
              _id: enableSysActiveId,
              pluginId: 'explicit-now-enable-sys',
              source: 'system',
              enabled: true,
              secretsVal: { customKeywords: 'alpha' },
              createTime: olderTime,
              updateTime: olderTime
            }
          });
          await ctx.insertRawRow({
            table: SystemModerationPluginCollectionName,
            row: {
              _id: new Types.ObjectId('0000000000000000000009df'),
              pluginId: 'explicit-now-enable-sys',
              source: null,
              enabled: false,
              secretsVal: { customKeywords: 'beta' },
              createTime: olderTime,
              updateTime: sameMs
            }
          });
          await repo.enableSingle({
            data: { pluginId: 'explicit-now-enable-sys', source: 'system', now: sameMs }
          });
          expect(await repo.findEnabled()).toMatchObject({
            _id: enableSysActiveId.toHexString(),
            secretsVal: { customKeywords: 'alpha' },
            updateTime: nextMs
          });

          await ctx.insertRawRow({
            table: SystemModerationPluginCollectionName,
            row: {
              _id: enableNoSrcActiveId,
              pluginId: 'explicit-now-enable-nosrc',
              source: 'system',
              enabled: true,
              secretsVal: { customKeywords: 'alpha' },
              createTime: olderTime,
              updateTime: olderTime
            }
          });
          await ctx.insertRawRow({
            table: SystemModerationPluginCollectionName,
            row: {
              _id: new Types.ObjectId('0000000000000000000009cf'),
              pluginId: 'explicit-now-enable-nosrc',
              source: null,
              enabled: false,
              secretsVal: { customKeywords: 'beta' },
              createTime: olderTime,
              updateTime: sameMs
            }
          });
          await repo.enableSingle({
            data: { pluginId: 'explicit-now-enable-nosrc', now: sameMs }
          });
          expect(await repo.findEnabled()).toMatchObject({
            _id: enableNoSrcActiveId.toHexString(),
            secretsVal: { customKeywords: 'alpha' },
            updateTime: nextMs
          });

          await ctx.insertRawRow({
            table: SystemModerationPluginCollectionName,
            row: {
              _id: softDelActiveId,
              pluginId: 'explicit-now-soft-delete',
              source: 'system',
              enabled: true,
              secretsVal: { customKeywords: 'alpha' },
              createTime: olderTime,
              updateTime: olderTime
            }
          });
          await ctx.insertRawRow({
            table: SystemModerationPluginCollectionName,
            row: {
              _id: new Types.ObjectId('0000000000000000000009bf'),
              pluginId: 'explicit-now-soft-delete',
              source: null,
              enabled: false,
              secretsVal: { customKeywords: 'beta' },
              createTime: olderTime,
              updateTime: sameMs
            }
          });
          const deletedRow = await repo.softDelete({
            data: { pluginId: 'explicit-now-soft-delete', source: 'system', now: sameMs }
          });
          expect(deletedRow).toMatchObject({
            _id: softDelActiveId.toHexString(),
            deleted: true,
            enabled: false,
            secretsVal: { customKeywords: 'alpha' },
            updateTime: nextMs,
            deletedAt: nextMs
          });
          expect(
            await repo.findByPluginAndSource({ pluginId: 'explicit-now-soft-delete' })
          ).toMatchObject({
            _id: softDelActiveId.toHexString(),
            deleted: true,
            secretsVal: { customKeywords: 'alpha' },
            updateTime: nextMs
          });
        } finally {
          await cleanupBackend();
        }
      });

      it('returns all >500 records via cursor traversal without dropping earliest tombstones', async () => {
        await setupBackend();
        try {
          const repo = injectRepo(SystemModerationPluginRepoToken);
          const totalCount = 505;
          const baseTime = Date.UTC(2026, 0, 1, 0, 0, 0);
          const rawDocs = Array.from({ length: totalCount }, (_, index) => ({
            _id: new Types.ObjectId(),
            pluginId: index === 0 ? 'earliest-tombstone' : `bulk-plugin-${index}`,
            source: 'system',
            enabled: false,
            deleted: index === 0,
            ...(index === 0 ? { deletedAt: new Date(baseTime) } : {}),
            createTime: new Date(baseTime + index * 1000),
            updateTime: new Date(baseTime + index * 1000)
          }));
          await Promise.all(
            rawDocs.map((row) =>
              ctx.insertRawRow({
                table: SystemModerationPluginCollectionName,
                row
              })
            )
          );

          const list = await repo.listAll();
          expect(list).toHaveLength(totalCount);
          expect(list[0].pluginId).toBe(`bulk-plugin-${totalCount - 1}`);
          expect(list[totalCount - 1]).toMatchObject({
            pluginId: 'earliest-tombstone',
            deleted: true
          });
        } finally {
          await cleanupBackend();
        }
      });

      it('supports softDelete upsert/tombstone and restoreDeleted while preserving credentials', async () => {
        await setupBackend();
        try {
          const repo = injectRepo(SystemModerationPluginRepoToken);

          const tombUnconfigured = await repo.softDelete({
            data: {
              pluginId: 'unconfigured-plugin',
              deletedByTmbId: 'tmb-1'
            }
          });
          expect(tombUnconfigured).toMatchObject({
            pluginId: 'unconfigured-plugin',
            source: 'system',
            deleted: true,
            enabled: false,
            deletedByTmbId: 'tmb-1'
          });

          await repo.upsertConfig({
            data: {
              pluginId: 'configured-plugin',
              version: '2.0.0',
              enabled: true,
              secretsVal: { secret: 'keep-me' }
            }
          });
          await repo.upsertConfig({
            data: {
              pluginId: 'custom-src-plugin',
              source: 'commercial',
              enabled: false
            }
          });
          await repo.softDelete({ data: { pluginId: 'custom-src-plugin', source: 'commercial' } });
          await repo.softDelete({ data: { pluginId: 'configured-plugin' } });

          expect(await repo.restoreDeleted({ data: { pluginIds: [] } })).toBe(0);
          const restoredCount = await repo.restoreDeleted({
            data: { pluginIds: ['configured-plugin', 'configured-plugin', 'custom-src-plugin'] }
          });
          expect(restoredCount).toBe(1);

          const restored = await repo.findByPluginAndSource({ pluginId: 'configured-plugin' });
          expect(restored).toMatchObject({
            pluginId: 'configured-plugin',
            deleted: false,
            enabled: false,
            secretsVal: { secret: 'keep-me' }
          });
          expect(restored?.deletedAt).toBeUndefined();
          expect(restored?.deletedByTmbId).toBeUndefined();

          const untouchedCustom = await repo.findByPluginAndSource({
            pluginId: 'custom-src-plugin',
            source: 'commercial'
          });
          expect(untouchedCustom?.deleted).toBe(true);
        } finally {
          await cleanupBackend();
        }
      });

      it('rejects corrupted single records fail-fast and skips corrupted entries in listAll', async () => {
        await setupBackend();
        try {
          const repo = injectRepo(SystemModerationPluginRepoToken);
          const valid = await repo.upsertConfig({
            data: { pluginId: 'healthy-plugin', enabled: true }
          });
          await ctx.insertRawRow({
            table: SystemModerationPluginCollectionName,
            row: {
              _id: new Types.ObjectId(),
              pluginId: 'bad-status-plugin',
              enabled: 'not-a-boolean'
            }
          });

          await expect(
            repo.findByPluginAndSource({ pluginId: 'bad-status-plugin' })
          ).rejects.toBeInstanceOf(DbRecordCorruptedError);

          const list = await repo.listAll();
          expect(list).toEqual([valid]);
        } finally {
          await cleanupBackend();
        }
      });

      it('commits and rolls back real replica-set runInTransaction operations', async () => {
        await setupBackend();
        try {
          const repo = injectRepo(SystemModerationPluginRepoToken);
          const afterCommitEvents: string[] = [];

          const saved = await runInTransaction(async (tx) => {
            const created = await repo.upsertConfig({
              data: { pluginId: 'tx-plugin', enabled: true, version: '1.0.0' },
              tx
            });
            expect((await repo.findEnabled({ tx }))?.pluginId).toBe('tx-plugin');
            tx.afterCommit(() => {
              afterCommitEvents.push(created.pluginId);
            });
            return created;
          });
          expect(afterCommitEvents).toEqual(['tx-plugin']);
          expect((await repo.findEnabled())?._id).toBe(saved._id);

          const abortedHook = vi.fn<() => void>();
          await expect(
            runInTransaction(async (tx) => {
              await repo.softDelete({ data: { pluginId: 'tx-plugin' }, tx });
              tx.afterCommit(abortedHook);
              throw new Error('simulated moderation rollback');
            })
          ).rejects.toThrow('simulated moderation rollback');

          expect(abortedHook).not.toHaveBeenCalled();
          expect((await repo.findEnabled())?.pluginId).toBe('tx-plugin');
        } finally {
          await cleanupBackend();
        }
      });
    });
  }
});

describe('SystemModerationPluginRepository legacy upgrade, explain plans, nativeTx & hybrid mode', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('upgrades legacy indexes in place, hits IXSCAN across core queries, and handles nativeTx commit/rollback/invalid session', async () => {
    const harness = await createMongoTestHarness({ collections: [] });

    try {
      const db = harness.client.connection.db;
      expect(db).toBeDefined();
      if (!db) return;

      // 复现 $MERGE_BASE 两参 model()（禁止第 3 参），确认物理集合名严格一致
      const legacySchema = new Schema(
        {
          pluginId: { type: String, required: true },
          source: String,
          version: String,
          enabled: { type: Boolean, default: false },
          secretsVal: Object,
          deleted: { type: Boolean, default: false },
          deletedAt: Date,
          deletedByTmbId: String,
          createTime: { type: Date, default: Date.now },
          updateTime: { type: Date, default: Date.now }
        },
        { versionKey: false }
      );
      legacySchema.index({ pluginId: 1, source: 1 }, { unique: true });
      legacySchema.index({ enabled: 1, updateTime: -1 });

      const legacyConnection = harness.client.connection.useDb(harness.client.connection.name, {
        noListener: true
      });
      const legacyModel = legacyConnection.model('system_moderation_plugins', legacySchema);
      expect(legacyModel.collection.name).toBe(systemModerationPluginMongoCollection.name);

      await legacyModel.create({
        pluginId: 'legacy-plugin',
        enabled: true,
        secretsVal: { token: 'legacy-cipher' }
      });

      const { report } = await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: systemModerationPluginMongoCollection,
        legacyIndexes: [
          { key: { pluginId: 1, source: 1 }, options: { unique: true } },
          { key: { enabled: 1, updateTime: -1 } }
        ]
      });
      expect(report.created).toEqual([]);
      expect(report.skippedExisting.map((item) => item.matchedLiveName).sort()).toEqual([
        'enabled_1_updateTime_-1',
        'pluginId_1_source_1'
      ]);

      const inspect = await inspectMongoIndexes({
        client: harness.client,
        collections: [systemModerationPluginMongoCollection]
      });
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);
      expect(inspect.extraManagedIndexes).toEqual([]);

      const repo = injectRepo(SystemModerationPluginRepoToken);
      for (let i = 0; i < 20; i += 1) {
        await repo.upsertConfig({
          data: { pluginId: `sample-plugin-${i}`, enabled: i === 0 }
        });
      }

      const model = harness.getModel(systemModerationPluginMongoCollection);
      const { explain: byPluginPlan } = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.findByPluginAndSource({ pluginId: 'sample-plugin-5' })
      });
      expect(byPluginPlan.hasCollscan).toBe(false);
      expect(byPluginPlan.usesIndex('pluginId_1_source_1')).toBe(true);

      const { explain: byCustomSourcePlan } = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () =>
          repo.findByPluginAndSource({ pluginId: 'sample-plugin-5', source: 'teamId:demo' })
      });
      expect(byCustomSourcePlan.hasCollscan).toBe(false);
      expect(byCustomSourcePlan.usesIndex('pluginId_1_source_1')).toBe(true);

      const { explain: enabledPlan } = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () => repo.findEnabled()
      });
      expect(enabledPlan.hasCollscan).toBe(false);
      expect(enabledPlan.usesIndex('enabled_1_updateTime_-1')).toBe(true);

      // nativeTx 校验：所有公开方法必须在解析业务/Zod 参数前首行校验已释放的 DbSession，不得先抛 ZodError 或早退
      const nativeSession = await harness.client.startSession();
      const { session: disposedTx, dispose } = createManagedDbSession({
        dialect: 'mongo',
        datasource: 'main',
        nativeTx: nativeSession
      });
      dispose('aborted');
      await expect(repo.findByPluginAndSource({ pluginId: '', tx: disposedTx })).rejects.toThrow(
        DbConfigurationError
      );
      await expect(repo.listAll({ tx: disposedTx })).rejects.toThrow(DbConfigurationError);
      await expect(repo.findEnabled({ tx: disposedTx })).rejects.toThrow(DbConfigurationError);
      await expect(repo.upsertConfig({ data: { pluginId: '' }, tx: disposedTx })).rejects.toThrow(
        DbConfigurationError
      );
      await expect(repo.disableOthers({ exceptId: 'not-an-oid', tx: disposedTx })).rejects.toThrow(
        DbConfigurationError
      );
      await expect(repo.disableAll({ tx: disposedTx })).rejects.toThrow(DbConfigurationError);
      await expect(repo.enableSingle({ data: { pluginId: '' }, tx: disposedTx })).rejects.toThrow(
        DbConfigurationError
      );
      await expect(repo.softDelete({ data: { pluginId: '' }, tx: disposedTx })).rejects.toThrow(
        DbConfigurationError
      );
      await expect(
        repo.restoreDeleted({ data: { pluginIds: [''] }, tx: disposedTx })
      ).rejects.toThrow(DbConfigurationError);

      const findOneSpy = vi.spyOn(model, 'findOne');
      try {
        await nativeSession.withTransaction(async () => {
          const { session: bridgedTx } = createManagedDbSession({
            dialect: 'mongo',
            datasource: 'main',
            nativeTx: nativeSession
          });
          await repo.findEnabled({ tx: bridgedTx });
          await repo.enableSingle({ data: { pluginId: 'sample-plugin-1' }, tx: bridgedTx });
        });
        const firstFindOneCall: readonly unknown[] = findOneSpy.mock.calls[0] ?? [];
        const firstFindOneOpts = firstFindOneCall[2];
        expect(
          typeof firstFindOneOpts === 'object' &&
            firstFindOneOpts !== null &&
            'session' in firstFindOneOpts
            ? firstFindOneOpts.session
            : undefined
        ).toBe(nativeSession);
        expect((await repo.findEnabled())?.pluginId).toBe('sample-plugin-1');

        await expect(
          nativeSession.withTransaction(async () => {
            const { session: bridgedTx } = createManagedDbSession({
              dialect: 'mongo',
              datasource: 'main',
              nativeTx: nativeSession
            });
            await repo.disableAll({ tx: bridgedTx });
            throw new Error('abort moderation native tx');
          })
        ).rejects.toThrow('abort moderation native tx');
        expect((await repo.findEnabled())?.pluginId).toBe('sample-plugin-1');
      } finally {
        findOneSpy.mockRestore();
        await nativeSession.endSession();
      }
    } finally {
      await harness.close();
    }
  });

  it('routes to fallbackMongo in OceanBase hybrid mode and rejects OceanBase transactions', async () => {
    const harness = await createHybridOceanBaseMongoTestHarness({
      collections: [systemModerationPluginMongoCollection],
      oceanBaseTransactionRunner: async ({ execute }) => execute({ engine: 'oceanbase-mock' })
    });

    try {
      const repo = injectRepo(SystemModerationPluginRepoToken);

      const committed = await runInTransaction(
        (mongoTx) =>
          repo.upsertConfig({
            data: { pluginId: 'hybrid-mod', enabled: true },
            tx: mongoTx
          }),
        { dialect: 'mongo' }
      );
      expect(committed.pluginId).toBe('hybrid-mod');
      expect((await repo.findEnabled())?.pluginId).toBe('hybrid-mod');

      await expect(runInTransaction((obTx) => repo.findEnabled({ tx: obTx }))).rejects.toThrow(
        /dialect mismatch/i
      );

      await expect(
        runInTransaction((logTx) => repo.findEnabled({ tx: logTx }), {
          dialect: 'mongo',
          datasource: 'log'
        })
      ).rejects.toThrow(/datasource mismatch/i);

      await expect(
        runInTransaction(
          async (mongoTx) => {
            await repo.disableAll({ tx: mongoTx });
            throw new Error('abort hybrid moderation tx');
          },
          { dialect: 'mongo' }
        )
      ).rejects.toThrow('abort hybrid moderation tx');
      expect((await repo.findEnabled())?.pluginId).toBe('hybrid-mod');
    } finally {
      await harness.close();
    }
  });
});
