import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import type { DbSession } from '@fastgpt/dal/db/types';
import { Types } from '../../../common/mongo';
import { bridgeDbSessionToClientSession } from '../../../common/mongo/sessionRun';
import { MongoDatasetCollection } from './schema';
import { API_FILE_UPDATE_TIME_METADATA_KEY } from '../apiDataset/utils';
import { UserError } from '@fastgpt/global/common/error/utils';

/**
 * 批量统计指定团队知识库内所有层级的非目录 collection 数量，不按文件权限过滤。
 * 未命中或非法的 datasetId 返回 0；没有有效 ID 时不查询数据库。
 * 复用类型/目录索引避免回表，精确计数仍需扫描范围内的非目录索引项。
 */
export const countDatasetCollectionsByDatasetIds = async ({
  teamId,
  datasetIds
}: {
  teamId: string;
  datasetIds: string[];
}): Promise<Map<string, number>> => {
  const counts = new Map<string, number>();
  datasetIds.forEach((id) => counts.set(id, 0));

  const validIds = datasetIds.filter((id) => Types.ObjectId.isValid(id));
  if (validIds.length === 0) return counts;

  // Mongo 聚合不会执行 Mongoose 的自动转型，teamId 和 datasetId 必须显式转 ObjectId。
  const rows = await MongoDatasetCollection.aggregate<{ _id: Types.ObjectId; count: number }>([
    {
      $match: {
        teamId: new Types.ObjectId(teamId),
        datasetId: { $in: validIds.map((id) => new Types.ObjectId(id)) },
        type: { $ne: DatasetCollectionTypeEnum.folder }
      }
    },
    { $group: { _id: '$datasetId', count: { $sum: 1 } } }
  ]);

  rows.forEach((row) => counts.set(String(row._id), row.count));
  return counts;
};

/** 首次直接上传时原子初始化稳定图片目录；重训继承该值，不依赖当前集合 _id 清理旧目录。 */
export const getOrCreateChunkImagePrefixId = async ({
  teamId,
  datasetId,
  collectionId,
  tx
}: {
  teamId: string;
  datasetId: string;
  collectionId: string;
  tx?: DbSession;
}) => {
  const session = bridgeDbSessionToClientSession(tx);
  const filter = { _id: collectionId, teamId, datasetId };
  await MongoDatasetCollection.updateOne(
    { ...filter, chunkImagePrefixId: { $exists: false } },
    // 从 Mongo 的 _id 生成规范值，避免合法的大写 ObjectId 入参形成另一条目录。
    [{ $set: { chunkImagePrefixId: { $toString: '$_id' } } }],
    session ? { session } : undefined
  );
  const query = MongoDatasetCollection.findOne(filter).select('chunkImagePrefixId');
  if (session) query.session(session);
  const collection = await query.lean();
  if (!collection?.chunkImagePrefixId) throw new UserError('Collection no longer exists');
  return collection.chunkImagePrefixId;
};

/** 校验指定集合是否持有给定的正文图片目录标识；用于同事务内联图片归属核验。 */
export const hasCollectionChunkImagePrefix = async ({
  teamId,
  datasetId,
  collectionId,
  chunkImagePrefixId,
  tx
}: {
  teamId: string;
  datasetId: string;
  collectionId: string;
  chunkImagePrefixId: string;
  tx?: DbSession;
}): Promise<boolean> => {
  const session = bridgeDbSessionToClientSession(tx);
  const query = MongoDatasetCollection.findOne({
    _id: collectionId,
    teamId,
    datasetId,
    chunkImagePrefixId
  }).select('_id');
  if (session) query.session(session);
  return Boolean(await query.lean());
};

/** 重建前从删除事务读取最新目录；鉴权或远端拉取期间可能刚发生首次上传，不能沿用旧快照。 */
export const readChunkImagePrefixIdForRebuild = async ({
  teamId,
  datasetId,
  collectionId,
  tx
}: {
  teamId: string;
  datasetId: string;
  collectionId: string;
  tx?: DbSession;
}) => {
  const session = bridgeDbSessionToClientSession(tx);
  const query = MongoDatasetCollection.findOne({ _id: collectionId, teamId, datasetId }).select(
    'chunkImagePrefixId'
  );
  if (session) query.session(session);
  const collection = await query.lean();
  if (!collection) throw new UserError('Collection no longer exists');
  return collection.chunkImagePrefixId;
};

/**
 * 同步收敛时更新单个 collection 的名称与已确认的远端时间。
 * 用 updateOne 而非 save，避免并发覆盖其它字段；条件固定 `_id + teamId + datasetId`，
 * 防止跨团队/跨库误写。两者都没有可写值时不发空更新。
 */
export const updateApiFileCollectionSyncMetadata = async ({
  collectionId,
  teamId,
  datasetId,
  name,
  updateTimeMs,
  tx
}: {
  collectionId: string;
  teamId: string;
  datasetId: string;
  name?: string;
  updateTimeMs?: number;
  /** 调用方事务：需要和名称/时间同批提交时传入；独立写调用可省略。 */
  tx?: DbSession;
}) => {
  const $set: Record<string, unknown> = {};
  if (name !== undefined) $set.name = name;
  if (updateTimeMs !== undefined) {
    $set[`metadata.${API_FILE_UPDATE_TIME_METADATA_KEY}`] = updateTimeMs;
  }
  if (Object.keys($set).length === 0) return;

  const session = bridgeDbSessionToClientSession(tx);
  await MongoDatasetCollection.updateOne(
    {
      _id: new Types.ObjectId(collectionId),
      teamId: new Types.ObjectId(teamId),
      datasetId: new Types.ObjectId(datasetId)
    },
    { $set },
    session ? { session } : undefined
  );
};

/**
 * 远端来源（地址/目录起点）变化后清理全库已确认时间：旧时间只对旧来源的正文成立，
 * 首轮同步必须重新拉正文比对，避免同 ID、同时间、不同内容被跳过。
 */
export const clearApiFileUpdateTimeMetadata = async ({
  teamId,
  datasetId,
  tx
}: {
  teamId: string;
  datasetId: string;
  /** 与配置更新同事务提交，不产生「新配置 + 旧标记」窗口。 */
  tx?: DbSession;
}) => {
  const session = bridgeDbSessionToClientSession(tx);
  await MongoDatasetCollection.updateMany(
    {
      teamId: new Types.ObjectId(teamId),
      datasetId: new Types.ObjectId(datasetId),
      type: DatasetCollectionTypeEnum.apiFile,
      [`metadata.${API_FILE_UPDATE_TIME_METADATA_KEY}`]: { $exists: true }
    },
    { $unset: { [`metadata.${API_FILE_UPDATE_TIME_METADATA_KEY}`]: '' } },
    session ? { session } : undefined
  );
};
