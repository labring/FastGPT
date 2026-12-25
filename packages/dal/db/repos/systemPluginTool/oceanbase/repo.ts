import { sql, type Selectable } from 'kysely';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { PluginStatusEnum } from '@fastgpt/global/core/plugin/type';
import {
  OceanBaseRepositoryBase,
  escapeOceanBaseLikePattern,
  parseOceanBaseUtf8Binary,
  sqlBinaryLikeWithEscape,
  sqlOceanBaseJson,
  sqlOceanBaseJsonLiteral,
  sqlOceanBaseVarbinaryEq,
  sqlOceanBaseVarbinaryIn
} from '../../../oceanbase/base';
import { dedupeNonEmptyStrings } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  CreateSystemPluginToolWriteSchema,
  SystemPluginToolReadSchema,
  UpdateSystemPluginToolChildrenWriteSchema,
  UpsertSystemPluginToolOrdersWriteSchema,
  UpsertSystemPluginToolWriteSchema,
  encodeSystemPluginToolStatus,
  type CreateSystemPluginToolWriteInput,
  type SystemPluginToolCustomConfigDTO,
  type SystemPluginToolDTO,
  type SystemPluginToolRepository,
  type UpdateSystemPluginToolChildrenWriteInput,
  type UpsertSystemPluginToolOrdersWriteInput,
  type UpsertSystemPluginToolWriteInput
} from '../repo.type';
import {
  SystemPluginToolTableName,
  type SystemPluginToolDatabase,
  type SystemPluginToolTable
} from './table';

type SystemPluginToolRow = Selectable<SystemPluginToolTable>;

/** 裁剪未显式提交的 `customConfig` 字段，仅保留已提交且非 `undefined` 的字段。 */
const stripUndefinedCustomConfig = (
  customConfig: SystemPluginToolCustomConfigDTO
): Record<string, unknown> => {
  const result: Record<string, unknown> = {};
  if (customConfig.name !== undefined) result.name = customConfig.name;
  if (customConfig.avatar !== undefined) result.avatar = customConfig.avatar;
  if (customConfig.intro !== undefined) result.intro = customConfig.intro;
  if (customConfig.version !== undefined) result.version = customConfig.version;
  if (customConfig.tags !== undefined) result.tags = customConfig.tags;
  if (customConfig.associatedPluginId !== undefined) {
    result.associatedPluginId = customConfig.associatedPluginId;
  }
  if (customConfig.userGuide !== undefined) result.userGuide = customConfig.userGuide;
  if (customConfig.author !== undefined) result.author = customConfig.author;
  return result;
};

const SYSTEM_PLUGIN_TOOL_COLUMNS = [
  '_id',
  'plugin_id',
  'status',
  'origin_cost',
  'current_cost',
  'has_token_fee',
  'system_key_cost',
  'plugin_order',
  'promote_tags',
  'hide_tags',
  'secrets_val',
  'secrets_disabled',
  'input_list_val',
  'associated_plugin_id',
  'custom_config'
] as const;

const SYSTEM_PLUGIN_TOOL_LIST_BATCH_SIZE = 500;
const TAG_REMOVE_SCAN_BATCH_SIZE = 500;
const TAG_REMOVE_UPDATE_CHUNK_SIZE = 200;
const CLEAR_ASSOCIATION_CHUNK_SIZE = 200;
const PLUGIN_ORDER_UPSERT_CHUNK_SIZE = 200;
const RESTORE_OFFLINE_PREFIX_CHUNK_SIZE = 100;

const mergeCustomConfigObject = ({
  existingRaw,
  patch
}: {
  existingRaw: unknown;
  patch: Record<string, unknown>;
}): Record<string, unknown> => {
  const base: Record<string, unknown> = isPlainRecord(existingRaw) ? { ...existingRaw } : {};
  return { ...base, ...patch };
};

const resolveEffectiveExistingCustomConfig = (row: {
  associated_plugin_id: Buffer | string | null;
  custom_config: unknown;
}): unknown => {
  const associatedPluginId = parseOceanBaseUtf8Binary(row.associated_plugin_id);
  if (isPlainRecord(row.custom_config) && associatedPluginId !== null) {
    return { ...row.custom_config, associatedPluginId };
  }
  return row.custom_config;
};

