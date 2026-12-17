import { EvaluationStatusEnum } from '@fastgpt/global/core/app/evaluation/constants';
import { MongoRepositoryBase } from '../../../mongo/base';
import type { DbRuntime } from '../../../runtime';
import { DAL_MONGO_COLLECTION_NAMES } from '../../_catalog/mongoCollectionNames';
import { EvaluationIdReadSchema, EvaluationReadSchema } from '../../evaluation/repo.type';
import type { EvaluationRecoveryRepository } from '../repo.type';
import { evaluationRecoveryMongoCollection, type EvaluationRecoveryMongoDoc } from './schema';

export class MongoEvaluationRecoveryRepository
  extends MongoRepositoryBase<EvaluationRecoveryMongoDoc, typeof EvaluationIdReadSchema>
  implements EvaluationRecoveryRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: evaluationRecoveryMongoCollection,
      readSchema: EvaluationIdReadSchema,
      runtime
    });
  }

  async *iterateRunnableIds() {
    for await (const row of this.iterateRecoveryCandidates()) yield row._id;
  }

  /** 编辑或重试单条评测可能保留上次 finishTime，按实际待处理项识别这些评测。 */
  async *iterateRecoveryCandidates(params?: { pausedError: string; teamId?: string }) {
    const match =
      params?.teamId !== undefined
        ? { teamId: this.oid(params.teamId), errorMessage: params.pausedError }
        : { errorMessage: { $in: params ? [null, '', params.pausedError] : [null, ''] } };
    const schema = EvaluationReadSchema.pick({ _id: true, teamId: true, errorMessage: true });
    const cursor = this.model
      .aggregate([
        { $match: match },
        // 利用已有 teamId 索引，使恢复方只需保留当前团队的余额判断。
        { $sort: { teamId: 1 } },
        { $project: { appId: 1, teamId: 1, finishTime: 1, errorMessage: 1 } },
        {
          $lookup: {
            from: DAL_MONGO_COLLECTION_NAMES.evalItems,
            let: { id: '$_id' },
            pipeline: [
              {
                $match: {
                  $expr: { $eq: ['$evalId', '$$id'] },
                  retry: { $gt: 0 },
                  status: { $in: [EvaluationStatusEnum.queuing, EvaluationStatusEnum.evaluating] }
                }
              },
              { $limit: 1 },
              { $project: { _id: 1 } }
            ],
            as: 'pending'
          }
        },
        { $match: { $or: [{ finishTime: null }, { 'pending.0': { $exists: true } }] } },
        {
          $lookup: {
            from: DAL_MONGO_COLLECTION_NAMES.apps,
            let: { id: { $ifNull: ['$appId', null] }, team: '$teamId' },
            pipeline: [
              {
                $match: {
                  deleteTime: null,
                  $expr: { $and: [{ $eq: ['$_id', '$$id'] }, { $eq: ['$teamId', '$$team'] }] }
                }
              },
              { $project: { _id: 1 } }
            ],
            as: 'app'
          }
        },
        { $match: { 'app.0': { $exists: true } } },
        { $project: { _id: 1, teamId: 1, errorMessage: 1 } }
      ])
      .read('primary')
      .cursor({ batchSize: 100 });
    yield* this.iterateRows(cursor, schema);
  }
}
