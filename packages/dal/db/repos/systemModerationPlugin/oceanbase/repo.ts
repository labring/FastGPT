import type { Selectable, UpdateObject } from 'kysely';
import { EntityIdStringSchema, createEntityId } from '@fastgpt/global/common/string/entityId';
import { DbTransactionConflictError, isDbUniqueConflictError } from '../../../errors';
import { OceanBaseRepositoryBase } from '../../../oceanbase/base';
import { dedupeNonEmptyStrings } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  DEFAULT_MODERATION_PLUGIN_SOURCE,
  EnableSingleSystemModerationPluginWriteSchema,
  RestoreSystemModerationPluginWriteSchema,
  SoftDeleteSystemModerationPluginWriteSchema,
  SystemModerationPluginDomainReadSchema,
  UpsertSystemModerationPluginWriteSchema,
  normalizeModerationPluginSource,
  type EnableSingleSystemModerationPluginWriteInput,
  type RestoreSystemModerationPluginWriteInput,
  type SoftDeleteSystemModerationPluginWriteInput,
  type SystemModerationPluginDomainDTO,
  type SystemModerationPluginRepository,
  type UpsertSystemModerationPluginWriteInput
} from '../repo.type';
import {
  SystemModerationPluginTableName,
  type SystemModerationPluginDatabase,
  type SystemModerationPluginTable
} from './table';

type SystemModerationPluginRow = Selectable<SystemModerationPluginTable>;

const SYSTEM_MODERATION_PLUGIN_COLUMNS = [
  '_id',
  'plugin_id',
  'source',
  'version',
  'enabled',
  'secrets_val',
  'deleted',
  'deleted_at',
  'deleted_by_tmb_id',
  'create_time',
  'update_time'
] as const;

const SYSTEM_SOURCE_ALIASES = [DEFAULT_MODERATION_PLUGIN_SOURCE, ''] as const;
const MAX_UPSERT_ATTEMPTS = 3;

const mapSystemModerationPluginRow = (row: SystemModerationPluginRow) => ({
  _id: row._id,
  pluginId: row.plugin_id,
  source: row.source,
  version: row.version,
  enabled: row.enabled === null ? null : Boolean(row.enabled),
  secretsVal: row.secrets_val,
  deleted: row.deleted === null ? null : Boolean(row.deleted),
  deletedAt: row.deleted_at,
  deletedByTmbId: row.deleted_by_tmb_id,
  createTime: row.create_time,
  updateTime: row.update_time
});

const isActiveEnabledModerationRow = (
  row: Pick<SystemModerationPluginRow, 'enabled' | 'deleted'>
): boolean => row.enabled === 1 && row.deleted !== 1;

const getModerationUpdateTimeMs = (row: Pick<SystemModerationPluginRow, 'update_time'>): number =>
  row.update_time instanceof Date && !Number.isNaN(row.update_time.getTime())
    ? row.update_time.getTime()
    : Number.NEGATIVE_INFINITY;

const findMaxPeerUpdateTimeMs = <T extends Pick<SystemModerationPluginRow, '_id' | 'update_time'>>(
  rows: readonly T[],
  predicate: (row: T) => boolean
): number => {
  let maxPeerTimeMs = Number.NEGATIVE_INFINITY;
  for (const row of rows) {
    if (!predicate(row)) continue;
    const timeMs = getModerationUpdateTimeMs(row);
    if (timeMs > maxPeerTimeMs) {
      maxPeerTimeMs = timeMs;
    }
  }
  return maxPeerTimeMs;
};

const resolveOrderPreservingTime = ({
  now,
  maxPeerTimeMs
}: {
  now: Date;
  maxPeerTimeMs: number;
}): Date =>
  Number.isFinite(maxPeerTimeMs) && maxPeerTimeMs >= now.getTime()
    ? new Date(maxPeerTimeMs + 1)
    : now;

const compareCanonicalModerationRow = (
  a: Pick<SystemModerationPluginRow, '_id' | 'enabled' | 'deleted' | 'update_time'>,
  b: Pick<SystemModerationPluginRow, '_id' | 'enabled' | 'deleted' | 'update_time'>
): number => {
  const aActive = isActiveEnabledModerationRow(a);
  const bActive = isActiveEnabledModerationRow(b);
  if (aActive !== bActive) {
    return aActive ? -1 : 1;
  }

  const aTime = getModerationUpdateTimeMs(a);
  const bTime = getModerationUpdateTimeMs(b);
  if (aTime !== bTime) {
    return bTime - aTime;
  }

  return b._id > a._id ? 1 : b._id < a._id ? -1 : 0;
};

