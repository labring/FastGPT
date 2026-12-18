import { sql, type Kysely, type Selectable } from 'kysely';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import {
  SYSTEM_INSTANCE_CONFIG_SCOPES,
  type SystemInstanceConfigDomainKey,
  type SystemInstanceConfigScopeKey
} from '@fastgpt/global/common/system/config/schema';
import {
  DbConfigurationError,
  DbTransactionConflictError,
  DbUniqueConflictError,
  isDbUniqueConflictError
} from '../../../errors';
import { OceanBaseRepositoryBase } from '../../../oceanbase/base';
import { dedupeNonEmptyStrings } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import { runInTransaction } from '../../../transaction';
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

type SystemInstanceConfigRow = Omit<Selectable<SystemInstanceConfigTable>, 'domain_uniq_key'>;

const SYSTEM_INSTANCE_CONFIG_COLUMNS = [
  '_id',
  'domain',
  'schema_version',
  'revision',
  'overrides',
  'explicit_default_paths',
  'updated_by',
  'created_at',
  'updated_at'
] as const;

const SYSTEM_INSTANCE_CONFIG_VERSION_COLUMNS = ['_id', 'domain', 'revision'] as const;

const SYSTEM_INSTANCE_CONFIG_OVERRIDES_COLUMNS = [
  '_id',
  'domain',
  'revision',
  'overrides'
] as const;

const RESERVED_OVERRIDE_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

const mapSystemInstanceConfigRow = (row: SystemInstanceConfigRow) => ({
  _id: row._id,
  domain: row.domain,
  schemaVersion: row.schema_version,
  revision: row.revision,
  overrides: row.overrides,
  explicitDefaultPaths: row.explicit_default_paths,
  updatedBy: row.updated_by,
  createdAt: row.created_at,
  updatedAt: row.updated_at
});

const mapOverridesRow = (
  row: Pick<SystemInstanceConfigRow, '_id' | 'domain' | 'revision' | 'overrides'>
) => ({
  _id: row._id,
  domain: row.domain,
  revision: row.revision,
  overrides: row.overrides
});

