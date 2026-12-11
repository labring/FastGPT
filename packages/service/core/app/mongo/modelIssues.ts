import { AppTypeEnum, AppTypeList } from '@fastgpt/global/core/app/constants';
import type { AppMongoSchemaType } from '@fastgpt/global/core/app/type';
import { MongoApp } from '../schema';

const modelIssueProjection = {
  _id: 1,
  tmbId: 1,
  name: 1,
  avatar: 1,
  type: 1,
  parentId: 1,
  inheritPermission: 1,
  updateTime: 1,
  publishedVersionId: 1,
  modelIssues: 1
} as const;

type AppModelIssueCandidate = Pick<AppMongoSchemaType, keyof typeof modelIssueProjection>;

/** 只读取有问题的未删除应用，按更新时间和 ID 提供稳定的列表顺序。 */
export const findAppModelIssueCandidates = ({
  teamId,
  category
}: {
  teamId: string;
  category: 'agent' | 'tool';
}): Promise<AppModelIssueCandidate[]> =>
  MongoApp.find(
    {
      teamId,
      deleteTime: null,
      type: category === 'agent' ? { $in: AppTypeList } : AppTypeEnum.workflowTool,
      'modelIssues.0': { $exists: true }
    },
    modelIssueProjection
  )
    .sort({ updateTime: -1, _id: -1 })
    .lean<AppModelIssueCandidate[]>()
    .exec();
