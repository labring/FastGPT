import type { Kysely, Selectable } from 'kysely';
import { EntityIdStringSchema, createEntityId } from '@fastgpt/global/common/string/entityId';
import { DbRecordCorruptedError, DbTransactionConflictError } from '../../../errors';
import {
  OceanBaseRepositoryBase,
  parseOceanBaseUtf8Binary,
  sqlOceanBaseJson,
  sqlOceanBaseUtf8Bin,
  sqlOceanBaseVarbinaryEq,
  sqlOceanBaseVarbinaryIn
} from '../../../oceanbase/base';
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
const MODERATION_LIST_BATCH_SIZE = 200;

const mapSystemModerationPluginRow = (row: SystemModerationPluginRow) => ({
  _id: row._id,
  pluginId: parseOceanBaseUtf8Binary(row.plugin_id),
  source: parseOceanBaseUtf8Binary(row.source),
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
  version?: ReturnType<typeof sqlOceanBaseUtf8Bin> | null;
  enabled?: number | null;
  secrets_val?: ReturnType<typeof sqlOceanBaseJson> | null;
  deleted_at?: Date | null;
  deleted_by_tmb_id?: ReturnType<typeof sqlOceanBaseUtf8Bin> | null;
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

  private async fetchRowByIdFromExecutor(
    executor: Kysely<SystemModerationPluginDatabase>,
    id: string
  ): Promise<SystemModerationPluginRow | undefined> {
    return executor
      .selectFrom(SystemModerationPluginTableName)
      .select(SYSTEM_MODERATION_PLUGIN_COLUMNS)
      .where('_id', '=', id)
      .executeTakeFirst();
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
        .where(sqlOceanBaseVarbinaryEq('plugin_id', pluginId))
        .where(sqlOceanBaseVarbinaryIn('source', SYSTEM_SOURCE_ALIASES))
        .execute();

      const canonical = pickCanonicalModerationRow(rows);
      return this.parseNullable(canonical ? mapSystemModerationPluginRow(canonical) : null);
    }

    const row = await db
      .selectFrom(SystemModerationPluginTableName)
      .select(SYSTEM_MODERATION_PLUGIN_COLUMNS)
      .where(sqlOceanBaseVarbinaryEq('plugin_id', pluginId))
      .where(sqlOceanBaseVarbinaryEq('source', normalizedSource))
      .executeTakeFirst();

    return this.parseNullable(row ? mapSystemModerationPluginRow(row) : null);
  }

  async listAll({ tx }: { tx?: DbSession } = {}): Promise<SystemModerationPluginDomainDTO[]> {
    const db = this.readDb({ tx });
    // 沿原始物理行主键 `_id` 游标分批扫描（与 Mongo findAllByIdCursor 对齐），解析后再按 (updateTime desc, _id desc) 排序。
    const rows: SystemModerationPluginRow[] = [];
    let cursor: string | undefined;
    for (;;) {
      const query = db
        .selectFrom(SystemModerationPluginTableName)
        .select(SYSTEM_MODERATION_PLUGIN_COLUMNS)
        .where('_id', '>', cursor ?? '')
        .orderBy('_id', 'asc')
        .limit(MODERATION_LIST_BATCH_SIZE);
      const batch = await query.execute();
      if (batch.length === 0) {
        break;
      }
      rows.push(...batch);
      if (batch.length < MODERATION_LIST_BATCH_SIZE) {
        break;
      }
      const lastId = batch[batch.length - 1]!._id;
      if (lastId === cursor) {
        break;
      }
      cursor = lastId;
    }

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
    const writeTx = this.prepareWriteTx(tx);
    const parsed = UpsertSystemModerationPluginWriteSchema.parse(data);
    const now = parsed.now ?? new Date();

    const setFields: ModerationMutationFields = {
      deleted: 0,
      deleted_at: null,
      deleted_by_tmb_id: null,
      update_time: now
    };
    if (parsed.version !== undefined) {
      setFields.version = sqlOceanBaseUtf8Bin(parsed.version);
    }
    if (parsed.enabled !== undefined) {
      setFields.enabled = parsed.enabled ? 1 : 0;
    }
    if (parsed.secretsVal !== undefined) {
      setFields.secrets_val = sqlOceanBaseJson(parsed.secretsVal);
    }

    return writeTx.run((activeDb, activeTx) =>
      this.upsertWithSystemCompatInTx({
        pluginId: parsed.pluginId,
        source: parsed.source,
        setFields,
        defaultEnabledOnInsert: parsed.enabled === undefined ? 0 : undefined,
        now,
        activeDb,
        activeTx
      })
    );
  }

  private async upsertWithSystemCompatInTx({
    pluginId,
    source,
    setFields,
    defaultEnabledOnInsert,
    trackDeletedAtWithNow = false,
    now,
    activeDb,
    activeTx
  }: {
    pluginId: string;
    source?: string;
    setFields: ModerationMutationFields;
    defaultEnabledOnInsert?: number;
    trackDeletedAtWithNow?: boolean;
    now: Date;
    activeDb: Kysely<SystemModerationPluginDatabase>;
    activeTx: DbSession;
  }): Promise<SystemModerationPluginDomainDTO> {
    const normalizedPluginId = Buffer.from(pluginId, 'utf8');
    const normalizedSource = normalizeModerationPluginSource(source);

    if (normalizedSource === DEFAULT_MODERATION_PLUGIN_SOURCE) {
      const candidates = await this.selectForUpdate({
        tx: activeTx,
        skipLocked: false,
        buildQuery: (txDb) =>
          txDb
            .selectFrom(SystemModerationPluginTableName)
            .select(['_id', 'enabled', 'deleted', 'update_time'])
            .where(sqlOceanBaseVarbinaryEq('plugin_id', pluginId))
            .where(sqlOceanBaseVarbinaryIn('source', SYSTEM_SOURCE_ALIASES))
      });

      const target = pickCanonicalModerationRow(candidates);
      if (target !== undefined) {
        const effectiveNow = resolveOrderPreservingTime({
          now,
          maxPeerTimeMs: findMaxPeerUpdateTimeMs(candidates, (row) => row._id !== target._id)
        });
        const effectiveSetFields: ModerationMutationFields =
          effectiveNow.getTime() !== now.getTime()
            ? {
                ...setFields,
                update_time: effectiveNow,
                ...(trackDeletedAtWithNow ? { deleted_at: effectiveNow } : {})
              }
            : setFields;

        await activeDb
          .updateTable(SystemModerationPluginTableName)
          .set(effectiveSetFields)
          .where('_id', '=', target._id)
          .executeTakeFirst();

        if (setFields.enabled !== undefined) {
          await activeDb
            .updateTable(SystemModerationPluginTableName)
            .set({ enabled: 0 })
            .where(sqlOceanBaseVarbinaryEq('plugin_id', pluginId))
            .where(sqlOceanBaseVarbinaryIn('source', SYSTEM_SOURCE_ALIASES))
            .where('_id', '!=', target._id)
            .where('enabled', '=', 1)
            .execute();
        }

        const updatedRow = await this.fetchRowByIdFromExecutor(activeDb, target._id);
        if (updatedRow === undefined) {
          throw new DbRecordCorruptedError({
            table: SystemModerationPluginTableName,
            recordId: target._id,
            issues: [{ path: '_id', message: 'Row missing after moderation plugin update' }]
          });
        }
        return this.parseRow(mapSystemModerationPluginRow(updatedRow));
      }
    }

    const normalizedSourceValue = Buffer.from(normalizedSource, 'utf8');
    const lockedRows = await this.selectForUpdate({
      tx: activeTx,
      skipLocked: false,
      buildQuery: (txDb) =>
        txDb
          .selectFrom(SystemModerationPluginTableName)
          .select(['_id'])
          .where(sqlOceanBaseVarbinaryEq('plugin_id', pluginId))
          .where(sqlOceanBaseVarbinaryEq('source', normalizedSource))
    });
    const existingId = lockedRows[0]?._id;
    if (existingId !== undefined) {
      await activeDb
        .updateTable(SystemModerationPluginTableName)
        .set(setFields)
        .where('_id', '=', existingId)
        .executeTakeFirst();

      const updatedRow = await this.fetchRowByIdFromExecutor(activeDb, existingId);
      if (updatedRow === undefined) {
        throw new DbRecordCorruptedError({
          table: SystemModerationPluginTableName,
          recordId: existingId,
          issues: [{ path: '_id', message: 'Row missing after moderation plugin update' }]
        });
      }
      return this.parseRow(mapSystemModerationPluginRow(updatedRow));
    }

    const id = createEntityId();
    try {
      await activeDb
        .insertInto(SystemModerationPluginTableName)
        .values({
          _id: id,
          plugin_id: normalizedPluginId,
          source: normalizedSourceValue,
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
    } catch (error) {
      if (
        this.isUniqueConflictOnKey({
          error,
          keyNames: ['fg_smp_plugin_source_uniq']
        })
      ) {
        throw new DbTransactionConflictError(
          error,
          `${SystemModerationPluginTableName} concurrent upsert conflict`
        );
      }
      return this.withUniqueConflict(() => Promise.reject(error), {
        table: SystemModerationPluginTableName
      });
    }

    const createdRow = await this.fetchRowByIdFromExecutor(activeDb, id);
    if (createdRow === undefined) {
      throw new DbRecordCorruptedError({
        table: SystemModerationPluginTableName,
        recordId: id,
        issues: [{ path: '_id', message: 'Row missing after moderation plugin insert' }]
      });
    }
    return this.parseRow(mapSystemModerationPluginRow(createdRow));
  }

  private async disableEnabledRowsInTx({
    exceptId,
    exceptDoc,
    now,
    activeDb,
    activeTx
  }: {
    exceptId?: string;
    exceptDoc?: Pick<SystemModerationPluginDomainDTO, '_id' | 'pluginId'>;
    now: Date;
    activeDb: Kysely<SystemModerationPluginDatabase>;
    activeTx: DbSession;
  }): Promise<number> {
    const resolvedExceptId = exceptDoc?._id ?? exceptId;

    const enabledRows = await this.selectForUpdate({
      tx: activeTx,
      skipLocked: false,
      buildQuery: (txDb) =>
        txDb
          .selectFrom(SystemModerationPluginTableName)
          .select(['_id', 'plugin_id', 'enabled', 'deleted', 'update_time'])
          .where('enabled', '=', 1)
    });

    if (enabledRows.length === 0) {
      return 0;
    }

    const exceptPluginId =
      exceptDoc !== undefined
        ? exceptDoc.pluginId
        : resolvedExceptId !== undefined
          ? await activeDb
              .selectFrom(SystemModerationPluginTableName)
              .select(['plugin_id'])
              .where('_id', '=', resolvedExceptId)
              .executeTakeFirst()
              .then((row) =>
                row !== undefined ? parseOceanBaseUtf8Binary(row.plugin_id) : undefined
              )
          : undefined;

    type DecodedEnabledRow = Pick<
      SystemModerationPluginRow,
      '_id' | 'enabled' | 'deleted' | 'update_time'
    > & { plugin_id: string };

    const activeByPluginId = new Map<string, DecodedEnabledRow[]>();
    for (const row of enabledRows) {
      if (row._id === resolvedExceptId) continue;
      if (!isActiveEnabledModerationRow(row)) continue;
      const rowPluginId = parseOceanBaseUtf8Binary(row.plugin_id);
      if (rowPluginId === exceptPluginId) continue;
      const decodedRow: DecodedEnabledRow = { ...row, plugin_id: rowPluginId };
      const group = activeByPluginId.get(rowPluginId);
      if (group !== undefined) {
        group.push(decodedRow);
      } else {
        activeByPluginId.set(rowPluginId, [decodedRow]);
      }
    }

    const canonicalRows: DecodedEnabledRow[] = [];
    for (const group of activeByPluginId.values()) {
      const canonical = pickCanonicalModerationRow(group);
      if (canonical !== undefined) {
        canonicalRows.push(canonical);
      }
    }

    let modifiedCount = 0;

    if (canonicalRows.length > 0) {
      const canonicalPluginIds = canonicalRows.map((row) => row.plugin_id);
      const peerRows: Array<{ _id: string; plugin_id: string; update_time: Date | null }> = [];
      for (const chunk of this.chunkBatch(canonicalPluginIds, 200)) {
        const chunkRows = await activeDb
          .selectFrom(SystemModerationPluginTableName)
          .select(['_id', 'plugin_id', 'update_time'])
          .where(sqlOceanBaseVarbinaryIn('plugin_id', chunk))
          .execute();
        for (const peer of chunkRows) {
          peerRows.push({
            _id: peer._id,
            plugin_id: parseOceanBaseUtf8Binary(peer.plugin_id),
            update_time: peer.update_time
          });
        }
      }

      for (const canonicalRow of canonicalRows) {
        const maxPeerTimeMs = findMaxPeerUpdateTimeMs(
          peerRows,
          (peer) => peer.plugin_id === canonicalRow.plugin_id && peer._id !== canonicalRow._id
        );
        const preservedUpdateTime = resolveOrderPreservingTime({ now, maxPeerTimeMs });
        const result = await activeDb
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

    const canonicalIdSet = new Set(canonicalRows.map((row) => row._id));
    const remainingIds = enabledRows
      .filter((row) => row._id !== resolvedExceptId && !canonicalIdSet.has(row._id))
      .map((row) => row._id);
    for (const chunk of this.chunkBatch(remainingIds, 200)) {
      const remainingResult = await activeDb
        .updateTable(SystemModerationPluginTableName)
        .set({ enabled: 0 })
        .where('_id', 'in', chunk)
        .where('enabled', '=', 1)
        .executeTakeFirst();
      modifiedCount += Number(remainingResult?.numChangedRows ?? 0n);
    }

    return modifiedCount;
  }

  async disableOthers({ exceptId, tx }: { exceptId: string; tx?: DbSession }): Promise<number> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedExceptId = this.normalizeId(EntityIdStringSchema.parse(exceptId));
    return writeTx.run((activeDb, activeTx) =>
      this.disableEnabledRowsInTx({
        exceptId: normalizedExceptId,
        now: new Date(),
        activeDb,
        activeTx
      })
    );
  }

  async disableAll({ tx }: { tx?: DbSession } = {}): Promise<number> {
    const writeTx = this.prepareWriteTx(tx);
    return writeTx.run((activeDb, activeTx) =>
      this.disableEnabledRowsInTx({
        now: new Date(),
        activeDb,
        activeTx
      })
    );
  }

  async enableSingle({
    data,
    tx
  }: {
    data: EnableSingleSystemModerationPluginWriteInput;
    tx?: DbSession;
  }): Promise<void> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = EnableSingleSystemModerationPluginWriteSchema.parse(data);
    const now = parsed.now ?? new Date();
    const explicitSource = parsed.source?.trim();

    await writeTx.run(async (activeDb, activeTx) => {
      let enabledDoc: SystemModerationPluginDomainDTO;
      if (explicitSource !== undefined && explicitSource.length > 0) {
        enabledDoc = await this.upsertWithSystemCompatInTx({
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
          activeDb,
          activeTx
        });
      } else {
        const candidates = await this.selectForUpdate({
          tx: activeTx,
          skipLocked: false,
          buildQuery: (txDb) =>
            txDb
              .selectFrom(SystemModerationPluginTableName)
              .select(SYSTEM_MODERATION_PLUGIN_COLUMNS)
              .where(sqlOceanBaseVarbinaryEq('plugin_id', parsed.pluginId))
              .orderBy('update_time', 'desc')
              .orderBy('_id', 'desc')
        });

        const target =
          candidates.find((row) => isActiveEnabledModerationRow(row)) ??
          candidates.find((row) => row.deleted !== 1) ??
          candidates[0];

        if (target !== undefined) {
          const enableNow = resolveOrderPreservingTime({
            now,
            maxPeerTimeMs: findMaxPeerUpdateTimeMs(candidates, (row) => row._id !== target._id)
          });
          await activeDb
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

          const updatedRow = await this.fetchRowByIdFromExecutor(activeDb, target._id);
          if (updatedRow === undefined) {
            throw new DbRecordCorruptedError({
              table: SystemModerationPluginTableName,
              recordId: target._id,
              issues: [{ path: '_id', message: 'Row missing after moderation plugin enable' }]
            });
          }
          enabledDoc = this.parseRow(mapSystemModerationPluginRow(updatedRow));
        } else {
          enabledDoc = await this.upsertWithSystemCompatInTx({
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
            activeDb,
            activeTx
          });
        }
      }

      await this.disableEnabledRowsInTx({
        exceptDoc: enabledDoc,
        now,
        activeDb,
        activeTx
      });
    });
  }

  async softDelete({
    data,
    tx
  }: {
    data: SoftDeleteSystemModerationPluginWriteInput;
    tx?: DbSession;
  }): Promise<SystemModerationPluginDomainDTO> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = SoftDeleteSystemModerationPluginWriteSchema.parse(data);
    const now = parsed.now ?? new Date();

    const setFields: ModerationMutationFields = {
      deleted: 1,
      enabled: 0,
      deleted_at: now,
      update_time: now
    };
    if (parsed.deletedByTmbId !== undefined) {
      setFields.deleted_by_tmb_id = sqlOceanBaseUtf8Bin(parsed.deletedByTmbId);
    }

    return writeTx.run((activeDb, activeTx) =>
      this.upsertWithSystemCompatInTx({
        pluginId: parsed.pluginId,
        source: parsed.source,
        setFields,
        trackDeletedAtWithNow: true,
        now,
        activeDb,
        activeTx
      })
    );
  }

  async restoreDeleted({
    data,
    tx
  }: {
    data: RestoreSystemModerationPluginWriteInput;
    tx?: DbSession;
  }): Promise<number> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = RestoreSystemModerationPluginWriteSchema.parse(data);
    const dedupedIds = dedupeNonEmptyStrings(parsed.pluginIds);
    if (dedupedIds.length === 0) {
      return 0;
    }

    const normalizedSource = normalizeModerationPluginSource(parsed.source);
    const now = parsed.now ?? new Date();
    let modifiedCount = 0;

    for (const chunk of this.chunkBatch(dedupedIds)) {
      let query = writeTx.executor
        .updateTable(SystemModerationPluginTableName)
        .set({
          deleted: 0,
          enabled: 0,
          deleted_at: null,
          deleted_by_tmb_id: null,
          update_time: now
        })
        .where(sqlOceanBaseVarbinaryIn('plugin_id', chunk))
        .where('deleted', '=', 1);

      if (normalizedSource === DEFAULT_MODERATION_PLUGIN_SOURCE) {
        query = query.where(sqlOceanBaseVarbinaryIn('source', SYSTEM_SOURCE_ALIASES));
      } else {
        query = query.where(sqlOceanBaseVarbinaryEq('source', normalizedSource));
      }

      const result = await query.executeTakeFirst();
      modifiedCount += Number(result?.numChangedRows ?? 0n);
    }

    return modifiedCount;
  }
}
