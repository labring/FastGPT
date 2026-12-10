import type { DatasetDataSchemaType } from '@fastgpt/global/core/dataset/type';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { mongoSessionRun } from '@fastgpt/service/common/mongo/sessionRun';
import { MongoDatasetData } from '@fastgpt/service/core/dataset/data/schema';

const getDatasetsCollection = () => connectionMongo.connection.collection('datasets');

export type SqlFullTextSource = Pick<DatasetDataSchemaType, 'indexes' | 'synonymVersion'> &
  Record<'teamId' | 'datasetId' | 'collectionId', string | Types.ObjectId>;

export type SqlFullTextSnapshot = SqlFullTextSource &
  Pick<DatasetDataSchemaType, 'indexStatus' | 'updateTime'> & { _id: Types.ObjectId };

export type DatasetModelRefSnapshot = {
  _id: Types.ObjectId;
  vectorModelId?: string | Types.ObjectId;
  vectorModel?: string;
};

/** 迁移快照窄投影：保留 CAS 所需的归属、状态、时间、同义词版本及完整原始 indexes，排除 q/a/history 等大字段。 */
const DATASET_DATA_SNAPSHOT_PROJECTION = {
  _id: 1,
  teamId: 1,
  datasetId: 1,
  collectionId: 1,
  indexes: 1,
  indexStatus: 1,
  synonymVersion: 1,
  updateTime: 1
} as const;

/** 读取当前 dataset_datas 主库最大 _id 作为分批扫描或校验的固定上界。 */
export const findLatestDatasetDataId = async (): Promise<string | null> => {
  const last = await MongoDatasetData.findOne()
    .sort({ _id: -1 })
    .select('_id')
    .read('primary')
    .lean();
  return last ? String(last._id) : null;
};

/** 按固定上界与游标顺序一次性从主库读取下一批窄投影快照，省去先查 _id 再 $in 回查的二次往返。 */
export const findDatasetDataSnapshotsInRange = async ({
  endId,
  cursor,
  limit
}: {
  endId: string;
  cursor: string | null;
  limit: number;
}): Promise<SqlFullTextSnapshot[]> =>
  MongoDatasetData.collection
    .find<SqlFullTextSnapshot>(
      {
        _id: {
          $lte: new Types.ObjectId(endId),
          ...(cursor !== null ? { $gt: new Types.ObjectId(cursor) } : {})
        }
      },
      {
        projection: DATASET_DATA_SNAPSHOT_PROJECTION,
        sort: { _id: 1 },
        limit,
        readPreference: 'primary'
      }
    )
    .toArray();

/** 从主库按原始 BSON 窄投影批量读取 dataset_datas 快照（保留原始 indexes 供后续 CAS）。 */
export const findDatasetDataSnapshotsByIds = async (
  ids: Array<string | Types.ObjectId>
): Promise<SqlFullTextSnapshot[]> => {
  if (ids.length === 0) return [];
  const objectIds = ids.map((id) => (id instanceof Types.ObjectId ? id : new Types.ObjectId(id)));
  return MongoDatasetData.collection
    .find<SqlFullTextSnapshot>(
      { _id: { $in: objectIds } },
      { projection: DATASET_DATA_SNAPSHOT_PROJECTION, readPreference: 'primary' }
    )
    .toArray();
};

/** 原生 BSON 读取知识库向量模型引用，保留历史 ObjectId 与新版 String 的精确类型供事务 CAS 核对。 */
export const findDatasetModelRef = async ({
  datasetId,
  teamId
}: {
  datasetId: string | Types.ObjectId;
  teamId: string | Types.ObjectId;
}): Promise<DatasetModelRefSnapshot | null> =>
  getDatasetsCollection().findOne<DatasetModelRefSnapshot>(
    {
      _id: new Types.ObjectId(datasetId),
      teamId: new Types.ObjectId(teamId)
    },
    {
      projection: { vectorModelId: 1, vectorModel: 1 },
      readPreference: 'primary'
    }
  );

/**
 * 事务内按原始 BSON CAS 替换补建后的向量引用：
 * 同时校验知识库模型引用与业务块快照未被并发修改，避免 Mongoose 给历史子文档补入默认字段导致失配。
 */
export const commitRepairedDatasetDataIndexes = async ({
  snapshot,
  dataset,
  replacements
}: {
  snapshot: SqlFullTextSnapshot;
  dataset: DatasetModelRefSnapshot;
  replacements: Map<string, string>;
}): Promise<'ok' | 'model_changed' | 'data_changed'> => {
  const teamId = new Types.ObjectId(snapshot.teamId);
  return mongoSessionRun(async (session) => {
    const activeDataset = await getDatasetsCollection().findOne(
      {
        _id: dataset._id,
        teamId,
        vectorModelId: dataset.vectorModelId ?? { $exists: false },
        vectorModel: dataset.vectorModel ?? { $exists: false }
      },
      { session, projection: { _id: 1 } }
    );
    if (!activeDataset) return 'model_changed';

    const updated = await MongoDatasetData.collection.updateOne(
      {
        _id: snapshot._id,
        teamId: snapshot.teamId,
        datasetId: snapshot.datasetId,
        collectionId: snapshot.collectionId,
        updateTime: snapshot.updateTime,
        indexes: snapshot.indexes,
        indexStatus: snapshot.indexStatus ?? { $exists: false },
        synonymVersion: snapshot.synonymVersion ?? { $exists: false }
      },
      {
        $set: {
          ...Object.fromEntries(
            snapshot.indexes.flatMap((index, position) => {
              const replacement = replacements.get(index.dataId);
              return replacement === undefined ? [] : [[`indexes.${position}.dataId`, replacement]];
            })
          ),
          updateTime: new Date()
        }
      },
      { session }
    );
    return updated.matchedCount === 1 ? 'ok' : 'data_changed';
  });
};

/** 补建失败后核对主库当前仍被引用的向量 ID，避免误删已提交的新向量。 */
export const findActiveDatasetDataVectorIds = async (id: string): Promise<Set<string>> => {
  const active = await MongoDatasetData.findById(id).select('indexes').read('primary').lean();
  return new Set(active?.indexes.map((index) => index.dataId));
};