const mapScopeVersionRow = (row: Pick<SystemInstanceConfigRow, '_id' | 'domain' | 'revision'>) => ({
  _id: row._id,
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

const clonePlainObject = (value: unknown): Record<string, unknown> => {
  if (!isPlainRecord(value)) {
    return {};
  }
  const cloned: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (RESERVED_OVERRIDE_PATH_SEGMENTS.has(key)) {
      continue;
    }
    if (isPlainRecord(entry)) {
      cloned[key] = clonePlainObject(entry);
    } else if (Array.isArray(entry)) {
      cloned[key] = [...entry];
    } else {
      cloned[key] = entry;
    }
  }
  return cloned;
};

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

const setOverrideDotPath = (
  root: Record<string, unknown>,
  rawKey: string,
  value: unknown
): void => {
  const segments = toOverrideDotSegments(rawKey);
  let cursor: Record<string, unknown> = root;
  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index]!;
    const existing = Object.hasOwn(cursor, segment) ? cursor[segment] : undefined;
    if (isPlainRecord(existing)) {
      cursor = existing;
    } else {
      const next: Record<string, unknown> = {};
      cursor[segment] = next;
      cursor = next;
    }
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

const applyOverridePatchAndUnset = ({
  baseOverrides,
  patchEntries,
  unsetOverrideKeys
}: {
  baseOverrides: unknown;
  patchEntries?: Record<string, unknown>;
  unsetOverrideKeys?: readonly string[];
}): Record<string, unknown> => {
  const next = clonePlainObject(baseOverrides);
  if (patchEntries) {
    for (const [key, value] of Object.entries(patchEntries)) {
      setOverrideDotPath(next, key, value);
    }
  }
  if (unsetOverrideKeys) {
    for (const key of unsetOverrideKeys) {
      unsetOverrideDotPath(next, key);
    }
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

  private normalizeWriteId(id: string): string {
    return this.tryNormalizeId(id) ?? id;
  }

  private async runWithOptionalTransaction<T>({
    tx,
    existingDb,
    maxConflictRetries,
    execute
  }: {
    tx?: DbSession;
    existingDb: Kysely<SystemInstanceConfigDatabase>;
    maxConflictRetries?: number;
    execute: (activeTx: DbSession, activeDb: Kysely<SystemInstanceConfigDatabase>) => Promise<T>;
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
      .select(SYSTEM_INSTANCE_CONFIG_COLUMNS)
      .where('domain', '=', domain)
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
      .select(SYSTEM_INSTANCE_CONFIG_OVERRIDES_COLUMNS)
      .where('domain', '=', domain)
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
      .select(SYSTEM_INSTANCE_CONFIG_OVERRIDES_COLUMNS)
      .where('domain', 'in', deduped)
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
      .select(SYSTEM_INSTANCE_CONFIG_OVERRIDES_COLUMNS)
      .where('domain', 'in', [...SYSTEM_INSTANCE_CONFIG_SCOPES])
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
      .where('domain', 'in', targetDomains)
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
    const db = this.db(tx);
    const parsed = CreateSystemInstanceConfigWriteSchema.parse(data);
    const id = createEntityId();
    const now = new Date();
    const createdAt = parsed.createdAt ?? now;
    const updatedAt = parsed.updatedAt ?? createdAt;
    const revision = parsed.revision ?? 1;
    const schemaVersion = parsed.schemaVersion ?? 1;

    await this.withUniqueConflict(
      () =>
        db
          .insertInto(SystemInstanceConfigTableName)
          .values({
            _id: id,
            domain: parsed.domain,
            schema_version: schemaVersion,
            revision,
            overrides: JSON.stringify(parsed.overrides),
            explicit_default_paths: JSON.stringify(parsed.explicitDefaultPaths),
            updated_by: parsed.updatedBy !== undefined ? JSON.stringify(parsed.updatedBy) : null,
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
    const db = this.db(tx);
    const parsedDocs = documents.map((item) => CreateSystemInstanceConfigWriteSchema.parse(item));
    const targetDomains = parsedDocs.map((item) => item.domain);
    if (targetDomains.length === 0) {
      return { createdDomains: [] };
    }

    const existingCountRow = await db
      .selectFrom(SystemInstanceConfigTableName)
      .select((eb) => eb.fn.countAll<number | string>().as('cnt'))
      .where('domain', 'in', targetDomains)
      .executeTakeFirst();
    if (Number(existingCountRow?.cnt ?? 0) > 0) {
      return { createdDomains: [] };
    }

    const now = new Date();
    try {
      await this.insertChunked({
        rows: parsedDocs.map((item) => {
          const createdAt = item.createdAt ?? now;
          const updatedAt = item.updatedAt ?? createdAt;
          return {
            _id: createEntityId(),
            domain: item.domain,
            schema_version: item.schemaVersion ?? 1,
            revision: item.revision ?? 1,
            overrides: JSON.stringify(item.overrides),
            explicit_default_paths: JSON.stringify(item.explicitDefaultPaths),
            updated_by: item.updatedBy !== undefined ? JSON.stringify(item.updatedBy) : null,
            created_at: createdAt,
            updated_at: updatedAt
          };
        }),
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
          .where('domain', 'in', targetDomains)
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
    const db = this.db(tx);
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

    let query = db
      .updateTable(SystemInstanceConfigTableName)
      .set({
        overrides: JSON.stringify(parsed.overrides),
        explicit_default_paths: JSON.stringify(parsed.explicitDefaultPaths),
        updated_at: now,
        ...(parsed.updatedBy !== undefined ? { updated_by: JSON.stringify(parsed.updatedBy) } : {}),
        revision: sql<number>`COALESCE(\`revision\`, 0) + 1`
      })
      .where('domain', '=', parsed.domain)
      .where('revision', '=', parsed.expectedRevision);

    if (normalizedId !== undefined) {
      query = query.where('_id', '=', normalizedId);
    }

    const result = await query.executeTakeFirst();
    if (Number(result?.numUpdatedRows ?? 0n) === 0) {
      return null;
    }

    return this.findByDomain({ domain: parsed.domain, tx });
  }

  async upsertDomainOverrides({
    data,
    tx
  }: {
    data: UpsertDomainOverridesWriteInput;
    tx?: DbSession;
  }): Promise<SystemInstanceConfigDomainDTO | null> {
    const db = this.db(tx);
    const parsed = UpsertDomainOverridesWriteSchema.parse(data);
    const normalizedFixedId =
      parsed.fixedId !== undefined ? this.normalizeWriteId(parsed.fixedId) : undefined;

    return this.runWithOptionalTransaction({
      tx,
      existingDb: db,
      maxConflictRetries: 5,
      execute: async (activeTx, activeDb) => {
        const now = new Date();

        const lockedRows = await this.selectForUpdate({
          tx: activeTx,
          skipLocked: false,
          buildQuery: (txDb) => {
            let query = txDb
              .selectFrom(SystemInstanceConfigTableName)
              .select(SYSTEM_INSTANCE_CONFIG_COLUMNS)
              .where('domain', '=', parsed.domain);
            if (normalizedFixedId !== undefined) {
              query = query.where('_id', '=', normalizedFixedId);
            }
            return query;
          }
        });

        const existing = lockedRows[0];
        if (existing !== undefined) {
          const nextOverrides =
            parsed.mode === 'replace'
              ? (parsed.overrides ?? {})
              : applyOverridePatchAndUnset({
                  baseOverrides: existing.overrides,
                  patchEntries: parsed.patchEntries,
                  unsetOverrideKeys: parsed.unsetOverrideKeys
                });

          await activeDb
            .updateTable(SystemInstanceConfigTableName)
            .set({
              overrides: JSON.stringify(nextOverrides),
              updated_at: now,
              ...(parsed.updatedBy !== undefined
                ? { updated_by: JSON.stringify(parsed.updatedBy) }
                : {}),
              revision: sql<number>`COALESCE(\`revision\`, 0) + 1`
            })
            .where('_id', '=', existing._id)
            .executeTakeFirst();

          return this.findByDomain({ domain: parsed.domain, tx: activeTx });
        }

        if (!parsed.upsertIfMissing) {
          return null;
        }

        const initialOverrides =
          parsed.mode === 'replace'
            ? (parsed.overrides ?? {})
            : applyOverridePatchAndUnset({
                baseOverrides: {},
                patchEntries: parsed.patchEntries
              });
        const insertId = normalizedFixedId ?? createEntityId();

        try {
          await activeDb
            .insertInto(SystemInstanceConfigTableName)
            .values({
              _id: insertId,
              domain: parsed.domain,
              schema_version: 1,
              revision: 1,
              overrides: JSON.stringify(initialOverrides),
              explicit_default_paths: JSON.stringify([]),
              updated_by: parsed.updatedBy !== undefined ? JSON.stringify(parsed.updatedBy) : null,
              created_at: now,
              updated_at: now
            })
            .executeTakeFirst();

          return this.findByDomain({ domain: parsed.domain, tx: activeTx });
        } catch (error) {
          if (isDbUniqueConflictError(error)) {
            if (normalizedFixedId !== undefined) {
              const conflictingDomainRow = await activeDb
                .selectFrom(SystemInstanceConfigTableName)
                .select(['_id', 'domain'])
                .where('domain', '=', parsed.domain)
                .executeTakeFirst();
              if (conflictingDomainRow && conflictingDomainRow._id !== normalizedFixedId) {
                throw new DbUniqueConflictError({
                  table: SystemInstanceConfigTableName,
                  constraint: 'fg_sys_cfg_domain_uniq',
                  cause: error
                });
              }

              const conflictingIdRow = await activeDb
                .selectFrom(SystemInstanceConfigTableName)
                .select(['_id', 'domain'])
                .where('_id', '=', normalizedFixedId)
                .executeTakeFirst();
              if (conflictingIdRow && conflictingIdRow.domain !== parsed.domain) {
                throw new DbUniqueConflictError({
                  table: SystemInstanceConfigTableName,
                  cause: error
                });
              }
            }

            if (
              this.isUniqueConflictOnKey({
                error,
                keyNames: ['fg_sys_cfg_domain_uniq', 'PRIMARY']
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
    const db = this.db(tx);
    const parsed = EnsureFixedFieldIfMissingWriteSchema.parse(data);
    const targetId = this.normalizeWriteId(parsed.id);

    return this.runWithOptionalTransaction({
      tx,
      existingDb: db,
      maxConflictRetries: 0,
      execute: async (activeTx, activeDb) => {
        const now = new Date();

        const lockedRows = await this.selectForUpdate({
          tx: activeTx,
          skipLocked: false,
          buildQuery: (txDb) =>
            txDb
              .selectFrom(SystemInstanceConfigTableName)
              .select(SYSTEM_INSTANCE_CONFIG_COLUMNS)
              .where('domain', '=', parsed.domain)
              .where('_id', '=', targetId)
        });

        const existing = lockedRows[0];
        if (existing !== undefined) {
          const currentOverrides = existing.overrides;
          if (hasOverrideDotPath(currentOverrides, parsed.overrideKey)) {
            throw new DbUniqueConflictError({
              table: SystemInstanceConfigTableName,
              constraint: 'fg_sys_cfg_domain_uniq'
            });
          }

          const nextOverrides = applyOverridePatchAndUnset({
            baseOverrides: currentOverrides,
            patchEntries: { [parsed.overrideKey]: parsed.value }
          });
          await activeDb
            .updateTable(SystemInstanceConfigTableName)
            .set({
              overrides: JSON.stringify(nextOverrides),
              updated_at: now,
              revision: sql<number>`COALESCE(\`revision\`, 0) + 1`
            })
            .where('_id', '=', existing._id)
            .executeTakeFirst();

          return this.findByDomain({ domain: parsed.domain, tx: activeTx });
        }

        const initialOverrides = applyOverridePatchAndUnset({
          baseOverrides: {},
          patchEntries: { [parsed.overrideKey]: parsed.value }
        });

        await this.withUniqueConflict(
          () =>
            activeDb
              .insertInto(SystemInstanceConfigTableName)
              .values({
                _id: targetId,
                domain: parsed.domain,
                schema_version: 1,
                revision: 1,
                overrides: JSON.stringify(initialOverrides),
                explicit_default_paths: JSON.stringify([]),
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

        return this.findByDomain({ domain: parsed.domain, tx: activeTx });
      }
    });
  }

  async compareAndSetOverridesByRevision({
    data,
    tx
  }: {
    data: CompareAndSetOverridesByRevisionWriteInput;
    tx?: DbSession;
  }): Promise<{ matchedCount: number; upsertedCount: number }> {
    const db = this.db(tx);
    const parsed = CompareAndSetOverridesByRevisionWriteSchema.parse(data);
    const rawTargetId = parsed.id ?? parsed.fixedInsertId;
    const normalizedTargetId =
      rawTargetId !== undefined ? this.normalizeWriteId(rawTargetId) : undefined;

    return this.runWithOptionalTransaction({
      tx,
      existingDb: db,
      maxConflictRetries: 5,
      execute: async (activeTx, activeDb) => {
        const now = new Date();

        const lockedRows = await this.selectForUpdate({
          tx: activeTx,
          skipLocked: false,
          buildQuery: (txDb) => {
            let query = txDb
              .selectFrom(SystemInstanceConfigTableName)
              .select(SYSTEM_INSTANCE_CONFIG_COLUMNS)
              .where('domain', '=', parsed.domain);

            if (normalizedTargetId !== undefined) {
              query = query.where('_id', '=', normalizedTargetId);
            }
            if (parsed.matchMissingRevision) {
              query = query.where('revision', 'is', null);
            } else if (parsed.expectedRevision !== undefined) {
              query = query.where('revision', '=', parsed.expectedRevision);
            }
            return query;
          }
        });

        const matched = lockedRows[0];
        if (matched !== undefined) {
          const nextOverrides = applyOverridePatchAndUnset({
            baseOverrides: matched.overrides,
            patchEntries: parsed.setEntries,
            unsetOverrideKeys: parsed.unsetOverrideKeys
          });

          await activeDb
            .updateTable(SystemInstanceConfigTableName)
            .set({
              overrides: JSON.stringify(nextOverrides),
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

        const insertId = normalizedTargetId ?? createEntityId();
        const initialOverrides = applyOverridePatchAndUnset({
          baseOverrides: {},
          patchEntries: parsed.setEntries
        });

        await this.withUniqueConflict(
          () =>
            activeDb
              .insertInto(SystemInstanceConfigTableName)
              .values({
                _id: insertId,
                domain: parsed.domain,
                schema_version: 1,
                revision: 1,
                overrides: JSON.stringify(initialOverrides),
                explicit_default_paths: JSON.stringify([]),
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
      }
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
    const baseQuery = db
      .selectFrom(SystemInstanceConfigTableName)
      .select(SYSTEM_INSTANCE_CONFIG_COLUMNS);

    const row = includeStringIdFallback
      ? await baseQuery
          .where((eb) => eb.or([eb('domain', '=', domain), eb('_id', '=', domain)]))
          .executeTakeFirst()
      : await baseQuery.where('domain', '=', domain).executeTakeFirst();

    return this.parseNullable(
      row ? mapSystemInstanceConfigRow(row) : null,
      SystemInstanceConfigRawDocReadSchema
    );
  }

  async ensureDomainUniqueIndex(): Promise<void> {
    this.assertRuntimeOpen(`ensure indexes on OceanBase table "${this.tableName}"`);
  }
}
