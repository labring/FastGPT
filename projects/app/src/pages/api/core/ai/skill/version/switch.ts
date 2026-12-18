import { NextAPI } from '@/service/middleware/entry';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import { AgentSkillsVersionRepoToken } from '@fastgpt/dal/db/repos/agentSkillsVersion/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { authSkill } from '@fastgpt/service/support/permission/skill/auth';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { SkillErrEnum } from '@fastgpt/global/common/error/code/skill';
import { isDeployableAgentSkill } from '@fastgpt/global/core/ai/skill/utils';
import { UserError } from '@fastgpt/global/common/error/utils';
import {
  SwitchSkillVersionBodySchema,
  type SwitchSkillVersionBody,
  type SwitchSkillVersionResponse
} from '@fastgpt/global/openapi/core/ai/skill/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';

export type { SwitchSkillVersionBody, SwitchSkillVersionResponse };

async function handler(
  req: ApiRequestProps<SwitchSkillVersionBody>
): Promise<SwitchSkillVersionResponse> {
  const { skillId, versionId } = parseApiInput({
    req,
    bodySchema: SwitchSkillVersionBodySchema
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

  const targetVersion = await injectRepo(AgentSkillsVersionRepoToken).findByIdAndSkillId({
    id: versionId,
    skillId
  });

  if (!targetVersion) {
    return Promise.reject(SkillErrEnum.invalidSkillId);
  }

  await runInTransaction(
    async (tx) => {
      const updated = await injectRepo(AgentSkillRepoToken).bindCurrentVersion({
        id: skillId,
        data: {
          currentVersionId: targetVersion._id,
          runtimeSkills: targetVersion.runtimeSkills,
          markReady: false,
          updateTime: new Date()
        },
        tx
      });

      if (!updated) {
        throw new UserError('Skill not found');
      }
    },
    { repos: [AgentSkillRepoToken] }
  );
  return;
}

export default NextAPI(handler);
