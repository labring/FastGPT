import { NextAPI } from '@/service/middleware/entry';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import { AgentSkillsVersionRepoToken } from '@fastgpt/dal/db/repos/agentSkillsVersion/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { authSkillNode } from '@fastgpt/service/support/permission/skill/auth';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { SkillErrEnum } from '@fastgpt/global/common/error/code/skill';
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
  const { skill } = await authSkillNode({
    skillId,
    req,
    per: WritePermissionVal,
    authToken: true,
    authApiKey: true
  });

  const targetVersion = await injectRepo(AgentSkillsVersionRepoToken).findByIdAndSkillId({
    id: versionId,
    skillId
  });

  if (!targetVersion) {
    return Promise.reject(SkillErrEnum.invalidSkillId);
  }

  await runInTransaction(
    async (tx) => {
      // 使用鉴权后资源自身归属的 skill.teamId（系统技能为 undefined），兼容 isRoot 跨团队或系统技能版本切换。
      const updated = await injectRepo(AgentSkillRepoToken).bindCurrentVersion({
        id: skillId,
        teamId: skill.teamId,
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
