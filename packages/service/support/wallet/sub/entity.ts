import { StandardSubLevelEnum, SubTypeEnum } from '@fastgpt/global/support/wallet/sub/constants';
import { MongoTeamSub } from './schema';

/** 从主库判断团队是否存在非免费标准套餐记录（不校验过期时间；0 条或仅免费标准套餐视为免费）。 */
export const hasPaidTeamSubscription = async (teamId: string): Promise<boolean> => {
  const plan = await MongoTeamSub.findOne(
    {
      teamId,
      $or: [
        { type: { $ne: SubTypeEnum.standard } },
        { type: SubTypeEnum.standard, currentSubLevel: { $ne: StandardSubLevelEnum.free } }
      ]
    },
    { _id: 1 },
    { readPreference: 'primary' }
  ).lean();
  return Boolean(plan);
};

/** 从主库读取团队标准订阅列表，避免限额与权益校验受从库复制延迟影响。 */
export const findTeamStandardPlans = (teamId: string) =>
  MongoTeamSub.find(
    {
      teamId,
      type: SubTypeEnum.standard
    },
    undefined,
    { readPreference: 'primary' }
  ).lean();

/** 从主库读取团队当前未过期的标准订阅，避免权益校验受从库复制延迟影响。 */
export const findActiveTeamStandardPlans = (teamId: string) =>
  MongoTeamSub.find(
    {
      teamId,
      type: SubTypeEnum.standard,
      expiredTime: { $gt: new Date() }
    },
    undefined,
    { readPreference: 'primary' }
  ).lean();
