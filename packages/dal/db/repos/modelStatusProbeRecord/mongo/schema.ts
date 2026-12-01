import { Schema } from 'mongoose';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { ModelStatusProbeStatusSchema } from '@fastgpt/global/core/ai/model/status';
import { defineMongoCollection } from '../../../mongo/collection';
import { MODEL_STATUS_PROBE_RECORD_TTL_SECONDS } from '../repo.type';

export const ModelStatusProbeRecordCollectionName = 'model_status_probe_records';

export type ModelStatusProbeRecordMongoDoc = {
  modelId: string;
  name: string;
  model: string;
  provider: string;
  type: string;
  status: string;
  latencyMs?: number | null;
  attempts: number;
  error?: string | null;
  startedAt: Date;
  requestStartedAt: Date;
  requestEndedAt: Date;
};

const ModelStatusProbeRecordSchema = new Schema(
  {
    modelId: {
      type: String,
      required: true
    },
    name: {
      type: String,
      required: true
    },
    model: {
      type: String,
      required: true
    },
    provider: {
      type: String,
      required: true
    },
    type: {
      type: String,
      enum: Object.values(ModelTypeEnum),
      required: true
    },
    status: {
      type: String,
      enum: [...ModelStatusProbeStatusSchema.options],
      required: true
    },
    latencyMs: {
      type: Number,
      min: 0
    },
    attempts: {
      type: Number,
      min: 1,
      max: 4,
      required: true
    },
    error: {
      type: String
    },
    startedAt: {
      type: Date,
      required: true,
      default: () => new Date()
    },
    requestStartedAt: {
      type: Date,
      required: true
    },
    // 严禁给 requestEndedAt 添加 default，确保调用方显式记录真实请求结束时间。
    requestEndedAt: {
      type: Date,
      required: true
    }
  },
  { versionKey: false }
);

/** ModelStatusProbeRecord MongoDB 纯声明式集合定义（零导入副作用，原样冻结存量索引）。 */
export const modelStatusProbeRecordMongoCollection =
  defineMongoCollection<ModelStatusProbeRecordMongoDoc>({
    name: ModelStatusProbeRecordCollectionName,
    datasource: 'main',
    schema: ModelStatusProbeRecordSchema,
    indexes: [
      // 原样保留存量索引键名（modelId_1_requestEndedAt_-1 与 requestEndedAt_1 30d TTL），零重建兼容既有 Mongo 集群
      { key: { modelId: 1, requestEndedAt: -1 } },
      {
        key: { requestEndedAt: 1 },
        options: { expireAfterSeconds: MODEL_STATUS_PROBE_RECORD_TTL_SECONDS }
      }
    ]
  });
