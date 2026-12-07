import { Schema } from 'mongoose';
import { accountCancellationStatusMap } from '@fastgpt/global/support/user/account/cancellation/constants';
import type { AccountCancellationStatus } from '@fastgpt/global/support/user/account/cancellation/type';
import { defineMongoCollection } from '../../../mongo/collection';

export const AccountCancellationCollectionName = 'account_cancellation';

export type AccountCancellationMongoDoc = {
  _id?: unknown;
  userId: unknown;
  status: AccountCancellationStatus;
  requestedAt: Date;
  notificationStatus?: number | null;
};

const AccountCancellationMongoSchema = new Schema(
  {
    userId: {
      type: Schema.Types.ObjectId,
      required: true
    },
    status: {
      type: String,
      enum: Object.keys(accountCancellationStatusMap),
      required: true
    },
    requestedAt: {
      type: Date,
      required: true
    },
    notificationStatus: {
      type: Number,
      required: true,
      default: 0
    }
  },
  {
    timestamps: false,
    versionKey: false
  }
);

/** AccountCancellation MongoDB 纯声明式集合定义（零导入副作用，原样冻结全部 2 条存量索引）。 */
export const accountCancellationMongoCollection =
  defineMongoCollection<AccountCancellationMongoDoc>({
    name: AccountCancellationCollectionName,
    datasource: 'main',
    schema: AccountCancellationMongoSchema,
    indexes: [
      {
        key: { userId: 1 },
        options: { unique: true }
      },
      {
        key: { status: 1, requestedAt: 1 }
      }
    ]
  });
