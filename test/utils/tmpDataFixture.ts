import type * as DalContainerModule from '@fastgpt/dal/db/container';
import type { TmpDataRepository } from '@fastgpt/dal/db/repos/tmpData/repo.type';
import { getMongoServerTime } from '@fastgpt/dal/db/testing';
import { connectionMongo } from '@fastgpt/service/common/mongo';

export const TMP_DATA_COLLECTION_NAME = 'tmp_datas';

type TmpDataOverrideRunner = (params: {
  target: object;
  rawMember: unknown;
  args: readonly unknown[];
}) => unknown;

const activeTmpDataOverrides = new Map<PropertyKey, TmpDataOverrideRunner>();

/** 获取 `tmp_datas` 原始 MongoDB 集合句柄，仅供集成与服务测试检验持久化快照或构造历史脏数据。 */
export const getTmpDataCollection = () => {
  const db = connectionMongo.connection.db;
  if (db === undefined) {
    throw new Error('MongoDB connection is not ready');
  }
  return db.collection(TMP_DATA_COLLECTION_NAME);
};

/** 清空 `tmp_datas` 集合，用于测试前置隔离。 */
export const clearTmpDataCollection = () => getTmpDataCollection().deleteMany({});

/** 基于 MongoDB 服务端权威时钟将匹配的 `tmp_datas` 记录置为已过期，避免受宿主机或 FakeTimer 偏差影响。 */
export const expireTmpDataByFilter = async ({
  filter = {},
  offsetMs = 10_000
}: {
  filter?: Record<string, unknown>;
  offsetMs?: number;
} = {}): Promise<Date> => {
  const serverNow = await getMongoServerTime(connectionMongo);
  const expiredAt = new Date(serverNow.getTime() - offsetMs);
  await getTmpDataCollection().updateMany(filter, { $set: { expireAt: expiredAt } });
  return expiredAt;
};

/** 为 `vi.mock('@fastgpt/dal/db/container', ...)` 构造共享代理工厂，统一拦截 `TmpDataRepository` 方法调用。 */
export const createTmpDataContainerMock = (
  actual: typeof DalContainerModule
): typeof DalContainerModule => ({
  ...actual,
  injectRepo: <TRepo extends object>(
    token: Parameters<typeof actual.injectRepo<TRepo>>[0]
  ): TRepo => {
    const realRepo = actual.injectRepo(token);
    if (token.name !== 'TmpDataRepository') {
      return realRepo;
    }
    return new Proxy(realRepo, {
      get(target, prop, receiver) {
        const runner = activeTmpDataOverrides.get(prop);
        if (runner !== undefined) {
          const rawMember = Reflect.get(target, prop, receiver);
          return (...args: unknown[]) => runner({ target, rawMember, args });
        }
        return Reflect.get(target, prop, receiver);
      }
    });
  }
});

/** 在单次异步/同步回调作用域内覆写 `TmpDataRepository` 指定方法并在结束后自动恢复。 */
export const withTmpDataRepoOverride = async <K extends keyof TmpDataRepository, R>({
  method,
  override,
  run
}: {
  method: K;
  override: (
    params: Parameters<TmpDataRepository[K]>[0],
    original: (params: Parameters<TmpDataRepository[K]>[0]) => ReturnType<TmpDataRepository[K]>
  ) => ReturnType<TmpDataRepository[K]>;
  run: () => Promise<R> | R;
}): Promise<R> => {
  const previous = activeTmpDataOverrides.get(method);
  activeTmpDataOverrides.set(method, ({ target, rawMember, args }) => {
    const original = (
      callParams: Parameters<TmpDataRepository[K]>[0]
    ): ReturnType<TmpDataRepository[K]> => {
      if (typeof rawMember !== 'function') {
        throw new TypeError(`TmpDataRepository.${String(method)} is not a function`);
      }
      return Reflect.apply(rawMember, target, [callParams]);
    };
    return Reflect.apply(override, undefined, [args[0], original]);
  });

  try {
    return await run();
  } finally {
    if (previous !== undefined) {
      activeTmpDataOverrides.set(method, previous);
    } else {
      activeTmpDataOverrides.delete(method);
    }
  }
};
