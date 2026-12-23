import {
  sql,
  type Kysely,
  type RawBuilder,
  type Selectable,
  type SelectQueryBuilder
} from 'kysely';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import {
  SYSTEM_INSTANCE_CONFIG_SCOPES,
  type SystemInstanceConfigDomainKey,
  type SystemInstanceConfigScopeKey
} from '@fastgpt/global/common/system/config/schema';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbTransactionConflictError,
  DbUniqueConflictError,
  isDbUniqueConflictError
} from '../../../errors';
import {
  OceanBaseRepositoryBase,
  decodeOceanBaseThreeStateJson,
  sqlOceanBaseJson,
  sqlOceanBaseUtf8Bin,
  sqlOceanBaseVarbinaryEq,
  sqlOceanBaseVarbinaryIn
} from '../../../oceanbase/base';
import { dedupeNonEmptyStrings } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  CompareAndSetOverridesByRevisionWriteSchema,
  CreateSystemInstanceConfigWriteSchema,
  EnsureFixedFieldIfMissingWriteSchema,
  SystemInstanceConfigDomainReadSchema,
  SystemInstanceConfigOverridesReadSchema,
  SystemInstanceConfigRawDocReadSchema,
  SystemInstanceConfigScopeVersionReadSchema,
  UpdateDomainByRevisionCasWriteSchema,
  UpsertDomainOverridesWriteSchema,
  isValidOverrideDotPath,
  type CompareAndSetOverridesByRevisionWriteInput,
  type CreateSystemInstanceConfigWriteInput,
  type EnsureFixedFieldIfMissingWriteInput,
  type SystemInstanceConfigDomainDTO,
  type SystemInstanceConfigOverridesDTO,
  type SystemInstanceConfigRawDocDTO,
  type SystemInstanceConfigRepository,
  type SystemInstanceConfigScopeVersionDTO,
  type UpdateDomainByRevisionCasWriteInput,
  type UpsertDomainOverridesWriteInput
} from '../repo.type';
import {
  SystemInstanceConfigTableName,
  type SystemInstanceConfigDatabase,
  type SystemInstanceConfigTable
} from './table';

type SystemInstanceConfigRow = Omit<
  Selectable<SystemInstanceConfigTable>,
  'domain_uniq_key' | 'legacy_id_uniq_key'
> & {
  overrides_json_type: unknown;
  explicit_default_paths_json_type: unknown;
  updated_by_json_type: unknown;
};

const SYSTEM_INSTANCE_CONFIG_COLUMNS = [
  '_id',
  'legacy_id',
  'domain',
  'schema_version',
  'revision',
  'overrides',
  'explicit_default_paths',
  'updated_by',
  'created_at',
  'updated_at'
] as const;

const SYSTEM_INSTANCE_CONFIG_SELECT_COLUMNS = [
  ...SYSTEM_INSTANCE_CONFIG_COLUMNS,
  sql<string | null>`JSON_TYPE(overrides)`.as('overrides_json_type'),
  sql<string | null>`JSON_TYPE(explicit_default_paths)`.as('explicit_default_paths_json_type'),
  sql<string | null>`JSON_TYPE(updated_by)`.as('updated_by_json_type')
] as const;

const SYSTEM_INSTANCE_CONFIG_VERSION_COLUMNS = ['_id', 'legacy_id', 'domain', 'revision'] as const;

const SYSTEM_INSTANCE_CONFIG_OVERRIDES_COLUMNS = [
  '_id',
  'legacy_id',
  'domain',
  'revision',
  'overrides'
] as const;

const SYSTEM_INSTANCE_CONFIG_OVERRIDES_SELECT_COLUMNS = [
  ...SYSTEM_INSTANCE_CONFIG_OVERRIDES_COLUMNS,
  sql<string | null>`JSON_TYPE(overrides)`.as('overrides_json_type')
] as const;

const RESERVED_OVERRIDE_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

/** 规范 24-hex 主键直接存 `_id`，历史非 24-hex 字符串身份存 `legacy_id` 并在映射边界还原。 */
type SystemInstanceConfigIdLookup = {
  value: string;
  legacy: boolean;
};

const resolveDisplayId = (
  row: Pick<SystemInstanceConfigRow, '_id' | 'legacy_id'> & { legacy_id?: string | null }
): string => row.legacy_id ?? row._id;

const decodeRowOverrides = (
  row: Pick<SystemInstanceConfigRow, 'overrides'> & { overrides_json_type: unknown }
): unknown => decodeOceanBaseThreeStateJson(row.overrides, row.overrides_json_type);

