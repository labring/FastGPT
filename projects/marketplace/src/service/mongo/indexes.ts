import type { IndexDefinition, IndexOptions, Model, Schema } from 'mongoose';

type MarketplaceMongoIndexLogger = {
  info: (message: string, data?: Record<string, unknown>) => void;
  warn: (message: string, data?: Record<string, unknown>) => void;
};

export type MarketplaceMongoIndexSyncResult = {
  modelName: string;
  collectionName: string;
  toDrop: unknown[];
  toCreate: unknown[];
};

const modelIndexTasks = new Map<Model<any>, Promise<MarketplaceMongoIndexSyncResult>>();

/** 显式注册当前 Schema 所需的 MongoDB 索引。 */
export const defineIndex = (
  schema: Schema,
  { key, options }: { key: IndexDefinition; options?: IndexOptions }
): void => {
  schema.index(key, options);
};

const syncMarketplaceModelIndexesInner = async ({
  model,
  logger
}: {
  model: Model<any>;
  logger?: MarketplaceMongoIndexLogger;
}): Promise<MarketplaceMongoIndexSyncResult> => {
  const collectionName = model.collection.collectionName;
  const diff = await model.diffIndexes({ indexOptionsToCreate: true });

  if (diff.toDrop.length > 0) {
    logger?.warn('Detected MongoDB indexes not declared by FastGPT schema', {
      collectionName,
      indexNames: diff.toDrop
    });
  }

  // 只增补建缺失索引，严禁自动删除数据库内已有或自建索引。
  await model.createIndexes({ background: true });

  if (diff.toCreate.length > 0) {
    logger?.info('MongoDB indexes synchronized', {
      collectionName,
      created: diff.toCreate.length
    });
  }

  return {
    modelName: model.modelName,
    collectionName,
    toDrop: diff.toDrop,
    toCreate: diff.toCreate
  };
};

/**
 * 同步单个 Marketplace Model 的 MongoDB 索引（只增补建并按 Model 维度去重并发任务）。
 *
 * 完成后清理进行中映射项，允许后续重连或热重载再次校验。
 */
export const syncMarketplaceModelIndexes = async ({
  model,
  logger
}: {
  model: Model<any>;
  logger?: MarketplaceMongoIndexLogger;
}): Promise<MarketplaceMongoIndexSyncResult> => {
  const existingTask = modelIndexTasks.get(model);
  if (existingTask) {
    return existingTask;
  }

  const task = syncMarketplaceModelIndexesInner({ model, logger });
  modelIndexTasks.set(model, task);

  try {
    return await task;
  } finally {
    if (modelIndexTasks.get(model) === task) {
      modelIndexTasks.delete(model);
    }
  }
};
