import type { FilterQuery, Types } from 'mongoose';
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
import { clampQueryLimit, dedupeNonEmptyStrings } from '../../../parse';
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
  UpdateRawSystemInstanceConfigCasWriteSchema,
  UpsertDomainOverridesWriteSchema,
  UpsertRawDomainIfMissingWriteSchema,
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
  type UpdateRawSystemInstanceConfigCasWriteInput,
  type UpsertDomainOverridesWriteInput,
  type UpsertRawDomainIfMissingWriteInput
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

type RawSystemInstanceConfigDoc = {
  _id: Types.ObjectId | string;
  domain?: string;
  schemaVersion?: number | null;
  revision?: number | null;
  overrides?: unknown;
  explicitDefaultPaths?: unknown;
  updatedBy?: unknown;
  createdAt?: Date;
  updatedAt?: Date;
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

  private getRawCollection() {
    return this.model.db.collection<RawSystemInstanceConfigDoc>(this.tableName);
  }

  private buildRawIdFilter(
    id: string
  ): Types.ObjectId | string | { $in: Array<Types.ObjectId | string> } {
    const oid = this.tryOid(id);
    return oid !== null ? { $in: [oid, id] } : id;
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

    if (parsed.fixedId !== undefined && this.tryOid(parsed.fixedId) === null) {
      // 极早期以域名字符串充当 _id 的文档无法经由 Mongoose ObjectId _id 转换，走底层集合原子更新。
      const now = new Date();
      const rawSet = { ...setFields, updatedAt: now };
      await this.withUniqueConflict(
        () =>
          this.getRawCollection().updateOne(
            {
              _id: this.buildRawIdFilter(parsed.fixedId!),
              domain: parsed.domain
            },
            {
              $set: rawSet,
              ...(unsetFields && Object.keys(unsetFields).length > 0
                ? { $unset: unsetFields }
                : {}),
              $inc: { revision: 1 },
              $setOnInsert: {
                schemaVersion: 1,
                explicitDefaultPaths: [],
                createdAt: now
              }
            },
            {
              ...txOpts,
              upsert: parsed.upsertIfMissing
            }
          ),
        { constraint: 'domain_1' }
      );
      return this.findByDomain({ domain: parsed.domain, tx });
    }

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
    const oid = this.tryOid(parsed.id);

    if (oid === null) {
      const now = new Date();
      await this.withUniqueConflict(
        () =>
          this.getRawCollection().updateOne(
            {
              _id: this.buildRawIdFilter(parsed.id),
              domain: parsed.domain,
              [dotPath]: { $exists: false }
            },
            {
              $set: { [dotPath]: parsed.value, updatedAt: now },
              $setOnInsert: {
                schemaVersion: 1,
                explicitDefaultPaths: [],
                createdAt: now
              },
              $inc: { revision: 1 }
            },
            { ...txOpts, upsert: true }
          ),
        { constraint: 'domain_1' }
      );
      return this.findByDomain({ domain: parsed.domain, tx });
    }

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
    const targetOid = targetId !== undefined ? this.tryOid(targetId) : undefined;
    const setFields = parsed.setEntries ? toOverrideDotSetFields(parsed.setEntries) : {};
    const unsetFields =
      parsed.unsetOverrideKeys && parsed.unsetOverrideKeys.length > 0
        ? toOverrideDotUnsetFields(parsed.unsetOverrideKeys)
        : undefined;

    if (targetId !== undefined && targetOid === null) {
      const now = new Date();
      const rawFilter = {
        _id: this.buildRawIdFilter(targetId),
        domain: parsed.domain,
        ...(parsed.matchMissingRevision
          ? { revision: { $exists: false } }
          : parsed.expectedRevision !== undefined
            ? { revision: parsed.expectedRevision }
            : {})
      };
      const rawUpdate = {
        $set: { ...setFields, updatedAt: now },
        ...(unsetFields && Object.keys(unsetFields).length > 0 ? { $unset: unsetFields } : {}),
        $inc: { revision: 1 },
        ...(parsed.upsertOnInsert
          ? {
              $setOnInsert: {
                schemaVersion: 1,
                explicitDefaultPaths: [],
                createdAt: now
              }
            }
          : {})
      };
      const res = await this.withUniqueConflict(
        () =>
          this.getRawCollection().updateOne(rawFilter, rawUpdate, {
            ...txOpts,
            upsert: parsed.upsertOnInsert
          }),
        { constraint: 'domain_1' }
      );
      return {
        matchedCount: res.matchedCount ?? 0,
        upsertedCount: res.upsertedCount ?? 0
      };
    }

    const filter: FilterQuery<SystemInstanceConfigMongoDoc> = {
      domain: parsed.domain,
      ...(targetOid ? { _id: targetOid } : {}),
      ...(parsed.matchMissingRevision
        ? { revision: { $exists: false } }
        : parsed.expectedRevision !== undefined
          ? { revision: parsed.expectedRevision }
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

  async listRawDocuments({
    domains: rawDomains,
    limit: rawLimit,
    tx
  }: {
    domains?: readonly string[];
    limit?: number;
    tx?: DbSession;
  } = {}): Promise<SystemInstanceConfigRawDocDTO[]> {
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const limit = clampQueryLimit(rawLimit, { defaultLimit: 500, maxLimit: 1000 });
    const domains = rawDomains ? dedupeNonEmptyStrings(rawDomains) : undefined;
    const filter: Record<string, unknown> =
      domains && domains.length > 0 ? { domain: { $in: domains } } : {};

    const docs = await this.getRawCollection()
      .find(filter, {
        ...readOpts,
        projection: SYSTEM_INSTANCE_CONFIG_PROJECTION,
        limit
      })
      .toArray();

    return docs.map((doc) => this.parseRow(doc, SystemInstanceConfigRawDocReadSchema));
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
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    // 原生集合不做 ObjectId 强转，直接匹配字符串 _id 即可命中 _id_ 索引
    const filter: Record<string, unknown> = includeStringIdFallback
      ? { $or: [{ domain }, { _id: domain }] }
      : { domain };

    const doc = await this.getRawCollection().findOne(filter, {
      ...readOpts,
      projection: SYSTEM_INSTANCE_CONFIG_PROJECTION
    });

    return this.parseNullable(doc, SystemInstanceConfigRawDocReadSchema);
  }

  async findRawById({
    id,
    tx
  }: {
    id: string;
    tx?: DbSession;
  }): Promise<SystemInstanceConfigRawDocDTO | null> {
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const doc = await this.getRawCollection().findOne(
      { _id: this.buildRawIdFilter(id) },
      {
        ...readOpts,
        projection: SYSTEM_INSTANCE_CONFIG_PROJECTION
      }
    );
    return this.parseNullable(doc, SystemInstanceConfigRawDocReadSchema);
  }

  async updateRawByCas({
    data,
    tx
  }: {
    data: UpdateRawSystemInstanceConfigCasWriteInput;
    tx?: DbSession;
  }): Promise<{ matchedCount: number; modifiedCount: number }> {
    const txOpts = this.txOpts(tx);
    const parsed = UpdateRawSystemInstanceConfigCasWriteSchema.parse(data);
    const now = parsed.updatedAt ?? new Date();

    const filter = {
      _id: this.buildRawIdFilter(parsed.id),
      ...(parsed.domain !== undefined ? { domain: parsed.domain } : {}),
      ...(parsed.matchMissingRevision
        ? { revision: { $exists: false } }
        : parsed.expectedRevision !== undefined
          ? { revision: parsed.expectedRevision }
          : { revision: null })
    };

    const setFields: Record<string, unknown> = {
      ...(parsed.setPatchEntries ? toOverrideDotSetFields(parsed.setPatchEntries) : {}),
      ...(parsed.setOverrides !== undefined ? { overrides: parsed.setOverrides } : {}),
      ...(parsed.explicitDefaultPaths !== undefined
        ? { explicitDefaultPaths: parsed.explicitDefaultPaths }
        : {}),
      ...(parsed.updatedBy !== undefined ? { updatedBy: parsed.updatedBy } : {}),
      updatedAt: now
    };

    const update: Record<string, unknown> = {
      $set: setFields,
      $inc: { revision: 1 }
    };

    const result = await this.getRawCollection().updateOne(filter, update, txOpts);
    return {
      matchedCount: result.matchedCount ?? 0,
      modifiedCount: result.modifiedCount ?? 0
    };
  }

  async upsertRawDomainIfMissing({
    data,
    tx
  }: {
    data: UpsertRawDomainIfMissingWriteInput;
    tx?: DbSession;
  }): Promise<{ upserted: boolean }> {
    const txOpts = this.txOpts(tx);
    const parsed = UpsertRawDomainIfMissingWriteSchema.parse(data);
    const now = parsed.updatedAt ?? new Date();
    const createdAt = parsed.createdAt ?? now;

    const setOnInsert: Record<string, unknown> = {
      domain: parsed.domain,
      schemaVersion: parsed.schemaVersion,
      revision: parsed.revision,
      overrides: parsed.overrides === undefined ? {} : parsed.overrides,
      explicitDefaultPaths: parsed.explicitDefaultPaths ?? [],
      ...(parsed.updatedBy !== undefined ? { updatedBy: parsed.updatedBy } : {}),
      createdAt,
      updatedAt: now
    };

    const result = await this.withUniqueConflict(
      () =>
        this.getRawCollection().updateOne(
          { domain: parsed.domain },
          { $setOnInsert: setOnInsert },
          { ...txOpts, upsert: true }
        ),
      { constraint: 'domain_1' }
    );

    return { upserted: (result.upsertedCount ?? 0) > 0 };
  }

  async deleteRawByCas({
    id,
    domain,
    expectedRevision,
    matchMissingRevision = false,
    tx
  }: {
    id: string;
    domain: string;
    expectedRevision?: number;
    matchMissingRevision?: boolean;
    tx?: DbSession;
  }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const result = await this.getRawCollection().deleteOne(
      {
        _id: this.buildRawIdFilter(id),
        domain,
        ...(matchMissingRevision
          ? { revision: { $exists: false } }
          : expectedRevision !== undefined
            ? { revision: expectedRevision }
            : { revision: null })
      },
      txOpts
    );
    return result.deletedCount ?? 0;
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
