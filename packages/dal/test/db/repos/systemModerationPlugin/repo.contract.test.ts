import { sql, type Kysely } from 'kysely';
import { Schema, Types } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError, DbRecordCorruptedError } from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import {
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  getOceanBaseExecutor,
  parseOceanBaseUtf8Binary
} from '../../../../db/oceanbase/base';
import type { DbSession } from '@fastgpt/dal/db/types';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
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
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { OceanBaseSystemModerationPluginRepository } from '../../../../db/repos/systemModerationPlugin/oceanbase/repo';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { SystemModerationPluginRepoToken } from '@fastgpt/dal/db/repos/systemModerationPlugin/repo';
import {
  DEFAULT_MODERATION_PLUGIN_SOURCE,
  ModerationEnableTargetChangedError,
  SystemModerationPluginDomainReadSchema,
  normalizeModerationPluginSource
} from '@fastgpt/dal/db/repos/systemModerationPlugin/repo.type';
import {
  SystemModerationPluginCollectionName,
  systemModerationPluginMongoCollection
} from '../../../../db/repos/systemModerationPlugin/mongo/schema';
import {
  SYSTEM_MODERATION_PLUGIN_OCEANBASE_DDL,
  SystemModerationPluginTableName,
  type SystemModerationPluginDatabase
} from '../../../../db/repos/systemModerationPlugin/oceanbase/table';

type RawModerationFixture = {
  _id?: Types.ObjectId;
  pluginId: string;
  source?: string | null;
  version?: string | null;
  enabled?: boolean | null;
  deleted?: boolean | null;
  deletedAt?: Date | null;
  deletedByTmbId?: string | null;
  secretsVal?: unknown;
  createTime?: Date | null;
  updateTime?: Date | null;
};

const insertRawModerationRow = async (
  ctx: ContractBackendContext,
  doc: RawModerationFixture
): Promise<void> => {
  if (ctx.dialect === 'mongo') {
    await ctx.insertRawRow({
      table: SystemModerationPluginCollectionName,
      row: doc
    });
    return;
  }

  await ctx.insertRawRow({
    table: SystemModerationPluginTableName,
    row: {
      _id: (doc._id ?? new Types.ObjectId()).toHexString(),
      plugin_id: doc.pluginId,
      // OceanBase source 列 NOT NULL DEFAULT 'system'，以空串模拟历史缺省来源别名
      ...(doc.source !== undefined ? { source: doc.source === null ? '' : doc.source } : {}),
      ...(doc.version !== undefined ? { version: doc.version } : {}),
      ...(doc.enabled !== undefined
        ? { enabled: doc.enabled === null ? null : doc.enabled ? 1 : 0 }
        : {}),
      ...(doc.secretsVal !== undefined
        ? { secrets_val: doc.secretsVal === null ? null : JSON.stringify(doc.secretsVal) }
        : {}),
      ...(doc.deleted !== undefined
        ? { deleted: doc.deleted === null ? null : doc.deleted ? 1 : 0 }
        : {}),
      ...(doc.deletedAt !== undefined ? { deleted_at: doc.deletedAt } : {}),
      ...(doc.deletedByTmbId !== undefined ? { deleted_by_tmb_id: doc.deletedByTmbId } : {}),
      ...(doc.createTime !== undefined ? { create_time: doc.createTime } : {}),
      ...(doc.updateTime !== undefined ? { update_time: doc.updateTime } : {})
    }
  });
};

describe('SystemModerationPluginRepository OceanBase DDL, schema purity & L0 SQL behavior', () => {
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

  it('declares native OceanBase utf8mb4_bin DDL with fg_ index naming and non-null source default', () => {
    expect(SYSTEM_MODERATION_PLUGIN_OCEANBASE_DDL).toContain(
      'CREATE TABLE IF NOT EXISTS `system_moderation_plugins`'
    );
    expect(SYSTEM_MODERATION_PLUGIN_OCEANBASE_DDL).toContain(
      '`plugin_id` VARBINARY(1020) NOT NULL'
    );
    expect(SYSTEM_MODERATION_PLUGIN_OCEANBASE_DDL).toContain(
      "`source` VARBINARY(512) NOT NULL DEFAULT 'system'"
    );
    expect(SYSTEM_MODERATION_PLUGIN_OCEANBASE_DDL).not.toContain('plugin_id_key');
    expect(SYSTEM_MODERATION_PLUGIN_OCEANBASE_DDL).not.toContain('source_key');
    expect(SYSTEM_MODERATION_PLUGIN_OCEANBASE_DDL).toContain(
      'UNIQUE KEY `fg_smp_plugin_source_uniq` (`plugin_id`, `source`)'
    );
    expect(SYSTEM_MODERATION_PLUGIN_OCEANBASE_DDL).toContain(
      'KEY `fg_smp_enabled_update` (`enabled`, `update_time`, `_id`)'
    );
    expect(SYSTEM_MODERATION_PLUGIN_OCEANBASE_DDL).toContain(
      'DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;'
    );
  });

  it('compiles OceanBase Kysely queries and normalizes legacy empty source without live DB', async () => {
    const rowId = new Types.ObjectId().toHexString();
    const now = new Date('2026-10-01T10:00:00.000Z');
    const mock = createMockOceanBaseKysely(async () => ({
      rows: [
        {
          _id: rowId.toUpperCase(),
          plugin_id: 'keyword',
          source: '',
          version: null,
          enabled: 1,
          secrets_val: { customKeywords: 'a,b' },
          deleted: 0,
          deleted_at: null,
          deleted_by_tmb_id: null,
          create_time: now,
          update_time: now
        }
      ]
    }));

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => mock.db
    });

    const repo = injectRepo(SystemModerationPluginRepoToken);
    const found = await repo.findByPluginAndSource({ pluginId: 'keyword' });
    expect(found).toEqual({
      _id: rowId,
      pluginId: 'keyword',
      source: 'system',
      enabled: true,
      secretsVal: { customKeywords: 'a,b' },
      deleted: false,
      createTime: now,
      updateTime: now
    });
  });
});

