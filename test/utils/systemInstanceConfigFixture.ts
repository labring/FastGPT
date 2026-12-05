import type * as DalContainerModule from '@fastgpt/dal/db/container';
import type { SystemInstanceConfigRepository } from '@fastgpt/dal/db/repos/systemInstanceConfig/repo.type';
import type { SystemModerationPluginRepository } from '@fastgpt/dal/db/repos/systemModerationPlugin/repo.type';
import { SYSTEM_INSTANCE_CONFIG_SCHEMA_VERSION } from '@fastgpt/global/common/system/config/schema';
import { isValidEntityId, normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import {
  createIsolatedSystemModerationPluginStubRepo,
  wrapSystemModerationPluginRepoProxy
} from './systemModerationPluginFixture';

export const SYSTEM_INSTANCE_CONFIG_COLLECTION_NAME = 'system_instance_configs';

type InstanceConfigOverrideRunner = (params: {
  target: object;
  rawMember: unknown;
  args: readonly unknown[];
}) => unknown;

const INSTANCE_CONFIG_OVERRIDES_SYMBOL = Symbol.for(
  '@fastgpt/test/systemInstanceConfigRepoOverrides'
);

const getActiveOverrides = (): Map<PropertyKey, InstanceConfigOverrideRunner> => {
  const existing = Reflect.get(globalThis, INSTANCE_CONFIG_OVERRIDES_SYMBOL);
  if (existing instanceof Map) {
    return existing;
  }
  const created = new Map<PropertyKey, InstanceConfigOverrideRunner>();
  Reflect.set(globalThis, INSTANCE_CONFIG_OVERRIDES_SYMBOL, created);
  return created;
};

export type SystemInstanceConfigStoredDoc = {
  _id?: Types.ObjectId | string;
  domain?: string;
  schemaVersion?: number;
  revision?: number;
  overrides?: unknown;
  explicitDefaultPaths?: unknown;
  updatedBy?: unknown;
  createdAt?: Date;
  updatedAt?: Date;
};

const toMongoIdFilterValue = (value: unknown): unknown => {
  if (typeof value === 'string' && isValidEntityId(value)) {
    return new Types.ObjectId(normalizeEntityId(value));
  }
  return value;
};

const normalizeConfigFilter = (filter: Record<string, unknown> = {}): Record<string, unknown> => {
  const normalized: Record<string, unknown> = { ...filter };
  if (Object.hasOwn(normalized, '_id')) {
    normalized._id = toMongoIdFilterValue(normalized._id);
  }
  return normalized;
};

/** 获取 `system_instance_configs` 原始 MongoDB 集合句柄，仅供测试构造历史文档或校验持久态。 */
export const getSystemInstanceConfigCollection = () => {
  const db = connectionMongo.connection.db;
  if (db === undefined) {
    throw new Error('MongoDB connection is not ready');
  }
  return db.collection<SystemInstanceConfigStoredDoc>(SYSTEM_INSTANCE_CONFIG_COLLECTION_NAME);
};

export const clearSystemInstanceConfigCollection = () =>
  getSystemInstanceConfigCollection().deleteMany({});

export const findSystemInstanceConfigDocs = (
  filter: Record<string, unknown> = {},
  options?: { sort?: Record<string, 1 | -1>; limit?: number }
) => {
  const cursor = getSystemInstanceConfigCollection().find(normalizeConfigFilter(filter));
  if (options?.sort !== undefined) {
    cursor.sort(options.sort);
  }
  if (options?.limit !== undefined) {
    cursor.limit(options.limit);
  }
  return cursor.toArray();
};

export const findOneSystemInstanceConfigDoc = (filter: Record<string, unknown> = {}) =>
  getSystemInstanceConfigCollection().findOne(normalizeConfigFilter(filter));

export const countSystemInstanceConfigDocs = (filter: Record<string, unknown> = {}) =>
  getSystemInstanceConfigCollection().countDocuments(normalizeConfigFilter(filter));

/** 写入带有标准默认值（`schemaVersion=1`、`revision=0`、`overrides={}`、`explicitDefaultPaths=[]`、`timestamps`）的测试文档。 */
export const seedSystemInstanceConfigDocs = async (
  docs: SystemInstanceConfigStoredDoc | readonly SystemInstanceConfigStoredDoc[]
) => {
  const col = getSystemInstanceConfigCollection();
  const list = Array.isArray(docs) ? docs : [docs];
  const now = new Date();
  const prepared = list.map((doc) => ({
    schemaVersion: SYSTEM_INSTANCE_CONFIG_SCHEMA_VERSION,
    revision: 0,
    overrides: {},
    explicitDefaultPaths: [],
    createdAt: now,
    updatedAt: now,
    ...doc
  }));
  if (prepared.length === 1) {
    await col.insertOne(prepared[0]);
    return;
  }
  if (prepared.length > 1) {
    await col.insertMany(prepared);
  }
};

const createIsolatedStubRepo = (): SystemInstanceConfigRepository => {
  const unmocked = (name: string) => () =>
    Promise.reject(new Error(`Unmocked SystemInstanceConfigRepository.${name}`));
  return {
    findByDomain: unmocked('findByDomain'),
    findOverridesByDomain: unmocked('findOverridesByDomain'),
    findOverridesByDomains: unmocked('findOverridesByDomains'),
    findAllScopes: unmocked('findAllScopes'),
    findScopeVersions: unmocked('findScopeVersions'),
    createDomainConfig: unmocked('createDomainConfig'),
    initializeAllDomainsIfEmpty: unmocked('initializeAllDomainsIfEmpty'),
    updateDomainByRevisionCas: unmocked('updateDomainByRevisionCas'),
    upsertDomainOverrides: unmocked('upsertDomainOverrides'),
    ensureFixedFieldIfMissing: unmocked('ensureFixedFieldIfMissing'),
    compareAndSetOverridesByRevision: unmocked('compareAndSetOverridesByRevision'),
    listRawDocuments: unmocked('listRawDocuments'),
    findRawByDomain: unmocked('findRawByDomain'),
    findRawById: unmocked('findRawById'),
    updateRawByCas: unmocked('updateRawByCas'),
    upsertRawDomainIfMissing: unmocked('upsertRawDomainIfMissing'),
    deleteRawByCas: unmocked('deleteRawByCas'),
    ensureDomainUniqueIndex: unmocked('ensureDomainUniqueIndex'),
    hasDomainUniqueIndex: unmocked('hasDomainUniqueIndex')
  };
};

const wrapInstanceConfigRepoProxy = <TRepo extends object>(
  targetRepo: TRepo,
  mockHandlers?: Partial<SystemInstanceConfigRepository>
): TRepo =>
  new Proxy(targetRepo, {
    get(target, prop, receiver) {
      const overrideRunner = getActiveOverrides().get(prop);
      if (overrideRunner !== undefined) {
        const rawMember = Reflect.get(target, prop, receiver);
        return (...args: unknown[]) => overrideRunner({ target, rawMember, args });
      }
      if (mockHandlers !== undefined && Object.hasOwn(mockHandlers, prop)) {
        const mockMember = Reflect.get(mockHandlers, prop);
        if (typeof mockMember === 'function') {
          return (...args: unknown[]) => Reflect.apply(mockMember, mockHandlers, args);
        }
      }
      return Reflect.get(target, prop, receiver);
    }
  });

/**
 * 为 `vi.mock('@fastgpt/dal/db/container', ...)` 构造共享代理工厂：
 * 统一拦截 `SystemInstanceConfigRepository`（可选联动拦截 `SystemModerationPluginRepository`），
 * 支持实时库方法覆写与无库单元测试完全隔离。
 */
export const createSystemInstanceConfigContainerMock = (
  actual: typeof DalContainerModule,
  options?: {
    mockHandlers?: Partial<SystemInstanceConfigRepository>;
    moderationMockHandlers?: Partial<SystemModerationPluginRepository>;
    isolated?: boolean;
  }
): typeof DalContainerModule => {
  function mockedInjectRepo<TRepo extends object>(
    token: Parameters<typeof actual.injectRepo<TRepo>>[0]
  ): TRepo;
  function mockedInjectRepo(token: Parameters<typeof actual.injectRepo<object>>[0]): object {
    if (token.name === 'SystemInstanceConfigRepository') {
      const baseRepo = options?.isolated ? createIsolatedStubRepo() : actual.injectRepo(token);
      return wrapInstanceConfigRepoProxy(baseRepo, options?.mockHandlers);
    }
    if (token.name === 'SystemModerationPluginRepository') {
      const baseModRepo = options?.isolated
        ? createIsolatedSystemModerationPluginStubRepo()
        : actual.injectRepo(token);
      return wrapSystemModerationPluginRepoProxy(baseModRepo, options?.moderationMockHandlers);
    }
    return actual.injectRepo(token);
  }
  return {
    ...actual,
    injectRepo: mockedInjectRepo
  };
};

/** 在单次作用域内临时覆写 `SystemInstanceConfigRepository` 指定方法并在结束后自动恢复。 */
export const withSystemInstanceConfigRepoOverride = async <
  K extends keyof SystemInstanceConfigRepository,
  R
>({
  method,
  override,
  run
}: {
  method: K;
  override: (
    params: Parameters<SystemInstanceConfigRepository[K]>[0],
    original: (
      params: Parameters<SystemInstanceConfigRepository[K]>[0]
    ) => ReturnType<SystemInstanceConfigRepository[K]>
  ) => ReturnType<SystemInstanceConfigRepository[K]>;
  run: () => Promise<R> | R;
}): Promise<R> => {
  const activeOverrides = getActiveOverrides();
  const previous = activeOverrides.get(method);
  activeOverrides.set(method, ({ target, rawMember, args }) => {
    const original = (
      callParams?: Parameters<SystemInstanceConfigRepository[K]>[0]
    ): ReturnType<SystemInstanceConfigRepository[K]> => {
      if (typeof rawMember !== 'function') {
        throw new TypeError(`SystemInstanceConfigRepository.${String(method)} is not a function`);
      }
      return Reflect.apply(rawMember, target, callParams !== undefined ? [callParams] : []);
    };
    return Reflect.apply(override, undefined, [args[0], original]);
  });

  try {
    return await run();
  } finally {
    if (previous !== undefined) {
      activeOverrides.set(method, previous);
    } else {
      activeOverrides.delete(method);
    }
  }
};
