import { createEntityIdSchema } from '../string/entityId';

/** 24 位十六进制实体 ID Schema（与 EntityIdSchema 对齐，入口统一归一 BSON ObjectId 与十六进制大小写）。 */
export const ObjectIdSchema = createEntityIdSchema({
  description: 'ObjectId'
});