const mapSystemInstanceConfigRow = (row: SystemInstanceConfigRow) => ({
  _id: resolveDisplayId(row),
  domain: row.domain,
  schemaVersion: row.schema_version,
  revision: row.revision,
  overrides: decodeRowOverrides(row),
  explicitDefaultPaths: decodeOceanBaseThreeStateJson(
    row.explicit_default_paths,
    row.explicit_default_paths_json_type
  ),
  updatedBy: decodeOceanBaseThreeStateJson(row.updated_by, row.updated_by_json_type),
  createdAt: row.created_at,
  updatedAt: row.updated_at
});

const mapOverridesRow = (
  row: Pick<SystemInstanceConfigRow, '_id' | 'legacy_id' | 'domain' | 'revision' | 'overrides'> & {
    legacy_id?: string | null;
    overrides_json_type: unknown;
  }
) => ({
  _id: resolveDisplayId(row),
  domain: row.domain,
  revision: row.revision,
  overrides: decodeRowOverrides(row)
});

const mapScopeVersionRow = (
  row: Pick<SystemInstanceConfigRow, '_id' | 'legacy_id' | 'domain' | 'revision'> & {
    legacy_id?: string | null;
  }
) => ({
  _id: resolveDisplayId(row),
  domain: row.domain,
  revision: row.revision
});

const toOverrideDotSegments = (rawKey: string): string[] => {
  if (!isValidOverrideDotPath(rawKey)) {
    throw new DbConfigurationError(`Invalid override dot-path key: ${rawKey}`);
  }
  const stripped = rawKey.startsWith('overrides.') ? rawKey.slice('overrides.'.length) : rawKey;
  return stripped.split('.');
};

const clonePlainRecord = (value: Record<string, unknown>): Record<string, unknown> => {
  const cloned: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (RESERVED_OVERRIDE_PATH_SEGMENTS.has(key)) {
      continue;
    }
    if (isPlainRecord(entry)) {
      cloned[key] = clonePlainRecord(entry);
    } else if (Array.isArray(entry)) {
      cloned[key] = [...entry];
    } else {
      cloned[key] = entry;
    }
  }
  return cloned;
};

const createOverridePathConflictError = ({
  recordId,
  rawKey,
  segment
}: {
  recordId: string;
  rawKey: string;
  segment?: string;
}): DbRecordCorruptedError =>
  new DbRecordCorruptedError({
    table: SystemInstanceConfigTableName,
    recordId,
    issues: [
      {
        path: 'overrides',
        message: segment
          ? `Cannot apply override patch "${rawKey}": existing intermediate "${segment}" is not a plain object`
          : `Cannot apply override patch "${rawKey}": existing overrides root is not a plain object`
      }
    ]
  });

const hasOverrideDotPath = (rawOverrides: unknown, rawKey: string): boolean => {
  const segments = toOverrideDotSegments(rawKey);
  let cursor: unknown = rawOverrides;
  for (const segment of segments) {
    if (!isPlainRecord(cursor) || !Object.hasOwn(cursor, segment)) {
      return false;
    }
    cursor = cursor[segment];
  }
  return true;
};

const setOverrideDotPath = ({
  root,
  rawKey,
  value,
  recordId
}: {
  root: Record<string, unknown>;
  rawKey: string;
  value: unknown;
  recordId: string;
}): void => {
  const segments = toOverrideDotSegments(rawKey);
  let cursor: Record<string, unknown> = root;
  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index]!;
    if (!Object.hasOwn(cursor, segment)) {
      const next: Record<string, unknown> = {};
      cursor[segment] = next;
      cursor = next;
      continue;
    }
    const existing = cursor[segment];
    if (!isPlainRecord(existing)) {
      throw createOverridePathConflictError({ recordId, rawKey, segment });
    }
    cursor = existing;
  }
  cursor[segments[segments.length - 1]!] = value;
};

const unsetOverrideDotPath = (root: Record<string, unknown>, rawKey: string): void => {
  const segments = toOverrideDotSegments(rawKey);
  let cursor: Record<string, unknown> = root;
  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index]!;
    if (!Object.hasOwn(cursor, segment)) {
      return;
    }
    const next = cursor[segment];
    if (!isPlainRecord(next)) {
      return;
    }
    cursor = next;
  }
  delete cursor[segments[segments.length - 1]!];
};

/**
 * 对既有 `overrides` 应用 dot-path 局部更新/删除：
 * - 路径缺失（根或中间对象键不存在）时按 MongoDB `$set` 语义创建对象；
 * - 已存在根或中间节点为非对象（含 null/数组/标量）时按 MongoDB 28（PathNotViable）语义 fail-closed 拒绝写入，
 *   绝不静默替换为 `{}` 覆盖历史脏配置；
 * - 仅 `$unset` 且根为缺失（undefined）或非对象时保持原值不变（与 MongoDB `$unset` 对齐，不把缺失写成 `{}`）。
 */
