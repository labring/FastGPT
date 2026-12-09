import type { Types } from 'mongoose';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { MongoRepositoryBase } from '../../../mongo/base';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  DatasetCollectionDatasetIdReadSchema,
  DatasetCollectionIdReadSchema,
  DatasetCollectionLegacySentinelReadSchema,
  DatasetCollectionTreeNodeReadSchema,
  type DatasetCollectionApiSyncRepository,
  type DatasetCollectionLegacySentinelDTO,
  type DatasetCollectionSearchRepository,
  type DatasetCollectionTreeNodeDTO
} from '../repo.type';
import {
  datasetCollectionApiSyncMongoCollection,
  type DatasetCollectionApiSyncMongoDoc
} from './schema';

const DATASET_ID_PROJECTION = { _id: 0, datasetId: 1 } as const;
const TREE_NODE_PROJECTION = { _id: 1, parentId: 1, inheritPermission: 1 } as const;
const LEGACY_SENTINEL_PROJECTION = { _id: 1, teamId: 1, inheritPermission: 1 } as const;

/**
 * dataset_collections 的 MongoDB 仓储实现（API 同步范围、权限物化与历史哨兵清理）。
 * 统一收口裸 Model 访问、`ObjectId` 转换与 `DbSession` 解包，出口经窄 Read Schema 归一化为 DTO。
 */
export class MongoDatasetCollectionApiSyncRepository
  extends MongoRepositoryBase<
    DatasetCollectionApiSyncMongoDoc,
    typeof DatasetCollectionTreeNodeReadSchema
  >
  implements DatasetCollectionApiSyncRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: datasetCollectionApiSyncMongoCollection,
      readSchema: DatasetCollectionTreeNodeReadSchema,
      runtime
    });
  }

  /** 将指定集合批量翻为独立权限态（inheritPermission=false）。 */
  async markIndependent({
    teamId,
    datasetId,
    collectionIds,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionIds: string[];
    tx?: DbSession;
  }): Promise<void> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const collectionOids = this.validUniqueOids(collectionIds);
    if (teamOid === null || datasetOid === null || collectionOids.length === 0) return;

    await this.model.updateMany(
      { teamId: teamOid, datasetId: datasetOid, _id: { $in: collectionOids } },
      { $set: { inheritPermission: false } },
      txOpts
    );
  }

  /** 查询指定集合所属的 datasetId（供权限树传播固定索引前缀）。 */
  async findDatasetIdById({
    teamId,
    collectionId,
    tx
  }: {
    teamId: string;
    collectionId: string;
    tx?: DbSession;
  }): Promise<string | undefined> {
    const readOpts = this.readOpts({ tx });
    const teamOid = this.tryOid(teamId);
    const collectionOid = this.tryOid(collectionId);
    if (teamOid === null || collectionOid === null) return undefined;

    const row = await this.model
      .findOne({ _id: collectionOid, teamId: teamOid }, DATASET_ID_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(row, DatasetCollectionDatasetIdReadSchema)?.datasetId;
  }

  /** 按层查询指定父集合列表的直接子集合（含继承标志）。 */
  async findDirectChildren({
    teamId,
    datasetId,
    parentIds,
    tx
  }: {
    teamId: string;
    datasetId?: string;
    parentIds: string[];
    tx?: DbSession;
  }): Promise<DatasetCollectionTreeNodeDTO[]> {
    const readOpts = this.readOpts({ tx });
    const teamOid = this.tryOid(teamId);
    const datasetOid = datasetId !== undefined ? this.tryOid(datasetId) : undefined;
    const parentOids = this.validUniqueOids(parentIds);
    if (teamOid === null || datasetOid === null || parentOids.length === 0) return [];

    const rows = await this.model
      .find(
        {
          teamId: teamOid,
          ...(datasetOid !== undefined ? { datasetId: datasetOid } : {}),
          parentId: { $in: parentOids }
        },
        TREE_NODE_PROJECTION,
        readOpts
      )
      .lean();

    return this.parseList(rows);
  }

  /** 恢复指定 API 目录集合的自动同步子项开关（syncChildren=true）。 */
  async reEnableSyncFolders({
    teamId,
    datasetId,
    folderIds,
    tx
  }: {
    teamId: string;
    datasetId: string;
    folderIds: string[];
    tx?: DbSession;
  }): Promise<void> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const folderOids = this.validUniqueOids(folderIds);
    if (teamOid === null || datasetOid === null || folderOids.length === 0) return;

    await this.model.updateMany(
      {
        _id: { $in: folderOids },
        teamId: teamOid,
        datasetId: datasetOid,
        type: DatasetCollectionTypeEnum.folder
      },
      { $set: { syncChildren: true } },
      txOpts
    );
  }

  /** 恢复指定 API 知识库内全部已暂停（syncChildren=false）的 API 目录集合。 */
  async reEnableAllPausedApiFolders({
    teamId,
    datasetId,
    tx
  }: {
    teamId: string;
    datasetId: string;
    tx?: DbSession;
  }): Promise<void> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (teamOid === null || datasetOid === null) return;

    await this.model.updateMany(
      {
        teamId: teamOid,
        datasetId: datasetOid,
        type: DatasetCollectionTypeEnum.folder,
        apiFileId: { $exists: true, $ne: null },
        syncChildren: false
      },
      { $set: { syncChildren: true } },
      txOpts
    );
  }

  /** 查询知识库下的历史 SYSTEM_ROOT 哨兵集合。 */
  async findLegacySystemRootSentinels({
    datasetId,
    apiFileId,
    tx
  }: {
    datasetId: string;
    apiFileId: string;
    tx?: DbSession;
  }): Promise<DatasetCollectionLegacySentinelDTO[]> {
    const readOpts = this.readOpts({ tx });
    const datasetOid = this.tryOid(datasetId);
    if (datasetOid === null) return [];

    const rows = await this.model
      .find(
        {
          datasetId: datasetOid,
          apiFileId
        },
        LEGACY_SENTINEL_PROJECTION,
        readOpts
      )
      .lean();

    return this.parseList(rows, DatasetCollectionLegacySentinelReadSchema);
  }

  /** 将历史哨兵下的直接子节点重挂到知识库根，并按需固化原独立哨兵下的继承态快照。 */
  async reparentLegacySystemRootChildren({
    datasetId,
    sentinelIds,
    independentSentinelIds,
    preserveIndependentSnapshot,
    tx
  }: {
    datasetId: string;
    sentinelIds: string[];
    independentSentinelIds: string[];
    preserveIndependentSnapshot: boolean;
    tx?: DbSession;
  }): Promise<number> {
    const writeOpts = this.txOpts(tx);
    const datasetObjectId = this.tryOid(datasetId);
    const sentinelObjectIds = this.validUniqueOids(sentinelIds);
    if (datasetObjectId === null || sentinelObjectIds.length === 0) return 0;

    let reparented = 0;

    if (preserveIndependentSnapshot && independentSentinelIds.length > 0) {
      const independentObjectIds = this.validUniqueOids(independentSentinelIds);
      if (independentObjectIds.length > 0) {
        const res = await this.model.updateMany(
          {
            datasetId: datasetObjectId,
            parentId: { $in: independentObjectIds },
            inheritPermission: { $ne: false }
          },
          { $set: { parentId: null, inheritPermission: false } },
          writeOpts
        );
        reparented += res.modifiedCount;
      }
    }

    const restRes = await this.model.updateMany(
      {
        datasetId: datasetObjectId,
        parentId: { $in: sentinelObjectIds }
      },
      { $set: { parentId: null } },
      writeOpts
    );
    reparented += restRes.modifiedCount;

    return reparented;
  }

  /** 按 ID 批量删除集合记录。 */
  async deleteByIds({
    collectionIds,
    tx
  }: {
    collectionIds: string[];
    tx?: DbSession;
  }): Promise<void> {
    const txOpts = this.txOpts(tx);
    const collectionOids = this.validUniqueOids(collectionIds);
    if (collectionOids.length === 0) return;

    await this.model.deleteMany({ _id: { $in: collectionOids } }, txOpts);
  }

  /** 清除集合上残留的历史 SYSTEM_ROOT apiFileParentId 引用。 */
  async unsetLegacySystemRootParentRef({
    datasetId,
    apiFileParentId,
    tx
  }: {
    datasetId: string;
    apiFileParentId: string;
    tx?: DbSession;
  }): Promise<void> {
    const txOpts = this.txOpts(tx);
    const datasetOid = this.tryOid(datasetId);
    if (datasetOid === null) return;

    await this.model.updateMany(
      {
        datasetId: datasetOid,
        apiFileParentId
      },
      { $unset: { apiFileParentId: '' } },
      txOpts
    );
  }
}

