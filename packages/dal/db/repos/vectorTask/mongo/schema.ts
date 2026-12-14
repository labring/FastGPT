import { Schema } from 'mongoose';
import { defineMongoCollection } from '../../../mongo/collection';
import { VectorTaskSchema, type VectorTask } from '../repo.type';

export type VectorTaskMongoDoc = Omit<VectorTask, '_id'> & {
  vectorIds?: string[];
  writeCompleted?: true;
};
const schema = new Schema<VectorTaskMongoDoc>(
  {
    type: { type: String, enum: ['writing', 'deleting'], required: true },
    storeKey: { type: String, required: true },
    teamId: { type: String, required: true },
    datasetId: { type: String, required: true },
    collectionId: { type: String, required: true },
    expiredTime: { type: Date, required: true },
    leaseToken: String,
    writeCompleted: Boolean,
    vectorIds: { type: [String], default: undefined }
  },
  { versionKey: false, strict: 'throw' }
);

schema.pre('validate', function () {
  VectorTaskSchema.parse(this.toObject());
});

/** expiredTime 是发布截止时间或后台下一次领取时间，绝不能使用 TTL 自动删除。 */
export const vectorTaskMongoCollection = defineMongoCollection<VectorTaskMongoDoc>({
  name: 'vector_tasks',
  datasource: 'main',
  schema,
  indexes: [
    { key: { storeKey: 1, expiredTime: 1, _id: 1 }, options: { name: 'fg_vector_tasks_due' } },
    {
      key: { storeKey: 1, teamId: 1, datasetId: 1, collectionId: 1, type: 1 },
      options: { name: 'fg_vector_tasks_scope' }
    }
  ]
});