const mapSystemPluginToolRow = (row: SystemPluginToolRow) => {
  const decodedSecretsVal =
    row.secrets_disabled === 1 ? null : row.secrets_val === null ? undefined : row.secrets_val;

  const rawCustomConfig = row.custom_config;
  const associatedPluginId = parseOceanBaseUtf8Binary(row.associated_plugin_id);
  const customConfig =
    isPlainRecord(rawCustomConfig) && associatedPluginId !== null
      ? { ...rawCustomConfig, associatedPluginId }
      : rawCustomConfig;

  return {
    _id: row._id,
    pluginId: parseOceanBaseUtf8Binary(row.plugin_id),
    status: row.status,
    originCost: row.origin_cost,
    currentCost: row.current_cost,
    hasTokenFee: row.has_token_fee === null ? null : Boolean(row.has_token_fee),
    systemKeyCost: row.system_key_cost,
    pluginOrder: row.plugin_order,
    promoteTags: row.promote_tags,
    hideTags: row.hide_tags,
    secretsVal: decodedSecretsVal,
    inputListVal: row.input_list_val === null ? undefined : row.input_list_val,
    customConfig: row.custom_config === null ? undefined : customConfig
  };
};

type ScalarUpdateFields = {
  status?: number;
  origin_cost?: number;
  current_cost?: number;
  has_token_fee?: number;
  system_key_cost?: number;
  plugin_order?: number;
  promote_tags?: ReturnType<typeof sqlOceanBaseJson> | null;
  hide_tags?: ReturnType<typeof sqlOceanBaseJson> | null;
  secrets_val?: ReturnType<typeof sqlOceanBaseJson> | null;
  secrets_disabled?: number;
};

const buildScalarUpdateFields = (
  parsed: ReturnType<typeof UpsertSystemPluginToolWriteSchema.parse>
): {
  scalarUpdate: ScalarUpdateFields;
  customConfigPatch?: Record<string, unknown>;
} => {
  const scalarUpdate: ScalarUpdateFields = {};
  if (parsed.status !== undefined) {
    scalarUpdate.status = encodeSystemPluginToolStatus(parsed.status);
  }
  if (parsed.originCost !== undefined) {
    scalarUpdate.origin_cost = parsed.originCost;
  }
  if (parsed.currentCost !== undefined) {
    scalarUpdate.current_cost = parsed.currentCost;
  }
  if (parsed.hasTokenFee !== undefined) {
    scalarUpdate.has_token_fee = parsed.hasTokenFee ? 1 : 0;
  }
  if (parsed.systemKeyCost !== undefined) {
    scalarUpdate.system_key_cost = parsed.systemKeyCost;
  }
  if (parsed.pluginOrder !== undefined) {
    scalarUpdate.plugin_order = parsed.pluginOrder;
  }
  if (parsed.promoteTags !== undefined) {
    scalarUpdate.promote_tags =
      parsed.promoteTags === null ? null : sqlOceanBaseJson(parsed.promoteTags);
  }
  if (parsed.hideTags !== undefined) {
    scalarUpdate.hide_tags = parsed.hideTags === null ? null : sqlOceanBaseJson(parsed.hideTags);
  }
  if (parsed.secretsVal !== undefined) {
    if (parsed.secretsVal === null) {
      scalarUpdate.secrets_disabled = 1;
      scalarUpdate.secrets_val = null;
    } else {
      scalarUpdate.secrets_disabled = 0;
      scalarUpdate.secrets_val = sqlOceanBaseJson(parsed.secretsVal);
    }
  }

  const strippedCustomConfig =
    parsed.customConfig !== undefined ? stripUndefinedCustomConfig(parsed.customConfig) : undefined;
  return {
    scalarUpdate,
    ...(strippedCustomConfig && Object.keys(strippedCustomConfig).length > 0
      ? { customConfigPatch: strippedCustomConfig }
      : {})
  };
};

