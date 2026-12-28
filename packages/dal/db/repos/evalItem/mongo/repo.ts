import { randomUUID } from 'node:crypto';
import type { FilterQuery } from 'mongoose';
import z from 'zod';
import {
  createEntityId,
  EntityIdSchema,
  isValidEntityId,
  type EntityId
} from '@fastgpt/global/common/string/entityId';
import { EvaluationStatusEnum } from '@fastgpt/global/core/app/evaluation/constants';
import { MongoRepositoryBase } from '../../../mongo/base';
import { applyKeysetCursor, buildEqOrInFilter } from '../../../mongo/query';
import { DbRecordCorruptedError } from '../../../errors';
import { clampQueryLimit, clampQueryOffset } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  CompleteEvalItemWriteSchema,
  CreateEvalItemWriteSchema,
  DEFAULT_EVAL_ITEM_CLAIM_LEASE_MS,
  DEFAULT_EVAL_ITEM_EXPORT_BATCH_LIMIT,
  DEFAULT_EVAL_ITEM_PAGE_LIMIT,
  DEFAULT_EVAL_ITEM_RETRY,
  EvalItemCompletedAverageReadSchema,
  EvalItemExportReadSchema,
  EvalItemListItemReadSchema,
  EvalItemReadSchema,
  EvalItemStatsReadSchema,
  FailEvalItemPermanentlyWriteSchema,
  MAX_EVAL_ITEM_EXPORT_BATCH_LIMIT,
  MAX_EVAL_ITEM_PAGE_LIMIT,
  RecordEvalItemRetryErrorWriteSchema,
  RenewEvalItemLeaseWriteSchema,
  ResetEvalItemForRetryWriteSchema,
  SaveEvalItemResponseWriteSchema,
  type ClaimEvalItemResult,
  type CompleteEvalItemWriteInput,
  type CreateEvalItemWriteInput,
  type EvalItemDTO,
  type EvalItemExportBatchResult,
  type EvalItemListItemDTO,
  type EvalItemRepository,
  type EvalItemStatsDTO,
  type FailEvalItemPermanentlyWriteInput,
  type RecordEvalItemRetryErrorWriteInput,
  type RenewEvalItemLeaseWriteInput,
  type ResetEvalItemForRetryWriteInput,
  type SaveEvalItemResponseWriteInput
} from '../repo.type';
import { evalItemMongoCollection, type EvalItemMongoDoc } from './schema';

const EVAL_ITEM_EVAL_ID_ONLY_PROJECTION = {
  _id: 0,
  evalId: 1
} as const;

const EvalItemEvalIdRowSchema = z.object({
  evalId: EntityIdSchema
});

const EVAL_ITEM_EXPORT_CURSOR_FROM_DOC_SCHEMA = z
  .object({ _id: EntityIdSchema })
  .transform((doc) => doc._id);

const EVAL_ITEM_PROJECTION = {
  _id: 1,
  evalId: 1,
  question: 1,
  expectedResponse: 1,
  history: 1,
  globalVariables: 1,
  response: 1,
  responseTime: 1,
  status: 1,
  retry: 1,
  finishTime: 1,
  accuracy: 1,
  relevance: 1,
  semanticAccuracy: 1,
  score: 1,
  errorMessage: 1
} as const;

const EVAL_ITEM_LIST_PROJECTION = {
  _id: 1,
  evalId: 1,
  retry: 1,
  question: 1,
  expectedResponse: 1,
  response: 1,
  globalVariables: 1,
  status: 1,
  errorMessage: 1,
  accuracy: 1,
  relevance: 1,
  semanticAccuracy: 1,
  score: 1
} as const;

const EVAL_ITEM_EXPORT_PROJECTION = {
  _id: 1,
  question: 1,
  expectedResponse: 1,
  globalVariables: 1,
  response: 1,
  status: 1,
  score: 1,
  errorMessage: 1
} as const;

