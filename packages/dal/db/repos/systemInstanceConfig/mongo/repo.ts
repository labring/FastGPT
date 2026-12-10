import type { FilterQuery } from 'mongoose';
import {
  SYSTEM_INSTANCE_CONFIG_SCOPES,
  type SystemInstanceConfigDomainKey,
  type SystemInstanceConfigScopeKey
} from '@fastgpt/global/common/system/config/schema';
import {
  DbConfigurationError,
  DbTransactionConflictError,
  isDbUniqueConflictError
} from '../../../errors';
import { MongoRepositoryBase } from '../../../mongo/base';
import { isMongoUniqueConflictOnFields } from '../../../mongo/errors';
import { dedupeNonEmptyStrings } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  CompareAndSetOverridesByRevisionWriteSchema,
  CreateSystemInstanceConfigWriteSchema,
  EnsureFixedFieldIfMissingWriteSchema,
  SystemInstanceConfigDomainReadSchema,
  SystemInstanceConfigOverridesReadSchema,
  SystemInstanceConfigScopeVersionReadSchema,
  UpdateDomainByRevisionCasWriteSchema,
  UpsertDomainOverridesWriteSchema,
  isValidOverrideDotPath,
  type CompareAndSetOverridesByRevisionWriteInput,
  type CreateSystemInstanceConfigWriteInput,
  type EnsureFixedFieldIfMissingWriteInput,
  type SystemInstanceConfigDomainDTO,
  type SystemInstanceConfigOverridesDTO,
  type SystemInstanceConfigRepository,
  type SystemInstanceConfigScopeVersionDTO,
  type UpdateDomainByRevisionCasWriteInput,
  type UpsertDomainOverridesWriteInput
} from '../repo.type';
import { systemInstanceConfigMongoCollection, type SystemInstanceConfigMongoDoc } from './schema';

const SYSTEM_INSTANCE_CONFIG_PROJECTION = {
  _id: 1,
  domain: 1,
  schemaVersion: 1,
  revision: 1,
  overrides: 1,
  explicitDefaultPaths: 1,
  updatedBy: 1,
  createdAt: 1,
  updatedAt: 1
} as const;

const SYSTEM_INSTANCE_CONFIG_VERSION_PROJECTION = {
  _id: 1,
  domain: 1,
  revision: 1
} as const;

const SYSTEM_INSTANCE_CONFIG_OVERRIDES_PROJECTION = {
  _id: 1,
  domain: 1,
  revision: 1,
  overrides: 1
} as const;

const toOverrideDotSetFields = (entries: Record<string, unknown>): Record<string, unknown> => {
  const mapped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entries)) {
    if (!isValidOverrideDotPath(key)) {
      throw new DbConfigurationError(`Invalid override dot-path key: ${key}`);
    }
    mapped[key.startsWith('overrides.') ? key : `overrides.${key}`] = value;
  }
  return mapped;
};

const toOverrideDotUnsetFields = (keys: readonly string[]): Record<string, 1> => {
  const mapped: Record<string, 1> = {};
  for (const key of keys) {
    if (!isValidOverrideDotPath(key)) {
      throw new DbConfigurationError(`Invalid override dot-path key: ${key}`);
    }
    mapped[key.startsWith('overrides.') ? key : `overrides.${key}`] = 1;
  }
  return mapped;
};