const applyOverridePatchAndUnset = ({
  baseOverrides,
  patchEntries,
  unsetOverrideKeys,
  recordId
}: {
  baseOverrides: unknown;
  patchEntries?: Record<string, unknown>;
  unsetOverrideKeys?: readonly string[];
  recordId: string;
}): unknown => {
  const patchKeys = patchEntries ? Object.keys(patchEntries) : [];
  const unsetKeys = unsetOverrideKeys ?? [];

  if (patchKeys.length === 0) {
    if (unsetKeys.length === 0) {
      return baseOverrides;
    }
    if (baseOverrides === undefined) {
      // 仅删除路径不创建 `overrides`：缺失状态保持 undefined，由调用方省略该列写入。
      return undefined;
    }
    if (!isPlainRecord(baseOverrides)) {
      return baseOverrides;
    }
    const next = clonePlainRecord(baseOverrides);
    for (const key of unsetKeys) {
      unsetOverrideDotPath(next, key);
    }
    return next;
  }

  let next: Record<string, unknown>;
  if (baseOverrides === undefined) {
    next = {};
  } else if (!isPlainRecord(baseOverrides)) {
    throw createOverridePathConflictError({ recordId, rawKey: patchKeys[0]! });
  } else {
    next = clonePlainRecord(baseOverrides);
  }

  for (const [key, value] of Object.entries(patchEntries!)) {
    setOverrideDotPath({ root: next, rawKey: key, value, recordId });
  }
  for (const key of unsetKeys) {
    unsetOverrideDotPath(next, key);
  }
  return next;
};

