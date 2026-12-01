import { Schema } from 'mongoose';
import { defineMongoCollection } from '../../../mongo/collection';

export const LLMRequestRecordCollectionName = 'llm_request_records';
export const LLMRequestRecordExpiredTimeIndexName = 'fg_llm_req_expired_time';

export type LLMRequestRecordMongoDoc = {
  teamId: unknown;
  requestId: string;
  body: Record<string, unknown>;
  response: Record<string, unknown>;
  createdAt?: Date | null;
  expiredTime?: Date | null;
};

const LLMRequestRecordMongoSchema = new Schema(
  {
    teamId: {
      type: Schema.Types.ObjectId,
      required: true
    },
    requestId: {
      type: String,
      required: true
    },
    body: {
      type: Schema.Types.Mixed,
      required: true
    },
    response: {
      type: Schema.Types.Mixed,
      required: true
    },
    /** @deprecated 旧版创建时间字段，保留 Schema 兼容读取存量记录，新记录不再写入 */
    createdAt: {
      type: Date
    },
    expiredTime: {
      type: Date,
      required: true
    }
  },
  {
    minimize: false,
    timestamps: false,
    versionKey: false
  }
);

/** LLMRequestRecord MongoDB 纯声明式集合定义（日志数据源 `log`，零导入副作用，原样冻结全部 2 条存量索引）。 */
export const llmRequestRecordMongoCollection = defineMongoCollection<LLMRequestRecordMongoDoc>({
  name: LLMRequestRecordCollectionName,
  datasource: 'log',
  schema: LLMRequestRecordMongoSchema,
  indexes: [
    { key: { teamId: 1, requestId: 1 }, options: { unique: true } },
    // 按文档独立 expiredTime 自动清理过期记录，修改保留时长仅影响后续落库，无需运行时 collMod。
    {
      key: { expiredTime: 1 },
      options: {
        name: LLMRequestRecordExpiredTimeIndexName,
        expireAfterSeconds: 0
      }
    }
  ]
});