/** SystemPluginTool 仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseSystemPluginToolRepository
  extends OceanBaseRepositoryBase<
    SystemPluginToolDatabase,
    typeof SystemPluginToolTableName,
    typeof SystemPluginToolReadSchema
  >
  implements SystemPluginToolRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: SystemPluginToolTableName,
      readSchema: SystemPluginToolReadSchema,
      runtime
    });
  }

  async findByPluginId({
    pluginId,
    tx,
    useReadReplica
  }: { pluginId: string } & DbReadOptions): Promise<SystemPluginToolDTO | null> {
    const db = this.readDb({ tx, useReadReplica });
    if (pluginId.length === 0) {
      return null;
    }

    const row = await db
      .selectFrom(SystemPluginToolTableName)
      .select(SYSTEM_PLUGIN_TOOL_COLUMNS)
      .where(sqlOceanBaseVarbinaryEq('plugin_id', pluginId))
      .executeTakeFirst();

    return this.parseNullable(row ? mapSystemPluginToolRow(row) : null);
  }

  async findByPluginIds({
    pluginIds,
    tx,
    useReadReplica
  }: { pluginIds: readonly string[] } & DbReadOptions): Promise<SystemPluginToolDTO[]> {
    const db = this.readDb({ tx, useReadReplica });
    const uniqueIds = dedupeNonEmptyStrings(pluginIds);
    if (uniqueIds.length === 0) {
      return [];
    }

    const collected: SystemPluginToolRow[] = [];
    for (const chunk of this.chunkBatch(uniqueIds, PLUGIN_ORDER_UPSERT_CHUNK_SIZE)) {
      const rows = await db
        .selectFrom(SystemPluginToolTableName)
        .select(SYSTEM_PLUGIN_TOOL_COLUMNS)
        .where(sqlOceanBaseVarbinaryIn('plugin_id', chunk))
        .execute();
      collected.push(...rows);
    }

    return this.parseList(collected.map(mapSystemPluginToolRow));
  }

  async listAll({ tx, useReadReplica }: DbReadOptions = {}): Promise<SystemPluginToolDTO[]> {
    const db = this.readDb({ tx, useReadReplica });
    // 沿原始物理行主键 `_id` 游标全量读取，避免单条 SQL 无界拉取。
    const rows: SystemPluginToolRow[] = [];
    let cursor: string | undefined;
    for (;;) {
      const query = db
        .selectFrom(SystemPluginToolTableName)
        .select(SYSTEM_PLUGIN_TOOL_COLUMNS)
        .where('_id', '>', cursor ?? '')
        .orderBy('_id', 'asc')
        .limit(SYSTEM_PLUGIN_TOOL_LIST_BATCH_SIZE);
      const batch = await query.execute();
      if (batch.length === 0) {
        break;
      }
      rows.push(...batch);
      if (batch.length < SYSTEM_PLUGIN_TOOL_LIST_BATCH_SIZE) {
        break;
      }
      const lastId = batch[batch.length - 1]!._id;
      if (lastId === cursor) {
        break;
      }
      cursor = lastId;
    }

    return this.parseList(rows.map(mapSystemPluginToolRow));
  }

  async findMinPluginOrder({ tx, useReadReplica }: DbReadOptions = {}): Promise<number | null> {
    const db = this.readDb({ tx, useReadReplica });
    // 拆为“有限最小排序值”与“是否存在缺省排序”两条索引范围查询，非空排序用 `>= -Number.MAX_VALUE`
    // 与 Mongo 边界对齐并命中 `fg_sys_tool_plugin_order` 范围扫描，避免 `IS NOT NULL` 或 MIN(COALESCE(...))
    // 在 SeekDB 触发无筛选 TABLE FULL SCAN；两条查询顺序执行，保证事务内单连接协议不并发。
    const minRow = await db
      .selectFrom(SystemPluginToolTableName)
      .select('plugin_order')
      .where('plugin_order', '>=', -Number.MAX_VALUE)
      .orderBy('plugin_order', 'asc')
      .limit(1)
      .executeTakeFirst();
    const nullRow = await db
      .selectFrom(SystemPluginToolTableName)
      .select('_id')
      .where('plugin_order', 'is', null)
      .limit(1)
      .executeTakeFirst();

    const minValue = minRow?.plugin_order;
    const minNumeric =
      typeof minValue === 'number' && Number.isFinite(minValue)
        ? minValue === 0
          ? 0
          : minValue
        : null;
    const hasDefaultZero = nullRow !== undefined;

    if (minNumeric === null && !hasDefaultZero) {
      return null;
    }
    if (minNumeric === null) {
      return 0;
    }
    return hasDefaultZero ? Math.min(minNumeric, 0) : minNumeric;
  }

  async create({
    data,
    tx
  }: { data: CreateSystemPluginToolWriteInput } & DbWriteOptions): Promise<SystemPluginToolDTO> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = CreateSystemPluginToolWriteSchema.parse(data);
    const id = createEntityId();

    const cleanedCustomConfig =
      parsed.customConfig !== undefined
        ? stripUndefinedCustomConfig(parsed.customConfig)
        : undefined;
    const associatedPluginId =
      typeof cleanedCustomConfig?.associatedPluginId === 'string'
        ? cleanedCustomConfig.associatedPluginId
        : null;

    const statusCode = encodeSystemPluginToolStatus(parsed.status);
    const secretsDisabled = parsed.secretsVal === null ? 1 : 0;
    const secretsValJson =
      parsed.secretsVal !== undefined && parsed.secretsVal !== null
        ? sqlOceanBaseJson(parsed.secretsVal)
        : null;
    // Mongoose 数组字段隐式默认 `[]`：省略标签时落库 `[]`，显式 `null` 落库 SQL NULL（读回归一为 undefined）。
    const promoteTagsValue =
      parsed.promoteTags === undefined
        ? sqlOceanBaseJson([])
        : parsed.promoteTags === null
          ? null
          : sqlOceanBaseJson(parsed.promoteTags);
    const hideTagsValue =
      parsed.hideTags === undefined
        ? sqlOceanBaseJson([])
        : parsed.hideTags === null
          ? null
          : sqlOceanBaseJson(parsed.hideTags);

    await this.withUniqueConflict(
      () =>
        writeTx.executor
          .insertInto(SystemPluginToolTableName)
          .values({
            _id: id,
            plugin_id: Buffer.from(parsed.pluginId, 'utf8'),
            status: statusCode,
            origin_cost: parsed.originCost,
            current_cost: parsed.currentCost,
            has_token_fee: parsed.hasTokenFee ? 1 : 0,
            system_key_cost: parsed.systemKeyCost,
            plugin_order: parsed.pluginOrder ?? null,
            promote_tags: promoteTagsValue,
            hide_tags: hideTagsValue,
            secrets_val: secretsValJson,
            secrets_disabled: secretsDisabled,
            input_list_val: null,
            associated_plugin_id:
              associatedPluginId !== null ? Buffer.from(associatedPluginId, 'utf8') : null,
            custom_config:
              cleanedCustomConfig !== undefined ? sqlOceanBaseJson(cleanedCustomConfig) : null
          })
          .executeTakeFirst(),
      {
        table: SystemPluginToolTableName
      }
    );

    return this.parseRow({
      _id: id,
      pluginId: parsed.pluginId,
      status: statusCode,
      originCost: parsed.originCost,
      currentCost: parsed.currentCost,
      hasTokenFee: parsed.hasTokenFee,
      systemKeyCost: parsed.systemKeyCost,
      pluginOrder: parsed.pluginOrder,
      promoteTags: parsed.promoteTags === undefined ? [] : parsed.promoteTags,
      hideTags: parsed.hideTags === undefined ? [] : parsed.hideTags,
      secretsVal: parsed.secretsVal,
      customConfig: cleanedCustomConfig
    });
  }

  async updateByPluginId({
    pluginId,
    data,
    tx
  }: {
    pluginId: string;
    data: UpsertSystemPluginToolWriteInput;
  } & DbWriteOptions): Promise<{ matchedCount: number; modifiedCount: number }> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = UpsertSystemPluginToolWriteSchema.parse(data);
    if (pluginId.length === 0) {
      return { matchedCount: 0, modifiedCount: 0 };
    }

    const { scalarUpdate, customConfigPatch } = buildScalarUpdateFields(parsed);
    if (Object.keys(scalarUpdate).length === 0 && customConfigPatch === undefined) {
      const existing = await writeTx.executor
        .selectFrom(SystemPluginToolTableName)
        .select(['_id'])
        .where(sqlOceanBaseVarbinaryEq('plugin_id', pluginId))
        .executeTakeFirst();
      return { matchedCount: existing !== undefined ? 1 : 0, modifiedCount: 0 };
    }

    return writeTx.run(async (activeDb, activeTx) => {
      // 与 Mongo updateOne 对齐：重复 pluginId 仅更新按主键排序的首条匹配行。
      const lockedRows = await this.selectForUpdate({
        tx: activeTx,
        skipLocked: false,
        buildQuery: (txDb) =>
          txDb
            .selectFrom(SystemPluginToolTableName)
            .select(['_id'])
            .where(sqlOceanBaseVarbinaryEq('plugin_id', pluginId))
            .orderBy('_id', 'asc')
      });

      const existing = lockedRows[0];
      if (existing === undefined) {
        return { matchedCount: 0, modifiedCount: 0 };
      }

      if (customConfigPatch !== undefined) {
        const fullRow = await activeDb
          .selectFrom(SystemPluginToolTableName)
          .select(['_id', 'associated_plugin_id', 'custom_config'])
          .where('_id', '=', existing._id)
          .executeTakeFirst();
        if (fullRow === undefined) {
          return { matchedCount: 0, modifiedCount: 0 };
        }
        const mergedCustomConfig = mergeCustomConfigObject({
          existingRaw: resolveEffectiveExistingCustomConfig(fullRow),
          patch: customConfigPatch
        });
        const associatedPluginId =
          typeof mergedCustomConfig.associatedPluginId === 'string'
            ? mergedCustomConfig.associatedPluginId
            : null;

        const result = await activeDb
          .updateTable(SystemPluginToolTableName)
          .set({
            ...scalarUpdate,
            associated_plugin_id:
              associatedPluginId !== null ? Buffer.from(associatedPluginId, 'utf8') : null,
            custom_config: sqlOceanBaseJson(mergedCustomConfig)
          })
          .where('_id', '=', existing._id)
          .executeTakeFirst();

        return {
          matchedCount: Number(result?.numUpdatedRows ?? 0n),
          modifiedCount: Number(result?.numChangedRows ?? 0n)
        };
      }

      const result = await activeDb
        .updateTable(SystemPluginToolTableName)
        .set(scalarUpdate)
        .where('_id', '=', existing._id)
        .executeTakeFirst();

      return {
        matchedCount: Number(result?.numUpdatedRows ?? 0n),
        modifiedCount: Number(result?.numChangedRows ?? 0n)
      };
    });
  }

  async upsertByPluginId({
    pluginId,
    data,
    tx
  }: {
    pluginId: string;
    data: UpsertSystemPluginToolWriteInput;
  } & DbWriteOptions): Promise<void> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = UpsertSystemPluginToolWriteSchema.parse(data);
    if (pluginId.length === 0) {
      return;
    }

    const { scalarUpdate, customConfigPatch } = buildScalarUpdateFields(parsed);

    await writeTx.run(async (activeDb, activeTx) => {
      const lockedRows = await this.selectForUpdate({
        tx: activeTx,
        skipLocked: false,
        buildQuery: (txDb) =>
          txDb
            .selectFrom(SystemPluginToolTableName)
            .select(['_id', 'associated_plugin_id', 'custom_config'])
            .where(sqlOceanBaseVarbinaryEq('plugin_id', pluginId))
            .orderBy('_id', 'asc')
      });

      const existing = lockedRows[0];
      if (existing !== undefined) {
        if (customConfigPatch !== undefined) {
          const mergedCustomConfig = mergeCustomConfigObject({
            existingRaw: resolveEffectiveExistingCustomConfig(existing),
            patch: customConfigPatch
          });
          const associatedPluginId =
            typeof mergedCustomConfig.associatedPluginId === 'string'
              ? mergedCustomConfig.associatedPluginId
              : null;

          await activeDb
            .updateTable(SystemPluginToolTableName)
            .set({
              ...scalarUpdate,
              associated_plugin_id:
                associatedPluginId !== null ? Buffer.from(associatedPluginId, 'utf8') : null,
              custom_config: sqlOceanBaseJson(mergedCustomConfig)
            })
            .where('_id', '=', existing._id)
            .executeTakeFirst();
          return;
        }

        if (Object.keys(scalarUpdate).length > 0) {
          await activeDb
            .updateTable(SystemPluginToolTableName)
            .set(scalarUpdate)
            .where('_id', '=', existing._id)
            .executeTakeFirst();
        }
        return;
      }

      const id = createEntityId();
      try {
        if (customConfigPatch !== undefined) {
          // Mongo 聚合管道 upsert 不应用 Mongoose 数组默认值：未显式提交标签时保持缺失/null。
          const associatedPluginId =
            typeof customConfigPatch.associatedPluginId === 'string'
              ? customConfigPatch.associatedPluginId
              : null;
          await activeDb
            .insertInto(SystemPluginToolTableName)
            .values({
              _id: id,
              plugin_id: Buffer.from(pluginId, 'utf8'),
              status: scalarUpdate.status ?? encodeSystemPluginToolStatus(PluginStatusEnum.Normal),
              origin_cost: scalarUpdate.origin_cost ?? 0,
              current_cost: scalarUpdate.current_cost ?? 0,
              has_token_fee: scalarUpdate.has_token_fee ?? 0,
              system_key_cost: scalarUpdate.system_key_cost ?? 0,
              plugin_order: scalarUpdate.plugin_order ?? null,
              promote_tags: scalarUpdate.promote_tags ?? null,
              hide_tags: scalarUpdate.hide_tags ?? null,
              secrets_val: scalarUpdate.secrets_val ?? null,
              secrets_disabled: scalarUpdate.secrets_disabled ?? 0,
              input_list_val: null,
              associated_plugin_id:
                associatedPluginId !== null ? Buffer.from(associatedPluginId, 'utf8') : null,
              custom_config: sqlOceanBaseJson(customConfigPatch)
            })
            .executeTakeFirst();
        } else {
          // 标量 upsert 路径与 Mongoose updateOne(upsert) 默认值一致：省略标签默认 `[]`，显式 null 保持 null。
          await activeDb
            .insertInto(SystemPluginToolTableName)
            .values({
              _id: id,
              plugin_id: Buffer.from(pluginId, 'utf8'),
              status: scalarUpdate.status ?? encodeSystemPluginToolStatus(PluginStatusEnum.Normal),
              origin_cost: scalarUpdate.origin_cost ?? 0,
              current_cost: scalarUpdate.current_cost ?? 0,
              has_token_fee: scalarUpdate.has_token_fee ?? 0,
              system_key_cost: scalarUpdate.system_key_cost ?? 0,
              plugin_order: scalarUpdate.plugin_order ?? null,
              promote_tags:
                scalarUpdate.promote_tags !== undefined
                  ? scalarUpdate.promote_tags
                  : sqlOceanBaseJson([]),
              hide_tags:
                scalarUpdate.hide_tags !== undefined
                  ? scalarUpdate.hide_tags
                  : sqlOceanBaseJson([]),
              secrets_val: scalarUpdate.secrets_val ?? null,
              secrets_disabled: scalarUpdate.secrets_disabled ?? 0,
              input_list_val: null,
              associated_plugin_id: null,
              custom_config: null
            })
            .executeTakeFirst();
        }
      } catch (error) {
        return this.withUniqueConflict(() => Promise.reject(error), {
          table: SystemPluginToolTableName
        });
      }
    });
  }

  async updateChildrenByParentPrefix({
    parentPluginId,
    data,
    tx
  }: {
    parentPluginId: string;
    data: UpdateSystemPluginToolChildrenWriteInput;
  } & DbWriteOptions): Promise<number> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = UpdateSystemPluginToolChildrenWriteSchema.parse(data);
    if (parentPluginId.length === 0) {
      return 0;
    }

    const updateFields: {
      status?: number;
      secrets_val?: ReturnType<typeof sqlOceanBaseJson> | null;
      secrets_disabled?: number;
    } = {};
    if (parsed.status !== undefined) {
      updateFields.status = encodeSystemPluginToolStatus(parsed.status);
    }
    if (parsed.secretsVal !== undefined) {
      if (parsed.secretsVal === null) {
        updateFields.secrets_disabled = 1;
        updateFields.secrets_val = null;
      } else {
        updateFields.secrets_disabled = 0;
        updateFields.secrets_val = sqlOceanBaseJson(parsed.secretsVal);
      }
    }
    if (Object.keys(updateFields).length === 0) {
      return 0;
    }

    const prefixPattern = `${escapeOceanBaseLikePattern(parentPluginId)}/%`;
    const result = await writeTx.executor
      .updateTable(SystemPluginToolTableName)
      .set(updateFields)
      .where(sqlBinaryLikeWithEscape('plugin_id', prefixPattern))
      .executeTakeFirst();

    return Number(result?.numChangedRows ?? 0n);
  }

  async upsertPluginOrders({
    data,
    tx
  }: { data: UpsertSystemPluginToolOrdersWriteInput } & DbWriteOptions): Promise<void> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = UpsertSystemPluginToolOrdersWriteSchema.parse(data);
    if (parsed.plugins.length === 0) {
      return;
    }

    const dedupedByPluginId = new Map<string, number>();
    for (const plugin of parsed.plugins) {
      dedupedByPluginId.set(plugin.pluginId, plugin.pluginOrder);
    }

    const entries = Array.from(dedupedByPluginId.entries());
    const normalCode = encodeSystemPluginToolStatus(PluginStatusEnum.Normal);
    await writeTx.run(async (activeDb) => {
      for (const chunk of this.chunkBatch(entries, PLUGIN_ORDER_UPSERT_CHUNK_SIZE)) {
        const existingRows = await activeDb
          .selectFrom(SystemPluginToolTableName)
          .select(['_id', 'plugin_id'])
          .where(
            sqlOceanBaseVarbinaryIn(
              'plugin_id',
              chunk.map(([pluginId]) => pluginId)
            )
          )
          .orderBy('_id', 'asc')
          .execute();

        const existingIdByPluginId = new Map<string, string>();
        for (const row of existingRows) {
          const rowPluginId = parseOceanBaseUtf8Binary(row.plugin_id);
          if (!existingIdByPluginId.has(rowPluginId)) {
            existingIdByPluginId.set(rowPluginId, row._id);
          }
        }

        for (const [pluginId, pluginOrder] of chunk) {
          const existingId = existingIdByPluginId.get(pluginId);
          if (existingId !== undefined) {
            await activeDb
              .updateTable(SystemPluginToolTableName)
              .set({ plugin_order: pluginOrder })
              .where('_id', '=', existingId)
              .executeTakeFirst();
            continue;
          }

          try {
            await activeDb
              .insertInto(SystemPluginToolTableName)
              .values({
                _id: createEntityId(),
                plugin_id: Buffer.from(pluginId, 'utf8'),
                status: normalCode,
                origin_cost: 0,
                current_cost: 0,
                has_token_fee: 0,
                system_key_cost: 0,
                plugin_order: pluginOrder,
                promote_tags: sqlOceanBaseJson([]),
                hide_tags: sqlOceanBaseJson([]),
                secrets_val: null,
                secrets_disabled: 0,
                input_list_val: null,
                associated_plugin_id: null,
                custom_config: null
              })
              .executeTakeFirst();
          } catch (error) {
            return this.withUniqueConflict(() => Promise.reject(error), {
              table: SystemPluginToolTableName
            });
          }
        }
      }
    });
  }

  async removeTagFromAll({ tagId, tx }: { tagId: string } & DbWriteOptions): Promise<number> {
    const writeTx = this.prepareWriteTx(tx);
    if (tagId.length === 0) {
      return 0;
    }

    return writeTx.run(async (activeDb, activeTx) => {
      let modified = 0;
      let cursor: string | undefined;
      for (;;) {
        const scanQuery = activeDb
          .selectFrom(SystemPluginToolTableName)
          .select(['_id', 'custom_config'])
          .where('_id', '>', cursor ?? '')
          .orderBy('_id', 'asc')
          .limit(TAG_REMOVE_SCAN_BATCH_SIZE);
        const scannedRows = await scanQuery.execute();
        if (scannedRows.length === 0) {
          break;
        }

        const matchedIds: string[] = [];
        for (const row of scannedRows) {
          const parsedConfig = row.custom_config;
          if (!isPlainRecord(parsedConfig) || !Array.isArray(parsedConfig.tags)) {
            continue;
          }
          if (parsedConfig.tags.includes(tagId)) {
            matchedIds.push(row._id);
          }
        }

        if (matchedIds.length > 0) {
          const lockedRows = await this.selectForUpdate({
            tx: activeTx,
            skipLocked: false,
            buildQuery: (txDb) =>
              txDb
                .selectFrom(SystemPluginToolTableName)
                .select(['_id', 'custom_config'])
                .where('_id', 'in', matchedIds)
                .orderBy('_id', 'asc')
          });

          const updates: Array<[string, string]> = [];
          for (const row of lockedRows) {
            const parsedConfig = row.custom_config;
            if (!isPlainRecord(parsedConfig) || !Array.isArray(parsedConfig.tags)) {
              continue;
            }
            if (!parsedConfig.tags.includes(tagId)) {
              continue;
            }
            const nextTags = parsedConfig.tags.filter((item) => item !== tagId);
            updates.push([row._id, JSON.stringify({ ...parsedConfig, tags: nextTags })]);
          }

          for (const chunk of this.chunkBatch(updates, TAG_REMOVE_UPDATE_CHUNK_SIZE)) {
            const whenClauses = chunk.map(
              ([rowId, configJson]) =>
                sql`WHEN ${rowId} THEN ${sqlOceanBaseJsonLiteral(configJson)}`
            );
            const rowIds = chunk.map(([rowId]) => rowId);
            const res = await activeDb
              .updateTable(SystemPluginToolTableName)
              .set({
                custom_config: sql<string>`CASE \`_id\` ${sql.join(whenClauses, sql` `)} END`
              })
              .where('_id', 'in', rowIds)
              .executeTakeFirst();
            modified += Number(res?.numChangedRows ?? 0n);
          }
        }

        if (scannedRows.length < TAG_REMOVE_SCAN_BATCH_SIZE) {
          break;
        }
        const lastId = scannedRows[scannedRows.length - 1]!._id;
        if (lastId === cursor) {
          break;
        }
        cursor = lastId;
      }

      return modified;
    });
  }

  async clearAssociatedPluginIds({
    associatedPluginIds,
    tx
  }: { associatedPluginIds: readonly string[] } & DbWriteOptions): Promise<number> {
    const writeTx = this.prepareWriteTx(tx);
    const uniqueIds = dedupeNonEmptyStrings(associatedPluginIds);
    if (uniqueIds.length === 0) {
      return 0;
    }

    let modified = 0;
    for (const chunk of this.chunkBatch(uniqueIds, CLEAR_ASSOCIATION_CHUNK_SIZE)) {
      const result = await writeTx.executor
        .updateTable(SystemPluginToolTableName)
        .set({
          associated_plugin_id: null,
          custom_config: sql<string>`CASE WHEN \`custom_config\` IS NULL THEN NULL WHEN JSON_TYPE(\`custom_config\`) = 'OBJECT' THEN JSON_REMOVE(\`custom_config\`, '$.associatedPluginId') ELSE \`custom_config\` END`
        })
        .where(sqlOceanBaseVarbinaryIn('associated_plugin_id', chunk))
        .executeTakeFirst();
      modified += Number(result?.numChangedRows ?? 0n);
    }

    return modified;
  }

  async countByAssociatedPluginIds({
    associatedPluginIds,
    tx,
    useReadReplica
  }: { associatedPluginIds: readonly string[] } & DbReadOptions): Promise<number> {
    const db = this.readDb({ tx, useReadReplica });
    const uniqueIds = dedupeNonEmptyStrings(associatedPluginIds);
    if (uniqueIds.length === 0) {
      return 0;
    }

    let total = 0;
    for (const chunk of this.chunkBatch(uniqueIds, CLEAR_ASSOCIATION_CHUNK_SIZE)) {
      const row = await db
        .selectFrom(SystemPluginToolTableName)
        .select((eb) => eb.fn.countAll<number | string>().as('cnt'))
        .where(sqlOceanBaseVarbinaryIn('associated_plugin_id', chunk))
        .executeTakeFirst();
      total += Number(row?.cnt ?? 0);
    }
    return total;
  }

  async restoreOfflineByPluginPrefixes({
    pluginPrefixes,
    tx
  }: { pluginPrefixes: readonly string[] } & DbWriteOptions): Promise<number> {
    const writeTx = this.prepareWriteTx(tx);
    const uniquePrefixes = dedupeNonEmptyStrings(pluginPrefixes);
    if (uniquePrefixes.length === 0) {
      return 0;
    }

    const offlineCode = encodeSystemPluginToolStatus(PluginStatusEnum.Offline);
    const normalCode = encodeSystemPluginToolStatus(PluginStatusEnum.Normal);
    let modified = 0;

    for (const chunk of this.chunkBatch(uniquePrefixes, RESTORE_OFFLINE_PREFIX_CHUNK_SIZE)) {
      const result = await writeTx.executor
        .updateTable(SystemPluginToolTableName)
        .set({ status: normalCode })
        .where('status', '=', offlineCode)
        .where((eb) =>
          eb.or(
            chunk.flatMap((prefix) => [
              sqlOceanBaseVarbinaryEq('plugin_id', prefix),
              sqlBinaryLikeWithEscape('plugin_id', `${escapeOceanBaseLikePattern(prefix)}/%`)
            ])
          )
        )
        .executeTakeFirst();
      modified += Number(result?.numChangedRows ?? 0n);
    }

    return modified;
  }
}
