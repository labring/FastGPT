import { NextAPI } from '@/service/middleware/entry';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillsVersionRepoToken } from '@fastgpt/dal/db/repos/agentSkillsVersion/repo';
import { authSkill } from '@fastgpt/service/support/permission/skill/auth';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { isDeployableAgentSkill } from '@fastgpt/global/core/ai/skill/utils';
import { type ApiRequestProps } from '@fastgpt/next/type';
import {
  UpdateSkillVersionBodySchema,
  type UpdateSkillVersionBody,
  type UpdateSkillVersionResponse
} from '@fastgpt/global/openapi/core/ai/skill/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { SkillErrEnum } from '@fastgpt/global/common/error/code/skill';

export type { UpdateSkillVersionBody, UpdateSkillVersionResponse };

async function handler(
  req: ApiRequestProps<UpdateSkillVersionBody>
): Promise<UpdateSkillVersionResponse> {
  const { skillId, versionId, versionName } = parseApiInput({
    req,
    bodySchema: UpdateSkillVersionBodySchema
  }).body;
  const { skill } = await authSkill({
    skillId,
    req,
    per: WritePermissionVal,
    authToken: true,
    authApiKey: true
  });
  if (!isDeployableAgentSkill(skill)) {
    return Promise.reject(skill.creationError || SkillErrEnum.noStorage);
  }

  const updated = await injectRepo(AgentSkillsVersionRepoToken).updateVersionNameByIdAndSkillId({
    id: versionId,
    skillId,
    versionName
  });
  if (!updated) {
    return Promise.reject(SkillErrEnum.invalidSkillId);
  }

  return;
}

export default NextAPI(handler);
