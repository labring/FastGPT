import type { Model, Mongoose } from 'mongoose';
import { DAL_MANAGED_MONGO_MODEL_SYMBOL } from '../db/mongo/runtime';

type SavedMethodDescriptor = {
  key: PropertyKey;
  hadOwn: boolean;
  descriptor?: PropertyDescriptor;
};

type TestMongoIndexReadinessState = {
  readyModels: WeakSet<Model<any>>;
  inFlight: WeakMap<Model<any>, Promise<void>>;
  collectionModels: Map<object, Set<Model<any>>>;
  wrappedCollections: Map<object, SavedMethodDescriptor[]>;
  dirtyCollectionNames: Set<string>;
  hasEverDirtied: boolean;
  wrappedDb?: {
    db: object;
    saved: SavedMethodDescriptor;
  };
  originalModelFn: Mongoose['model'];
};

const testReadinessStates = new WeakMap<Mongoose, TestMongoIndexReadinessState>();

const TEST_MONGO_COLLECTION_WRITE_METHODS = new Set<string>([
  'insertOne',
  'insertMany',
  'updateOne',
  'updateMany',
  'replaceOne',
  'findOneAndUpdate',
  'findOneAndReplace',
  'findOneAndDelete',
  'bulkWrite',
  'deleteOne',
  'deleteMany'
]);

const TEST_MONGO_COLLECTION_ASYNC_BARRIER_METHODS = [
  'insertOne',
  'insertMany',
  'updateOne',
  'updateMany',
  'replaceOne',
  'findOneAndUpdate',
  'findOneAndReplace',
  'findOneAndDelete',
  'bulkWrite',
  'findOne',
  'countDocuments',
  'distinct',
  'deleteOne',
  'deleteMany'
] as const;

const TEST_MONGO_COLLECTION_CURSOR_BARRIER_METHODS = ['find', 'aggregate'] as const;

const TEST_MONGO_CURSOR_CONSUME_METHODS: readonly PropertyKey[] = [
  'toArray',
  'next',
  'hasNext',
  'tryNext',
  'forEach',
  'count',
  Symbol.asyncIterator
];

const dedupeMongoClients = (clients: readonly (Mongoose | undefined)[]): Mongoose[] =>
  Array.from(new Set(clients.filter((client): client is Mongoose => client !== undefined)));

const getCollectionName = (collection: object): string | undefined => {
  const name =
    (collection as { collectionName?: unknown; name?: unknown }).collectionName ??
    (collection as { name?: unknown }).name;
  return typeof name === 'string' && name.length > 0 ? name : undefined;
};

const ensureModelIndexesReady = ({
  client,
  state,
  model
}: {
  client: Mongoose;
  state: TestMongoIndexReadinessState;
  model: Model<any>;
}): Promise<void> => {
  if (state.readyModels.has(model) || model.schema.get('autoIndex') === false) {
    return Promise.resolve();
  }
  if (client.connection.readyState !== 1) {
    return Promise.resolve();
  }

  let task = state.inFlight.get(model);
  if (task === undefined) {
    task = model
      .createIndexes()
      .then(() => {
        state.readyModels.add(model);
        state.inFlight.delete(model);
      })
      .catch((error) => {
        state.inFlight.delete(model);
        throw error;
      });
    state.inFlight.set(model, task);
  }
  return task;
};

const invokeMethodAfterReady = ({
  receiver,
  method,
  args,
  waitReady
}: {
  receiver: unknown;
  method: (...a: unknown[]) => unknown;
  args: unknown[];
  waitReady: () => Promise<void>;
}): unknown => {
  const lastArg = args[args.length - 1];
  if (typeof lastArg === 'function') {
    void waitReady().then(
      () => {
        method.apply(receiver, args);
      },
      (error) => {
        (lastArg as (err: unknown) => void)(error);
      }
    );
    return undefined;
  }
  return waitReady().then(() => method.apply(receiver, args));
};

const createReadyAsyncIterator = async function* ({
  receiver,
  method,
  args,
  waitReady
}: {
  receiver: unknown;
  method: (...a: unknown[]) => AsyncIterableIterator<unknown>;
  args: unknown[];
  waitReady: () => Promise<void>;
}) {
  await waitReady();
  for await (const doc of method.apply(receiver, args)) {
    yield doc;
  }
};

