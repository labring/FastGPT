import type { PipelineStage } from 'mongoose';
import type { AppModelIssue, DatasetModelIssue } from '@fastgpt/global/core/ai/model/issue';

/** 同步写入当前业务字段和模型问题，问题清空时移除持久化字段。 */
export const modelIssuesUpdate = <
  Fields extends object,
  Issue extends AppModelIssue | DatasetModelIssue
>(
  fields: Fields,
  modelIssues?: Issue[]
) => ({
  $set: modelIssues?.length ? { ...fields, modelIssues } : fields,
  ...(modelIssues?.length === 0 && { $unset: { modelIssues: '' as const } })
});

/** 原子替换本批模型的条目，保留其他模型并移除空数组。existingOnly 不复活并发清理掉的条目。 */
export const buildModelIssueUpdatePipeline = ({
  handledModelIds,
  issues,
  existingOnly = false
}: {
  handledModelIds: readonly string[];
  issues: readonly (AppModelIssue | DatasetModelIssue)[];
  existingOnly?: boolean;
}): PipelineStage[] => {
  const currentIssues = { $ifNull: ['$modelIssues', []] };
  const replacements = { $literal: issues };
  return [
    {
      $set: {
        modelIssues: {
          $concatArrays: [
            {
              $filter: {
                input: currentIssues,
                as: 'item',
                cond: { $not: [{ $in: ['$$item.modelId', { $literal: handledModelIds }] }] }
              }
            },
            existingOnly
              ? {
                  $filter: {
                    input: replacements,
                    as: 'next',
                    cond: {
                      $anyElementTrue: [
                        {
                          $map: {
                            input: currentIssues,
                            as: 'current',
                            in: {
                              $and: [
                                { $eq: ['$$next.modelId', '$$current.modelId'] },
                                {
                                  $eq: [
                                    { $ifNull: ['$$next.slot', null] },
                                    { $ifNull: ['$$current.slot', null] }
                                  ]
                                }
                              ]
                            }
                          }
                        }
                      ]
                    }
                  }
                }
              : replacements
          ]
        }
      }
    },
    {
      $set: {
        modelIssues: {
          $cond: [{ $gt: [{ $size: '$modelIssues' }, 0] }, '$modelIssues', '$$REMOVE']
        }
      }
    }
  ];
};
