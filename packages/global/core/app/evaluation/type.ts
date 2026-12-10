import type z from 'zod';
import { optionalFallbackEnum, strictEnum } from '../../../common/zod/enum';
import { EvaluationStatusEnum } from './constants';

/** 评测项状态读契约：合法数值原样保留，跨版本未知数值回退为 `undefined`，避免误判为排队中或已完成。 */
export const EvaluationStatusReadSchema = optionalFallbackEnum(EvaluationStatusEnum);
type EvaluationStatusRead = z.infer<typeof EvaluationStatusReadSchema>;

/** 评测项状态写契约：驱动队列调度与统计聚合，仅接受已知数字枚举值。 */
export const EvaluationStatusWriteSchema = strictEnum(EvaluationStatusEnum, {
  reason: '评测项状态写入驱动队列调度与统计聚合，拒绝写入非法状态值'
});

export type EvaluationSchemaType = {
  _id: string;
  teamId: string;
  tmbId: string;
  evalModelId?: string;
  /** @deprecated */
  evalModel?: string;
  appId: string;
  usageId: string;
  name: string;
  createTime: Date;
  finishTime?: Date;
  score?: number;
  errorMessage?: string;
};

export type EvalItemSchemaType = {
  evalId: string;
  question: string;
  expectedResponse: string;
  globalVariables?: Record<string, any>;
  history?: string;
  response?: string;
  responseTime?: Date;
  finishTime?: Date;
  status: EvaluationStatusEnum;
  retry: number;
  errorMessage?: string;
  accuracy?: number;
  relevance?: number;
  semanticAccuracy?: number;
  score?: number;
};

export type evaluationType = Pick<
  EvaluationSchemaType,
  | 'name'
  | 'appId'
  | 'createTime'
  | 'finishTime'
  | 'evalModelId'
  | 'evalModel'
  | 'errorMessage'
  | 'score'
> & {
  _id: string;
  executorAvatar: string;
  executorName: string;
  appAvatar: string;
  appName: string;
  completedCount: number;
  errorCount: number;
  totalCount: number;
};

export type listEvalItemsItem = Omit<EvalItemSchemaType, 'status'> & {
  evalItemId: string;
  status: EvaluationStatusRead;
};