const wrapCursorForTestReadiness = ({
  cursor,
  waitReady
}: {
  cursor: unknown;
  waitReady: () => Promise<void>;
}): unknown => {
  if (cursor === null || typeof cursor !== 'object') {
    return cursor;
  }
  const target = cursor as Record<PropertyKey, unknown>;

  for (const consumeMethod of TEST_MONGO_CURSOR_CONSUME_METHODS) {
    const originalConsume = target[consumeMethod];
    if (typeof originalConsume !== 'function') {
      continue;
    }

    if (consumeMethod === Symbol.asyncIterator) {
      target[consumeMethod] = function (this: unknown, ...args: unknown[]) {
        return createReadyAsyncIterator({
          receiver: this,
          method: originalConsume as (...a: unknown[]) => AsyncIterableIterator<unknown>,
          args,
          waitReady
        });
      };
      continue;
    }

    target[consumeMethod] = function (this: unknown, ...args: unknown[]) {
      return invokeMethodAfterReady({
        receiver: this,
        method: originalConsume as (...a: unknown[]) => unknown,
        args,
        waitReady
      });
    };
  }

  return cursor;
};

const isModelLike = (value: unknown): value is Model<any> =>
  value !== undefined &&
  value !== null &&
  (typeof value === 'function' || typeof value === 'object');

const wrapDbCollectionAccessorForDirtyTracking = ({
  client,
  state
}: {
  client: Mongoose;
  state: TestMongoIndexReadinessState;
}): void => {
  if (state.wrappedDb !== undefined) {
    return;
  }
  const db: unknown = client.connection.db;
  if (db === undefined || db === null || typeof db !== 'object') {
    return;
  }
  const original: unknown = Reflect.get(db, 'collection');
  if (typeof original !== 'function') {
    return;
  }
  const hadOwn = Object.prototype.hasOwnProperty.call(db, 'collection');
  const saved: SavedMethodDescriptor = {
    key: 'collection',
    hadOwn,
    descriptor: hadOwn ? Object.getOwnPropertyDescriptor(db, 'collection') : undefined
  };

  // 拦截直接通过原生 `db.collection(name)` 访问的集合，确保绕过 Mongoose Model 的写入也会被精准清理。
  Reflect.set(db, 'collection', function (this: unknown, name: unknown, ...rest: unknown[]) {
    if (typeof name === 'string' && name.length > 0 && !name.startsWith('system.')) {
      state.dirtyCollectionNames.add(name);
      state.hasEverDirtied = true;
    }
    return (original as (...a: unknown[]) => unknown).apply(this, [name, ...rest]);
  });

  state.wrappedDb = { db, saved };
};

const wrapModelCollectionForTestReadiness = ({
  client,
  state,
  model
}: {
  client: Mongoose;
  state: TestMongoIndexReadinessState;
  model: Model<any>;
}): void => {
  const collection: unknown = model.collection;
  if (collection === undefined || collection === null || typeof collection !== 'object') {
    return;
  }

  if (model.schema.get('autoIndex') !== false) {
    let boundModels = state.collectionModels.get(collection);
    if (boundModels === undefined) {
      boundModels = new Set<Model<any>>();
      state.collectionModels.set(collection, boundModels);
    }
    boundModels.add(model);
  }

  if (state.wrappedCollections.has(collection)) {
    return;
  }

  const collectionName = getCollectionName(collection);
  const savedDescriptors: SavedMethodDescriptor[] = [];
  const getPendingModels = (): Model<any>[] => {
    const models = state.collectionModels.get(collection);
    if (models === undefined) {
      return [];
    }
    return Array.from(models).filter(
      (boundModel) =>
        boundModel.schema.get('autoIndex') !== false && !state.readyModels.has(boundModel)
    );
  };

  const isFastPathReady = () =>
    testReadinessStates.get(client) !== state ||
    client.connection.readyState !== 1 ||
    getPendingModels().length === 0;

  const waitReady = async (): Promise<void> => {
    const pending = getPendingModels();
    if (pending.length === 0) {
      return;
    }
    await Promise.all(
      pending.map((pendingModel) => ensureModelIndexesReady({ client, state, model: pendingModel }))
    );
  };

  for (const methodName of TEST_MONGO_COLLECTION_ASYNC_BARRIER_METHODS) {
    const original: unknown = Reflect.get(collection, methodName);
    if (typeof original !== 'function') {
      continue;
    }
    const isWriteMethod = TEST_MONGO_COLLECTION_WRITE_METHODS.has(methodName);
    const hadOwn = Object.prototype.hasOwnProperty.call(collection, methodName);
    savedDescriptors.push({
      key: methodName,
      hadOwn,
      descriptor: hadOwn ? Object.getOwnPropertyDescriptor(collection, methodName) : undefined
    });
    Reflect.set(collection, methodName, function (this: unknown, ...args: unknown[]) {
      if (isWriteMethod && collectionName !== undefined) {
        state.dirtyCollectionNames.add(collectionName);
        state.hasEverDirtied = true;
      }
      if (isFastPathReady()) {
        return (original as (...a: unknown[]) => unknown).apply(this, args);
      }
      return invokeMethodAfterReady({
        receiver: this,
        method: original as (...a: unknown[]) => unknown,
        args,
        waitReady
      });
    });
  }

  for (const methodName of TEST_MONGO_COLLECTION_CURSOR_BARRIER_METHODS) {
    const original: unknown = Reflect.get(collection, methodName);
    if (typeof original !== 'function') {
      continue;
    }
    const hadOwn = Object.prototype.hasOwnProperty.call(collection, methodName);
    savedDescriptors.push({
      key: methodName,
      hadOwn,
      descriptor: hadOwn ? Object.getOwnPropertyDescriptor(collection, methodName) : undefined
    });
    Reflect.set(collection, methodName, function (this: unknown, ...args: unknown[]) {
      if (isFastPathReady()) {
        return (original as (...a: unknown[]) => unknown).apply(this, args);
      }
      if (typeof args[args.length - 1] === 'function') {
        return invokeMethodAfterReady({
          receiver: this,
          method: original as (...a: unknown[]) => unknown,
          args,
          waitReady
        });
      }
      const result = (original as (...a: unknown[]) => unknown).apply(this, args);
      if (
        result !== null &&
        typeof result === 'object' &&
        typeof (result as PromiseLike<unknown>).then === 'function'
      ) {
        return waitReady().then(() => result);
      }
      return wrapCursorForTestReadiness({ cursor: result, waitReady });
    });
  }

  state.wrappedCollections.set(collection, savedDescriptors);
};