/** EvalItem 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoEvalItemRepository
  extends MongoRepositoryBase<EvalItemMongoDoc, typeof EvalItemReadSchema>
  implements EvalItemRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: evalItemMongoCollection,
      readSchema: EvalItemReadSchema,
      runtime
    });
  }

  async findExportKeysByEvalId({
    evalId,
    cursor,
    tx,
    useReadReplica
  }: {
    evalId: string;
    cursor?: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const evalOid = this.tryOid(evalId);
    if (!evalOid) throw new RangeError('Invalid evaluation');
    return this.findKeysetPage({
      filter: applyKeysetCursor({
        filter: { evalId: evalOid },
        cursor: cursor !== undefined ? { id: cursor } : undefined,
        direction: 'asc'
      }),
      projection: {
        _id: 1,
        keys: {
          $map: {
            // 与第二遍 EvalItemExportReadSchema 的坏行跳过规则保持一致，仍用原始 _id 推进游标。
            input: {
              $cond: [
                {
                  $and: [
                    { $eq: [{ $type: '$globalVariables' }, 'object'] },
                    { $eq: [{ $type: '$question' }, 'string'] },
                    { $eq: [{ $type: '$expectedResponse' }, 'string'] },
                    { $in: [{ $type: '$response' }, ['string', 'null', 'missing']] },
                    { $in: [{ $type: '$errorMessage' }, ['string', 'null', 'missing']] },
                    { $in: [{ $type: '$score' }, ['double', 'int', 'long', 'null', 'missing']] }
                  ]
                },
                { $objectToArray: '$globalVariables' },
                []
              ]
            },
            as: 'variable',
            in: '$$variable.k'
          }
        }
      },
      sort: { _id: 1 },
      defaultLimit: DEFAULT_EVAL_ITEM_EXPORT_BATCH_LIMIT,
      maxLimit: MAX_EVAL_ITEM_EXPORT_BATCH_LIMIT,
      cursorSchema: EVAL_ITEM_EXPORT_CURSOR_FROM_DOC_SCHEMA,
      readSchema: z.object({ keys: z.array(z.string()) }),
      readOpts
    });
  }

  async createMany({
    items,
    tx
  }: {
    items: readonly CreateEvalItemWriteInput[];
    tx?: DbSession;
  }): Promise<number> {
    const txOpts = this.txOpts(tx);
    if (items.length === 0) {
      return 0;
    }

    const docsToInsert = items.map((item) => {
      const parsed = CreateEvalItemWriteSchema.parse(item);
      return {
        _id: this.oid(parsed._id ?? createEntityId()),
        evalId: this.oid(parsed.evalId),
        question: parsed.question,
        expectedResponse: parsed.expectedResponse,
        ...(parsed.history !== undefined ? { history: parsed.history } : {}),
        ...(parsed.globalVariables !== undefined
          ? { globalVariables: parsed.globalVariables }
          : {}),
        status: parsed.status ?? EvaluationStatusEnum.queuing,
        retry: parsed.retry ?? DEFAULT_EVAL_ITEM_RETRY,
        ...(parsed.response !== undefined ? { response: parsed.response } : {}),
        ...(parsed.responseTime !== undefined ? { responseTime: parsed.responseTime } : {}),
        ...(parsed.finishTime !== undefined ? { finishTime: parsed.finishTime } : {}),
        ...(parsed.accuracy !== undefined ? { accuracy: parsed.accuracy } : {}),
        ...(parsed.relevance !== undefined ? { relevance: parsed.relevance } : {}),
        ...(parsed.semanticAccuracy !== undefined
          ? { semanticAccuracy: parsed.semanticAccuracy }
          : {}),
        ...(parsed.score !== undefined ? { score: parsed.score } : {}),
        ...(parsed.errorMessage !== undefined ? { errorMessage: parsed.errorMessage } : {})
      };
    });

    return this.insertChunkedCount({
      docs: docsToInsert,
      txOpts
    });
  }

  async findById({
    id,
    tx,
    useReadReplica
  }: {
    id: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<EvalItemDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const doc = await this.model.findOne({ _id: idOid }, EVAL_ITEM_PROJECTION, readOpts).lean();
    return this.parseNullable(doc);
  }

  async findEvalIdById({
    id,
    tx,
    useReadReplica
  }: {
    id: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<EntityId | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ _id: idOid }, EVAL_ITEM_EVAL_ID_ONLY_PROJECTION, readOpts)
      .lean();
    const parsed = this.parseNullable(doc, EvalItemEvalIdRowSchema);
    return parsed?.evalId ?? null;
  }

  async findPageByEvalId({
    evalId,
    offset,
    limit,
    tx,
    useReadReplica
  }: {
    evalId: string;
    offset?: number;
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<{ total: number; list: EvalItemListItemDTO[] }> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const evalOid = this.tryOid(evalId);
    if (evalOid === null) {
      return { total: 0, list: [] };
    }

    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_EVAL_ITEM_PAGE_LIMIT,
      maxLimit: MAX_EVAL_ITEM_PAGE_LIMIT
    });

    const [total, rows] = await this.runReadPair({
      tx,
      runFirst: () => this.model.countDocuments({ evalId: evalOid }, readOpts),
      runSecond: () =>
        this.model.aggregate(
          [
            {
              $match: { evalId: evalOid }
            },
            {
              $project: {
                ...EVAL_ITEM_LIST_PROJECTION,
                sortStatus: {
                  $switch: {
                    branches: [
                      { case: { $ifNull: ['$errorMessage', false] }, then: 0 },
                      { case: { $eq: ['$status', EvaluationStatusEnum.evaluating] }, then: 1 },
                      { case: { $eq: ['$status', EvaluationStatusEnum.queuing] }, then: 2 },
                      { case: { $eq: ['$status', EvaluationStatusEnum.completed] }, then: 3 }
                    ],
                    default: 4
                  }
                }
              }
            },
            { $sort: { sortStatus: 1, _id: 1 } },
            { $skip: safeOffset },
            { $limit: safeLimit },
            { $project: { sortStatus: 0 } }
          ],
          readOpts
        )
    });

    return {
      total,
      list: this.parseList(rows, EvalItemListItemReadSchema)
    };
  }

  async findExportBatchByEvalId({
    evalId,
    cursor,
    limit,
    tx,
    useReadReplica
  }: {
    evalId: string;
    cursor?: string;
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<EvalItemExportBatchResult> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    if (cursor !== undefined && !isValidEntityId(cursor)) {
      throw new RangeError(`Invalid export cursor id: ${cursor}`);
    }
    const evalOid = this.tryOid(evalId);
    if (evalOid === null) {
      return { items: [] };
    }

    const filter = applyKeysetCursor({
      filter: { evalId: evalOid },
      cursor: cursor !== undefined ? { id: cursor } : undefined,
      direction: 'asc'
    });

    return this.findKeysetPage({
      filter,
      projection: EVAL_ITEM_EXPORT_PROJECTION,
      sort: { _id: 1 },
      limit,
      defaultLimit: DEFAULT_EVAL_ITEM_EXPORT_BATCH_LIMIT,
      maxLimit: MAX_EVAL_ITEM_EXPORT_BATCH_LIMIT,
      cursorSchema: EVAL_ITEM_EXPORT_CURSOR_FROM_DOC_SCHEMA,
      readSchema: EvalItemExportReadSchema,
      readOpts
    });
  }

  async getStatsByEvalIds({
    evalIds,
    tx,
    useReadReplica
  }: {
    evalIds: readonly string[];
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<EvalItemStatsDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const evalOids = this.validUniqueOids(evalIds);
    if (evalOids.length === 0) {
      return [];
    }

    const stats: EvalItemStatsDTO[] = [];
    for (const chunk of this.chunkBatch(evalOids)) {
      const rows = await this.model.aggregate(
        [
          { $match: { evalId: buildEqOrInFilter(chunk) } },
          {
            $group: {
              _id: '$evalId',
              totalCount: { $sum: 1 },
              completedCount: {
                $sum: { $cond: [{ $eq: ['$status', EvaluationStatusEnum.completed] }, 1, 0] }
              },
              errorCount: {
                $sum: {
                  $cond: [{ $ifNull: ['$errorMessage', false] }, 1, 0]
                }
              },
              avgScore: {
                $avg: {
                  $cond: [{ $ne: ['$score', null] }, '$score', '$$REMOVE']
                }
              }
            }
          }
        ],
        readOpts
      );
      stats.push(...this.parseList(rows, EvalItemStatsReadSchema));
    }

    return stats;
  }

  async getCompletedAverageScore({
    evalId,
    tx,
    useReadReplica
  }: {
    evalId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<number> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const evalOid = this.tryOid(evalId);
    if (evalOid === null) {
      return 0;
    }

    // 与既有口径对齐：仅统计已完成、无错误信息（含历史清错遗留 null/缺失）且存在数值评分的项。
    const [row] = await this.model.aggregate(
      [
        {
          $match: {
            evalId: evalOid,
            status: EvaluationStatusEnum.completed,
            $or: [{ errorMessage: { $exists: false } }, { errorMessage: null }],
            score: { $type: 'number' }
          }
        },
        {
          $group: {
            _id: null,
            avgScore: { $avg: '$score' }
          }
        }
      ],
      readOpts
    );

    if (row === undefined || row === null) {
      return 0;
    }
    return this.parseRow(row, EvalItemCompletedAverageReadSchema).avgScore;
  }

  async claimNextRunnableItem({
    evalId,
    leaseMs = DEFAULT_EVAL_ITEM_CLAIM_LEASE_MS,
    tx
  }: {
    evalId: string;
    leaseMs?: number;
    tx?: DbSession;
  }): Promise<ClaimEvalItemResult> {
    const txOpts = this.txOpts(tx);
    if (!Number.isInteger(leaseMs) || leaseMs <= 0) {
      throw new RangeError(`leaseMs must be a positive integer, got ${leaseMs}`);
    }
    const evalOid = this.tryOid(evalId);
    if (evalOid === null) {
      return { status: 'empty' };
    }

    const claimToken = randomUUID();
    // 无期限的 evaluating 可能仍在旧 Worker 上执行。首次遇到时原子设置一次宽限期，不签发凭据。
    // 此后按正常过期租约恢复，避免永久滞留。发布时仍需排空不检查凭据的旧 Worker。
    const needsGrace = {
      $and: [
        { $eq: ['$status', EvaluationStatusEnum.evaluating] },
        { $ne: [{ $type: '$claimExpiredAt' }, 'date'] }
      ]
    };
    const doc = await this.model
      .findOneAndUpdate(
        {
          evalId: evalOid,
          retry: { $gt: 0 },
          $or: [
            { status: EvaluationStatusEnum.queuing },
            {
              status: EvaluationStatusEnum.evaluating,
              $expr: {
                $or: [
                  { $ne: [{ $type: '$claimExpiredAt' }, 'date'] },
                  { $lte: ['$claimExpiredAt', '$$NOW'] }
                ]
              }
            }
          ]
        },
        [
          {
            $set: {
              status: EvaluationStatusEnum.evaluating,
              claimExpiredAt: { $add: ['$$NOW', leaseMs] },
              claimToken: { $cond: [needsGrace, '$$REMOVE', { $literal: claimToken }] }
            }
          }
        ],
        {
          ...txOpts,
          sort: { _id: 1 },
          projection: { ...EVAL_ITEM_PROJECTION, claimToken: 1 },
          returnDocument: 'after'
        }
      )
      .lean();

    if (doc?.claimToken === claimToken) {
      try {
        const item = this.parseRow(doc);
        return { status: 'claimed', item, claimToken };
      } catch (error) {
        // 抢占租约已写入，若仅该条持久化文档未通过读契约校验，返回原始 ID 与本次凭据交由调用方按项终结隔离；
        // 基础设施异常或 _id 自身非法时继续上抛。
        if (error instanceof DbRecordCorruptedError) {
          const parsedId = EntityIdSchema.safeParse(doc._id);
          if (parsedId.success) {
            return {
              status: 'corrupted',
              itemId: parsedId.data,
              claimToken,
              errorMessage: error.message
            };
          }
        }
        throw error;
      }
    }

    // 未抢到项时区分「仍有活跃租约中的可重试项」与「全部处理完毕/耗尽」，防止接替 Worker 误判结项。
    const [pendingLease] = await this.model.aggregate<{ remainingMs: number }>(
      [
        {
          $match: {
            evalId: evalOid,
            retry: { $gt: 0 },
            status: { $in: [EvaluationStatusEnum.queuing, EvaluationStatusEnum.evaluating] }
          }
        },
        {
          $project: {
            _id: 0,
            remainingMs: {
              $cond: [
                {
                  $and: [
                    { $eq: ['$status', EvaluationStatusEnum.evaluating] },
                    { $eq: [{ $type: '$claimExpiredAt' }, 'date'] }
                  ]
                },
                { $max: [0, { $subtract: ['$claimExpiredAt', '$$NOW'] }] },
                0
              ]
            }
          }
        },
        { $sort: { remainingMs: 1 } },
        { $limit: 1 }
      ],
      txOpts
    );

    if (pendingLease === undefined) {
      return { status: 'empty' };
    }

    return {
      status: 'leased',
      retryAfterMs: Math.max(1000, Math.ceil(pendingLease.remainingMs) + 1000)
    };
  }

  /**
   * 构造正在持有的活跃租约过滤条件：
   * 除匹配 `_id / status / claimToken` 外，必须在服务端时间维度确保 `claimExpiredAt > $$NOW`，
   * 防止已过期（尚无人接管）的孤儿 Worker 迟到提交结果或误扣重试。
   */
  private activeClaimFilter({
    id,
    claimToken
  }: {
    id: string;
    claimToken: string;
  }): FilterQuery<EvalItemMongoDoc> {
    return {
      _id: this.oid(id),
      status: EvaluationStatusEnum.evaluating,
      claimToken,
      $expr: {
        $and: [
          { $eq: [{ $type: '$claimExpiredAt' }, 'date'] },
          { $gt: ['$claimExpiredAt', '$$NOW'] }
        ]
      }
    };
  }

  async renewItemLease({
    tx,
    ...input
  }: RenewEvalItemLeaseWriteInput & { tx?: DbSession }): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsed = RenewEvalItemLeaseWriteSchema.parse(input);

    const res = await this.model.updateOne(
      this.activeClaimFilter({ id: parsed.id, claimToken: parsed.claimToken }),
      [
        {
          $set: {
            claimExpiredAt: { $add: ['$$NOW', parsed.leaseMs] }
          }
        }
      ],
      txOpts
    );
    return res.matchedCount > 0;
  }

  async saveItemResponse({
    tx,
    ...input
  }: SaveEvalItemResponseWriteInput & { tx?: DbSession }): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsed = SaveEvalItemResponseWriteSchema.parse(input);

    const res = await this.model.updateOne(
      this.activeClaimFilter({ id: parsed.id, claimToken: parsed.claimToken }),
      {
        $set: {
          response: parsed.response,
          responseTime: parsed.responseTime ?? new Date()
        }
      },
      txOpts
    );
    return res.matchedCount > 0;
  }

  async completeItem({
    tx,
    ...input
  }: CompleteEvalItemWriteInput & { tx?: DbSession }): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsed = CompleteEvalItemWriteSchema.parse(input);

    const res = await this.model.updateOne(
      this.activeClaimFilter({ id: parsed.id, claimToken: parsed.claimToken }),
      {
        $set: {
          status: EvaluationStatusEnum.completed,
          score: parsed.score,
          finishTime: parsed.finishTime ?? new Date(),
          ...(parsed.accuracy !== undefined ? { accuracy: parsed.accuracy } : {}),
          ...(parsed.relevance !== undefined ? { relevance: parsed.relevance } : {}),
          ...(parsed.semanticAccuracy !== undefined
            ? { semanticAccuracy: parsed.semanticAccuracy }
            : {})
        },
        // 重试成功后必须通过 $unset 清除此前暂存的错误信息、抢占租约与持有凭据，保证聚合均值与列表排序口径正确。
        $unset: {
          errorMessage: '',
          claimExpiredAt: '',
          claimToken: ''
        }
      },
      txOpts
    );
    return res.matchedCount > 0;
  }

  async recordItemRetryError({
    tx,
    ...input
  }: RecordEvalItemRetryErrorWriteInput & { tx?: DbSession }): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsed = RecordEvalItemRetryErrorWriteSchema.parse(input);

    // 使用管道与 $literal 防止外部错误信息触发 $ 路径注入，同时将 retry 钳制在非负区间并释放租约与凭据供下轮立即重试。
    const res = await this.model.updateOne(
      this.activeClaimFilter({ id: parsed.id, claimToken: parsed.claimToken }),
      [
        {
          $set: {
            retry: { $max: [0, { $subtract: [{ $ifNull: ['$retry', 0] }, 1] }] },
            errorMessage: { $literal: parsed.errorMessage },
            // 正常失败明确标记租约已过期，下一轮无需等待历史任务宽限期。
            claimExpiredAt: '$$NOW'
          }
        },
        { $unset: 'claimToken' }
      ],
      txOpts
    );
    return res.matchedCount > 0;
  }

  async failItemPermanently({
    tx,
    ...input
  }: FailEvalItemPermanentlyWriteInput & { tx?: DbSession }): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsed = FailEvalItemPermanentlyWriteSchema.parse(input);

    const res = await this.model.updateOne(
      this.activeClaimFilter({ id: parsed.id, claimToken: parsed.claimToken }),
      {
        $set: {
          errorMessage: parsed.errorMessage,
          retry: 0,
          status: EvaluationStatusEnum.completed,
          finishTime: parsed.finishTime ?? new Date()
        },
        $unset: {
          claimExpiredAt: '',
          claimToken: ''
        }
      },
      txOpts
    );
    return res.matchedCount > 0;
  }

  async resetForRetry({
    tx,
    ...input
  }: ResetEvalItemForRetryWriteInput & { tx?: DbSession }): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsed = ResetEvalItemForRetryWriteSchema.parse(input);

    const res = await this.model.updateOne(
      { _id: this.oid(parsed.id) },
      {
        $set: {
          status: EvaluationStatusEnum.queuing,
          retry: parsed.retry ?? DEFAULT_EVAL_ITEM_RETRY,
          ...(parsed.question !== undefined ? { question: parsed.question } : {}),
          ...(parsed.expectedResponse !== undefined
            ? { expectedResponse: parsed.expectedResponse }
            : {}),
          ...(parsed.globalVariables !== undefined
            ? { globalVariables: parsed.globalVariables }
            : {})
        },
        // 统一使用 $unset 删除 errorMessage/score/claimToken 等字段而非写 null，使在途旧 Worker 凭据立即失效。
        $unset: {
          errorMessage: '',
          response: '',
          responseTime: '',
          finishTime: '',
          accuracy: '',
          relevance: '',
          semanticAccuracy: '',
          score: '',
          claimExpiredAt: '',
          claimToken: ''
        }
      },
      txOpts
    );
    return res.matchedCount > 0;
  }

  async deleteByIdAndEvalId({
    id,
    evalId,
    tx
  }: {
    id: string;
    evalId: string;
    tx?: DbSession;
  }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    const evalOid = this.tryOid(evalId);
    if (idOid === null || evalOid === null) {
      return 0;
    }

    return this.deleteOneCount({ _id: idOid, evalId: evalOid }, txOpts);
  }

  async deleteByEvalIds({
    evalIds,
    tx
  }: {
    evalIds: readonly string[];
    tx?: DbSession;
  }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const evalOids = this.validUniqueOids(evalIds);
    if (evalOids.length === 0) {
      return 0;
    }

    return this.deleteManyByInChunks({
      values: evalOids,
      txOpts,
      buildFilter: (evalIdFilter) => ({ evalId: evalIdFilter })
    });
  }
}
