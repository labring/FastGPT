import { Schema } from 'mongoose';
import { defineMongoCollection } from '../../../mongo/collection';
import { DAL_MONGO_COLLECTION_NAMES } from '../../_catalog/mongoCollectionNames';

export type EvaluationRecoveryMongoDoc = { _id: unknown };

/** 只读聚合以 evals 为入口，投影评测 ID、团队和暂停原因，索引由评测仓储管理。 */
export const evaluationRecoveryMongoCollection = defineMongoCollection<EvaluationRecoveryMongoDoc>({
  name: DAL_MONGO_COLLECTION_NAMES.evals,
  modelName: 'dal_evaluation_recovery_view',
  datasource: 'main',
  schema: new Schema({}, { versionKey: false, strict: false })
});
