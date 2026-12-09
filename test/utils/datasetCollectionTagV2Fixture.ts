import type * as DalContainerModule from '@fastgpt/dal/db/container';
import type { DatasetCollectionTagV2Repository } from '@fastgpt/dal/db/repos/datasetCollectionTagV2/repo.type';
import { connectionMongo } from '@fastgpt/service/common/mongo';

export const DATASET_COLLECTION_TAG_V2_COLLECTION_NAME = 'dataset_collection_tags_v2';

type DatasetCollectionTagV2OverrideRunner = (params: {
  target: object;
  rawMember: unknown;
  args: readonly unknown[];
}) => unknown;

const activeTagV2Overrides = new Map<PropertyKey, DatasetCollectionTagV2OverrideRunner>();

/** 获取 `dataset_collection_tags_v2` 原始 MongoDB 集合句柄，供测试断言持久态与写入历史脏数据。 */
export const getDatasetCollectionTagV2Collection = () => {
  const db = connectionMongo.connection.db;
  if (db === undefined) {
    throw new Error('MongoDB connection is not ready');
  }
  return db.collection(DATASET_COLLECTION_TAG_V2_COLLECTION_NAME);
};

/**
 * 为 `vi.mock('@fastgpt/dal/db/container', ...)` 构造共享代理工厂：
 * 统一拦截 `DatasetCollectionTagV2Repository`，支持静态 mock handlers 与作用域临时覆写。
 */
export const createDatasetCollectionTagV2ContainerMock = (
  actual: typeof DalContainerModule,
  mockHandlers?: Partial<DatasetCollectionTagV2Repository>
): typeof DalContainerModule => ({
  ...actual,
  injectRepo: <TRepo extends object>(
    token: Parameters<typeof actual.injectRepo<TRepo>>[0]
  ): TRepo => {
    const realRepo = actual.injectRepo(token);
    if (token.name !== 'DatasetCollectionTagV2Repository') {
      return realRepo;
    }
    return new Proxy(realRepo, {
      get(target, prop, receiver) {
        const overrideRunner = activeTagV2Overrides.get(prop);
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

/** 在单次异步/同步作用域内临时覆写 `DatasetCollectionTagV2Repository` 指定方法并自动恢复。 */
export const withDatasetCollectionTagV2RepoOverride = async <
  K extends keyof DatasetCollectionTagV2Repository,
  R
>({
  method,
  override,
  run
}: {
  method: K;
  override: (
    params: Parameters<DatasetCollectionTagV2Repository[K]>[0],
    original: (
      params: Parameters<DatasetCollectionTagV2Repository[K]>[0]
    ) => ReturnType<DatasetCollectionTagV2Repository[K]>
  ) => ReturnType<DatasetCollectionTagV2Repository[K]>;
  run: () => Promise<R> | R;
}): Promise<R> => {
  const previous = activeTagV2Overrides.get(method);
  activeTagV2Overrides.set(method, ({ target, rawMember, args }) => {
    const original = (
      callParams: Parameters<DatasetCollectionTagV2Repository[K]>[0]
    ): ReturnType<DatasetCollectionTagV2Repository[K]> => {
      if (typeof rawMember !== 'function') {
        throw new TypeError(`DatasetCollectionTagV2Repository.${String(method)} is not a function`);
      }
      return Reflect.apply(rawMember, target, [callParams]);
    };
    return Reflect.apply(override, undefined, [args[0], original]);
  });

  try {
    return await run();
  } finally {
    if (previous !== undefined) {
      activeTagV2Overrides.set(method, previous);
    } else {
      activeTagV2Overrides.delete(method);
    }
  }
};
