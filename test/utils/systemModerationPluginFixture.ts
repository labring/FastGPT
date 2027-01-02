import type * as DalContainerModule from '@fastgpt/dal/db/container';
import type { SystemModerationPluginRepository } from '@fastgpt/dal/db/repos/systemModerationPlugin/repo.type';
import { isValidEntityId, normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';

export const SYSTEM_MODERATION_PLUGIN_COLLECTION_NAME = 'system_moderation_plugins';

type ModerationOverrideRunner = (params: {
  target: object;
  rawMember: unknown;
  args: readonly unknown[];
}) => unknown;

const MISSING_MODERATION_METHOD = Symbol('MISSING_MODERATION_METHOD');

type ModerationOverrideEntry = ModerationOverrideRunner | typeof MISSING_MODERATION_METHOD;

const activeModerationOverrides = new Map<PropertyKey, ModerationOverrideEntry>();

export type SystemModerationPluginStoredDoc = {
  _id?: Types.ObjectId | string;
  pluginId: string;
  source?: string | null;
  version?: string | null;
  enabled?: boolean | null;
  secretsVal?: Record<string, unknown> | null;
  deleted?: boolean | null;
  deletedAt?: Date | null;
  deletedByTmbId?: string | null;
  createTime?: Date | null;
  updateTime?: Date | null;
};

const toMongoIdFilterValue = (value: unknown): unknown => {
  if (typeof value === 'string' && isValidEntityId(value)) {
    return new Types.ObjectId(normalizeEntityId(value));
  }
  return value;
};

const normalizeModerationFilter = (
  filter: Record<string, unknown> = {}
): Record<string, unknown> => {
  const normalized: Record<string, unknown> = { ...filter };
  if (Object.hasOwn(normalized, '_id')) {
    normalized._id = toMongoIdFilterValue(normalized._id);
  }
  return normalized;
};

/** 获取 `system_moderation_plugins` 原始 MongoDB 集合句柄，仅供测试构造历史文档或校验持久态。 */
export const getSystemModerationPluginCollection = () => {
  const db = connectionMongo.connection.db;
  if (db === undefined) {
    throw new Error('MongoDB connection is not ready');
  }
  return db.collection<SystemModerationPluginStoredDoc>(SYSTEM_MODERATION_PLUGIN_COLLECTION_NAME);
};

export const clearSystemModerationPluginCollection = () =>
  getSystemModerationPluginCollection().deleteMany({});

export const findSystemModerationPluginDocs = (
  filter: Record<string, unknown> = {},
  options?: { sort?: Record<string, 1 | -1>; limit?: number }
) => {
  const cursor = getSystemModerationPluginCollection().find(normalizeModerationFilter(filter));
  if (options?.sort !== undefined) {
    cursor.sort(options.sort);
  }
  if (options?.limit !== undefined) {
    cursor.limit(options.limit);
  }
  return cursor.toArray();
};

export const findOneSystemModerationPluginDoc = (filter: Record<string, unknown> = {}) =>
  getSystemModerationPluginCollection().findOne(normalizeModerationFilter(filter));

export const countSystemModerationPluginDocs = (filter: Record<string, unknown> = {}) =>
  getSystemModerationPluginCollection().countDocuments(normalizeModerationFilter(filter));

/** 写入单条或多条审查插件测试记录（保留未指定字段的原样形态，支持构造 legacy source=null/缺字段文档）。 */
export const insertSystemModerationPluginDocs = async (
  docs: SystemModerationPluginStoredDoc | readonly SystemModerationPluginStoredDoc[]
) => {
  const col = getSystemModerationPluginCollection();
  const list = Array.isArray(docs) ? docs : [docs];
  const now = new Date();
  const prepared = list.map((doc) => ({
    enabled: false,
    deleted: false,
    createTime: now,
    updateTime: now,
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

export const createIsolatedSystemModerationPluginStubRepo =
  (): SystemModerationPluginRepository => {
    const unmocked = (name: string) => () =>
      Promise.reject(new Error(`Unmocked SystemModerationPluginRepository.${name}`));
    return {
      findByPluginAndSource: unmocked('findByPluginAndSource'),
      listAll: unmocked('listAll'),
      findEnableTargetByPluginId: unmocked('findEnableTargetByPluginId'),
      findEnabled: unmocked('findEnabled'),
      upsertConfig: unmocked('upsertConfig'),
      disableOthers: unmocked('disableOthers'),
      disableAll: unmocked('disableAll'),
      enableSingle: unmocked('enableSingle'),
      enableSingleIfMatchTarget: unmocked('enableSingleIfMatchTarget'),
      softDelete: unmocked('softDelete'),
      restoreDeleted: unmocked('restoreDeleted')
    };
  };

/** 构造可复用的 `SystemModerationPluginRepository` Proxy 代理（支持实时库覆写与无库单元测试隔离）。 */
export const wrapSystemModerationPluginRepoProxy = <TRepo extends object>(
  targetRepo: TRepo,
  mockHandlers?: Partial<SystemModerationPluginRepository>
): TRepo =>
  new Proxy(targetRepo, {
    get(target, prop, receiver) {
      const overrideRunner = activeModerationOverrides.get(prop);
      if (overrideRunner === MISSING_MODERATION_METHOD) {
        return undefined;
      }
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

/** 为 `vi.mock('@fastgpt/dal/db/container', ...)` 构造共享 `SystemModerationPluginRepository` 代理工厂。 */
export const createSystemModerationPluginContainerMock = (
  actual: typeof DalContainerModule,
  options?: {
    mockHandlers?: Partial<SystemModerationPluginRepository>;
    isolated?: boolean;
  }
): typeof DalContainerModule => {
  function mockedInjectRepo<TRepo extends object>(
    token: Parameters<typeof actual.injectRepo<TRepo>>[0]
  ): TRepo;
  function mockedInjectRepo(token: Parameters<typeof actual.injectRepo<object>>[0]): object {
    if (token.name !== 'SystemModerationPluginRepository') {
      return actual.injectRepo(token);
    }
    const baseRepo = options?.isolated
      ? createIsolatedSystemModerationPluginStubRepo()
      : actual.injectRepo(token);
    return wrapSystemModerationPluginRepoProxy(baseRepo, options?.mockHandlers);
  }
  return {
    ...actual,
    injectRepo: mockedInjectRepo
  };
};

type SystemModerationRepoMethod<K extends keyof SystemModerationPluginRepository> = NonNullable<
  SystemModerationPluginRepository[K]
>;

type OptionalSystemModerationRepoMethodKey = {
  [P in keyof SystemModerationPluginRepository]-?: undefined extends SystemModerationPluginRepository[P]
    ? P
    : never;
}[keyof SystemModerationPluginRepository];

/** 在单次作用域内隐藏 `SystemModerationPluginRepository` 某个可选方法（模拟未适配方言）并自动恢复。 */
export const withSystemModerationPluginRepoMissingMethod = async <
  K extends OptionalSystemModerationRepoMethodKey,
  R
>({
  method,
  run
}: {
  method: K;
  run: () => Promise<R> | R;
}): Promise<R> => {
  const previous = activeModerationOverrides.get(method);
  activeModerationOverrides.set(method, MISSING_MODERATION_METHOD);

  try {
    return await run();
  } finally {
    if (previous !== undefined) {
      activeModerationOverrides.set(method, previous);
    } else {
      activeModerationOverrides.delete(method);
    }
  }
};

/** 在单次作用域内覆写 `SystemModerationPluginRepository` 指定方法并自动恢复。 */
export const withSystemModerationPluginRepoOverride = async <
  K extends keyof SystemModerationPluginRepository,
  R
>({
  method,
  override,
  run
}: {
  method: K;
  override: (
    params: Parameters<SystemModerationRepoMethod<K>>[0],
    original: (
      params: Parameters<SystemModerationRepoMethod<K>>[0]
    ) => ReturnType<SystemModerationRepoMethod<K>>
  ) => ReturnType<SystemModerationRepoMethod<K>>;
  run: () => Promise<R> | R;
}): Promise<R> => {
  const previous = activeModerationOverrides.get(method);
  activeModerationOverrides.set(method, ({ target, rawMember, args }) => {
    const original = (
      callParams?: Parameters<SystemModerationRepoMethod<K>>[0]
    ): ReturnType<SystemModerationRepoMethod<K>> => {
      if (typeof rawMember !== 'function') {
        throw new TypeError(`SystemModerationPluginRepository.${String(method)} is not a function`);
      }
      return Reflect.apply(rawMember, target, callParams !== undefined ? [callParams] : []);
    };
    return Reflect.apply(override, undefined, [args[0], original]);
  });

  try {
    return await run();
  } finally {
    if (previous !== undefined) {
      activeModerationOverrides.set(method, previous);
    } else {
      activeModerationOverrides.delete(method);
    }
  }
};
