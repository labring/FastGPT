import { sql, type Kysely, type Selectable } from 'kysely';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { PluginStatusEnum } from '@fastgpt/global/core/plugin/type';
import { DbTransactionConflictError, isDbUniqueConflictError } from '../../../errors';
import { OceanBaseRepositoryBase } from '../../../oceanbase/base';
import { dedupeNonEmptyStrings } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import { runInTransaction } from '../../../transaction';
import type { DbReadOptions, DbSession, DbWriteOptions } from '../../../types';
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

const RESTORE_OFFLINE_PREFIX_CHUNK_SIZE = 100;
const MAX_UPSERT_ATTEMPTS = 3;

const escapeSqlLikeLiteral = (value: string): string => value.replace(/[\\%_]/g, (ch) => `\\${ch}`);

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

const mapSystemPluginToolRow = (row: SystemPluginToolRow) => {
  const decodedSecretsVal =
    row.secrets_disabled === 1 ? null : row.secrets_val === null ? undefined : row.secrets_val;

  const rawCustomConfig = row.custom_config;
  const customConfig =
    isPlainRecord(rawCustomConfig) && row.associated_plugin_id !== null
      ? { ...rawCustomConfig, associatedPluginId: row.associated_plugin_id }
      : rawCustomConfig;

  return {
    _id: row._id,
    pluginId: row.plugin_id,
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
  promote_tags?: string | null;
  hide_tags?: string | null;
  secrets_val?: string | null;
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
      parsed.promoteTags === null ? null : JSON.stringify(parsed.promoteTags);
  }
  if (parsed.hideTags !== undefined) {
    scalarUpdate.hide_tags = parsed.hideTags === null ? null : JSON.stringify(parsed.hideTags);
  }
  if (parsed.secretsVal !== undefined) {
    if (parsed.secretsVal === null) {
      scalarUpdate.secrets_disabled = 1;
      scalarUpdate.secrets_val = null;
    } else {
      scalarUpdate.secrets_disabled = 0;
      scalarUpdate.secrets_val = JSON.stringify(parsed.secretsVal);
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

  private async runWithOptionalTransaction<T>({
    tx,
    existingDb,
    maxConflictRetries,
    execute
  }: {
    tx?: DbSession;
    existingDb: Kysely<SystemPluginToolDatabase>;
    maxConflictRetries?: number;
    execute: (activeTx: DbSession, activeDb: Kysely<SystemPluginToolDatabase>) => Promise<T>;
  }): Promise<T> {
    if (tx !== undefined) {
      return execute(tx, existingDb);
    }
    return runInTransaction((activeTx) => execute(activeTx, this.db(activeTx)), {
      dialect: 'oceanbase',
      datasource: 'main',
      ...(maxConflictRetries !== undefined ? { maxConflictRetries } : {})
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
      .where('plugin_id', '=', pluginId)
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
    for (const chunk of this.chunkBatch(uniqueIds)) {
      const rows = await db
        .selectFrom(SystemPluginToolTableName)
        .select(SYSTEM_PLUGIN_TOOL_COLUMNS)
        .where('plugin_id', 'in', chunk)
        .execute();
      collected.push(...rows);
    }

    return this.parseList(collected.map(mapSystemPluginToolRow));
  }

  async listAll({ tx, useReadReplica }: DbReadOptions = {}): Promise<SystemPluginToolDTO[]> {
    const db = this.readDb({ tx, useReadReplica });
    const rows = await db
      .selectFrom(SystemPluginToolTableName)
      .select(SYSTEM_PLUGIN_TOOL_COLUMNS)
      .orderBy('_id', 'asc')
      .execute();

    return this.parseList(rows.map(mapSystemPluginToolRow));
  }

  async findMinPluginOrder({ tx, useReadReplica }: DbReadOptions = {}): Promise<number | null> {
    const db = this.readDb({ tx, useReadReplica });
    const row = await db
      .selectFrom(SystemPluginToolTableName)
      .select(sql<number | string | null>`MIN(COALESCE(\`plugin_order\`, 0))`.as('min_order'))
      .executeTakeFirst();

    if (row?.min_order === null || row?.min_order === undefined) {
      return null;
    }
    const minValue = Number(row.min_order);
    if (!Number.isFinite(minValue)) {
      return null;
    }
    return minValue === 0 ? 0 : minValue;
  }

  async create({
    data,
    tx
  }: { data: CreateSystemPluginToolWriteInput } & DbWriteOptions): Promise<SystemPluginToolDTO> {
    const db = this.db(tx);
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
        ? JSON.stringify(parsed.secretsVal)
        : null;

    await this.withUniqueConflict(
      () =>
        db
          .insertInto(SystemPluginToolTableName)
          .values({
            _id: id,
            plugin_id: parsed.pluginId,
            status: statusCode,
            origin_cost: parsed.originCost,
            current_cost: parsed.currentCost,
            has_token_fee: parsed.hasTokenFee ? 1 : 0,
            system_key_cost: parsed.systemKeyCost,
            plugin_order: parsed.pluginOrder ?? null,
            promote_tags:
              parsed.promoteTags !== undefined && parsed.promoteTags !== null
                ? JSON.stringify(parsed.promoteTags)
                : null,
            hide_tags:
              parsed.hideTags !== undefined && parsed.hideTags !== null
                ? JSON.stringify(parsed.hideTags)
                : null,
            secrets_val: secretsValJson,
            secrets_disabled: secretsDisabled,
            input_list_val: null,
            associated_plugin_id: associatedPluginId,
            custom_config:
              cleanedCustomConfig !== undefined ? JSON.stringify(cleanedCustomConfig) : null
          })
          .executeTakeFirst(),
      {
        table: SystemPluginToolTableName,
        constraint: 'fg_sys_tool_plugin_id_uniq'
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
      promoteTags: parsed.promoteTags ?? undefined,
      hideTags: parsed.hideTags ?? undefined,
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
    const db = this.db(tx);
    const parsed = UpsertSystemPluginToolWriteSchema.parse(data);
    if (pluginId.length === 0) {
      return { matchedCount: 0, modifiedCount: 0 };
    }

    const { scalarUpdate, customConfigPatch } = buildScalarUpdateFields(parsed);
    if (Object.keys(scalarUpdate).length === 0 && customConfigPatch === undefined) {
      const existing = await db
        .selectFrom(SystemPluginToolTableName)
        .select(['_id'])
        .where('plugin_id', '=', pluginId)
        .executeTakeFirst();
      return { matchedCount: existing !== undefined ? 1 : 0, modifiedCount: 0 };
    }

    if (customConfigPatch !== undefined) {
      return this.runWithOptionalTransaction({
        tx,
        existingDb: db,
        execute: async (activeTx, activeDb) => {
          const lockedRows = await this.selectForUpdate({
            tx: activeTx,
            skipLocked: false,
            buildQuery: (txDb) =>
              txDb
                .selectFrom(SystemPluginToolTableName)
                .select(['_id', 'custom_config'])
                .where('plugin_id', '=', pluginId)
          });

          const existing = lockedRows[0];
          if (existing === undefined) {
            return { matchedCount: 0, modifiedCount: 0 };
          }

          const mergedCustomConfig = mergeCustomConfigObject({
            existingRaw: existing.custom_config,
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
              associated_plugin_id: associatedPluginId,
              custom_config: JSON.stringify(mergedCustomConfig)
            })
            .where('_id', '=', existing._id)
            .executeTakeFirst();

          return {
            matchedCount: Number(result?.numUpdatedRows ?? 0n),
            modifiedCount: Number(result?.numChangedRows ?? 0n)
          };
        }
      });
    }

    const result = await db
      .updateTable(SystemPluginToolTableName)
      .set(scalarUpdate)
      .where('plugin_id', '=', pluginId)
      .executeTakeFirst();

    return {
      matchedCount: Number(result?.numUpdatedRows ?? 0n),
      modifiedCount: Number(result?.numChangedRows ?? 0n)
    };
  }

  async upsertByPluginId({
    pluginId,
    data,
    tx
  }: {
    pluginId: string;
    data: UpsertSystemPluginToolWriteInput;
  } & DbWriteOptions): Promise<void> {
    const db = this.db(tx);
    const parsed = UpsertSystemPluginToolWriteSchema.parse(data);
    if (pluginId.length === 0) {
      return;
    }

    const { scalarUpdate, customConfigPatch } = buildScalarUpdateFields(parsed);

    if (customConfigPatch !== undefined) {
      await this.runWithOptionalTransaction({
        tx,
        existingDb: db,
        maxConflictRetries: 3,
        execute: async (activeTx, activeDb) => {
          const lockedRows = await this.selectForUpdate({
            tx: activeTx,
            skipLocked: false,
            buildQuery: (txDb) =>
              txDb
                .selectFrom(SystemPluginToolTableName)
                .select(['_id', 'custom_config'])
                .where('plugin_id', '=', pluginId)
          });

          const existing = lockedRows[0];
          if (existing !== undefined) {
            const mergedCustomConfig = mergeCustomConfigObject({
              existingRaw: existing.custom_config,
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
                associated_plugin_id: associatedPluginId,
                custom_config: JSON.stringify(mergedCustomConfig)
              })
              .where('_id', '=', existing._id)
              .executeTakeFirst();
            return;
          }

          const associatedPluginId =
            typeof customConfigPatch.associatedPluginId === 'string'
              ? customConfigPatch.associatedPluginId
              : null;

          try {
            await activeDb
              .insertInto(SystemPluginToolTableName)
              .values({
                _id: createEntityId(),
                plugin_id: pluginId,
                status:
                  scalarUpdate.status ?? encodeSystemPluginToolStatus(PluginStatusEnum.Normal),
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
                associated_plugin_id: associatedPluginId,
                custom_config: JSON.stringify(customConfigPatch)
              })
              .executeTakeFirst();
          } catch (error) {
            if (
              this.isUniqueConflictOnKey({
                error,
                keyNames: ['fg_sys_tool_plugin_id_uniq']
              })
            ) {
              throw new DbTransactionConflictError(
                error,
                `${SystemPluginToolTableName} concurrent upsertByPluginId conflict`
              );
            }
            if (isDbUniqueConflictError(error)) {
              await this.withUniqueConflict(() => Promise.reject(error), {
                table: SystemPluginToolTableName,
                constraint: 'fg_sys_tool_plugin_id_uniq'
              });
            }
            throw error;
          }
        }
      });
      return;
    }

    for (let attempt = 0; attempt < MAX_UPSERT_ATTEMPTS; attempt += 1) {
      if (Object.keys(scalarUpdate).length > 0) {
        const updateResult = await db
          .updateTable(SystemPluginToolTableName)
          .set(scalarUpdate)
          .where('plugin_id', '=', pluginId)
          .executeTakeFirst();

        if (Number(updateResult?.numUpdatedRows ?? 0n) > 0) {
          return;
        }
      } else {
        const existing = await db
          .selectFrom(SystemPluginToolTableName)
          .select(['_id'])
          .where('plugin_id', '=', pluginId)
          .executeTakeFirst();
        if (existing !== undefined) {
          return;
        }
      }

      try {
        await db
          .insertInto(SystemPluginToolTableName)
          .values({
            _id: createEntityId(),
            plugin_id: pluginId,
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
            associated_plugin_id: null,
            custom_config: null
          })
          .executeTakeFirst();
        return;
      } catch (error) {
        if (
          this.isUniqueConflictOnKey({
            error,
            keyNames: ['fg_sys_tool_plugin_id_uniq']
          })
        ) {
          if (tx !== undefined) {
            throw new DbTransactionConflictError(
              error,
              `${SystemPluginToolTableName} concurrent upsertByPluginId conflict inside transaction`
            );
          }
          if (attempt + 1 < MAX_UPSERT_ATTEMPTS) {
            continue;
          }
          throw new DbTransactionConflictError(
            error,
            `${SystemPluginToolTableName} concurrent upsertByPluginId exceeded retry attempts`
          );
        }
        if (isDbUniqueConflictError(error)) {
          await this.withUniqueConflict(() => Promise.reject(error), {
            table: SystemPluginToolTableName,
            constraint: 'fg_sys_tool_plugin_id_uniq'
          });
        }
        throw error;
      }
    }
  }

  async updateChildrenByParentPrefix({
    parentPluginId,
    data,
    tx
  }: {
    parentPluginId: string;
    data: UpdateSystemPluginToolChildrenWriteInput;
  } & DbWriteOptions): Promise<number> {
    const db = this.db(tx);
    const parsed = UpdateSystemPluginToolChildrenWriteSchema.parse(data);
    if (parentPluginId.length === 0) {
      return 0;
    }

    const updateFields: {
      status?: number;
      secrets_val?: string | null;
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
        updateFields.secrets_val = JSON.stringify(parsed.secretsVal);
      }
    }
    if (Object.keys(updateFields).length === 0) {
      return 0;
    }

    const escapedPrefix = escapeSqlLikeLiteral(parentPluginId);
    const result = await db
      .updateTable(SystemPluginToolTableName)
      .set(updateFields)
      .where(sql<boolean>`\`plugin_id\` LIKE CONCAT(${escapedPrefix}, '/%') ESCAPE '\\\\'`)
      .executeTakeFirst();

    return Number(result?.numChangedRows ?? 0n);
  }

  async upsertPluginOrders({
    data,
    tx
  }: { data: UpsertSystemPluginToolOrdersWriteInput } & DbWriteOptions): Promise<void> {
    const db = this.db(tx);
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
    for (const chunk of this.chunkBatch(entries)) {
      await this.withUniqueConflict(
        () =>
          db
            .insertInto(SystemPluginToolTableName)
            .values(
              chunk.map(([pluginId, pluginOrder]) => ({
                _id: createEntityId(),
                plugin_id: pluginId,
                status: normalCode,
                origin_cost: 0,
                current_cost: 0,
                has_token_fee: 0,
                system_key_cost: 0,
                plugin_order: pluginOrder,
                promote_tags: null,
                hide_tags: null,
                secrets_val: null,
                secrets_disabled: 0,
                input_list_val: null,
                associated_plugin_id: null,
                custom_config: null
              }))
            )
            .onDuplicateKeyUpdate({
              plugin_order: sql<number>`VALUES(\`plugin_order\`)`
            })
            .execute(),
        {
          table: SystemPluginToolTableName,
          constraint: 'fg_sys_tool_plugin_id_uniq'
        }
      );
    }
  }

  async removeTagFromAll({ tagId, tx }: { tagId: string } & DbWriteOptions): Promise<number> {
    const db = this.db(tx);
    if (tagId.length === 0) {
      return 0;
    }

    return this.runWithOptionalTransaction({
      tx,
      existingDb: db,
      execute: async (activeTx, activeDb) => {
        const rows = await this.selectForUpdate({
          tx: activeTx,
          skipLocked: false,
          buildQuery: (txDb) =>
            txDb
              .selectFrom(SystemPluginToolTableName)
              .select(['_id', 'custom_config'])
              .where('custom_config', 'is not', null)
        });

        const updates: Array<[string, string]> = [];
        for (const row of rows) {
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

        if (updates.length === 0) {
          return 0;
        }

        let modified = 0;
        for (const chunk of this.chunkBatch(updates)) {
          const whenClauses = chunk.map(
            ([rowId, configJson]) => sql`WHEN ${rowId} THEN CAST(${configJson} AS JSON)`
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

        return modified;
      }
    });
  }

  async clearAssociatedPluginIds({
    associatedPluginIds,
    tx
  }: { associatedPluginIds: readonly string[] } & DbWriteOptions): Promise<number> {
    const db = this.db(tx);
    const uniqueIds = dedupeNonEmptyStrings(associatedPluginIds);
    if (uniqueIds.length === 0) {
      return 0;
    }

    let modified = 0;
    for (const chunk of this.chunkBatch(uniqueIds)) {
      const result = await db
        .updateTable(SystemPluginToolTableName)
        .set({
          associated_plugin_id: null,
          custom_config: sql<
            string | null
          >`CASE WHEN \`custom_config\` IS NULL THEN NULL WHEN JSON_TYPE(\`custom_config\`) = 'OBJECT' THEN JSON_REMOVE(\`custom_config\`, '$.associatedPluginId') ELSE \`custom_config\` END`
        })
        .where('associated_plugin_id', 'in', chunk)
        .executeTakeFirst();
      modified += Number(result?.numChangedRows ?? 0n);
    }

    return modified;
  }

  async restoreOfflineByPluginPrefixes({
    pluginPrefixes,
    tx
  }: { pluginPrefixes: readonly string[] } & DbWriteOptions): Promise<number> {
    const db = this.db(tx);
    const uniquePrefixes = dedupeNonEmptyStrings(pluginPrefixes);
    if (uniquePrefixes.length === 0) {
      return 0;
    }

    const offlineCode = encodeSystemPluginToolStatus(PluginStatusEnum.Offline);
    const normalCode = encodeSystemPluginToolStatus(PluginStatusEnum.Normal);
    let modified = 0;

    for (const chunk of this.chunkBatch(uniquePrefixes, RESTORE_OFFLINE_PREFIX_CHUNK_SIZE)) {
      const likePredicates = chunk.map((prefix) => {
        const escaped = escapeSqlLikeLiteral(prefix);
        return sql<boolean>`\`plugin_id\` LIKE CONCAT(${escaped}, '/%') ESCAPE '\\\\'`;
      });

      const result = await db
        .updateTable(SystemPluginToolTableName)
        .set({ status: normalCode })
        .where('status', '=', offlineCode)
        .where((eb) => eb.or([eb('plugin_id', 'in', chunk), ...likePredicates]))
        .executeTakeFirst();
      modified += Number(result?.numChangedRows ?? 0n);
    }

    return modified;
  }
}