const wrapClientModelForTestReadiness = ({
  client,
  state
}: {
  client: Mongoose;
  state: TestMongoIndexReadinessState;
}): void => {
  const wrappedModelFn = new Proxy(state.originalModelFn, {
    apply(target, thisArg, argArray) {
      const model: unknown = Reflect.apply(target, thisArg, argArray);
      if (isModelLike(model)) {
        wrapModelCollectionForTestReadiness({ client, state, model });
        if (model.schema?.get('autoIndex') !== false && client.connection.readyState === 1) {
          void ensureModelIndexesReady({ client, state, model }).catch(() => undefined);
        }
      }
      return model;
    }
  });
  (client as { model: Mongoose['model'] }).model = wrappedModelFn;
};

/** 为测试客户端显式确保当前已注册模型的索引全部就绪。 */
export const ensureTestMongoIndexes = async (
  clients: readonly (Mongoose | undefined)[]
): Promise<void> => {
  const uniqueClients = dedupeMongoClients(clients);
  const tasks: Promise<void>[] = [];

  for (const client of uniqueClients) {
    if (client.connection.readyState !== 1) {
      continue;
    }
    const activeState = testReadinessStates.get(client);
    for (const model of Object.values(client.models)) {
      if (model.schema.get('autoIndex') === false) {
        continue;
      }
      if (activeState !== undefined) {
        wrapModelCollectionForTestReadiness({ client, state: activeState, model });
        tasks.push(ensureModelIndexesReady({ client, state: activeState, model }));
      } else {
        tasks.push(model.createIndexes().then(() => undefined));
      }
    }
  }

  if (tasks.length > 0) {
    await Promise.all(tasks);
  }
};

/** 启用共享的测试态 Mongo 索引就绪契约与脏集合追踪（主仓、Pro 与集成测试装配层统一入口）。 */
export const enableTestMongoIndexReadiness = async (
  clients: readonly (Mongoose | undefined)[]
): Promise<void> => {
  const uniqueClients = dedupeMongoClients(clients);

  for (const client of uniqueClients) {
    client.set('autoIndex', false);
    const existing = testReadinessStates.get(client);
    if (existing !== undefined) {
      wrapDbCollectionAccessorForDirtyTracking({ client, state: existing });
      continue;
    }
    const state: TestMongoIndexReadinessState = {
      readyModels: new WeakSet<Model<any>>(),
      inFlight: new WeakMap<Model<any>, Promise<void>>(),
      collectionModels: new Map(),
      wrappedCollections: new Map(),
      dirtyCollectionNames: new Set<string>(),
      hasEverDirtied: false,
      originalModelFn: client.model
    };
    testReadinessStates.set(client, state);
    wrapClientModelForTestReadiness({ client, state });
    wrapDbCollectionAccessorForDirtyTracking({ client, state });

    for (const model of Object.values(client.models)) {
      wrapModelCollectionForTestReadiness({ client, state, model });
    }
  }

  await ensureTestMongoIndexes(uniqueClients);
};

