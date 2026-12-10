import { isValidEntityId } from '@fastgpt/global/common/string/entityId';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';

export const OUT_LINK_COLLECTION_NAME = 'outlinks' as const;

export type OutLinkRawDoc = { _id?: Types.ObjectId } & Record<string, unknown>;

const toObjectId = (id: string | Types.ObjectId): Types.ObjectId =>
  id instanceof Types.ObjectId ? id : new Types.ObjectId(id);

/** 获取 `outlinks` 原始 MongoDB 集合句柄，仅供集成/迁移测试做物理存储断言与脏数据构造。 */
export const getOutLinkCollection = () =>
  connectionMongo.connection.collection<OutLinkRawDoc>(OUT_LINK_COLLECTION_NAME);

/** 按 `appId` 统计 `outlinks` 物理集合中的记录数。 */
export const countOutLinksByAppId = (appId: string | Types.ObjectId): Promise<number> => {
  if (typeof appId === 'string' && !isValidEntityId(appId)) {
    return Promise.resolve(0);
  }
  return getOutLinkCollection().countDocuments({ appId: toObjectId(appId) });
};
