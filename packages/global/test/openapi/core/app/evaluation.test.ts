import { describe, expect, it } from 'vitest';
import { EvaluationStatusEnum } from '../../../../core/app/evaluation/constants';
import {
  EvaluationStatusReadSchema,
  EvaluationStatusWriteSchema
} from '../../../../core/app/evaluation/type';
import { ListEvaluationItemsResponseSchema } from '../../../../openapi/core/app/evaluation/api';

const objectId = '68ad85a7463006c963799a05';

describe('Evaluation numeric status enum boundaries', () => {
  it('enforces strict numeric values on write and degrades unknown values to undefined on read', () => {
    for (const valid of [
      EvaluationStatusEnum.queuing,
      EvaluationStatusEnum.evaluating,
      EvaluationStatusEnum.completed
    ]) {
      expect(EvaluationStatusWriteSchema.parse(valid)).toBe(valid);
      expect(EvaluationStatusReadSchema.parse(valid)).toBe(valid);
    }

    for (const invalid of [99, -1, '0', 'completed', 'unknown', null, undefined]) {
      expect(EvaluationStatusWriteSchema.safeParse(invalid).success).toBe(false);
      expect(EvaluationStatusReadSchema.parse(invalid)).toBeUndefined();
    }
  });

  it('normalizes unknown numeric and reverse-key statuses to undefined in ListEvaluationItemsResponseSchema', () => {
    const parsed = ListEvaluationItemsResponseSchema.parse({
      total: 3,
      list: [
        {
          evalItemId: objectId,
          evalId: objectId,
          retry: 3,
          question: '已完成项',
          expectedResponse: '期望答案',
          status: EvaluationStatusEnum.completed,
          response: null,
          globalVariables: { language: 'zh-CN' }
        },
        {
          evalItemId: objectId,
          evalId: objectId,
          retry: 1,
          question: '跨版本未知状态项',
          expectedResponse: '期望答案',
          status: 99,
          response: null,
          globalVariables: {}
        },
        {
          evalItemId: objectId,
          evalId: objectId,
          retry: 1,
          question: 'TS 反向键项',
          expectedResponse: '期望答案',
          status: 'completed'
        }
      ]
    });

    expect(parsed.list.map((item) => item.status)).toEqual([
      EvaluationStatusEnum.completed,
      undefined,
      undefined
    ]);
  });
});
