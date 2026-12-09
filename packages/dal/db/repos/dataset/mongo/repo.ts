import { MongoRepositoryBase } from '../../../mongo/base';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  DatasetLegacySystemRootMetaReadSchema,
  DatasetPermissionLockReadSchema,
  DatasetPermissionSyncContextReadSchema,
  DatasetSearchTargetReadSchema,
  type DatasetApiSyncRepository,
  type DatasetLegacySystemRootMetaDTO,
  type DatasetPermissionLockDTO,
  type DatasetPermissionSyncContextDTO,
  type DatasetSearchRepository,
  type DatasetSearchTargetDTO
} from '../repo.type';
import { datasetApiSyncMongoCollection, type DatasetApiSyncMongoDoc } from './schema';

const PERMISSION_SYNC_CONTEXT_PROJECTION = {
  _id: 0,
  tmbId: 1,
  collectionPermissionEnabled: 1,
  apiDatasetServer: 1
} as const;

const PERMISSION_LOCK_PROJECTION = {
  _id: 0,
  apiDatasetServer: 1
} as const;

const LEGACY_SYSTEM_ROOT_META_PROJECTION = {
  _id: 1,
  teamId: 1,
  collectionPermissionEnabled: 1
} as const;

/**
 * datasets 的 MongoDB 仓储实现（API 知识库同步范围与权限托管）。
 * 统一收口裸 Model 访问、`ObjectId` 转换与 `DbSession` 解包，出口经窄 Read Schema 归一化为 DTO。
 */
export class MongoDatasetApiSyncRepository
  extends MongoRepositoryBase<DatasetApiSyncMongoDoc, typeof DatasetLegacySystemRootMetaReadSchema>
  implements DatasetApiSyncRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: datasetApiSyncMongoCollection,
      readSchema: DatasetLegacySystemRootMetaReadSchema,
      runtime
    });
  }

  /**
   * 读取权限同步抓取前所需的知识库上下文，经与锁库复核一致的 Read Schema 归一化 `apiDatasetServer`。
   */
  async findPermissionSyncContext({
    datasetId,
    teamId,
    tx
  }: {
    datasetId: string;
    teamId: string;
    tx?: DbSession;
  }): Promise<DatasetPermissionSyncContextDTO | null> {
    const readOpts = this.readOpts({ tx });
    const datasetOid = this.tryOid(datasetId);
    const teamOid = this.tryOid(teamId);
    if (datasetOid === null || teamOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ _id: datasetOid, teamId: teamOid }, PERMISSION_SYNC_CONTEXT_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc, DatasetPermissionSyncContextReadSchema);
  }

  /**
   * 锁住知识库文档并递增 collectionPermissionVersion，返回最新的 apiDatasetServer 快照。
   * 写权限事务通过版本自增与并发启停托管产生写冲突，重试时重读最新配置决定是否丢弃旧轮次。
   */
  async bumpCollectionPermissionVersion({
    datasetId,
    teamId,
    tx
  }: {
    datasetId: string;
    teamId: string;
    tx?: DbSession;
  }): Promise<DatasetPermissionLockDTO | null> {
    const txOpts = this.txOpts(tx);
    const datasetOid = this.tryOid(datasetId);
    const teamOid = this.tryOid(teamId);
    if (datasetOid === null || teamOid === null) {
      return null;
    }

    const doc = await this.model
      .findOneAndUpdate(
        { _id: datasetOid, teamId: teamOid },
        { $inc: { collectionPermissionVersion: 1 } },
        {
          ...txOpts,
          returnDocument: 'after',
          projection: PERMISSION_LOCK_PROJECTION
        }
      )
      .lean();
    return this.parseNullable(doc, DatasetPermissionLockReadSchema);
  }

  /**
   * 递增 API 知识库的同步范围版本，并按需同步更新 `syncAll`。
   * 用于在同一 Dataset 文档上将范围变更与 Pro 自动建档串行化（写冲突由事务层重试）。
   */
  async updateSyncScope({
    teamId,
    datasetId,
    syncAll,
    tx
  }: {
    teamId: string;
    datasetId: string;
    syncAll?: boolean;
    tx?: DbSession;
  }): Promise<void> {
    const txOpts = this.txOpts(tx);
    const datasetOid = this.tryOid(datasetId);
    const teamOid = this.tryOid(teamId);
    if (datasetOid === null || teamOid === null) {
      return;
    }

    await this.model.updateOne(
      { _id: datasetOid, teamId: teamOid },
      {
        ...(syncAll !== undefined ? { $set: { syncAll } } : {}),
        $inc: { syncScopeVersion: 1 }
      },
      txOpts
    );
  }

  /** 读取清理历史 SYSTEM_ROOT 哨兵所需的知识库元信息。 */
  async findLegacySystemRootMetaById({
    datasetId,
    tx
  }: {
    datasetId: string;
    tx?: DbSession;
  }): Promise<DatasetLegacySystemRootMetaDTO | null> {
    const readOpts = this.readOpts({ tx });
    const datasetOid = this.tryOid(datasetId);
    if (datasetOid === null) {
      return null;
    }

    const doc = await this.model
      .findById(datasetOid, LEGACY_SYSTEM_ROOT_META_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc);
  }

  /** 回填历史知识库的 `syncAll = true`。 */
  async markSyncAllEnabled({
    datasetId,
    tx
  }: {
    datasetId: string;
    tx?: DbSession;
  }): Promise<void> {
    const txOpts = this.txOpts(tx);
    const datasetOid = this.tryOid(datasetId);
    if (datasetOid === null) {
      return;
    }

    await this.model.updateOne({ _id: datasetOid }, { $set: { syncAll: true } }, txOpts);
  }
}

const SEARCH_TARGET_PROJECTION = {
  _id: 1,
  teamId: 1,
  name: 1,
  type: 1,
  vectorModelId: 1,
  vectorModel: 1,
  vlmModelId: 1,
  vlmModel: 1
} as const;

/**
 * datasets 的 MongoDB 检索目标只读仓储实现（复用既有 `datasetApiSyncMongoCollection` 物理集合声明）。
 * 在仓储边界先校验会话再拦截非法 ObjectId，经 `DatasetSearchTargetReadSchema` 归一化出口。
 */
export class MongoDatasetSearchRepository
  extends MongoRepositoryBase<DatasetApiSyncMongoDoc, typeof DatasetSearchTargetReadSchema>
  implements DatasetSearchRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: datasetApiSyncMongoCollection,
      readSchema: DatasetSearchTargetReadSchema,
      runtime
    });
  }

  /** 按团队与 ID 查询未删除的知识库检索目标；非法 ID 统一返回 null。 */
  async findActiveSearchTargetById({
    datasetId,
    teamId,
    tx
  }: {
    datasetId: string;
    teamId: string;
    tx?: DbSession;
  }): Promise<DatasetSearchTargetDTO | null> {
    const readOpts = this.readOpts({ tx });
    const datasetOid = this.tryOid(datasetId);
    const teamOid = this.tryOid(teamId);
    if (datasetOid === null || teamOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          _id: datasetOid,
          teamId: teamOid,
          deleteTime: null
        },
        SEARCH_TARGET_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseNullable(doc);
  }
}
