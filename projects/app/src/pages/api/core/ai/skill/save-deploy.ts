import { NextAPI } from '@/service/middleware/entry';
import { authSkill } from '@fastgpt/service/support/permission/skill/auth';
import { saveDeploySkillFromSandbox } from '@fastgpt/service/core/ai/sandbox/application/skillEdit/deploy';
import {
  AgentSkillCreationStatusEnum,
  AgentSkillTypeEnum
} from '@fastgpt/global/core/ai/skill/constants';
import {
  SaveDeploySkillBodySchema,
  SaveDeploySkillResponseSchema,
  type SaveDeploySkillBody,
  type SaveDeploySkillResponse
} from '@fastgpt/global/openapi/core/ai/skill/api';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { addAuditLog, getI18nSkillType } from '@fastgpt/service/support/user/audit/util';
import { buildSkillAuditResource } from '@fastgpt/global/support/user/audit/type';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { isValidEntityId } from '@fastgpt/global/common/string/entityId';
import { SkillErrEnum } from '@fastgpt/global/common/error/code/skill';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';

/**
 * 从编辑态 sandbox 保存并发布 skill。
 *
 * API 层只保留请求校验、权限校验、创建状态校验和审计日志；实际打包、解析、
 * 上传对象存储和版本切换逻辑收敛到 sandbox/application/skillEdit。
 */
async function handler(
  req: ApiRequestProps<SaveDeploySkillBody>
): Promise<SaveDeploySkillResponse> {
  const { skillId, versionName } = parseApiInput({
    req,
    bodySchema: SaveDeploySkillBodySchema
  }).body;

  if (!skillId || !isValidEntityId(skillId)) {
    return Promise.reject(SkillErrEnum.invalidSkillId);
  }

  // 发布会写入新版本，因此这里需要 skill 写权限。
  const { teamId, tmbId, skill } = await authSkill({
    req,
    skillId,
    per: WritePermissionVal,
    authToken: true,
    authApiKey: true
  });

  if (skill.type !== AgentSkillTypeEnum.skill) {
    return Promise.reject(SkillErrEnum.unAuthSkill);
  }

  if (skill.creationStatus && skill.creationStatus !== AgentSkillCreationStatusEnum.ready) {
    return Promise.reject(skill.creationError || SkillErrEnum.noStorage);
  }

  const response = await saveDeploySkillFromSandbox({
    skillId,
    teamId,
    tmbId,
    versionName
  });

  // 审计日志不影响发布结果，异步写入即可。
  (async () => {
    addAuditLog({
      tmbId,
      teamId,
      event: AuditEventEnum.DEPLOY_SKILL,
      resources: [
        buildSkillAuditResource({
          _id: skillId,
          name: skill.name,
          avatar: skill.avatar,
          type: skill.type
        })
      ],
      params: { skillName: skill.name, skillType: getI18nSkillType(skill.type) }
    });
  })();

  return SaveDeploySkillResponseSchema.parse(response);
}

export default NextAPI(handler);