const pickCanonicalModerationRow = <
  T extends Pick<SystemModerationPluginRow, '_id' | 'enabled' | 'deleted' | 'update_time'>
>(
  rows: readonly T[]
): T | undefined => {
  let best: T | undefined;
  for (const row of rows) {
    if (best === undefined || compareCanonicalModerationRow(row, best) < 0) {
      best = row;
    }
  }
  return best;
};

type ModerationMutationFields = {
  deleted: number;
  update_time: Date;
  version?: string | null;
  enabled?: number | null;
  secrets_val?: string | null;
  deleted_at?: Date | null;
  deleted_by_tmb_id?: string | null;
};

/** SystemModerationPlugin 仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseSystemModerationPluginRepository
  extends OceanBaseRepositoryBase<
    SystemModerationPluginDatabase,
    typeof SystemModerationPluginTableName,
    typeof SystemModerationPluginDomainReadSchema
  >
  implements SystemModerationPluginRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: SystemModerationPluginTableName,
      readSchema: SystemModerationPluginDomainReadSchema,
      runtime
    });
  }

  async findByPluginAndSource({
    pluginId,
    source,
    tx
  }: {
    pluginId: string;
    source?: string;
    tx?: DbSession;
  }): Promise<SystemModerationPluginDomainDTO | null> {
    const db = this.readDb({ tx });
    if (pluginId.length === 0) {
      return null;
    }

    const normalizedSource = normalizeModerationPluginSource(source);
    if (normalizedSource === DEFAULT_MODERATION_PLUGIN_SOURCE) {
      const rows = await db
        .selectFrom(SystemModerationPluginTableName)
        .select(SYSTEM_MODERATION_PLUGIN_COLUMNS)
        .where('plugin_id', '=', pluginId)
        .where('source', 'in', [...SYSTEM_SOURCE_ALIASES])
        .execute();

      const canonical = pickCanonicalModerationRow(rows);
      return this.parseNullable(canonical ? mapSystemModerationPluginRow(canonical) : null);
    }

    const row = await db
      .selectFrom(SystemModerationPluginTableName)
      .select(SYSTEM_MODERATION_PLUGIN_COLUMNS)
      .where('plugin_id', '=', pluginId)
      .where('source', '=', normalizedSource)
      .executeTakeFirst();

    return this.parseNullable(row ? mapSystemModerationPluginRow(row) : null);
  }

  async listAll({ tx }: { tx?: DbSession } = {}): Promise<SystemModerationPluginDomainDTO[]> {
    const db = this.readDb({ tx });
    const rows = await db
      .selectFrom(SystemModerationPluginTableName)
      .select(SYSTEM_MODERATION_PLUGIN_COLUMNS)
      .orderBy('update_time', 'desc')
      .orderBy('_id', 'desc')
      .execute();

    const parsedRows = this.parseList(rows.map(mapSystemModerationPluginRow));
    return parsedRows.sort((a, b) => {
      const aTime = a.updateTime?.getTime() ?? Number.NEGATIVE_INFINITY;
      const bTime = b.updateTime?.getTime() ?? Number.NEGATIVE_INFINITY;
      if (bTime !== aTime) {
        return bTime > aTime ? 1 : -1;
      }
      return b._id > a._id ? 1 : b._id < a._id ? -1 : 0;
    });
  }

  async findEnabled({
    tx
  }: { tx?: DbSession } = {}): Promise<SystemModerationPluginDomainDTO | null> {
    const db = this.readDb({ tx });
    const row = await db
      .selectFrom(SystemModerationPluginTableName)
      .select(SYSTEM_MODERATION_PLUGIN_COLUMNS)
      .where('enabled', '=', 1)
      .where((eb) => eb.or([eb('deleted', '=', 0), eb('deleted', 'is', null)]))
      .orderBy('update_time', 'desc')
      .orderBy('_id', 'desc')
      .limit(1)
      .executeTakeFirst();

    return this.parseNullable(row ? mapSystemModerationPluginRow(row) : null);
  }

  async upsertConfig({
    data,
    tx
  }: {
    data: UpsertSystemModerationPluginWriteInput;
    tx?: DbSession;
  }): Promise<SystemModerationPluginDomainDTO> {
    const db = this.db(tx);
    const parsed = UpsertSystemModerationPluginWriteSchema.parse(data);
    const now = parsed.now ?? new Date();

    const setFields: ModerationMutationFields = {
      deleted: 0,
      deleted_at: null,
      deleted_by_tmb_id: null,
      update_time: now
    };
    if (parsed.version !== undefined) {
      setFields.version = parsed.version;
    }
    if (parsed.enabled !== undefined) {
      setFields.enabled = parsed.enabled ? 1 : 0;
    }
    if (parsed.secretsVal !== undefined) {
      setFields.secrets_val = JSON.stringify(parsed.secretsVal);
    }

    return this.upsertWithSystemCompat({
      pluginId: parsed.pluginId,
      source: parsed.source,
      setFields,
      defaultEnabledOnInsert: parsed.enabled === undefined ? 0 : undefined,
      now,
      db,
      tx
    });
  }

  private async upsertWithSystemCompat({
    pluginId,
    source,
    setFields,
    defaultEnabledOnInsert,
    trackDeletedAtWithNow = false,
    now,
    db,
    tx
  }: {
    pluginId: string;
    source?: string;
    setFields: ModerationMutationFields;
    defaultEnabledOnInsert?: number;
    trackDeletedAtWithNow?: boolean;
    now: Date;
    db: ReturnType<OceanBaseSystemModerationPluginRepository['db']>;
    tx?: DbSession;
  }): Promise<SystemModerationPluginDomainDTO> {
    const normalizedSource = normalizeModerationPluginSource(source);

    if (normalizedSource === DEFAULT_MODERATION_PLUGIN_SOURCE) {
      const candidates =
        tx !== undefined
          ? await this.selectForUpdate({
              tx,
              skipLocked: false,
              buildQuery: (txDb) =>
                txDb
                  .selectFrom(SystemModerationPluginTableName)
                  .select(['_id', 'enabled', 'deleted', 'update_time'])
                  .where('plugin_id', '=', pluginId)
                  .where('source', 'in', [...SYSTEM_SOURCE_ALIASES])
            })
          : await db
              .selectFrom(SystemModerationPluginTableName)
              .select(['_id', 'enabled', 'deleted', 'update_time'])
              .where('plugin_id', '=', pluginId)
              .where('source', 'in', [...SYSTEM_SOURCE_ALIASES])
              .execute();

      const target = pickCanonicalModerationRow(candidates);
      if (target !== undefined) {
        const effectiveNow = resolveOrderPreservingTime({
          now,
          maxPeerTimeMs: findMaxPeerUpdateTimeMs(candidates, (row) => row._id !== target._id)
        });
        const effectiveSetFields: UpdateObject<
          SystemModerationPluginDatabase,
          typeof SystemModerationPluginTableName
        > =
          effectiveNow.getTime() !== now.getTime()
            ? {
                ...setFields,
                update_time: effectiveNow,
                ...(trackDeletedAtWithNow ? { deleted_at: effectiveNow } : {})
              }
            : setFields;

        const updateResult = await db
          .updateTable(SystemModerationPluginTableName)
          .set(effectiveSetFields)
          .where('_id', '=', target._id)
          .executeTakeFirst();

        if (Number(updateResult?.numUpdatedRows ?? 0n) > 0) {
          if (setFields.enabled !== undefined) {
            await db
              .updateTable(SystemModerationPluginTableName)
              .set({ enabled: 0 })
              .where('plugin_id', '=', pluginId)
              .where('source', 'in', [...SYSTEM_SOURCE_ALIASES])
              .where('_id', '!=', target._id)
              .where('enabled', '=', 1)
              .execute();
          }

          const updatedRow = await db
            .selectFrom(SystemModerationPluginTableName)
            .select(SYSTEM_MODERATION_PLUGIN_COLUMNS)
            .where('_id', '=', target._id)
            .executeTakeFirst();

          if (updatedRow) {
            return this.parseRow(mapSystemModerationPluginRow(updatedRow));
          }
        }
      }
    }

    for (let attempt = 0; attempt < MAX_UPSERT_ATTEMPTS; attempt += 1) {
      const updateResult = await db
        .updateTable(SystemModerationPluginTableName)
        .set(setFields)
        .where('plugin_id', '=', pluginId)
        .where('source', '=', normalizedSource)
        .executeTakeFirst();

      if (Number(updateResult?.numUpdatedRows ?? 0n) > 0) {
        const existingRow = await db
          .selectFrom(SystemModerationPluginTableName)
          .select(SYSTEM_MODERATION_PLUGIN_COLUMNS)
          .where('plugin_id', '=', pluginId)
          .where('source', '=', normalizedSource)
          .executeTakeFirst();

        if (existingRow) {
          return this.parseRow(mapSystemModerationPluginRow(existingRow));
        }
      }

      const id = createEntityId();
      try {
        await db
          .insertInto(SystemModerationPluginTableName)
          .values({
            _id: id,
            plugin_id: pluginId,
            source: normalizedSource,
            version: setFields.version ?? null,
            enabled: setFields.enabled ?? defaultEnabledOnInsert ?? 0,
            secrets_val: setFields.secrets_val ?? null,
            deleted: setFields.deleted,
            deleted_at: setFields.deleted_at ?? null,
            deleted_by_tmb_id: setFields.deleted_by_tmb_id ?? null,
            create_time: now,
            update_time: setFields.update_time
          })
          .executeTakeFirst();

        const createdRow = await db
          .selectFrom(SystemModerationPluginTableName)
          .select(SYSTEM_MODERATION_PLUGIN_COLUMNS)
          .where('_id', '=', id)
          .executeTakeFirst();

        return this.parseRow(
          mapSystemModerationPluginRow(
            createdRow ?? {
              _id: id,
              plugin_id: pluginId,
              source: normalizedSource,
              version: setFields.version ?? null,
              enabled: setFields.enabled ?? defaultEnabledOnInsert ?? 0,
              secrets_val: setFields.secrets_val ?? null,
              deleted: setFields.deleted,
              deleted_at: setFields.deleted_at ?? null,
              deleted_by_tmb_id: setFields.deleted_by_tmb_id ?? null,
              create_time: now,
              update_time: setFields.update_time
            }
          )
        );
      } catch (error) {
        if (
          this.isUniqueConflictOnKey({
            error,
            keyNames: ['fg_smp_plugin_source_uniq']
          })
        ) {
          if (tx !== undefined) {
            throw new DbTransactionConflictError(
              error,
              `${SystemModerationPluginTableName} concurrent upsert conflict inside transaction`
            );
          }
          if (attempt + 1 < MAX_UPSERT_ATTEMPTS) {
            continue;
          }
          throw new DbTransactionConflictError(
            error,
            `${SystemModerationPluginTableName} concurrent upsert exceeded retry attempts`
          );
        }

        if (isDbUniqueConflictError(error)) {
          return this.withUniqueConflict(() => Promise.reject(error), {
            table: SystemModerationPluginTableName
          });
        }
        throw error;
      }
    }

    throw new DbTransactionConflictError(
      undefined,
      `${SystemModerationPluginTableName} concurrent upsert exceeded retry attempts`
    );
  }

  private async disableEnabledRows({
    exceptId,
    exceptDoc,
    now,
    db,
    tx
  }: {
    exceptId?: string;
    exceptDoc?: Pick<SystemModerationPluginDomainDTO, '_id' | 'pluginId'>;
    now: Date;
    db: ReturnType<OceanBaseSystemModerationPluginRepository['db']>;
    tx?: DbSession;
  }): Promise<number> {
    const resolvedExceptId = exceptDoc?._id ?? exceptId;

    let enabledQuery = db
      .selectFrom(SystemModerationPluginTableName)
      .select(['_id', 'plugin_id', 'enabled', 'deleted', 'update_time'])
      .where('enabled', '=', 1);
    if (resolvedExceptId !== undefined) {
      enabledQuery = enabledQuery.where('_id', '!=', resolvedExceptId);
    }
    const enabledRows =
      tx !== undefined
        ? await this.selectForUpdate({
            tx,
            skipLocked: false,
            buildQuery: (txDb) => {
              let query = txDb
                .selectFrom(SystemModerationPluginTableName)
                .select(['_id', 'plugin_id', 'enabled', 'deleted', 'update_time'])
                .where('enabled', '=', 1);
              if (resolvedExceptId !== undefined) {
                query = query.where('_id', '!=', resolvedExceptId);
              }
              return query;
            }
          })
        : await enabledQuery.execute();

    if (enabledRows.length === 0) {
      return 0;
    }

    const exceptPluginId =
      exceptDoc !== undefined
        ? exceptDoc.pluginId
        : resolvedExceptId !== undefined
          ? await db
              .selectFrom(SystemModerationPluginTableName)
              .select(['plugin_id'])
              .where('_id', '=', resolvedExceptId)
              .executeTakeFirst()
              .then((row) => row?.plugin_id)
          : undefined;

    const activeByPluginId = new Map<
      string,
      Array<
        Pick<SystemModerationPluginRow, '_id' | 'plugin_id' | 'enabled' | 'deleted' | 'update_time'>
      >
    >();
    for (const row of enabledRows) {
      if (!isActiveEnabledModerationRow(row)) continue;
      if (row.plugin_id === exceptPluginId) continue;
      const group = activeByPluginId.get(row.plugin_id);
      if (group !== undefined) {
        group.push(row);
      } else {
        activeByPluginId.set(row.plugin_id, [row]);
      }
    }

    const canonicalRows: Array<
      Pick<SystemModerationPluginRow, '_id' | 'plugin_id' | 'enabled' | 'deleted' | 'update_time'>
    > = [];
    for (const group of activeByPluginId.values()) {
      const canonical = pickCanonicalModerationRow(group);
      if (canonical !== undefined) {
        canonicalRows.push(canonical);
      }
    }

    let modifiedCount = 0;

    if (canonicalRows.length > 0) {
      const canonicalPluginIds = canonicalRows.map((row) => row.plugin_id);
      const peerRows: Array<Pick<SystemModerationPluginRow, '_id' | 'plugin_id' | 'update_time'>> =
        [];
      for (const chunk of this.chunkBatch(canonicalPluginIds)) {
        const chunkRows = await db
          .selectFrom(SystemModerationPluginTableName)
          .select(['_id', 'plugin_id', 'update_time'])
          .where('plugin_id', 'in', chunk)
          .execute();
        peerRows.push(...chunkRows);
      }

      for (const canonicalRow of canonicalRows) {
        const maxPeerTimeMs = findMaxPeerUpdateTimeMs(
          peerRows,
          (peer) => peer.plugin_id === canonicalRow.plugin_id && peer._id !== canonicalRow._id
        );
        const preservedUpdateTime = resolveOrderPreservingTime({ now, maxPeerTimeMs });
        const result = await db
          .updateTable(SystemModerationPluginTableName)
          .set({
            enabled: 0,
            update_time: preservedUpdateTime
          })
          .where('_id', '=', canonicalRow._id)
          .where('enabled', '=', 1)
          .executeTakeFirst();
        modifiedCount += Number(result?.numChangedRows ?? 0n);
      }
    }

    let remainingQuery = db
      .updateTable(SystemModerationPluginTableName)
      .set({ enabled: 0 })
      .where('enabled', '=', 1);
    if (resolvedExceptId !== undefined) {
      remainingQuery = remainingQuery.where('_id', '!=', resolvedExceptId);
    }
    const remainingResult = await remainingQuery.executeTakeFirst();
    modifiedCount += Number(remainingResult?.numChangedRows ?? 0n);

    return modifiedCount;
  }

  async disableOthers({ exceptId, tx }: { exceptId: string; tx?: DbSession }): Promise<number> {
    const db = this.db(tx);
    const normalizedExceptId = this.normalizeId(EntityIdStringSchema.parse(exceptId));
    return this.disableEnabledRows({
      exceptId: normalizedExceptId,
      now: new Date(),
      db,
      tx
    });
  }

  async disableAll({ tx }: { tx?: DbSession } = {}): Promise<number> {
    const db = this.db(tx);
    return this.disableEnabledRows({
      now: new Date(),
      db,
      tx
    });
  }

  async enableSingle({
    data,
    tx
  }: {
    data: EnableSingleSystemModerationPluginWriteInput;
    tx?: DbSession;
  }): Promise<void> {
    const db = this.db(tx);
    const parsed = EnableSingleSystemModerationPluginWriteSchema.parse(data);
    const now = parsed.now ?? new Date();
    const explicitSource = parsed.source?.trim();

    let enabledDoc: SystemModerationPluginDomainDTO;
    if (explicitSource !== undefined && explicitSource.length > 0) {
      enabledDoc = await this.upsertWithSystemCompat({
        pluginId: parsed.pluginId,
        source: explicitSource,
        setFields: {
          enabled: 1,
          deleted: 0,
          deleted_at: null,
          deleted_by_tmb_id: null,
          update_time: now
        },
        now,
        db,
        tx
      });
    } else {
      const candidates =
        tx !== undefined
          ? await this.selectForUpdate({
              tx,
              skipLocked: false,
              buildQuery: (txDb) =>
                txDb
                  .selectFrom(SystemModerationPluginTableName)
                  .select(SYSTEM_MODERATION_PLUGIN_COLUMNS)
                  .where('plugin_id', '=', parsed.pluginId)
                  .orderBy('update_time', 'desc')
                  .orderBy('_id', 'desc')
            })
          : await db
              .selectFrom(SystemModerationPluginTableName)
              .select(SYSTEM_MODERATION_PLUGIN_COLUMNS)
              .where('plugin_id', '=', parsed.pluginId)
              .orderBy('update_time', 'desc')
              .orderBy('_id', 'desc')
              .execute();

      const target =
        candidates.find((row) => isActiveEnabledModerationRow(row)) ??
        candidates.find((row) => row.deleted !== 1) ??
        candidates[0];

      if (target !== undefined) {
        const enableNow = resolveOrderPreservingTime({
          now,
          maxPeerTimeMs: findMaxPeerUpdateTimeMs(candidates, (row) => row._id !== target._id)
        });
        await db
          .updateTable(SystemModerationPluginTableName)
          .set({
            enabled: 1,
            deleted: 0,
            deleted_at: null,
            deleted_by_tmb_id: null,
            update_time: enableNow
          })
          .where('_id', '=', target._id)
          .executeTakeFirst();

        const updatedRow = await db
          .selectFrom(SystemModerationPluginTableName)
          .select(SYSTEM_MODERATION_PLUGIN_COLUMNS)
          .where('_id', '=', target._id)
          .executeTakeFirst();
        enabledDoc = this.parseRow(
          mapSystemModerationPluginRow(
            updatedRow ?? {
              ...target,
              enabled: 1,
              deleted: 0,
              deleted_at: null,
              deleted_by_tmb_id: null,
              update_time: enableNow
            }
          )
        );
      } else {
        enabledDoc = await this.upsertWithSystemCompat({
          pluginId: parsed.pluginId,
          source: DEFAULT_MODERATION_PLUGIN_SOURCE,
          setFields: {
            enabled: 1,
            deleted: 0,
            deleted_at: null,
            deleted_by_tmb_id: null,
            update_time: now
          },
          now,
          db,
          tx
        });
      }
    }

    await this.disableEnabledRows({
      exceptDoc: enabledDoc,
      now,
      db,
      tx
    });
  }

  async softDelete({
    data,
    tx
  }: {
    data: SoftDeleteSystemModerationPluginWriteInput;
    tx?: DbSession;
  }): Promise<SystemModerationPluginDomainDTO> {
    const db = this.db(tx);
    const parsed = SoftDeleteSystemModerationPluginWriteSchema.parse(data);
    const now = parsed.now ?? new Date();

    const setFields: ModerationMutationFields = {
      deleted: 1,
      enabled: 0,
      deleted_at: now,
      update_time: now
    };
    if (parsed.deletedByTmbId !== undefined) {
      setFields.deleted_by_tmb_id = parsed.deletedByTmbId;
    }

    return this.upsertWithSystemCompat({
      pluginId: parsed.pluginId,
      source: parsed.source,
      setFields,
      trackDeletedAtWithNow: true,
      now,
      db,
      tx
    });
  }

  async restoreDeleted({
    data,
    tx
  }: {
    data: RestoreSystemModerationPluginWriteInput;
    tx?: DbSession;
  }): Promise<number> {
    const db = this.db(tx);
    const parsed = RestoreSystemModerationPluginWriteSchema.parse(data);
    const dedupedIds = dedupeNonEmptyStrings(parsed.pluginIds);
    if (dedupedIds.length === 0) {
      return 0;
    }

    const normalizedSource = normalizeModerationPluginSource(parsed.source);
    const now = parsed.now ?? new Date();
    let modifiedCount = 0;

    for (const chunk of this.chunkBatch(dedupedIds)) {
      let query = db
        .updateTable(SystemModerationPluginTableName)
        .set({
          deleted: 0,
          enabled: 0,
          deleted_at: null,
          deleted_by_tmb_id: null,
          update_time: now
        })
        .where('plugin_id', 'in', chunk)
        .where('deleted', '=', 1);

      if (normalizedSource === DEFAULT_MODERATION_PLUGIN_SOURCE) {
        query = query.where('source', 'in', [...SYSTEM_SOURCE_ALIASES]);
      } else {
        query = query.where('source', '=', normalizedSource);
      }

      const result = await query.executeTakeFirst();
      modifiedCount += Number(result?.numChangedRows ?? 0n);
    }

    return modifiedCount;
  }
}
