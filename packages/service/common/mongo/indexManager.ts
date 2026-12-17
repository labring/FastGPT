import { getLogger, LogCategories } from '../logger';
import type { Model } from 'mongoose';

const defaultLogger = getLogger(LogCategories.INFRA.MONGO);

type MongoIndexLogger = {
  debug: (message: string, data?: Record<string, unknown>) => void;
  info: (message: string, data?: Record<string, unknown>) => void;
  warn: (message: string, data?: Record<string, unknown>) => void;
  error: (message: string, data?: Record<string, unknown>) => void;
};

type MongooseDiffIndexesResult = {
  toDrop: string[];
  toCreate: unknown[];
};

export type MongoIndexSyncResult = {
  modelName: string;
  collectionName: string;
  toDrop: string[];
  toCreate: unknown[];
};

type SyncModelIndexesParams = {
  model: Model<any>;
  logger?: MongoIndexLogger;
};

/** 读取 `MONGO_DEPRECATE_INDEX` 环境变量（默认 `true`，`false` / `0` 时跳过迁移阶段的废弃索引清理）。 */
export const isMongoDeprecateIndexEnabled = (): boolean => {
  const raw = process.env.MONGO_DEPRECATE_INDEX;
  if (raw === undefined) {
    return true;
  }
  const normalized = raw.trim().toLowerCase();
  return normalized !== 'false' && normalized !== '0';
};

/**
 * MongoDB 索引管理入口。
 *
 * 启动期仅做只增安全同步：补建当前 Schema 索引，对 Schema 外未知索引只记录不删除，
 * 以保护客户自建索引；历史索引删除统一由 N+1 版本迁移任务（`mongoIndexCleanup.ts`）执行。
 */
export class MongoIndexManager {
  private static modelIndexTasks = new Map<Model<any>, Promise<MongoIndexSyncResult>>();

  private static getCollectionName(model: Model<any>) {
    return model.collection.collectionName;
  }

  /**
   * 只计算当前 Schema 和数据库索引的差异，不创建也不删除任何索引。
   *
   * `toDrop` 仅表示 Mongoose 认为 Schema 外存在的索引，不能直接作为删除清单。
   */
  static async inspectModelIndexes(model: Model<any>): Promise<MongoIndexSyncResult> {
    const diff = (await model.diffIndexes({
      indexOptionsToCreate: true
    })) as MongooseDiffIndexesResult;

    return {
      modelName: model.modelName,
      collectionName: MongoIndexManager.getCollectionName(model),
      toDrop: diff.toDrop,
      toCreate: diff.toCreate
    };
  }

  /**
   * 主动同步单个 Model 的索引（只增补建，不删除已有索引）。
   *
   * 同一进程内针对同一个 Model 的并发调用复用进行中的任务，完成后允许重连或热加载再次检查。
   */
  static async syncModelIndexes(params: SyncModelIndexesParams): Promise<MongoIndexSyncResult> {
    const existingTask = MongoIndexManager.modelIndexTasks.get(params.model);
    if (existingTask) {
      return existingTask;
    }

    const task = MongoIndexManager.syncModelIndexesInner(params);
    MongoIndexManager.modelIndexTasks.set(params.model, task);

    try {
      return await task;
    } finally {
      if (MongoIndexManager.modelIndexTasks.get(params.model) === task) {
        MongoIndexManager.modelIndexTasks.delete(params.model);
      }
    }
  }

  private static async syncModelIndexesInner({
    model,
    logger = defaultLogger
  }: SyncModelIndexesParams): Promise<MongoIndexSyncResult> {
    const inspection = await MongoIndexManager.inspectModelIndexes(model);

    if (inspection.toDrop.length > 0) {
      logger.warn('Detected MongoDB indexes not declared by FastGPT schema', {
        collectionName: inspection.collectionName,
        indexNames: inspection.toDrop
      });
    }

    await model.createIndexes({ background: true });

    if (inspection.toCreate.length > 0) {
      logger.info('MongoDB indexes synchronized', {
        collectionName: inspection.collectionName,
        created: inspection.toCreate.length
      });
    }

    return inspection;
  }
}
