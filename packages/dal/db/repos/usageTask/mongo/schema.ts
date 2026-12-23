import { Schema } from 'mongoose';
import { defineMongoCollection } from '../../../mongo/collection';
import type { StoredUsage } from '../repo.type';

export type UsageTaskDoc = {
  teamId: string;
  createdAt: Date;
  payloadHash: string;
  payload?: StoredUsage;
  status: 'pending' | 'blocked' | 'settled';
  usageId?: string;
  settledAt?: Date;
  expiresAt?: Date;
  blockedAt?: Date;
  reason?: string;
};

const schema = new Schema<UsageTaskDoc>(
  {
    teamId: { type: String, required: true },
    createdAt: { type: Date, required: true },
    payloadHash: { type: String, required: true },
    status: { type: String, enum: ['pending', 'blocked', 'settled'], required: true },
    payload: Schema.Types.Mixed,
    usageId: String,
    settledAt: Date,
    expiresAt: Date,
    blockedAt: Date,
    reason: String
  },
  { versionKey: false, strict: 'throw' }
);

export const usageTaskMongoCollection = defineMongoCollection<UsageTaskDoc>({
  name: 'usage_tasks',
  datasource: 'main',
  schema,
  indexes: [
    {
      key: { teamId: 1, createdAt: 1, _id: 1 },
      options: { name: 'fg_usage_task_pending', partialFilterExpression: { status: 'pending' } }
    },
    // 只有已结算凭据存在 expiresAt，异常和未结算任务不可过期。
    { key: { expiresAt: 1 }, options: { name: 'fg_usage_task_expiry', expireAfterSeconds: 0 } }
  ]
});