describe('SystemModerationPluginRepository dual-engine contract suite', () => {
  const contractBackends = createContractBackends({
    mongoCollections: [systemModerationPluginMongoCollection],
    oceanBaseTables: [SystemModerationPluginTableName],
    oceanBaseDdls: [SYSTEM_MODERATION_PLUGIN_OCEANBASE_DDL]
  });

  for (const backend of contractBackends) {
    describe(`${backend.name} backend`, () => {
      let ctx: ContractBackendContext;

      beforeAll(async () => {
        ctx = await backend.setup();
      });

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      it('normalizes missing/empty source to system, reads legacy null/missing docs with _id tie-breaker, and enforces single enabled plugin', async () => {
        const repo = injectRepo(SystemModerationPluginRepoToken);
        const olderTime = new Date('2026-10-01T10:00:00.000Z');
        const tiedTime = new Date('2026-10-02T10:00:00.000Z');
        const olderId = new Types.ObjectId('000000000000000000000101');
        const newerId = new Types.ObjectId('000000000000000000000102');

        await insertRawModerationRow(ctx, {
          _id: olderId,
          pluginId: 'legacy-kw',
          source: null,
          enabled: true,
          secretsVal: { token: 'legacy-token' },
          createTime: olderTime,
          updateTime: tiedTime
        });
        await insertRawModerationRow(ctx, {
          _id: newerId,
          pluginId: 'legacy-kw',
          source: 'system',
          enabled: false,
          secretsVal: { token: 'system-token' },
          createTime: olderTime,
          updateTime: tiedTime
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
        await insertRawModerationRow(ctx, {
          _id: new Types.ObjectId('000000000000000000000111'),
          pluginId: 'legacy-disabled-tie',
          source: null,
          enabled: false,
          secretsVal: { token: 'older-disabled-token' },
          createTime: olderTime,
          updateTime: tiedTime
        });
        const newerDisabledId = new Types.ObjectId('000000000000000000000112');
        await insertRawModerationRow(ctx, {
          _id: newerDisabledId,
          pluginId: 'legacy-disabled-tie',
          source: 'system',
          enabled: false,
          secretsVal: { token: 'newer-disabled-token' },
          createTime: olderTime,
          updateTime: tiedTime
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
        expect(allAfterTeamEnable.filter((item) => item.pluginId === 'shared-plugin')).toHaveLength(
          1
        );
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
      });

      it('updates legacy enabled source-less system plugins cleanly without disabled aliases overtaking newer saves', async () => {
        const repo = injectRepo(SystemModerationPluginRepoToken);
        const t1 = new Date('2026-10-01T10:00:00.000Z');
        const t2 = new Date('2026-10-01T11:00:00.000Z');
        const t3 = new Date('2026-10-01T12:00:00.000Z');

        // 1. 仅存在一条已启用且缺省 source 的历史记录时，按 source='system' 保存必须原地更新而非分裂出第二条记录
        await insertRawModerationRow(ctx, {
          _id: new Types.ObjectId('000000000000000000000201'),
          pluginId: 'legacy-single-plugin',
          enabled: true,
          version: '1.0.0',
          secretsVal: { token: 'legacy-old' },
          createTime: t1,
          updateTime: t1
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
        await insertRawModerationRow(ctx, {
          _id: legacyAliasId,
          pluginId: 'coexisting-plugin',
          source: null,
          enabled: true,
          version: '1.0.0',
          secretsVal: { token: 'stale-alias-secret' },
          createTime: t1,
          updateTime: t1
        });
        await insertRawModerationRow(ctx, {
          _id: explicitSystemId,
          pluginId: 'coexisting-plugin',
          source: 'system',
          enabled: false,
          version: '1.5.0',
          secretsVal: { token: 'prev-system-secret' },
          createTime: t1,
          updateTime: t2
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

        expect(await repo.findByPluginAndSource({ pluginId: 'coexisting-plugin' })).toMatchObject({
          _id: legacyAliasId.toHexString(),
          enabled: true,
          version: '2.0.0',
          secretsVal: { token: 'fresh-system-secret' }
        });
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
        await insertRawModerationRow(ctx, {
          _id: olderEnabledSystemId,
          pluginId: 'mirror-coexisting-plugin',
          source: 'system',
          enabled: true,
          version: '1.0.0',
          secretsVal: { token: 'active-old-secret' },
          createTime: t1,
          updateTime: t1
        });
        await insertRawModerationRow(ctx, {
          _id: newerDisabledNullId,
          pluginId: 'mirror-coexisting-plugin',
          source: null,
          enabled: false,
          version: '1.0.0',
          secretsVal: { token: 'disabled-newer-secret' },
          createTime: t1,
          updateTime: t2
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
        await insertRawModerationRow(ctx, {
          _id: allDisabledOlderId,
          pluginId: 'all-disabled-alias',
          source: 'system',
          enabled: false,
          secretsVal: { token: 'old-disabled' },
          createTime: t1,
          updateTime: t1
        });
        await insertRawModerationRow(ctx, {
          _id: allDisabledNewerId,
          pluginId: 'all-disabled-alias',
          source: null,
          enabled: false,
          secretsVal: { token: 'newer-disabled' },
          createTime: t1,
          updateTime: t2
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
        await insertRawModerationRow(ctx, {
          _id: new Types.ObjectId('0000000000000000000004ff'),
          pluginId: 'soft-delete-alias',
          source: null,
          enabled: true,
          createTime: t1,
          updateTime: t1
        });
        await insertRawModerationRow(ctx, {
          _id: new Types.ObjectId('000000000000000000000401'),
          pluginId: 'soft-delete-alias',
          source: 'system',
          enabled: false,
          createTime: t1,
          updateTime: t2
        });
        await repo.softDelete({ data: { pluginId: 'soft-delete-alias', source: 'system' } });
        const softDeletedRows = (await repo.listAll()).filter(
          (item) => item.pluginId === 'soft-delete-alias'
        );
        expect(softDeletedRows.every((item) => !item.enabled)).toBe(true);
        expect(softDeletedRows.filter((item) => item.deleted)).toHaveLength(1);
      });

      it('preserves canonical alias priority across disableOthers, disableAll, and re-enable', async () => {
        const repo = injectRepo(SystemModerationPluginRepoToken);
        const t1 = new Date('2026-10-01T10:00:00.000Z');
        const t2 = new Date(Date.now() + 60_000);
        const t3 = new Date(Date.now() + 120_000);

        // 1. 切换插件再切回：A 较旧 system 行（alpha）启用，较新 source=null 行（beta，含时钟偏移）停用；切去 B 再切回 A 须保留 alpha。
        const pluginAActiveId = new Types.ObjectId('000000000000000000000501');
        const pluginADisabledAliasId = new Types.ObjectId('0000000000000000000005ff');
        const pluginBId = new Types.ObjectId('000000000000000000000502');
        const pluginBRedundantAliasId = new Types.ObjectId('0000000000000000000005fe');

        await insertRawModerationRow(ctx, {
          _id: pluginAActiveId,
          pluginId: 'switch-plugin-a',
          source: 'system',
          enabled: true,
          secretsVal: { customKeywords: 'alpha' },
          createTime: t1,
          updateTime: t1
        });
        await insertRawModerationRow(ctx, {
          _id: pluginADisabledAliasId,
          pluginId: 'switch-plugin-a',
          source: null,
          enabled: false,
          secretsVal: { customKeywords: 'beta' },
          createTime: t1,
          updateTime: t2
        });
        await insertRawModerationRow(ctx, {
          _id: pluginBId,
          pluginId: 'switch-plugin-b',
          source: 'system',
          enabled: true,
          secretsVal: { customKeywords: 'gamma' },
          createTime: t1,
          updateTime: t1
        });
        await insertRawModerationRow(ctx, {
          _id: pluginBRedundantAliasId,
          pluginId: 'switch-plugin-b',
          source: null,
          enabled: true,
          secretsVal: { customKeywords: 'gamma-stale' },
          createTime: t1,
          updateTime: t1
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
        const bRows = (await repo.listAll()).filter((item) => item.pluginId === 'switch-plugin-b');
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
        await insertRawModerationRow(ctx, {
          _id: mirrorActiveId,
          pluginId: 'disable-all-mirror',
          source: null,
          enabled: true,
          secretsVal: { customKeywords: 'mirror-alpha' },
          createTime: t1,
          updateTime: t1
        });
        await insertRawModerationRow(ctx, {
          _id: mirrorDisabledId,
          pluginId: 'disable-all-mirror',
          source: 'system',
          enabled: false,
          secretsVal: { customKeywords: 'mirror-beta' },
          createTime: t1,
          updateTime: t2
        });
        await insertRawModerationRow(ctx, {
          _id: mirrorDeletedEnabledId,
          pluginId: 'disable-all-mirror',
          source: ctx.dialect === 'mongo' ? '' : 'legacy-deleted',
          enabled: true,
          deleted: true,
          secretsVal: { customKeywords: 'mirror-tombstone' },
          createTime: t1,
          updateTime: t3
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
        await insertRawModerationRow(ctx, {
          _id: directActiveId,
          pluginId: 'direct-disable-plugin',
          source: 'system',
          enabled: true,
          secretsVal: { customKeywords: 'direct-alpha' },
          createTime: t1,
          updateTime: t1
        });
        await insertRawModerationRow(ctx, {
          _id: directNewerDisabledId,
          pluginId: 'direct-disable-plugin',
          source: null,
          enabled: false,
          secretsVal: { customKeywords: 'direct-beta' },
          createTime: t1,
          updateTime: t2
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
      });

      it('preserves active source priority for the same pluginId when multiple sources are concurrently enabled across disableAll, disableOthers, and re-enable', async () => {
        const repo = injectRepo(SystemModerationPluginRepoToken);
        const olderTime = new Date('2026-10-01T10:00:00.000Z');
        const newerTime = new Date('2026-10-02T10:00:00.000Z');

        // 1. 同 pluginId 下 system 较新启用 + team-custom 较旧启用（更大 _id）：disableAll 后重开必须保留 system（alpha）
        const systemPrimaryId = new Types.ObjectId('000000000000000000000801');
        const teamSecondaryId = new Types.ObjectId('0000000000000000000008ff');
        await insertRawModerationRow(ctx, {
          _id: systemPrimaryId,
          pluginId: 'multi-source-disable-all',
          source: 'system',
          enabled: true,
          secretsVal: { customKeywords: 'alpha' },
          createTime: olderTime,
          updateTime: newerTime
        });
        await insertRawModerationRow(ctx, {
          _id: teamSecondaryId,
          pluginId: 'multi-source-disable-all',
          source: 'team-custom',
          enabled: true,
          secretsVal: { customKeywords: 'beta' },
          createTime: olderTime,
          updateTime: olderTime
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
        await insertRawModerationRow(ctx, {
          _id: teamPrimaryId,
          pluginId: 'multi-source-disable-others',
          source: 'team-custom',
          enabled: true,
          secretsVal: { customKeywords: 'alpha' },
          createTime: olderTime,
          updateTime: newerTime
        });
        await insertRawModerationRow(ctx, {
          _id: systemSecondaryId,
          pluginId: 'multi-source-disable-others',
          source: 'system',
          enabled: true,
          secretsVal: { customKeywords: 'beta' },
          createTime: olderTime,
          updateTime: olderTime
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
        expect((afterDisableOthers[0].updateTime?.getTime() ?? 0) > olderTime.getTime()).toBe(true);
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
      });

      it('treats explicit now identically to default clock without bypassing peer-order preservation', async () => {
        const repo = injectRepo(SystemModerationPluginRepoToken);
        const olderTime = new Date('2026-10-01T10:00:00.000Z');
        const sameMs = new Date('2026-10-05T12:00:00.123Z');
        const nextMs = new Date(sameMs.getTime() + 1);

        // 1. 同一毫秒对照：默认时钟与显式传入 now 在 upsertConfig({ enabled: false }) 后必须选出完全一致的权威别名
        const defaultActiveId = new Types.ObjectId('000000000000000000000901');
        const defaultPeerId = new Types.ObjectId('0000000000000000000009ff');
        const explicitActiveId = new Types.ObjectId('000000000000000000000911');
        const explicitPeerId = new Types.ObjectId('0000000000000000000009ef');

        await insertRawModerationRow(ctx, {
          _id: defaultActiveId,
          pluginId: 'default-clock-disable',
          source: 'system',
          enabled: true,
          secretsVal: { customKeywords: 'alpha' },
          createTime: olderTime,
          updateTime: olderTime
        });
        await insertRawModerationRow(ctx, {
          _id: defaultPeerId,
          pluginId: 'default-clock-disable',
          source: null,
          enabled: false,
          secretsVal: { customKeywords: 'beta' },
          createTime: olderTime,
          updateTime: sameMs
        });
        await insertRawModerationRow(ctx, {
          _id: explicitActiveId,
          pluginId: 'explicit-now-disable',
          source: 'system',
          enabled: true,
          secretsVal: { customKeywords: 'alpha' },
          createTime: olderTime,
          updateTime: olderTime
        });
        await insertRawModerationRow(ctx, {
          _id: explicitPeerId,
          pluginId: 'explicit-now-disable',
          source: null,
          enabled: false,
          secretsVal: { customKeywords: 'beta' },
          createTime: olderTime,
          updateTime: sameMs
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

        await insertRawModerationRow(ctx, {
          _id: enableSysActiveId,
          pluginId: 'explicit-now-enable-sys',
          source: 'system',
          enabled: true,
          secretsVal: { customKeywords: 'alpha' },
          createTime: olderTime,
          updateTime: olderTime
        });
        await insertRawModerationRow(ctx, {
          _id: new Types.ObjectId('0000000000000000000009df'),
          pluginId: 'explicit-now-enable-sys',
          source: null,
          enabled: false,
          secretsVal: { customKeywords: 'beta' },
          createTime: olderTime,
          updateTime: sameMs
        });
        await repo.enableSingle({
          data: { pluginId: 'explicit-now-enable-sys', source: 'system', now: sameMs }
        });
        expect(await repo.findEnabled()).toMatchObject({
          _id: enableSysActiveId.toHexString(),
          secretsVal: { customKeywords: 'alpha' },
          updateTime: nextMs
        });

        await insertRawModerationRow(ctx, {
          _id: enableNoSrcActiveId,
          pluginId: 'explicit-now-enable-nosrc',
          source: 'system',
          enabled: true,
          secretsVal: { customKeywords: 'alpha' },
          createTime: olderTime,
          updateTime: olderTime
        });
        await insertRawModerationRow(ctx, {
          _id: new Types.ObjectId('0000000000000000000009cf'),
          pluginId: 'explicit-now-enable-nosrc',
          source: null,
          enabled: false,
          secretsVal: { customKeywords: 'beta' },
          createTime: olderTime,
          updateTime: sameMs
        });
        await repo.enableSingle({
          data: { pluginId: 'explicit-now-enable-nosrc', now: sameMs }
        });
        expect(await repo.findEnabled()).toMatchObject({
          _id: enableNoSrcActiveId.toHexString(),
          secretsVal: { customKeywords: 'alpha' },
          updateTime: nextMs
        });

        await insertRawModerationRow(ctx, {
          _id: softDelActiveId,
          pluginId: 'explicit-now-soft-delete',
          source: 'system',
          enabled: true,
          secretsVal: { customKeywords: 'alpha' },
          createTime: olderTime,
          updateTime: olderTime
        });
        await insertRawModerationRow(ctx, {
          _id: new Types.ObjectId('0000000000000000000009bf'),
          pluginId: 'explicit-now-soft-delete',
          source: null,
          enabled: false,
          secretsVal: { customKeywords: 'beta' },
          createTime: olderTime,
          updateTime: sameMs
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
      });

      it('returns all >500 records via cursor traversal without dropping earliest tombstones', async () => {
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
        if (ctx.dialect === 'mongo') {
          await Promise.all(rawDocs.map((row) => insertRawModerationRow(ctx, row)));
        } else {
          const obDb = getOceanBaseExecutor({ datasource: 'main' });
          for (
            let offset = 0;
            offset < rawDocs.length;
            offset += DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE
          ) {
            const slice = rawDocs.slice(offset, offset + DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE);
            await obDb
              .insertInto(SystemModerationPluginTableName)
              .values(
                slice.map((doc) => ({
                  _id: doc._id.toHexString(),
                  plugin_id: Buffer.from(doc.pluginId, 'utf8'),
                  source: Buffer.from(doc.source, 'utf8'),
                  enabled: 0,
                  deleted: doc.deleted ? 1 : 0,
                  deleted_at: doc.deletedAt ?? null,
                  create_time: doc.createTime,
                  update_time: doc.updateTime
                }))
              )
              .execute();
          }

          const capture = createOceanBaseExplainCapture({
            executor: obDb,
            repoToken: SystemModerationPluginRepoToken
          });
          const capturedQueries = await capture.captureNonTx(() => repo.listAll());
          expect(capturedQueries).toHaveLength(3);
          for (const query of capturedQueries) {
            expect(query.sql).toContain('where `_id` > ? order by `_id` asc limit ?');
            expect(query.parameters).toHaveLength(2);
            expect(query.parameters[1]).toBe(200);
          }
          expect(capturedQueries[0]?.parameters[0]).toBe('');
          expect(capturedQueries[1]?.parameters[0]).not.toBe('');
          expect(capturedQueries[1]?.parameters[0]).toMatch(/^[0-9a-f]{24}$/);
          expect(capturedQueries[2]?.parameters[0]).toMatch(/^[0-9a-f]{24}$/);
        }

        const list = await repo.listAll();
        expect(list).toHaveLength(totalCount);
        expect(list[0].pluginId).toBe(`bulk-plugin-${totalCount - 1}`);
        expect(list[totalCount - 1]).toMatchObject({
          pluginId: 'earliest-tombstone',
          deleted: true
        });
      });

      it('supports softDelete upsert/tombstone and restoreDeleted while preserving credentials', async () => {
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
      });

      it('rejects corrupted single records fail-fast and skips corrupted entries in listAll', async () => {
        const repo = injectRepo(SystemModerationPluginRepoToken);
        const valid = await repo.upsertConfig({
          data: { pluginId: 'healthy-plugin', enabled: true }
        });
        if (ctx.dialect === 'mongo') {
          await ctx.insertRawRow({
            table: SystemModerationPluginCollectionName,
            row: {
              _id: new Types.ObjectId(),
              pluginId: 'bad-status-plugin',
              enabled: 'not-a-boolean'
            }
          });
        } else {
          await ctx.insertRawRow({
            table: SystemModerationPluginTableName,
            row: {
              _id: new Types.ObjectId().toHexString(),
              plugin_id: 'bad-status-plugin',
              secrets_val: JSON.stringify('not-an-object')
            }
          });
        }

        await expect(
          repo.findByPluginAndSource({ pluginId: 'bad-status-plugin' })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);

        const list = await repo.listAll();
        expect(list).toEqual([valid]);
      });

      it('commits and rolls back real runInTransaction operations and rejects foreign tx fail-fast', async () => {
        const repo = injectRepo(SystemModerationPluginRepoToken);
        const afterCommitEvents: string[] = [];

        const saved = await runInTransaction(
          async (tx) => {
            const created = await repo.upsertConfig({
              data: { pluginId: 'tx-plugin', enabled: true, version: '1.0.0' },
              tx
            });
            expect((await repo.findEnabled({ tx }))?.pluginId).toBe('tx-plugin');
            tx.afterCommit(() => {
              afterCommitEvents.push(created.pluginId);
            });
            return created;
          },
          { dialect: ctx.dialect }
        );
        expect(afterCommitEvents).toEqual(['tx-plugin']);
        expect((await repo.findEnabled())?._id).toBe(saved._id);

        const abortedHook = vi.fn<() => void>();
        await expect(
          runInTransaction(
            async (tx) => {
              await repo.softDelete({ data: { pluginId: 'tx-plugin' }, tx });
              tx.afterCommit(abortedHook);
              throw new Error('simulated moderation rollback');
            },
            { dialect: ctx.dialect }
          )
        ).rejects.toThrow('simulated moderation rollback');

        expect(abortedHook).not.toHaveBeenCalled();
        expect((await repo.findEnabled())?.pluginId).toBe('tx-plugin');

        const foreignManaged = createManagedDbSession({
          dialect: ctx.dialect === 'mongo' ? 'oceanbase' : 'mongo',
          datasource: 'main',
          nativeTx: { engine: 'foreign-mock' }
        });
        const foreignTx = foreignManaged.session;
        try {
          await expect(repo.findByPluginAndSource({ pluginId: '', tx: foreignTx })).rejects.toThrow(
            DbConfigurationError
          );
          await expect(repo.listAll({ tx: foreignTx })).rejects.toThrow(DbConfigurationError);
          await expect(repo.findEnabled({ tx: foreignTx })).rejects.toThrow(DbConfigurationError);
          await expect(
            repo.upsertConfig({ data: { pluginId: '' }, tx: foreignTx })
          ).rejects.toThrow(DbConfigurationError);
          await expect(
            repo.disableOthers({ exceptId: 'not-an-oid', tx: foreignTx })
          ).rejects.toThrow(DbConfigurationError);
          await expect(repo.disableAll({ tx: foreignTx })).rejects.toThrow(DbConfigurationError);
          await expect(
            repo.enableSingle({ data: { pluginId: '' }, tx: foreignTx })
          ).rejects.toThrow(DbConfigurationError);
          await expect(repo.softDelete({ data: { pluginId: '' }, tx: foreignTx })).rejects.toThrow(
            DbConfigurationError
          );
          await expect(
            repo.restoreDeleted({ data: { pluginIds: [''] }, tx: foreignTx })
          ).rejects.toThrow(DbConfigurationError);
        } finally {
          foreignManaged.dispose('aborted');
        }
      });

      describe.skipIf(backend.dialect !== 'mongo')(
        'optional Mongo-only methods (pending OceanBase adaptation)',
        () => {
          it('exposes findEnableTargetByPluginId and enableSingleIfMatchTarget with strict expectedTarget CAS and foreign-tx guards', async () => {
            const repo = injectRepo(SystemModerationPluginRepoToken);
            expect(repo.findEnableTargetByPluginId).toBeTypeOf('function');
            expect(repo.enableSingleIfMatchTarget).toBeTypeOf('function');

            const findEnableTargetByPluginId = repo.findEnableTargetByPluginId!;
            const enableSingleIfMatchTarget = repo.enableSingleIfMatchTarget!;

            // 1. 外部方言事务必须在 Zod 校验前首行 fail-fast 抛 DbConfigurationError
            const foreignManaged = createManagedDbSession({
              dialect: 'oceanbase',
              datasource: 'main',
              nativeTx: { engine: 'foreign-mock' }
            });
            try {
              await expect(
                findEnableTargetByPluginId({ pluginId: '', tx: foreignManaged.session })
              ).rejects.toThrow(DbConfigurationError);
              await expect(
                enableSingleIfMatchTarget({
                  data: { pluginId: '', expectedTarget: null },
                  tx: foreignManaged.session
                })
              ).rejects.toThrow(DbConfigurationError);
            } finally {
              foreignManaged.dispose('aborted');
            }

            // 2. 尚无持久化记录时：expectedTarget=null 允许原子建行并启用；传入非 null 快照拒绝写入
            expect(await findEnableTargetByPluginId({ pluginId: 'brand-new-mod' })).toBeNull();
            await expect(
              enableSingleIfMatchTarget({
                data: {
                  pluginId: 'brand-new-mod',
                  expectedTarget: {
                    _id: createEntityId(),
                    source: 'system',
                    version: '1.0.0'
                  }
                }
              })
            ).rejects.toThrow(ModerationEnableTargetChangedError);
            expect(await repo.findEnabled()).toBeNull();

            await enableSingleIfMatchTarget({
              data: { pluginId: 'brand-new-mod', expectedTarget: null }
            });
            expect(await repo.findEnabled()).toMatchObject({
              pluginId: 'brand-new-mod',
              source: DEFAULT_MODERATION_PLUGIN_SOURCE,
              enabled: true
            });

            // 3. 已有跨来源记录时：findEnableTargetByPluginId 返回窄目标，匹配快照可原子切换并停用旧插件，不匹配则拒绝落库
            const olderTime = new Date('2026-10-01T00:00:00.000Z');
            const newerTime = new Date('2026-10-02T00:00:00.000Z');
            await repo.upsertConfig({
              data: {
                pluginId: 'cas-target-mod',
                source: 'system',
                version: '1.0.0',
                enabled: false,
                now: olderTime
              }
            });
            const teamRow = await repo.upsertConfig({
              data: {
                pluginId: 'cas-target-mod',
                source: 'team-custom',
                version: '2.0.0',
                enabled: false,
                now: newerTime
              }
            });

            const narrowTarget = await findEnableTargetByPluginId({ pluginId: 'cas-target-mod' });
            expect(narrowTarget).toMatchObject({
              _id: teamRow._id,
              pluginId: 'cas-target-mod',
              source: 'team-custom',
              version: '2.0.0',
              enabled: false,
              deleted: false
            });
            expect(narrowTarget).not.toHaveProperty('secretsVal');

            // expectedTarget=null 或版本/来源失配均拒绝写入且保留既有启用插件
            await expect(
              enableSingleIfMatchTarget({
                data: { pluginId: 'cas-target-mod', expectedTarget: null }
              })
            ).rejects.toThrow(ModerationEnableTargetChangedError);
            await expect(
              enableSingleIfMatchTarget({
                data: {
                  pluginId: 'cas-target-mod',
                  expectedTarget: {
                    _id: teamRow._id,
                    source: 'team-custom',
                    version: '1.0.0'
                  }
                }
              })
            ).rejects.toThrow(ModerationEnableTargetChangedError);
            expect((await repo.findEnabled())?.pluginId).toBe('brand-new-mod');

            // 快照匹配时原子启用目标行并停用原启用插件
            await enableSingleIfMatchTarget({
              data: {
                pluginId: 'cas-target-mod',
                expectedTarget: {
                  _id: teamRow._id,
                  source: 'team-custom',
                  version: '2.0.0'
                }
              }
            });
            expect(await repo.findEnabled()).toMatchObject({
              _id: teamRow._id,
              pluginId: 'cas-target-mod',
              source: 'team-custom',
              version: '2.0.0',
              enabled: true
            });
          });
        }
      );

      it('keeps upsertConfig and softDelete write and read-back atomic under interleaved concurrent updates', async () => {
        const repo = injectRepo(SystemModerationPluginRepoToken);
        const created = await repo.upsertConfig({
          data: {
            pluginId: 'atomic-moderation-plugin',
            version: '1.0.0',
            enabled: true,
            secretsVal: { token: 'v1' }
          }
        });

        if (ctx.dialect !== 'oceanbase') {
          const updated = await repo.upsertConfig({
            data: {
              pluginId: 'atomic-moderation-plugin',
              version: '1.1.0',
              enabled: true,
              secretsVal: { token: 'v1.1' }
            }
          });
          expect(updated._id).toBe(created._id);
          expect(updated.version).toBe('1.1.0');
          return;
        }

        const proto: {
          fetchRowByIdFromExecutor: (
            executor: Kysely<SystemModerationPluginDatabase>,
            id: string
          ) => Promise<unknown>;
        } = Object.getPrototypeOf(new OceanBaseSystemModerationPluginRepository());
        const originalFetch = proto.fetchRowByIdFromExecutor.bind(repo);
        let triggered = false;
        let concurrentSettledBeforeRead = false;
        let concurrentSettled = false;
        let concurrentPromise: Promise<unknown> | undefined;
        const spy = vi
          .spyOn(proto, 'fetchRowByIdFromExecutor')
          .mockImplementation(async (executor, id) => {
            if (!triggered) {
              triggered = true;
              concurrentPromise = repo
                .upsertConfig({
                  data: {
                    pluginId: 'atomic-moderation-plugin',
                    version: '2.0.0',
                    enabled: true,
                    secretsVal: { token: 'v2' }
                  }
                })
                .then(
                  () => undefined,
                  () => undefined
                )
                .finally(() => {
                  concurrentSettled = true;
                });
              await new Promise((resolve) => setTimeout(resolve, 150));
              concurrentSettledBeforeRead = concurrentSettled;
            }
            return originalFetch(executor, id);
          });

        try {
          const updated = await repo.upsertConfig({
            data: {
              pluginId: 'atomic-moderation-plugin',
              version: '1.1.0',
              enabled: true,
              secretsVal: { token: 'v1.1' }
            }
          });
          expect(triggered).toBe(true);
          expect(concurrentSettledBeforeRead).toBe(false);
          expect(updated._id).toBe(created._id);
          expect(updated.version).toBe('1.1.0');
          expect(updated.secretsVal).toEqual({ token: 'v1.1' });
          await concurrentPromise;
          expect(concurrentSettled).toBe(true);
        } finally {
          spy.mockRestore();
        }
        expect(
          (await repo.findByPluginAndSource({ pluginId: 'atomic-moderation-plugin' }))?.version
        ).toBe('2.0.0');

        let deleteTriggered = false;
        let deleteConcurrentSettledBeforeRead = false;
        let deleteConcurrentSettled = false;
        let deleteConcurrentPromise: Promise<unknown> | undefined;
        const deleteSpy = vi
          .spyOn(proto, 'fetchRowByIdFromExecutor')
          .mockImplementation(async (executor, id) => {
            if (!deleteTriggered) {
              deleteTriggered = true;
              deleteConcurrentPromise = repo
                .upsertConfig({
                  data: {
                    pluginId: 'atomic-moderation-plugin',
                    version: '3.0.0',
                    enabled: true,
                    secretsVal: { token: 'v3' }
                  }
                })
                .then(
                  () => undefined,
                  () => undefined
                )
                .finally(() => {
                  deleteConcurrentSettled = true;
                });
              await new Promise((resolve) => setTimeout(resolve, 150));
              deleteConcurrentSettledBeforeRead = deleteConcurrentSettled;
            }
            return originalFetch(executor, id);
          });

        try {
          const deleted = await repo.softDelete({
            data: { pluginId: 'atomic-moderation-plugin' }
          });
          expect(deleteTriggered).toBe(true);
          expect(deleteConcurrentSettledBeforeRead).toBe(false);
          expect(deleted.deleted).toBe(true);
          expect(deleted.version).toBe('2.0.0');
          await deleteConcurrentPromise;
          expect(deleteConcurrentSettled).toBe(true);
        } finally {
          deleteSpy.mockRestore();
        }
        expect(
          await repo.findByPluginAndSource({ pluginId: 'atomic-moderation-plugin' })
        ).toMatchObject({ deleted: false, enabled: true, version: '3.0.0' });
      });

      it('converges concurrent first-create upsertConfig and softDelete without leaking raw unique conflicts', async () => {
        const repo = injectRepo(SystemModerationPluginRepoToken);

        const upsertResults = await Promise.all(
          Array.from({ length: 6 }, (_, index) =>
            repo.upsertConfig({
              data: {
                pluginId: 'concurrent-first-create-upsert',
                source: 'system',
                version: `1.0.${index}`,
                enabled: false,
                secretsVal: { token: `upsert-${index}` }
              }
            })
          )
        );
        expect(new Set(upsertResults.map((item) => item._id)).size).toBe(1);
        expect(
          (await repo.listAll()).filter(
            (item) => item.pluginId === 'concurrent-first-create-upsert'
          )
        ).toHaveLength(1);

        const softDeleteResults = await Promise.all(
          Array.from({ length: 6 }, (_, index) =>
            repo.softDelete({
              data: {
                pluginId: 'concurrent-first-create-soft-delete',
                source: 'system',
                deletedByTmbId: `tmb-${index}`
              }
            })
          )
        );
        expect(new Set(softDeleteResults.map((item) => item._id)).size).toBe(1);
        expect(softDeleteResults.every((item) => item.deleted && !item.enabled)).toBe(true);
        expect(
          (await repo.listAll()).filter(
            (item) => item.pluginId === 'concurrent-first-create-soft-delete'
          )
        ).toHaveLength(1);
      });

      it('preserves NO-PAD trailing-space semantics for pluginId/source uniqueness, lookup, softDelete, and restoreDeleted', async () => {
        const repo = injectRepo(SystemModerationPluginRepoToken);
        const now = new Date('2026-12-01T00:00:00.000Z');
        const base = await repo.upsertConfig({
          data: {
            pluginId: 'mod-nopad',
            source: 'system',
            version: '1.0.0',
            enabled: false,
            secretsVal: { token: 'base' },
            now
          }
        });
        const spaced = await repo.upsertConfig({
          data: {
            pluginId: 'mod-nopad ',
            source: 'system',
            version: '1.0.0',
            enabled: false,
            secretsVal: { token: 'spaced' },
            now
          }
        });
        expect(spaced._id).not.toBe(base._id);

        expect(
          (await repo.findByPluginAndSource({ pluginId: 'mod-nopad', source: 'system' }))?._id
        ).toBe(base._id);
        expect(
          (await repo.findByPluginAndSource({ pluginId: 'mod-nopad ', source: 'system' }))?._id
        ).toBe(spaced._id);

        // source 写入契约 trim：'vendor ' 归一为 'vendor' 并命中同一行（与 Mongo 一致）
        const vendor = await repo.upsertConfig({
          data: {
            pluginId: 'mod-nopad',
            source: 'vendor',
            version: '1.0.0',
            secretsVal: { token: 'v1' },
            now
          }
        });
        const vendorTrimmed = await repo.upsertConfig({
          data: {
            pluginId: 'mod-nopad',
            source: 'vendor ',
            version: '2.0.0',
            secretsVal: { token: 'v2' },
            now
          }
        });
        expect(vendorTrimmed._id).toBe(vendor._id);
        expect(vendorTrimmed.source).toBe('vendor');

        const deleted = await repo.softDelete({
          data: { pluginId: 'mod-nopad ', source: 'system', deletedByTmbId: 'tmb-1', now }
        });
        expect(deleted).toMatchObject({ _id: spaced._id, deleted: true });
        expect(
          (await repo.findByPluginAndSource({ pluginId: 'mod-nopad', source: 'system' }))?.deleted
        ).toBe(false);

        expect(
          await repo.restoreDeleted({
            data: { pluginIds: ['mod-nopad '], source: 'system', now }
          })
        ).toBe(1);
        expect(
          (await repo.findByPluginAndSource({ pluginId: 'mod-nopad ', source: 'system' }))?.deleted
        ).toBe(false);
        expect(
          (await repo.findByPluginAndSource({ pluginId: 'mod-nopad', source: 'system' }))?.deleted
        ).toBe(false);
      });

      if (backend.dialect === 'oceanbase') {
        it('uses fg_ and PRIMARY index plans without TABLE FULL SCAN on OceanBase core queries', async () => {
          const repo = injectRepo(SystemModerationPluginRepoToken);
          const baseTimeMs = Date.now() - 60_000;
          const explainModASystem = await repo.upsertConfig({
            data: {
              pluginId: 'explain-mod-a',
              version: '1.0.0',
              enabled: true,
              now: new Date(baseTimeMs + 500)
            }
          });
          await repo.upsertConfig({
            data: {
              pluginId: 'explain-mod-b',
              source: 'commercial',
              version: '1.0.0',
              enabled: false,
              now: new Date(baseTimeMs + 300)
            }
          });
          const obDb = getOceanBaseExecutor<SystemModerationPluginDatabase>({ datasource: 'main' });
          // 为同一审核插件预置同时启用的空串历史别名（update_time 略早于 system 行），
          // 确保 upsertConfig / softDelete 的别名停用 UPDATE 与 enableSingle 剩余批量停用均实际命中并停用另一行。
          const explainModAAliasId = createEntityId();
          await obDb
            .insertInto(SystemModerationPluginTableName)
            .values({
              _id: explainModAAliasId,
              plugin_id: Buffer.from('explain-mod-a', 'utf8'),
              source: Buffer.from('', 'utf8'),
              version: '1.0.0',
              enabled: 1,
              secrets_val: null,
              deleted: 0,
              deleted_at: null,
              deleted_by_tmb_id: null,
              create_time: new Date(baseTimeMs - 10_000),
              update_time: new Date(baseTimeMs + 400)
            })
            .execute();
          await obDb
            .insertInto(SystemModerationPluginTableName)
            .values(
              Array.from({ length: 205 }, (_, i) => ({
                _id: createEntityId(),
                plugin_id: Buffer.from(`explain-noise-mod-${i}`, 'utf8'),
                source: Buffer.from('system', 'utf8'),
                version: '1.0.0',
                enabled: 0,
                secrets_val: null,
                deleted: i === 0 ? 1 : 0,
                deleted_at: i === 0 ? new Date(baseTimeMs - i * 1_000) : null,
                deleted_by_tmb_id: null,
                create_time: new Date(baseTimeMs - (i + 1) * 60_000),
                update_time: new Date(baseTimeMs - i * 1_000)
              }))
            )
            .execute();
          await sql`ANALYZE TABLE system_moderation_plugins`.execute(obDb);

          const assertExplainModAAliasDisabledBeforeRollback = async (
            runMutation: (tx: DbSession) => Promise<unknown>,
            expectedSystem: { enabled: number; deleted: number }
          ) => {
            const rollbackSentinel = new Error('rollback alias disable assertion');
            try {
              await runInTransaction(
                async (tx) => {
                  await runMutation(tx);
                  const txDb = getOceanBaseExecutor<SystemModerationPluginDatabase>({
                    datasource: 'main',
                    tx
                  });
                  const rows = await txDb
                    .selectFrom(SystemModerationPluginTableName)
                    .select(['_id', 'source', 'enabled', 'deleted'])
                    .where('plugin_id', '=', Buffer.from('explain-mod-a', 'utf8'))
                    .execute();
                  const bySource = new Map(
                    rows.map((row) => [parseOceanBaseUtf8Binary(row.source), row])
                  );
                  expect(bySource.get('system')).toMatchObject({
                    _id: explainModASystem._id,
                    ...expectedSystem
                  });
                  expect(bySource.get('')).toMatchObject({
                    _id: explainModAAliasId,
                    enabled: 0,
                    deleted: 0
                  });
                  throw rollbackSentinel;
                },
                { repos: [SystemModerationPluginRepoToken], datasource: 'main' }
              );
            } catch (error) {
              if (error !== rollbackSentinel) {
                throw error;
              }
            }
          };
          const capture = createOceanBaseExplainCapture({
            executor: obDb,
            repoToken: SystemModerationPluginRepoToken
          });

          const findByDefaultSourceCaptured = await capture.captureNonTx(() =>
            repo.findByPluginAndSource({ pluginId: 'explain-mod-a' })
          );
          await assertOceanBaseExplainEntries({
            captured: findByDefaultSourceCaptured,
            explainQueries: capture.explainQueries,
            label: 'systemModerationPlugin.findByPluginAndSource(default)',
            rules: [
              {
                sqlPrefix: 'select',
                scans: [
                  { table: SystemModerationPluginTableName, index: 'fg_smp_plugin_source_uniq' }
                ],
                sqlIncludes: /where `plugin_id` = .* and .*`source`/,
                label: 'findByPluginAndSource(default)'
              }
            ]
          });

          const findByExplicitSourceCaptured = await capture.captureNonTx(() =>
            repo.findByPluginAndSource({ pluginId: 'explain-mod-b', source: 'commercial' })
          );
          await assertOceanBaseExplainEntries({
            captured: findByExplicitSourceCaptured,
            explainQueries: capture.explainQueries,
            label: 'systemModerationPlugin.findByPluginAndSource(explicit)',
            rules: [
              {
                sqlPrefix: 'select',
                scans: [
                  { table: SystemModerationPluginTableName, index: 'fg_smp_plugin_source_uniq' }
                ],
                sqlIncludes: /where `plugin_id` = .* and .*`source`/,
                label: 'findByPluginAndSource(explicit)'
              }
            ]
          });

          const listAllCaptured = await capture.captureNonTx(() => repo.listAll());
          await assertOceanBaseExplainEntries({
            captured: listAllCaptured,
            explainQueries: capture.explainQueries,
            label: 'systemModerationPlugin.listAll',
            rules: [
              {
                sqlPrefix: 'select',
                scans: [{ table: SystemModerationPluginTableName, index: 'PRIMARY' }],
                sqlIncludes: /where `_id` > \? order by `_id` asc limit \?/,
                label: 'listAll(page1)'
              },
              {
                sqlPrefix: 'select',
                scans: [{ table: SystemModerationPluginTableName, index: 'PRIMARY' }],
                sqlIncludes: /where `_id` > \? order by `_id` asc limit \?/,
                label: 'listAll(page2)'
              }
            ]
          });

          const findEnabledCaptured = await capture.captureNonTx(() => repo.findEnabled());
          await assertOceanBaseExplainEntries({
            captured: findEnabledCaptured,
            explainQueries: capture.explainQueries,
            label: 'systemModerationPlugin.findEnabled',
            rules: [
              {
                sqlPrefix: 'select',
                scans: [{ table: SystemModerationPluginTableName, index: 'fg_smp_enabled_update' }],
                sqlIncludes: /order by `update_time` desc, `_id` desc limit \?/,
                label: 'findEnabled'
              }
            ]
          });

          const upsertCaptured = await capture.captureRolledBackTx((tx) =>
            repo.upsertConfig({
              data: { pluginId: 'explain-mod-a', version: '2.0.0', enabled: true },
              tx
            })
          );
          await assertOceanBaseExplainEntries({
            captured: upsertCaptured,
            explainQueries: capture.explainQueries,
            label: 'systemModerationPlugin.upsertConfig',
            rules: [
              {
                sqlPrefix: 'select',
                scans: [
                  { table: SystemModerationPluginTableName, index: 'fg_smp_plugin_source_uniq' }
                ],
                sqlIncludes: /for update/,
                label: 'upsertConfig(lock candidates)'
              },
              {
                sqlPrefix: 'update',
                scans: [{ table: SystemModerationPluginTableName, index: 'PRIMARY' }],
                sqlIncludes: /where `_id` = \?/,
                label: 'upsertConfig(update target)'
              },
              {
                sqlPrefix: 'update',
                scans: [
                  { table: SystemModerationPluginTableName, index: 'fg_smp_plugin_source_uniq' }
                ],
                sqlIncludes: /`enabled` = \?/,
                label: 'upsertConfig(disable peers)'
              },
              {
                sqlPrefix: 'select',
                scans: [{ table: SystemModerationPluginTableName, index: 'PRIMARY' }],
                sqlIncludes: /where `_id` = \?/,
                label: 'upsertConfig(readback)'
              }
            ]
          });
          await assertExplainModAAliasDisabledBeforeRollback(
            (tx) =>
              repo.upsertConfig({
                data: { pluginId: 'explain-mod-a', version: '2.0.0', enabled: true },
                tx
              }),
            { enabled: 1, deleted: 0 }
          );

          const softDeleteCaptured = await capture.captureRolledBackTx((tx) =>
            repo.softDelete({ data: { pluginId: 'explain-mod-a' }, tx })
          );
          await assertOceanBaseExplainEntries({
            captured: softDeleteCaptured,
            explainQueries: capture.explainQueries,
            label: 'systemModerationPlugin.softDelete',
            rules: [
              {
                sqlPrefix: 'select',
                scans: [
                  { table: SystemModerationPluginTableName, index: 'fg_smp_plugin_source_uniq' }
                ],
                sqlIncludes: /for update/,
                label: 'softDelete(lock candidates)'
              },
              {
                sqlPrefix: 'update',
                scans: [{ table: SystemModerationPluginTableName, index: 'PRIMARY' }],
                sqlIncludes: /where `_id` = \?/,
                label: 'softDelete(update target)'
              },
              {
                sqlPrefix: 'update',
                scans: [
                  { table: SystemModerationPluginTableName, index: 'fg_smp_plugin_source_uniq' }
                ],
                sqlIncludes: /`enabled` = \?/,
                label: 'softDelete(disable peers)'
              },
              {
                sqlPrefix: 'select',
                scans: [{ table: SystemModerationPluginTableName, index: 'PRIMARY' }],
                sqlIncludes: /where `_id` = \?/,
                label: 'softDelete(readback)'
              }
            ]
          });
          await assertExplainModAAliasDisabledBeforeRollback(
            (tx) => repo.softDelete({ data: { pluginId: 'explain-mod-a' }, tx }),
            { enabled: 0, deleted: 1 }
          );

          const restoreCaptured = await capture.captureRolledBackTx((tx) =>
            repo.restoreDeleted({ data: { pluginIds: ['explain-noise-mod-0'] }, tx })
          );
          await assertOceanBaseExplainEntries({
            captured: restoreCaptured,
            explainQueries: capture.explainQueries,
            label: 'systemModerationPlugin.restoreDeleted',
            rules: [
              {
                sqlPrefix: 'update',
                scans: [
                  {
                    table: SystemModerationPluginTableName,
                    index: 'fg_smp_plugin_source_uniq'
                  }
                ],
                sqlIncludes: /`deleted` = \?/,
                label: 'restoreDeleted'
              }
            ]
          });

          const disableAllCaptured = await capture.captureRolledBackTx((tx) =>
            repo.disableAll({ tx })
          );
          await assertOceanBaseExplainEntries({
            captured: disableAllCaptured,
            explainQueries: capture.explainQueries,
            label: 'systemModerationPlugin.disableAll',
            rules: [
              {
                sqlPrefix: 'select',
                scans: [{ table: SystemModerationPluginTableName, index: 'fg_smp_enabled_update' }],
                sqlIncludes: /where `enabled` = \? for update/,
                label: 'disableAll(lock enabled)'
              },
              {
                sqlPrefix: 'select',
                scans: [
                  {
                    table: SystemModerationPluginTableName,
                    index: 'fg_smp_plugin_source_uniq'
                  }
                ],
                sqlIncludes: /`plugin_id` = /,
                label: 'disableAll(peer update times)'
              },
              {
                sqlPrefix: 'update',
                scans: [{ table: SystemModerationPluginTableName, index: 'PRIMARY' }],
                sqlIncludes: /where `_id` = \? and `enabled` = \?/,
                label: 'disableAll(update canonical row)'
              },
              {
                sqlPrefix: 'update',
                scans: [{ table: SystemModerationPluginTableName, index: 'PRIMARY' }],
                sqlIncludes: /where `_id` in \(\?\) and `enabled` = \?/,
                label: 'disableAll(disable remaining enabled rows batch)'
              }
            ]
          });

          // 同插件多来源已启用行：覆盖 enableSingle 无 source 的锁读与剩余行批量停用 UPDATE
          await obDb
            .insertInto(SystemModerationPluginTableName)
            .values([
              {
                _id: createEntityId(),
                plugin_id: Buffer.from('explain-mod-multi', 'utf8'),
                source: Buffer.from('system', 'utf8'),
                version: '1.0.0',
                enabled: 1,
                secrets_val: null,
                deleted: 0,
                deleted_at: null,
                deleted_by_tmb_id: null,
                create_time: new Date(),
                update_time: new Date(Date.now() + 10)
              },
              {
                _id: createEntityId(),
                plugin_id: Buffer.from('explain-mod-multi', 'utf8'),
                source: Buffer.from('vendor', 'utf8'),
                version: '1.0.0',
                enabled: 1,
                secrets_val: null,
                deleted: 0,
                deleted_at: null,
                deleted_by_tmb_id: null,
                create_time: new Date(),
                update_time: new Date(Date.now() + 20)
              }
            ])
            .execute();

          const enableSingleCaptured = await capture.captureRolledBackTx((tx) =>
            repo.enableSingle({ data: { pluginId: 'explain-mod-a' }, tx })
          );
          await assertOceanBaseExplainEntries({
            captured: enableSingleCaptured,
            explainQueries: capture.explainQueries,
            label: 'systemModerationPlugin.enableSingle',
            rules: [
              {
                sqlPrefix: 'select',
                scans: [
                  {
                    table: SystemModerationPluginTableName,
                    index: 'fg_smp_plugin_source_uniq'
                  }
                ],
                sqlIncludes:
                  /where `plugin_id` = .* order by `update_time` desc, `_id` desc for update/,
                label: 'enableSingle(lock candidates by plugin_id)'
              },
              {
                sqlPrefix: 'update',
                scans: [{ table: SystemModerationPluginTableName, index: 'PRIMARY' }],
                sqlIncludes: /where `_id` = \?/,
                label: 'enableSingle(update target)'
              },
              {
                sqlPrefix: 'select',
                scans: [{ table: SystemModerationPluginTableName, index: 'PRIMARY' }],
                sqlIncludes: /where `_id` = \?/,
                label: 'enableSingle(readback)'
              },
              {
                sqlPrefix: 'select',
                scans: [{ table: SystemModerationPluginTableName, index: 'fg_smp_enabled_update' }],
                sqlIncludes: /where `enabled` = \? for update/,
                label: 'enableSingle(lock enabled rows)'
              },
              {
                sqlPrefix: 'select',
                scans: [
                  {
                    table: SystemModerationPluginTableName,
                    index: 'fg_smp_plugin_source_uniq'
                  }
                ],
                sqlIncludes: /where `plugin_id` = \?/,
                label: 'enableSingle(peer update times)'
              },
              {
                sqlPrefix: 'update',
                scans: [{ table: SystemModerationPluginTableName, index: 'PRIMARY' }],
                sqlIncludes: /where `_id` = \? and `enabled` = \?/,
                label: 'enableSingle(disable canonical row)'
              },
              {
                sqlPrefix: 'update',
                scans: [{ table: SystemModerationPluginTableName, index: 'PRIMARY' }],
                sqlIncludes: /where `_id` in \(\?, \?\) and `enabled` = \?/,
                label: 'enableSingle(disable remaining enabled rows batch)'
              }
            ]
          });
        });

        it('round-trips backslash and JSON values under NO_BACKSLASH_ESCAPES', async () => {
          const repo = injectRepo(SystemModerationPluginRepoToken);
          const pluginId = 'plugin\\nbs_%!';
          const source = 'src\\nbs';
          const version = '1.0\\"x';
          const secretsVal = { token: 'a\\b"c' };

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
                const saved = await repo.upsertConfig({
                  data: { pluginId, source, version, enabled: true, secretsVal },
                  tx
                });
                expect(saved).toMatchObject({
                  pluginId,
                  source,
                  version,
                  secretsVal,
                  enabled: true
                });
                expect((await repo.findByPluginAndSource({ pluginId, source, tx }))?._id).toBe(
                  saved._id
                );
                const deleted = await repo.softDelete({
                  data: { pluginId, source, deletedByTmbId: 'tmb\\1', now: new Date() },
                  tx
                });
                expect(deleted).toMatchObject({
                  deleted: true,
                  deletedByTmbId: 'tmb\\1',
                  source
                });
                expect(
                  await repo.restoreDeleted({ data: { pluginIds: [pluginId], source }, tx })
                ).toBe(1);
                expect((await repo.findByPluginAndSource({ pluginId, source, tx }))?._id).toBe(
                  saved._id
                );
              } finally {
                await sql`SET SESSION sql_mode = ${originalMode}`.execute(db);
              }
            },
            { dialect: 'oceanbase' }
          );
        });
      }
    });
  }
});

describe('SystemModerationPluginRepository MongoDB legacy upgrade, explain plans & nativeTx', () => {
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
      expect(repo.findEnableTargetByPluginId).toBeTypeOf('function');
      expect(repo.enableSingleIfMatchTarget).toBeTypeOf('function');
      await expect(repo.findByPluginAndSource({ pluginId: '', tx: disposedTx })).rejects.toThrow(
        DbConfigurationError
      );
      await expect(
        repo.findEnableTargetByPluginId!({ pluginId: '', tx: disposedTx })
      ).rejects.toThrow(DbConfigurationError);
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
      await expect(
        repo.enableSingleIfMatchTarget!({
          data: { pluginId: '', expectedTarget: null },
          tx: disposedTx
        })
      ).rejects.toThrow(DbConfigurationError);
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

  it('locates enable target via narrow pluginId IXSCAN, rejects corrupted key fields, and enforces expectedTarget binding', async () => {
    const harness = await createMongoTestHarness({
      collections: [systemModerationPluginMongoCollection]
    });

    try {
      const db = harness.client.connection.db;
      expect(db).toBeDefined();
      if (!db) return;

      const repo = injectRepo(SystemModerationPluginRepoToken);
      const rawCollection = db.collection(SystemModerationPluginCollectionName);
      const model = harness.getModel(systemModerationPluginMongoCollection);

      // 1. 写入 501 条无关插件与 1 条目标插件，验证 findEnableTargetByPluginId 走 pluginId_1_source_1 索引且不扫描全表
      const now = new Date('2026-10-10T00:00:00.000Z');
      await rawCollection.insertMany([
        ...Array.from({ length: 501 }, (_, idx) => ({
          _id: new Types.ObjectId(),
          pluginId: `unrelated-mod-${idx}`,
          source: 'system',
          version: '1.0.0',
          enabled: false,
          deleted: false,
          secretsVal: { secret: `cipher-${idx}` },
          createTime: now,
          updateTime: now
        })),
        {
          _id: new Types.ObjectId(),
          pluginId: 'target-mod',
          source: 'team-custom',
          version: '2.0.0',
          enabled: false,
          deleted: false,
          deletedAt: '2026-10-09T00:00:00.000Z',
          secretsVal: { secret: 'cipher-target' },
          createTime: now,
          updateTime: now
        }
      ]);

      let narrowTarget: Awaited<ReturnType<NonNullable<typeof repo.findEnableTargetByPluginId>>> =
        null;
      const { explain: targetPlan } = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: async () => {
          narrowTarget = await repo.findEnableTargetByPluginId!({ pluginId: 'target-mod' });
        }
      });
      expect(targetPlan.hasCollscan).toBe(false);
      expect(targetPlan.hasSort).toBe(false);
      expect(targetPlan.usesIndex('pluginId_1_source_1')).toBe(true);
      expect(targetPlan.explain.executionStats.totalDocsExamined).toBe(1);
      expect(targetPlan.explain.executionStats.totalKeysExamined).toBe(1);
      expect(targetPlan.explain.executionStats.nReturned).toBe(1);
      expect(narrowTarget).toMatchObject({
        pluginId: 'target-mod',
        source: 'team-custom',
        version: '2.0.0',
        enabled: false,
        deleted: false
      });
      expect(narrowTarget).not.toHaveProperty('secretsVal');
      expect(narrowTarget).not.toHaveProperty('deletedAt');

      // 2. expectedTarget 绑定不匹配时拒绝写入且不改变库内状态
      await expect(
        repo.enableSingleIfMatchTarget!({
          data: {
            pluginId: 'target-mod',
            expectedTarget: {
              _id: narrowTarget!._id,
              source: 'team-custom',
              version: '1.0.0'
            }
          }
        })
      ).rejects.toThrow(ModerationEnableTargetChangedError);
      expect(await repo.findEnabled()).toBeNull();

      // 3. 关键选主字段损坏（数字 enabled: 0 或字符串 updateTime）时，预检与写入均 fail-fast 抛 DbRecordCorruptedError
      await rawCollection.insertMany([
        {
          _id: new Types.ObjectId(),
          pluginId: 'corrupted-enabled-mod',
          source: 'system',
          version: '1.0.0',
          enabled: false,
          deleted: false,
          updateTime: new Date('2026-10-01T00:00:00.000Z')
        },
        {
          _id: new Types.ObjectId(),
          pluginId: 'corrupted-enabled-mod',
          source: 'team-custom',
          version: '2.0.0',
          enabled: 0,
          deleted: false,
          updateTime: new Date('2026-10-02T00:00:00.000Z')
        },
        {
          _id: new Types.ObjectId(),
          pluginId: 'corrupted-time-mod',
          source: 'system',
          version: '1.0.0',
          enabled: false,
          deleted: false
        },
        {
          _id: new Types.ObjectId(),
          pluginId: 'corrupted-time-mod',
          source: 'team-custom',
          version: '2.0.0',
          enabled: false,
          deleted: false,
          updateTime: '2026-10-02T00:00:00.000Z'
        }
      ]);

      await expect(
        repo.findEnableTargetByPluginId!({ pluginId: 'corrupted-enabled-mod' })
      ).rejects.toThrow(DbRecordCorruptedError);
      await expect(
        repo.enableSingle({ data: { pluginId: 'corrupted-enabled-mod' } })
      ).rejects.toThrow(DbRecordCorruptedError);
      await expect(
        repo.findEnableTargetByPluginId!({ pluginId: 'corrupted-time-mod' })
      ).rejects.toThrow(DbRecordCorruptedError);
      await expect(repo.enableSingle({ data: { pluginId: 'corrupted-time-mod' } })).rejects.toThrow(
        DbRecordCorruptedError
      );
      expect(await repo.findEnabled()).toBeNull();
    } finally {
      await harness.close();
    }
  });

  it('validates the full updated row on enableSingle readback and rolls back corrupted non-selection fields', async () => {
    const harness = await createMongoTestHarness({
      collections: [systemModerationPluginMongoCollection]
    });

    try {
      const db = harness.client.connection.db;
      expect(db).toBeDefined();
      if (!db) return;

      const repo = injectRepo(SystemModerationPluginRepoToken);
      const rawCollection = db.collection(SystemModerationPluginCollectionName);
      const now = new Date('2026-10-10T00:00:00.000Z');

      await repo.upsertConfig({
        data: {
          pluginId: 'valid-active-mod',
          source: 'system',
          version: '1.0.0',
          enabled: true,
          secretsVal: { token: 'active-cipher' },
          now
        }
      });

      const corruptedCases = [
        {
          pluginId: 'corrupted-createtime-mod',
          extra: { createTime: '2026-10-01T00:00:00.000Z' }
        },
        {
          pluginId: 'corrupted-secrets-array-mod',
          extra: { secretsVal: ['bad'] }
        },
        {
          pluginId: 'corrupted-secrets-string-mod',
          extra: { secretsVal: 'bad' }
        }
      ];

      await rawCollection.insertMany(
        corruptedCases.map(({ pluginId, extra }) => ({
          _id: new Types.ObjectId(),
          pluginId,
          source: 'system',
          version: '1.0.0',
          enabled: false,
          deleted: false,
          createTime: now,
          updateTime: now,
          ...extra
        }))
      );

      for (const { pluginId } of corruptedCases) {
        const expectedTarget = await repo.findEnableTargetByPluginId!({ pluginId });
        expect(expectedTarget).not.toBeNull();

        await expect(
          runInTransaction(
            (tx) =>
              repo.enableSingleIfMatchTarget!({
                data: {
                  pluginId,
                  expectedTarget: {
                    _id: expectedTarget!._id,
                    source: expectedTarget!.source,
                    ...(expectedTarget!.version !== undefined
                      ? { version: expectedTarget!.version }
                      : {})
                  }
                },
                tx
              }),
            { dialect: 'mongo' }
          )
        ).rejects.toThrow(DbRecordCorruptedError);

        expect(await repo.findEnabled()).toMatchObject({
          pluginId: 'valid-active-mod',
          enabled: true
        });
        const targetDoc = await rawCollection.findOne({ pluginId });
        expect(targetDoc?.enabled).toBe(false);
      }
    } finally {
      await harness.close();
    }
  });
});
