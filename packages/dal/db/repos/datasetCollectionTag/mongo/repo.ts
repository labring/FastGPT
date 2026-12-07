import { isValidEntityId, normalizeEntityId } from '@fastgpt/global/common/string/entityId';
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
    if (!isValidEntityId(teamId) || !isValidEntityId(datasetId)) {
      return [];
    }

    // 命中覆盖/前缀索引 `teamId_1_datasetId_1_tag_1` 按 tag 升序返回，仅投射必要字段且无内存 SORT。
    const docs = await this.model
      .find(
        {
          teamId: this.oid(teamId),
          datasetId: this.oid(datasetId)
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
    if (!isValidEntityId(teamId) || datasetIds.length === 0) {
      return 0;
    }

    const validDatasetIds = [...new Set(datasetIds.filter(isValidEntityId).map(normalizeEntityId))];
    if (validDatasetIds.length === 0) {
      return 0;
    }

    const result = await this.model.deleteMany(
      {
        teamId: this.oid(teamId),
        datasetId: { $in: this.oids(validDatasetIds) }
      },
      txOpts
    );

    return result.deletedCount ?? 0;
  }
}
