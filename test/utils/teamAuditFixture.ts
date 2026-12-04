import type * as DalContainerModule from '@fastgpt/dal/db/container';
import type { TeamAuditRepository } from '@fastgpt/dal/db/repos/teamAudit/repo.type';
import { isValidEntityId, normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { connectionLogMongo, Types } from '@fastgpt/service/common/mongo';

/** `operationLogs` 历史模型在 MongoDB 中的物理集合名（Mongoose 2 参调用自动小写化）。 */
export const TEAM_AUDIT_COLLECTION_NAME = 'operationlogs';

type TeamAuditOverrideRunner = (params: {
  target: object;
  rawMember: unknown;
  args: readonly unknown[];
}) => unknown;

const activeTeamAuditOverrides = new Map<PropertyKey, TeamAuditOverrideRunner>();

export type TeamAuditStoredDoc = {
  _id: Types.ObjectId;
  teamId: Types.ObjectId;
  tmbId?: Types.ObjectId;
  scope?: 'member' | 'system';
  timestamp: Date;
  event: string;
  resources?: Array<Record<string, unknown>> | null;
  metadata?: Record<string, unknown>;
};

const toMongoIdFilterValue = (value: unknown): unknown => {
  if (typeof value === 'string' && isValidEntityId(value)) {
    return new Types.ObjectId(normalizeEntityId(value));
  }
  if (typeof value === 'object' && value !== null && '$in' in value && Array.isArray(value.$in)) {
    return {
      $in: value.$in.map((entry) =>
        typeof entry === 'string' && isValidEntityId(entry)
          ? new Types.ObjectId(normalizeEntityId(entry))
          : entry
      )
    };
  }
  return value;
};

const normalizeTeamAuditFilter = (
  filter: Record<string, unknown> = {}
): Record<string, unknown> => {
  const normalized: Record<string, unknown> = { ...filter };
  for (const key of ['_id', 'teamId', 'tmbId'] as const) {
    if (Object.hasOwn(normalized, key)) {
      normalized[key] = toMongoIdFilterValue(normalized[key]);
    }
  }
  return normalized;
};

/** 获取 `operationlogs` 原始 MongoDB 集合句柄（绑定日志数据源 `connectionLogMongo`），仅供测试断言持久态与写入历史脏数据。 */
export const getTeamAuditCollection = () => {
  const db = connectionLogMongo.connection.db;
  if (db === undefined) {
    throw new Error('Log MongoDB connection is not ready');
  }
  return db.collection<TeamAuditStoredDoc>(TEAM_AUDIT_COLLECTION_NAME);
};

/** 清空 `operationlogs` 集合，用于测试前置隔离。 */
export const clearTeamAuditCollection = () => getTeamAuditCollection().deleteMany({});

/** 按过滤器查询 `operationlogs` 原始文档（自动将合法 24-hex 字符串 ID 转为 `ObjectId`）。 */
export const findTeamAuditDocs = (
  filter: Record<string, unknown> = {},
  options?: { sort?: Record<string, 1 | -1>; limit?: number }
) => {
  const cursor = getTeamAuditCollection().find(normalizeTeamAuditFilter(filter));
  if (options?.sort !== undefined) {
    cursor.sort(options.sort);
  }
  if (options?.limit !== undefined) {
    cursor.limit(options.limit);
  }
  return cursor.toArray();
};

/** 查询单条 `operationlogs` 原始文档（自动将合法 24-hex 字符串 ID 转为 `ObjectId`）。 */
export const findOneTeamAuditDoc = (filter: Record<string, unknown> = {}) =>
  getTeamAuditCollection().findOne(normalizeTeamAuditFilter(filter));

/** 统计匹配的 `operationlogs` 原始文档数量（自动将合法 24-hex 字符串 ID 转为 `ObjectId`）。 */
export const countTeamAuditDocs = (filter: Record<string, unknown> = {}) =>
  getTeamAuditCollection().countDocuments(normalizeTeamAuditFilter(filter));

/**
 * 为 `vi.mock('@fastgpt/dal/db/container', ...)` 构造共享代理工厂：
 * 统一拦截 `TeamAuditRepository`，支持静态 mock handlers 与作用域临时覆写。
 */
export const createTeamAuditContainerMock = (
  actual: typeof DalContainerModule,
  mockHandlers?: Partial<TeamAuditRepository>
): typeof DalContainerModule => ({
  ...actual,
  injectRepo: <TRepo extends object>(
    token: Parameters<typeof actual.injectRepo<TRepo>>[0]
  ): TRepo => {
    const realRepo = actual.injectRepo(token);
    if (token.name !== 'TeamAuditRepository') {
      return realRepo;
    }
    return new Proxy(realRepo, {
      get(target, prop, receiver) {
        const overrideRunner = activeTeamAuditOverrides.get(prop);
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
  }
});

/** 在单次异步/同步作用域内临时覆写 `TeamAuditRepository` 指定方法并自动恢复。 */
export const withTeamAuditRepoOverride = async <K extends keyof TeamAuditRepository, R>({
  method,
  override,
  run
}: {
  method: K;
  override: (
    params: Parameters<TeamAuditRepository[K]>[0],
    original: (params: Parameters<TeamAuditRepository[K]>[0]) => ReturnType<TeamAuditRepository[K]>
  ) => ReturnType<TeamAuditRepository[K]>;
  run: () => Promise<R> | R;
}): Promise<R> => {
  const previous = activeTeamAuditOverrides.get(method);
  activeTeamAuditOverrides.set(method, ({ target, rawMember, args }) => {
    const original = (
      callParams: Parameters<TeamAuditRepository[K]>[0]
    ): ReturnType<TeamAuditRepository[K]> => {
      if (typeof rawMember !== 'function') {
        throw new TypeError(`TeamAuditRepository.${String(method)} is not a function`);
      }
      return Reflect.apply(rawMember, target, [callParams]);
    };
    return Reflect.apply(override, undefined, [args[0], original]);
  });

  try {
    return await run();
  } finally {
    if (previous !== undefined) {
      activeTeamAuditOverrides.set(method, previous);
    } else {
      activeTeamAuditOverrides.delete(method);
    }
  }
};