/** SystemInstanceConfig 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口，所有读路径默认强制主库）。 */
export class MongoSystemInstanceConfigRepository
  extends MongoRepositoryBase<
    SystemInstanceConfigMongoDoc,
    typeof SystemInstanceConfigDomainReadSchema
  >
  implements SystemInstanceConfigRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: systemInstanceConfigMongoCollection,
      readSchema: SystemInstanceConfigDomainReadSchema,
      runtime
    });
  }

  async findByDomain({
    domain,
    tx
  }: {
    domain: SystemInstanceConfigScopeKey;
    tx?: DbSession;
  }): Promise<SystemInstanceConfigDomainDTO | null> {
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const doc = await this.model
      .findOne({ domain }, SYSTEM_INSTANCE_CONFIG_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc);
  }

  async findOverridesByDomain({
    domain,
    tx
  }: {
    domain: SystemInstanceConfigScopeKey;
    tx?: DbSession;
  }): Promise<SystemInstanceConfigOverridesDTO | null> {
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const doc = await this.model
      .findOne({ domain }, SYSTEM_INSTANCE_CONFIG_OVERRIDES_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc, SystemInstanceConfigOverridesReadSchema);
  }

  async findOverridesByDomains({
    domains,
    tx
  }: {
    domains: readonly SystemInstanceConfigScopeKey[];
    tx?: DbSession;
  }): Promise<SystemInstanceConfigOverridesDTO[]> {
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const deduped = dedupeNonEmptyStrings(domains);
    if (deduped.length === 0) {
      return [];
    }
    const docs = await this.model
      .find({ domain: { $in: deduped } }, SYSTEM_INSTANCE_CONFIG_OVERRIDES_PROJECTION, readOpts)
      .limit(SYSTEM_INSTANCE_CONFIG_SCOPES.length)
      .lean();
    // 权威配置读路径走单行 Fail-Fast，避免历史非关键字段异常或损坏文档被静默跳过导致删除保护放行或配置回退。
    return docs.map((doc) => this.parseRow(doc, SystemInstanceConfigOverridesReadSchema));
  }

  async findAllScopes({ tx }: { tx?: DbSession } = {}): Promise<
    SystemInstanceConfigOverridesDTO[]
  > {
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const docs = await this.model
      .find(
        { domain: { $in: [...SYSTEM_INSTANCE_CONFIG_SCOPES] } },
        SYSTEM_INSTANCE_CONFIG_OVERRIDES_PROJECTION,
        readOpts
      )
      .limit(SYSTEM_INSTANCE_CONFIG_SCOPES.length)
      .lean();
    return docs.map((doc) => this.parseRow(doc, SystemInstanceConfigOverridesReadSchema));
  }

  async findScopeVersions({
    domains,
    tx
  }: {
    domains?: readonly SystemInstanceConfigScopeKey[];
    tx?: DbSession;
  } = {}): Promise<SystemInstanceConfigScopeVersionDTO[]> {
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const targetDomains =
      domains && domains.length > 0
        ? dedupeNonEmptyStrings(domains)
        : [...SYSTEM_INSTANCE_CONFIG_SCOPES];
    if (targetDomains.length === 0) {
      return [];
    }

    const docs = await this.model
      .find({ domain: { $in: targetDomains } }, SYSTEM_INSTANCE_CONFIG_VERSION_PROJECTION, readOpts)
      .limit(SYSTEM_INSTANCE_CONFIG_SCOPES.length)
      .lean();

    return docs.map((doc) => this.parseRow(doc, SystemInstanceConfigScopeVersionReadSchema));
  }

  async createDomainConfig({
    data,
    tx
  }: {
    data: CreateSystemInstanceConfigWriteInput;
    tx?: DbSession;
  }): Promise<SystemInstanceConfigDomainDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateSystemInstanceConfigWriteSchema.parse(data);

    return this.createOne({
      doc: {
        domain: parsed.domain,
        revision: parsed.revision ?? 1,
        ...(parsed.schemaVersion !== undefined ? { schemaVersion: parsed.schemaVersion } : {}),
        overrides: parsed.overrides,
        explicitDefaultPaths: parsed.explicitDefaultPaths,
        ...(parsed.updatedBy !== undefined ? { updatedBy: parsed.updatedBy } : {}),
        ...(parsed.createdAt !== undefined ? { createdAt: parsed.createdAt } : {}),
        ...(parsed.updatedAt !== undefined ? { updatedAt: parsed.updatedAt } : {})
      },
      txOpts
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
    const txOpts = this.txOpts(tx);
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const parsedDocs = documents.map((item) => CreateSystemInstanceConfigWriteSchema.parse(item));
    const targetDomains = parsedDocs.map((item) => item.domain);

    const existingCount = await this.model.countDocuments(
      { domain: { $in: targetDomains } },
      readOpts
    );
    if (existingCount > 0) {
      return { createdDomains: [] };
    }

    try {
      await this.withUniqueConflict(
        () =>
          this.model.insertMany(parsedDocs, {
            ...txOpts,
            ordered: true,
            lean: true
          }),
        { constraint: 'domain_1' }
      );
      return {
        createdDomains: parsedDocs.map((item) => item.domain as SystemInstanceConfigDomainKey)
      };
    } catch (error) {
      if (isDbUniqueConflictError(error)) {
        // 活跃事务内发生唯一索引冲突时，服务端已中止当前事务：
        // 若吞错返回会导致外层 runInTransaction 提交时抛出 251 NoSuchTransaction，
        // 必须转为 DbTransactionConflictError 交由外层重启新事务并复核 existingCount。
        if (this.isInActiveTransaction(txOpts)) {
          throw new DbTransactionConflictError(
            error,
            'system_instance_configs concurrent initialization conflict inside transaction'
          );
        }
        // 非事务并发首次初始化若胜出方已完整落库全部业务域，幂等返回空列表；否则保留唯一冲突异常。
        const committedCount = await this.model.countDocuments(
          { domain: { $in: targetDomains } },
          { readPreference: 'primary' }
        );
        if (committedCount === totalDomainCount) {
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
    const txOpts = this.txOpts(tx);
    const parsed = UpdateDomainByRevisionCasWriteSchema.parse(data);
    const now = parsed.now ?? new Date();

    const setFields: {
      overrides: Record<string, unknown>;
      explicitDefaultPaths: string[];
      updatedAt: Date;
      updatedBy?: typeof parsed.updatedBy;
    } = {
      overrides: parsed.overrides,
      explicitDefaultPaths: parsed.explicitDefaultPaths,
      updatedAt: now
    };
    if (parsed.updatedBy !== undefined) {
      setFields.updatedBy = parsed.updatedBy;
    }

    const filter: FilterQuery<SystemInstanceConfigMongoDoc> = {
      domain: parsed.domain,
      revision: parsed.expectedRevision
    };
    if (parsed.id !== undefined) {
      const idOid = this.tryOid(parsed.id);
      if (idOid === null) {
        return null;
      }
      filter._id = idOid;
    }

    const updated = await this.model
      .findOneAndUpdate(
        filter,
        {
          $set: setFields,
          $inc: { revision: 1 }
        },
        {
          ...txOpts,
          returnDocument: 'after',
          runValidators: false,
          projection: SYSTEM_INSTANCE_CONFIG_PROJECTION
        }
      )
      .lean();

    return this.parseNullable(updated);
  }

  async upsertDomainOverrides({
    data,
    tx
  }: {
    data: UpsertDomainOverridesWriteInput;
    tx?: DbSession;
  }): Promise<SystemInstanceConfigDomainDTO | null> {
    const txOpts = this.txOpts(tx);
    const parsed = UpsertDomainOverridesWriteSchema.parse(data);

    const setFields: Record<string, unknown> =
      parsed.mode === 'replace'
        ? { overrides: parsed.overrides ?? {} }
        : toOverrideDotSetFields(parsed.patchEntries ?? {});
    if (parsed.updatedBy !== undefined) {
      setFields.updatedBy = parsed.updatedBy;
    }

    const unsetFields =
      parsed.unsetOverrideKeys && parsed.unsetOverrideKeys.length > 0
        ? toOverrideDotUnsetFields(parsed.unsetOverrideKeys)
        : undefined;

    const filter: FilterQuery<SystemInstanceConfigMongoDoc> = {
      domain: parsed.domain
    };
    if (parsed.fixedId !== undefined) {
      filter._id = this.oid(parsed.fixedId);
    }

    const executeUpsert = () =>
      this.withUniqueConflict(
        async () =>
          this.model
            .findOneAndUpdate(
              filter,
              {
                ...(Object.keys(setFields).length > 0 ? { $set: setFields } : {}),
                ...(unsetFields && Object.keys(unsetFields).length > 0
                  ? { $unset: unsetFields }
                  : {}),
                $inc: { revision: 1 },
                $setOnInsert: {
                  schemaVersion: 1,
                  explicitDefaultPaths: []
                }
              },
              {
                ...txOpts,
                upsert: parsed.upsertIfMissing,
                returnDocument: 'after',
                setDefaultsOnInsert: false,
                projection: SYSTEM_INSTANCE_CONFIG_PROJECTION
              }
            )
            .lean(),
        { constraint: 'domain_1' }
      );

    // 非事务状态下同一固定主键并发首建会在 _id 唯一索引短暂竞争 E11000；限定目标 _id 冲突自动重试一次，domain 冲突立即抛出。
    const maxAttempts = parsed.fixedId !== undefined && !this.isInActiveTransaction(txOpts) ? 3 : 1;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const doc = await executeUpsert();
        return this.parseNullable(doc);
      } catch (error) {
        if (attempt < maxAttempts && isMongoUniqueConflictOnFields({ error, fields: ['_id'] })) {
          continue;
        }
        throw error;
      }
    }
    return null;
  }

  async ensureFixedFieldIfMissing({
    data,
    tx
  }: {
    data: EnsureFixedFieldIfMissingWriteInput;
    tx?: DbSession;
  }): Promise<SystemInstanceConfigDomainDTO | null> {
    const txOpts = this.txOpts(tx);
    const parsed = EnsureFixedFieldIfMissingWriteSchema.parse(data);
    const dotPath = parsed.overrideKey.startsWith('overrides.')
      ? parsed.overrideKey
      : `overrides.${parsed.overrideKey}`;
    const oid = this.oid(parsed.id);

    const doc = await this.withUniqueConflict(
      () =>
        this.model
          .findOneAndUpdate(
            {
              domain: parsed.domain,
              _id: oid,
              [dotPath]: { $exists: false }
            },
            {
              $set: { [dotPath]: parsed.value },
              $setOnInsert: {
                schemaVersion: 1,
                explicitDefaultPaths: []
              },
              $inc: { revision: 1 }
            },
            {
              ...txOpts,
              upsert: true,
              returnDocument: 'after',
              setDefaultsOnInsert: false,
              projection: SYSTEM_INSTANCE_CONFIG_PROJECTION
            }
          )
          .lean(),
      { constraint: 'domain_1' }
    );

    return this.parseNullable(doc);
  }

  async compareAndSetOverridesByRevision({
    data,
    tx
  }: {
    data: CompareAndSetOverridesByRevisionWriteInput;
    tx?: DbSession;
  }): Promise<{ matchedCount: number; upsertedCount: number }> {
    const txOpts = this.txOpts(tx);
    const parsed = CompareAndSetOverridesByRevisionWriteSchema.parse(data);

    const targetId = parsed.id ?? parsed.fixedInsertId;
    const targetOid = targetId !== undefined ? this.oid(targetId) : undefined;
    const setFields = parsed.setEntries ? toOverrideDotSetFields(parsed.setEntries) : {};
    const unsetFields =
      parsed.unsetOverrideKeys && parsed.unsetOverrideKeys.length > 0
        ? toOverrideDotUnsetFields(parsed.unsetOverrideKeys)
        : undefined;

    const filter: FilterQuery<SystemInstanceConfigMongoDoc> = {
      domain: parsed.domain,
      ...(targetOid ? { _id: targetOid } : {}),
      ...(parsed.expectedRevision !== undefined
        ? { revision: parsed.expectedRevision }
        : parsed.upsertOnInsert
          ? { revision: { $exists: false } }
          : {})
    };
    const update: Record<string, unknown> = {
      ...(Object.keys(setFields).length > 0 ? { $set: setFields } : {}),
      ...(unsetFields && Object.keys(unsetFields).length > 0 ? { $unset: unsetFields } : {}),
      $inc: { revision: 1 },
      ...(parsed.upsertOnInsert
        ? {
            $setOnInsert: {
              schemaVersion: 1,
              explicitDefaultPaths: []
            }
          }
        : {})
    };

    const result = await this.withUniqueConflict(
      () =>
        this.model.updateOne(filter, update, {
          ...txOpts,
          upsert: parsed.upsertOnInsert,
          setDefaultsOnInsert: false
        }),
      { constraint: 'domain_1' }
    );

    return {
      matchedCount: result.matchedCount ?? 0,
      upsertedCount: result.upsertedCount ?? 0
    };
  }

  async ensureDomainUniqueIndex(): Promise<void> {
    this.assertRuntimeOpen(`ensure indexes on Mongo collection "${this.tableName}"`);
    await this.model.createIndexes();
  }

  async hasDomainUniqueIndex(): Promise<boolean> {
    this.assertRuntimeOpen(`inspect indexes on Mongo collection "${this.tableName}"`);
    const indexes = await this.model.collection.indexes();
    return indexes.some(
      (index) =>
        index.unique === true &&
        typeof index.key === 'object' &&
        index.key !== null &&
        Object.keys(index.key).length === 1 &&
        'domain' in index.key &&
        index.key.domain === 1 &&
        !index.partialFilterExpression &&
        !index.sparse
    );
  }
}
