import { Schema } from 'mongoose';
import { TrackEnum } from '@fastgpt/global/common/middle/tracks/constants';
import { defineMongoCollection } from '../../../mongo/collection';

export const TrackCollectionName = 'tracks';

export type TrackMongoDoc = {
  event: string;
  eventId?: string | null;
  uid?: string | null;
  teamId?: string | null;
  tmbId?: string | null;
  createTime?: Date | null;
  data?: Record<string, unknown> | null;
};

const TrackMongoSchema = new Schema(
  {
    event: {
      type: String,
      required: true,
      enum: Object.values(TrackEnum)
    },
    eventId: { type: String },
    uid: { type: String },
    teamId: { type: String },
    tmbId: { type: String },
    createTime: {
      type: Date,
      default: () => new Date()
    },
    data: { type: Object }
  },
  {
    minimize: false,
    timestamps: false,
    versionKey: false
  }
);

/** Track MongoDB 纯声明式集合定义（零导入副作用，原位冻结存量全部 5 条索引）。 */
export const trackMongoCollection = defineMongoCollection<TrackMongoDoc>({
  name: TrackCollectionName,
  datasource: 'main',
  schema: TrackMongoSchema,
  indexes: [
    { key: { event: 1 } },
    // 曝光重试由数据库原子去重；排除缺少 ID 的历史记录，不影响点击逐次写入。
    {
      key: { event: 1, eventId: 1 },
      options: {
        unique: true,
        partialFilterExpression: {
          event: TrackEnum.shareBrandExposure,
          eventId: { $type: 'string' }
        }
      }
    },
    // Dataset search index
    {
      key: { event: 1, teamId: 1, 'data.datasetId': 1, createTime: -1 },
      options: {
        partialFilterExpression: {
          event: TrackEnum.datasetSearch
        }
      }
    },
    // QPM index
    {
      key: { event: 1, createTime: -1, 'data.requestCount': 1 },
      options: {
        partialFilterExpression: {
          event: TrackEnum.teamChatQPM
        }
      }
    },
    // 全局点击按小时唯一，避免多个实例同时刷新时生成重复桶；不影响其他事件的逐条写入。
    {
      key: { event: 1, createTime: 1 },
      options: {
        unique: true,
        partialFilterExpression: { event: TrackEnum.workflowBuilderClick }
      }
    }
  ]
});
