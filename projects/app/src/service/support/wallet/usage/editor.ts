import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { authSkill } from '@fastgpt/service/support/permission/skill/auth';
import type { NextApiRequest } from 'next';

/** 旧编辑器可无目标。仅使用鉴权返回的对象决定分类。 */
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
    return {
      relatedObjectType: 'skill',
      relatedObjectId: skill._id,
      relatedObjectName: skill.name,
      skillId: skill._id
    } as const;
  }
  if (appId) {
    const { app } = await authApp({ ...auth, appId });
    return {
      relatedObjectType: 'app',
      relatedObjectId: app._id,
      relatedObjectName: app.name,
      appId: app._id
    } as const;
  }
  return {};
};