/** SystemInstanceConfig 仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseSystemInstanceConfigRepository
  extends OceanBaseRepositoryBase<
    SystemInstanceConfigDatabase,
    typeof SystemInstanceConfigTableName,
    typeof SystemInstanceConfigDomainReadSchema
  >
  implements SystemInstanceConfigRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: SystemInstanceConfigTableName,
      readSchema: SystemInstanceConfigDomainReadSchema,
      runtime
    });
  }

  private resolveIdLookup(rawId: string): SystemInstanceConfigIdLookup {
    const normalized = this.tryNormalizeId(rawId);
    if (normalized !== null) {
      return { value: normalized, legacy: false };
    }
    return { value: rawId, legacy: true };
  }

  private buildInsertIdentity(idLookup?: SystemInstanceConfigIdLookup): {
    physicalId: string;
    legacyId: RawBuilder<string> | null;
  } {
    if (idLookup === undefined) {
      return { physicalId: createEntityId(), legacyId: null };
    }
    if (!idLookup.legacy) {
      return { physicalId: idLookup.value, legacyId: null };
    }
    return { physicalId: createEntityId(), legacyId: sqlOceanBaseUtf8Bin(idLookup.value) };
  }

  private applyIdLookupWhere<TRow>(
    query: SelectQueryBuilder<
      SystemInstanceConfigDatabase,
      typeof SystemInstanceConfigTableName,
      TRow
    >,
    idLookup: SystemInstanceConfigIdLookup
  ): SelectQueryBuilder<SystemInstanceConfigDatabase, typeof SystemInstanceConfigTableName, TRow> {
    return idLookup.legacy
      ? query.where(sqlOceanBaseVarbinaryEq('legacy_id_uniq_key', idLookup.value))
      : query.where('_id', '=', idLookup.value);
  }

  private async fetchDomainFromExecutor(
    executor: Kysely<SystemInstanceConfigDatabase>,
    domain: SystemInstanceConfigScopeKey
  ): Promise<SystemInstanceConfigDomainDTO | null> {
    const row = await executor
      .selectFrom(SystemInstanceConfigTableName)
      .select(SYSTEM_INSTANCE_CONFIG_SELECT_COLUMNS)
      .where(sqlOceanBaseVarbinaryEq('domain_uniq_key', domain))
      .executeTakeFirst();
    return this.parseNullable(row ? mapSystemInstanceConfigRow(row) : null);
  }

  async findByDomain({
    domain,
    tx
  }: {
    domain: SystemInstanceConfigScopeKey;
    tx?: DbSession;
  }): Promise<SystemInstanceConfigDomainDTO | null> {
    const db = this.readDb({ tx });
    const row = await db
      .selectFrom(SystemInstanceConfigTableName)
      .select(SYSTEM_INSTANCE_CONFIG_SELECT_COLUMNS)
      .where(sqlOceanBaseVarbinaryEq('domain_uniq_key', domain))
      .executeTakeFirst();

    return this.parseNullable(row ? mapSystemInstanceConfigRow(row) : null);
  }

  async findOverridesByDomain({
    domain,
    tx
  }: {
    domain: SystemInstanceConfigScopeKey;
    tx?: DbSession;
  }): Promise<SystemInstanceConfigOverridesDTO | null> {
    const db = this.readDb({ tx });
    const row = await db
      .selectFrom(SystemInstanceConfigTableName)
      .select(SYSTEM_INSTANCE_CONFIG_OVERRIDES_SELECT_COLUMNS)
      .where(sqlOceanBaseVarbinaryEq('domain_uniq_key', domain))
      .executeTakeFirst();

    return this.parseNullable(
      row ? mapOverridesRow(row) : null,
      SystemInstanceConfigOverridesReadSchema
    );
  }

  async findOverridesByDomains({
    domains,
    tx
  }: {
    domains: readonly SystemInstanceConfigScopeKey[];
    tx?: DbSession;
  }): Promise<SystemInstanceConfigOverridesDTO[]> {
    const db = this.readDb({ tx });
    const deduped = dedupeNonEmptyStrings(domains);
    if (deduped.length === 0) {
      return [];
    }

    const rows = await db
      .selectFrom(SystemInstanceConfigTableName)
      .select(SYSTEM_INSTANCE_CONFIG_OVERRIDES_SELECT_COLUMNS)
      .where(sqlOceanBaseVarbinaryIn('domain_uniq_key', deduped))
      .limit(SYSTEM_INSTANCE_CONFIG_SCOPES.length)
      .execute();

    return rows.map((row) =>
      this.parseRow(mapOverridesRow(row), SystemInstanceConfigOverridesReadSchema)
    );
  }

  async findAllScopes({ tx }: { tx?: DbSession } = {}): Promise<
    SystemInstanceConfigOverridesDTO[]
  > {
    const db = this.readDb({ tx });
    const rows = await db
      .selectFrom(SystemInstanceConfigTableName)
      .select(SYSTEM_INSTANCE_CONFIG_OVERRIDES_SELECT_COLUMNS)
      .where(sqlOceanBaseVarbinaryIn('domain_uniq_key', SYSTEM_INSTANCE_CONFIG_SCOPES))
      .limit(SYSTEM_INSTANCE_CONFIG_SCOPES.length)
      .execute();

    return rows.map((row) =>
      this.parseRow(mapOverridesRow(row), SystemInstanceConfigOverridesReadSchema)
    );
  }

  async findScopeVersions({
    domains,
    tx
  }: {
    domains?: readonly SystemInstanceConfigScopeKey[];
    tx?: DbSession;
  } = {}): Promise<SystemInstanceConfigScopeVersionDTO[]> {
    const db = this.readDb({ tx });
    const targetDomains =
      domains && domains.length > 0
        ? dedupeNonEmptyStrings(domains)
        : [...SYSTEM_INSTANCE_CONFIG_SCOPES];
    if (targetDomains.length === 0) {
      return [];
    }

    const rows = await db
      .selectFrom(SystemInstanceConfigTableName)
      .select(SYSTEM_INSTANCE_CONFIG_VERSION_COLUMNS)
      .where(sqlOceanBaseVarbinaryIn('domain_uniq_key', targetDomains))
      .limit(SYSTEM_INSTANCE_CONFIG_SCOPES.length)
      .execute();

    return rows.map((row) =>
      this.parseRow(mapScopeVersionRow(row), SystemInstanceConfigScopeVersionReadSchema)
    );
  }

  async createDomainConfig({
    data,
    tx
  }: {
    data: CreateSystemInstanceConfigWriteInput;
    tx?: DbSession;
  }): Promise<SystemInstanceConfigDomainDTO> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = CreateSystemInstanceConfigWriteSchema.parse(data);
    const id = createEntityId();
    const now = new Date();
    const createdAt = parsed.createdAt ?? now;
    const updatedAt = parsed.updatedAt ?? createdAt;
    const revision = parsed.revision ?? 1;
    const schemaVersion = parsed.schemaVersion ?? 1;

    await this.withUniqueConflict(
      () =>
        writeTx.executor
          .insertInto(SystemInstanceConfigTableName)
          .values({
            _id: id,
            legacy_id: null,
            domain: parsed.domain,
            schema_version: schemaVersion,
            revision,
            overrides: sqlOceanBaseJson(parsed.overrides),
            explicit_default_paths: sqlOceanBaseJson(parsed.explicitDefaultPaths),
            updated_by: parsed.updatedBy !== undefined ? sqlOceanBaseJson(parsed.updatedBy) : null,
            created_at: createdAt,
            updated_at: updatedAt
          })
          .executeTakeFirst(),
      {
        table: SystemInstanceConfigTableName,
        constraint: 'fg_sys_cfg_domain_uniq'
      }
    );

    return this.parseRow({
      _id: id,
      domain: parsed.domain,
      schemaVersion,
      revision,
      overrides: parsed.overrides,
      explicitDefaultPaths: parsed.explicitDefaultPaths,
      updatedBy: parsed.updatedBy,
      createdAt,
      updatedAt
    });
  }

  async initializeAllDomainsIfEmpty({
    documents,
    totalDomainCount,
    tx
  }: {
    documents: readonly CreateSystemInstanceConfigWriteInput[];
    totalDomainCount: number;
    tx?: DbSession;
  }): Promise<{ createdDomains: SystemInstanceConfigDomainKey[] }> {
    const writeTx = this.prepareWriteTx(tx);
    const db = writeTx.executor;
    const parsedDocs = documents.map((item) => CreateSystemInstanceConfigWriteSchema.parse(item));
    const targetDomains = parsedDocs.map((item) => item.domain);
    if (targetDomains.length === 0) {
      return { createdDomains: [] };
    }

    const existingCountRow = await db
      .selectFrom(SystemInstanceConfigTableName)
      .select((eb) => eb.fn.countAll<number | string>().as('cnt'))
      .where(sqlOceanBaseVarbinaryIn('domain_uniq_key', targetDomains))
      .executeTakeFirst();
    if (Number(existingCountRow?.cnt ?? 0) > 0) {
      return { createdDomains: [] };
    }

    try {
      await this.insertChunked({
        rows: parsedDocs.map((item) => ({
          _id: createEntityId(),
          legacy_id: null,
          domain: item.domain,
          schema_version: item.schemaVersion ?? null,
          revision: item.revision ?? null,
          overrides: sqlOceanBaseJson(item.overrides),
          explicit_default_paths: sqlOceanBaseJson(item.explicitDefaultPaths),
          updated_by: item.updatedBy !== undefined ? sqlOceanBaseJson(item.updatedBy) : null,
          created_at: item.createdAt ?? null,
          updated_at: item.updatedAt ?? null
        })),
        constraint: 'fg_sys_cfg_domain_uniq',
        tx
      });

      return {
        createdDomains: parsedDocs.map((item) => item.domain as SystemInstanceConfigDomainKey)
      };
    } catch (error) {
      if (isDbUniqueConflictError(error)) {
        if (tx !== undefined) {
          throw new DbTransactionConflictError(
            error,
            'system_instance_configs concurrent initialization conflict inside transaction'
          );
        }
        const committedCountRow = await db
          .selectFrom(SystemInstanceConfigTableName)
          .select((eb) => eb.fn.countAll<number | string>().as('cnt'))
          .where(sqlOceanBaseVarbinaryIn('domain_uniq_key', targetDomains))
          .executeTakeFirst();
        if (Number(committedCountRow?.cnt ?? 0) === totalDomainCount) {
          return { createdDomains: [] };
        }
      }
      throw error;
    }
  }

  async updateDomainByRevisionCas({
    data,
    tx
  }: {
    data: UpdateDomainByRevisionCasWriteInput;
    tx?: DbSession;
  }): Promise<SystemInstanceConfigDomainDTO | null> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = UpdateDomainByRevisionCasWriteSchema.parse(data);
    const now = parsed.now ?? new Date();

    let normalizedId: string | undefined;
    if (parsed.id !== undefined) {
      const checkedId = this.tryNormalizeId(parsed.id);
      if (checkedId === null) {
        return null;
      }
      normalizedId = checkedId;
    }

    return writeTx.run(async (activeDb) => {
      let query = activeDb
        .updateTable(SystemInstanceConfigTableName)
        .set({
          overrides: sqlOceanBaseJson(parsed.overrides),
          explicit_default_paths: sqlOceanBaseJson(parsed.explicitDefaultPaths),
          updated_at: now,
          ...(parsed.updatedBy !== undefined
            ? { updated_by: sqlOceanBaseJson(parsed.updatedBy) }
            : {}),
          revision: sql<number>`COALESCE(\`revision\`, 0) + 1`
        })
        .where(sqlOceanBaseVarbinaryEq('domain_uniq_key', parsed.domain))
        .where('revision', '=', parsed.expectedRevision);

      if (normalizedId !== undefined) {
        query = query.where('_id', '=', normalizedId);
      }

      const result = await query.executeTakeFirst();
      if (Number(result?.numUpdatedRows ?? 0n) === 0) {
        return null;
      }

      return this.fetchDomainFromExecutor(activeDb, parsed.domain);
    });
  }

  async upsertDomainOverrides({
    data,
    tx
  }: {
    data: UpsertDomainOverridesWriteInput;
    tx?: DbSession;
  }): Promise<SystemInstanceConfigDomainDTO | null> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = UpsertDomainOverridesWriteSchema.parse(data);
    const idLookup =
      parsed.fixedId !== undefined ? this.resolveIdLookup(parsed.fixedId) : undefined;

    return writeTx.run(async (activeDb, activeTx) => {
      const now = new Date();

      const lockedRows = await this.selectForUpdate({
        tx: activeTx,
        skipLocked: false,
        buildQuery: (txDb) => {
          const base = txDb
            .selectFrom(SystemInstanceConfigTableName)
            .select(SYSTEM_INSTANCE_CONFIG_SELECT_COLUMNS)
            .where(sqlOceanBaseVarbinaryEq('domain_uniq_key', parsed.domain));
          return idLookup === undefined ? base : this.applyIdLookupWhere(base, idLookup);
        }
      });

      const existing = lockedRows[0];
      if (existing !== undefined) {
        const nextOverrides =
          parsed.mode === 'replace'
            ? (parsed.overrides ?? {})
            : applyOverridePatchAndUnset({
                baseOverrides: decodeRowOverrides(existing),
                patchEntries: parsed.patchEntries,
                unsetOverrideKeys: parsed.unsetOverrideKeys,
                recordId: existing._id
              });

        await activeDb
          .updateTable(SystemInstanceConfigTableName)
          .set({
            ...(nextOverrides !== undefined ? { overrides: sqlOceanBaseJson(nextOverrides) } : {}),
            updated_at: now,
            ...(parsed.updatedBy !== undefined
              ? { updated_by: sqlOceanBaseJson(parsed.updatedBy) }
              : {}),
            revision: sql<number>`COALESCE(\`revision\`, 0) + 1`
          })
          .where('_id', '=', existing._id)
          .executeTakeFirst();

        return this.fetchDomainFromExecutor(activeDb, parsed.domain);
      }

      if (!parsed.upsertIfMissing) {
        return null;
      }

      const initialOverrides =
        parsed.mode === 'replace'
          ? (parsed.overrides ?? {})
          : applyOverridePatchAndUnset({
              baseOverrides: undefined,
              patchEntries: parsed.patchEntries,
              unsetOverrideKeys: parsed.unsetOverrideKeys,
              recordId: idLookup?.value ?? 'new'
            });
      const insertIdentity = this.buildInsertIdentity(idLookup);

      try {
        await activeDb
          .insertInto(SystemInstanceConfigTableName)
          .values({
            _id: insertIdentity.physicalId,
            legacy_id: insertIdentity.legacyId,
            domain: parsed.domain,
            schema_version: 1,
            revision: 1,
            overrides: initialOverrides !== undefined ? sqlOceanBaseJson(initialOverrides) : null,
            explicit_default_paths: sqlOceanBaseJson([]),
            updated_by: parsed.updatedBy !== undefined ? sqlOceanBaseJson(parsed.updatedBy) : null,
            created_at: now,
            updated_at: now
          })
          .executeTakeFirst();

        return this.fetchDomainFromExecutor(activeDb, parsed.domain);
      } catch (error) {
        if (isDbUniqueConflictError(error)) {
          if (idLookup !== undefined) {
            const conflictingDomainRow = await activeDb
              .selectFrom(SystemInstanceConfigTableName)
              .select(['_id', 'legacy_id', 'domain'])
              .where(sqlOceanBaseVarbinaryEq('domain_uniq_key', parsed.domain))
              .executeTakeFirst();
            if (conflictingDomainRow !== undefined) {
              const sameIdentity = resolveDisplayId(conflictingDomainRow) === idLookup.value;
              if (!sameIdentity) {
                throw new DbUniqueConflictError({
                  table: SystemInstanceConfigTableName,
                  constraint: 'fg_sys_cfg_domain_uniq',
                  cause: error
                });
              }
            }

            const conflictingIdentityRow = idLookup.legacy
              ? await activeDb
                  .selectFrom(SystemInstanceConfigTableName)
                  .select(['_id', 'legacy_id', 'domain'])
                  .where(sqlOceanBaseVarbinaryEq('legacy_id_uniq_key', idLookup.value))
                  .executeTakeFirst()
              : await activeDb
                  .selectFrom(SystemInstanceConfigTableName)
                  .select(['_id', 'legacy_id', 'domain'])
                  .where('_id', '=', idLookup.value)
                  .executeTakeFirst();
            if (conflictingIdentityRow && conflictingIdentityRow.domain !== parsed.domain) {
              throw new DbUniqueConflictError({
                table: SystemInstanceConfigTableName,
                cause: error
              });
            }
          }

          if (
            this.isUniqueConflictOnKey({
              error,
              keyNames: ['fg_sys_cfg_domain_uniq', 'fg_sys_cfg_legacy_uniq', 'PRIMARY']
            })
          ) {
            throw new DbTransactionConflictError(
              error,
              `${SystemInstanceConfigTableName} concurrent upsertDomainOverrides race`
            );
          }
          return this.withUniqueConflict(() => Promise.reject(error), {
            table: SystemInstanceConfigTableName,
            constraint: 'fg_sys_cfg_domain_uniq'
          });
        }
        throw error;
      }
    });
  }

  async ensureFixedFieldIfMissing({
    data,
    tx
  }: {
    data: EnsureFixedFieldIfMissingWriteInput;
    tx?: DbSession;
  }): Promise<SystemInstanceConfigDomainDTO | null> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = EnsureFixedFieldIfMissingWriteSchema.parse(data);
    const targetIdLookup = this.resolveIdLookup(parsed.id);

    return writeTx.run(async (activeDb, activeTx) => {
      const now = new Date();

      const lockedRows = await this.selectForUpdate({
        tx: activeTx,
        skipLocked: false,
        buildQuery: (txDb) =>
          this.applyIdLookupWhere(
            txDb
              .selectFrom(SystemInstanceConfigTableName)
              .select(SYSTEM_INSTANCE_CONFIG_SELECT_COLUMNS)
              .where(sqlOceanBaseVarbinaryEq('domain_uniq_key', parsed.domain)),
            targetIdLookup
          )
      });

      const existing = lockedRows[0];
      if (existing !== undefined) {
        if (hasOverrideDotPath(decodeRowOverrides(existing), parsed.overrideKey)) {
          throw new DbUniqueConflictError({
            table: SystemInstanceConfigTableName,
            constraint: 'fg_sys_cfg_domain_uniq'
          });
        }

        const nextOverrides = applyOverridePatchAndUnset({
          baseOverrides: decodeRowOverrides(existing),
          patchEntries: { [parsed.overrideKey]: parsed.value },
          recordId: existing._id
        });
        await activeDb
          .updateTable(SystemInstanceConfigTableName)
          .set({
            overrides: sqlOceanBaseJson(nextOverrides),
            updated_at: now,
            revision: sql<number>`COALESCE(\`revision\`, 0) + 1`
          })
          .where('_id', '=', existing._id)
          .executeTakeFirst();

        return this.fetchDomainFromExecutor(activeDb, parsed.domain);
      }

      const insertIdentity = this.buildInsertIdentity(targetIdLookup);
      const initialOverrides = applyOverridePatchAndUnset({
        baseOverrides: {},
        patchEntries: { [parsed.overrideKey]: parsed.value },
        recordId: insertIdentity.physicalId
      });

      await this.withUniqueConflict(
        () =>
          activeDb
            .insertInto(SystemInstanceConfigTableName)
            .values({
              _id: insertIdentity.physicalId,
              legacy_id: insertIdentity.legacyId,
              domain: parsed.domain,
              schema_version: 1,
              revision: 1,
              overrides: sqlOceanBaseJson(initialOverrides),
              explicit_default_paths: sqlOceanBaseJson([]),
              updated_by: null,
              created_at: now,
              updated_at: now
            })
            .executeTakeFirst(),
        {
          table: SystemInstanceConfigTableName,
          constraint: 'fg_sys_cfg_domain_uniq'
        }
      );

      return this.fetchDomainFromExecutor(activeDb, parsed.domain);
    });
  }

  async compareAndSetOverridesByRevision({
    data,
    tx
  }: {
    data: CompareAndSetOverridesByRevisionWriteInput;
    tx?: DbSession;
  }): Promise<{ matchedCount: number; upsertedCount: number }> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = CompareAndSetOverridesByRevisionWriteSchema.parse(data);
    const rawTargetId = parsed.id ?? parsed.fixedInsertId;
    const targetIdLookup =
      rawTargetId !== undefined ? this.resolveIdLookup(rawTargetId) : undefined;

    return writeTx.run(async (activeDb, activeTx) => {
      const now = new Date();

      const lockedRows = await this.selectForUpdate({
        tx: activeTx,
        skipLocked: false,
        buildQuery: (txDb) => {
          const base = txDb
            .selectFrom(SystemInstanceConfigTableName)
            .select(SYSTEM_INSTANCE_CONFIG_SELECT_COLUMNS)
            .where(sqlOceanBaseVarbinaryEq('domain_uniq_key', parsed.domain));
          const scoped =
            targetIdLookup === undefined ? base : this.applyIdLookupWhere(base, targetIdLookup);
          return parsed.matchMissingRevision
            ? scoped.where('revision', 'is', null)
            : parsed.expectedRevision !== undefined
              ? scoped.where('revision', '=', parsed.expectedRevision)
              : scoped;
        }
      });

      const matched = lockedRows[0];
      if (matched !== undefined) {
        const nextOverrides = applyOverridePatchAndUnset({
          baseOverrides: decodeRowOverrides(matched),
          patchEntries: parsed.setEntries,
          unsetOverrideKeys: parsed.unsetOverrideKeys,
          recordId: matched._id
        });

        await activeDb
          .updateTable(SystemInstanceConfigTableName)
          .set({
            ...(nextOverrides !== undefined ? { overrides: sqlOceanBaseJson(nextOverrides) } : {}),
            updated_at: now,
            revision: sql<number>`COALESCE(\`revision\`, 0) + 1`
          })
          .where('_id', '=', matched._id)
          .executeTakeFirst();

        return { matchedCount: 1, upsertedCount: 0 };
      }

      if (!parsed.upsertOnInsert) {
        return { matchedCount: 0, upsertedCount: 0 };
      }

      const insertIdentity = this.buildInsertIdentity(targetIdLookup);
      const initialOverrides = applyOverridePatchAndUnset({
        baseOverrides: undefined,
        patchEntries: parsed.setEntries,
        unsetOverrideKeys: parsed.unsetOverrideKeys,
        recordId: insertIdentity.physicalId
      });

      await this.withUniqueConflict(
        () =>
          activeDb
            .insertInto(SystemInstanceConfigTableName)
            .values({
              _id: insertIdentity.physicalId,
              legacy_id: insertIdentity.legacyId,
              domain: parsed.domain,
              schema_version: 1,
              revision: 1,
              overrides: initialOverrides !== undefined ? sqlOceanBaseJson(initialOverrides) : null,
              explicit_default_paths: sqlOceanBaseJson([]),
              updated_by: null,
              created_at: now,
              updated_at: now
            })
            .executeTakeFirst(),
        {
          table: SystemInstanceConfigTableName,
          constraint: 'fg_sys_cfg_domain_uniq'
        }
      );

      return { matchedCount: 0, upsertedCount: 1 };
    });
  }

  async findRawByDomain({
    domain,
    includeStringIdFallback = false,
    tx
  }: {
    domain: string;
    includeStringIdFallback?: boolean;
    tx?: DbSession;
  }): Promise<SystemInstanceConfigRawDocDTO | null> {
    const db = this.readDb({ tx });
    const domainRow = await db
      .selectFrom(SystemInstanceConfigTableName)
      .select(SYSTEM_INSTANCE_CONFIG_SELECT_COLUMNS)
      .where(sqlOceanBaseVarbinaryEq('domain_uniq_key', domain))
      .executeTakeFirst();
    if (domainRow !== undefined) {
      return this.parseNullable(
        mapSystemInstanceConfigRow(domainRow),
        SystemInstanceConfigRawDocReadSchema
      );
    }

    if (!includeStringIdFallback) {
      return null;
    }

    // 回退仅针对历史字符串 `_id`（在 OceanBase 中无损保存于 `legacy_id`）：
    // 由于 `legacy_id_uniq_key` 生成列为 `COALESCE(legacy_id, _id)`，必须同时限定 `legacy_id IS NOT NULL`，
    // 避免普通 24-hex 物理主键被 `domain` 参数错误命中（对齐 MongoDB 普通行 ObjectId `_id` 与字符串不匹配的语义）。
    const fallbackRow = await db
      .selectFrom(SystemInstanceConfigTableName)
      .select(SYSTEM_INSTANCE_CONFIG_SELECT_COLUMNS)
      .where(sqlOceanBaseVarbinaryEq('legacy_id_uniq_key', domain))
      .where('legacy_id', 'is not', null)
      .executeTakeFirst();

    return this.parseNullable(
      fallbackRow ? mapSystemInstanceConfigRow(fallbackRow) : null,
      SystemInstanceConfigRawDocReadSchema
    );
  }

  async ensureDomainUniqueIndex(): Promise<void> {
    this.assertRuntimeOpen(`ensure indexes on OceanBase table "${this.tableName}"`);
  }
}