/**
 * dataset_collections 的 MongoDB 检索只读仓储实现。
 */
export class MongoDatasetCollectionSearchRepository
  extends MongoRepositoryBase<
    DatasetCollectionApiSyncMongoDoc,
    typeof DatasetCollectionIdReadSchema
  >
  implements DatasetCollectionSearchRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: datasetCollectionApiSyncMongoCollection,
      readSchema: DatasetCollectionIdReadSchema,
      runtime
    });
  }

  /** 查询指定知识库集合下的全部非目录集合 ID 列表。 */
  async findNonFolderIdsByDatasetIds({
    teamId,
    datasetIds,
    tx
  }: {
    teamId: string;
    datasetIds: string[];
    tx?: DbSession;
  }): Promise<string[]> {
    const readOpts = this.readOpts({ tx });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) return [];
    const validDatasetOids = datasetIds
      .map((id) => this.tryOid(id))
      .filter((oid): oid is Types.ObjectId => oid !== null);
    if (validDatasetOids.length === 0) return [];

    const rows = await this.model
      .find(
        {
          teamId: teamOid,
          datasetId: { $in: validDatasetOids },
          type: { $ne: DatasetCollectionTypeEnum.folder }
        },
        { _id: 1 },
        readOpts
      )
      .lean();

    return this.parseList(rows).map((row) => row._id);
  }
}
