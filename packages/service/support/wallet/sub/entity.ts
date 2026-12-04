import { StandardSubLevelEnum, SubTypeEnum } from '@fastgpt/global/support/wallet/sub/constants';
import { MongoTeamSub } from './schema';

/** 从主库判断团队是否只有一条免费标准套餐记录。 */
export const hasOnlyFreeStandardPlan = async (teamId: string): Promise<boolean> => {
  const plans = await MongoTeamSub.find(
    { teamId },
    { _id: 0, type: 1, currentSubLevel: 1 },
    { limit: 2, readPreference: 'primary' }
  ).lean();
  const [plan] = plans;
  return (
    plans.length === 1 &&
    plan?.type === SubTypeEnum.standard &&
    plan.currentSubLevel === StandardSubLevelEnum.free
  );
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