/**
 * 仅清理本用例实际触及过的脏集合文档，避免每个用例结束调用 `listCollections()` 与全库空删。
 * 若客户端未启用就绪屏障，则安全回退至全库集合遍历清理。
 */
export const clearTestMongoDirtyCollections = async (
  clients: readonly (Mongoose | undefined)[]
): Promise<void> => {
  const uniqueClients = dedupeMongoClients(clients);

  await Promise.all(
    uniqueClients.map(async (client) => {
      const database = client.connection.db;
      if (!database || client.connection.readyState !== 1) return;

      const state = testReadinessStates.get(client);
      if (state === undefined) {
        const collections = await database.collections();
        await Promise.all(collections.map((collection) => collection.deleteMany({})));
        return;
      }

      if (state.dirtyCollectionNames.size === 0) {
        return;
      }

      const dirtyNames = Array.from(state.dirtyCollectionNames);
      state.dirtyCollectionNames.clear();

      // 绕过自身 `db.collection` 包装，防止清理过程把集合重新标脏。
      type RawCollectionFn = (
        name: string
      ) => ReturnType<NonNullable<typeof database>['collection']>;
      const rawCollectionFn: RawCollectionFn =
        state.wrappedDb !== undefined
          ? ((state.wrappedDb.saved.descriptor?.value as RawCollectionFn | undefined) ??
            Object.getPrototypeOf(database).collection)
          : database.collection;

      await Promise.all(
        dirtyNames.map((name) =>
          rawCollectionFn
            .call(database, name)
            .deleteMany({})
            .catch(() => undefined)
        )
      );
    })
  );
};

/** 返回指定客户端自启用追踪以来是否发生过集合写入或原生集合访问，用于跳过无写入测试文件的 `dropDatabase()`。 */
export const hasTestMongoEverDirtied = (clients: readonly (Mongoose | undefined)[]): boolean => {
  for (const client of dedupeMongoClients(clients)) {
    const state = testReadinessStates.get(client);
    if (state === undefined || state.hasEverDirtied) {
      return true;
    }
  }
  return false;
};

/** 清理并恢复测试客户端上的 `client.model`、`db.collection` 与 `model.collection` 拦截及状态缓存。 */
export const disableTestMongoIndexReadiness = (
  clients: readonly (Mongoose | undefined)[]
): void => {
  for (const client of dedupeMongoClients(clients)) {
    const state = testReadinessStates.get(client);
    if (state === undefined) {
      continue;
    }
    if (state.wrappedDb !== undefined) {
      const { db, saved } = state.wrappedDb;
      const target = db as Record<PropertyKey, unknown>;
      if (saved.hadOwn && saved.descriptor !== undefined) {
        Object.defineProperty(target, saved.key, saved.descriptor);
      } else {
        Reflect.deleteProperty(target, saved.key);
      }
      state.wrappedDb = undefined;
    }
    for (const [collection, savedDescriptors] of state.wrappedCollections) {
      const target = collection as Record<PropertyKey, unknown>;
      for (const entry of savedDescriptors) {
        if (entry.hadOwn && entry.descriptor !== undefined) {
          Object.defineProperty(target, entry.key, entry.descriptor);
        } else {
          Reflect.deleteProperty(target, entry.key);
        }
      }
    }
    state.wrappedCollections.clear();
    state.collectionModels.clear();
    state.dirtyCollectionNames.clear();
    (client as { model: Mongoose['model'] }).model = state.originalModelFn;
    testReadinessStates.delete(client);
  }
};

/**
 * 清理指定 `Mongoose` 客户端上由 `@fastgpt/dal` `mongoModelBinder` 注册的 Model，
 * 供测试在 `vi.resetModules()` 重载 Schema 声明时同步重置连接上的模型生命周期，
 * 避免持久连接残留旧 Schema 实例导致跨模块图冲突，且不影响 `beforeAll` 注册的存量模型。
 */
export const clearTestDalMongoModels = (clients: readonly (Mongoose | undefined)[]): void => {
  for (const client of dedupeMongoClients(clients)) {
    const state = testReadinessStates.get(client);
    for (const [modelName, model] of Object.entries(client.models)) {
      if (Reflect.get(model, DAL_MANAGED_MONGO_MODEL_SYMBOL) !== true) {
        continue;
      }
      if (state !== undefined) {
        const collection: unknown = model.collection;
        if (collection !== undefined && collection !== null && typeof collection === 'object') {
          state.collectionModels.get(collection)?.delete(model);
        }
      }
      client.deleteModel(modelName);
    }
  }
};
