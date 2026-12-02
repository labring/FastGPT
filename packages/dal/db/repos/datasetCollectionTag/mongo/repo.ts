import { MongoRepositoryBase } from '../../../mongo/base';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  DatasetCollectionTagNameReadSchema,
  type DatasetCollectionTagNameDTO,
  type DatasetCollectionTagRepository
} from '../repo.type';
import { datasetCollectionTagMongoCollection, type DatasetCollectionTagMongoDoc } from './schema';

const DATASET_COLLECTION_TAG_NAME_PROJECTION = {
  _id: 1,
  tag: 1
} as const;

/** DatasetCollectionTag 仓储 MongoDB 实现（Phase 1A Mongo 先行收口）。 */
export class MongoDatasetCollectionTagRepository
  extends MongoRepositoryBase<
    DatasetCollectionTagMongoDoc,
    typeof DatasetCollectionTagNameReadSchema
  >
  implements DatasetCollectionTagRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: datasetCollectionTagMongoCollection,
      readSchema: DatasetCollectionTagNameReadSchema,
      runtime
    });
  }

  async listByDataset({
    teamId,
    datasetId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<DatasetCollectionTagNameDTO[]> {
    // 先校验并解包会话（保证异库/异方言会话在空 ID 短路前即 fail-closed）。
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (teamOid === null || datasetOid === null) {
      return [];
    }

    // 命中覆盖/前缀索引 `teamId_1_datasetId_1_tag_1` 按 tag 升序返回，仅投射必要字段且无内存 SORT。
    const docs = await this.model
      .find(
        {
          teamId: teamOid,
          datasetId: datasetOid
        },
        DATASET_COLLECTION_TAG_NAME_PROJECTION,
        {
          ...readOpts,
          sort: { tag: 1 }
        }
      )
      .lean();

    return this.parseList(docs);
  }

  async deleteByDatasets({
    teamId,
    datasetIds,
    tx
  }: {
    teamId: string;
    datasetIds: readonly string[];
    tx?: DbSession;
  }): Promise<number> {
    // 先校验并解包事务会话，防止空数组或非法 ID 绕过跨库/跨方言 fail-closed 检查。
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null || datasetIds.length === 0) {
      return 0;
    }

    const validDatasetOids = this.validUniqueOids(datasetIds);
    if (validDatasetOids.length === 0) {
      return 0;
    }

    return this.deleteManyByInChunks({
      values: validDatasetOids,
      txOpts,
      buildFilter: (datasetIdFilter) => ({
        teamId: teamOid,
        datasetId: datasetIdFilter
      })
    });
  }
}
