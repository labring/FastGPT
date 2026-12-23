import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { authSkill } from '@fastgpt/service/support/permission/skill/auth';
import type { NextApiRequest } from 'next';

/** 老编辑器没有传目标，保留原工作流入口。仅使用鉴权返回的对象决定分类。 */
export const authEditorTarget = async ({
  req,
  appId,
  skillId
}: {
  req: NextApiRequest;
  appId?: string;
  skillId?: string;
}) => {
  const auth = { req, authToken: true, authApiKey: true, per: WritePermissionVal };
  if (skillId) {
    const { skill } = await authSkill({ ...auth, skillId });
    return { usageSubcategory: 'skill', skillId: skill._id } as const;
  }
  if (appId) {
    const { app } = await authApp({ ...auth, appId });
    return {
      usageSubcategory: app.type === AppTypeEnum.chatAgent ? 'agentV2' : 'workflow',
      appId: app._id
    } as const;
  }
  return { usageSubcategory: 'workflow' } as const;
};
