import { NextAPI } from '@/service/middleware/entry';
import { authSkill } from '@fastgpt/service/support/permission/skill/auth';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  updateSkill,
  updateParentFoldersUpdateTime,
  type UpdateSkillData
} from '@fastgpt/service/core/ai/skill/manage';
import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import {
  AgentSkillCategoryEnum,
  AgentSkillCreationStatusEnum
} from '@fastgpt/global/core/ai/skill/constants';
import { SkillErrEnum } from '@fastgpt/global/common/error/code/skill';
import {
  UpdateSkillBodySchema,
  type UpdateSkillBody
} from '@fastgpt/global/openapi/core/ai/skill/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { addAuditLog, getI18nSkillType } from '@fastgpt/service/support/user/audit/util';
import { buildSkillAuditResource } from '@fastgpt/global/support/user/audit/type';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { isValidEntityId } from '@fastgpt/global/common/string/entityId';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { getS3AvatarSource } from '@fastgpt/service/common/s3/sources/avatar';
import { moveSkill } from '@/service/core/ai/skill/move';

/**
 * 更新技能接口
 * 1. 若包含 parentId，则复用 moveSkill 服务完成鉴权、层级检查、权限继承与移动操作；
 * 2. 若包含基础信息（名称、介绍、分类、头像），则校验写权限并更新。
 */
async function handler(req: ApiRequestProps<UpdateSkillBody>) {
  const { skillId, name, description, category, avatar, parentId } = parseApiInput({
    req,
    bodySchema: UpdateSkillBodySchema
  }).body;

  if (!skillId || !isValidEntityId(skillId)) {
    return Promise.reject(SkillErrEnum.invalidSkillId);
  }

  const hasUpdateFields =
    name !== undefined ||
    description !== undefined ||
    category !== undefined ||
    avatar !== undefined;
  // 仅显式传入 avatar（含空串清空语义）时才会调用 refreshAvatar 访问 S3TtlRepoToken。
  const metadataRepos =
    avatar !== undefined ? [AgentSkillRepoToken, S3TtlRepoToken] : [AgentSkillRepoToken];

  // 1. 移动分支：直接调用 moveSkill 统一服务（组合更新时透传后续事务依赖以提前校验方言）
  if (parentId !== undefined) {
    await moveSkill({
      req,
      skillId,
      parentId,
      ...(hasUpdateFields ? { extraTxRepos: metadataRepos } : {})
    });
  }

  // 纯移动操作，无需执行后续属性更新
  if (!hasUpdateFields) {
    return;
  }

  // 2. 基础属性更新
  const { teamId, tmbId, skill, permission } = await authSkill({
    req,
    skillId,
    per: ReadPermissionVal,
    authToken: true,
    authApiKey: true
  });

  if (skill.creationStatus && skill.creationStatus !== AgentSkillCreationStatusEnum.ready) {
    return Promise.reject(skill.creationError || SkillErrEnum.noStorage);
  }

  if (!permission.hasWritePer) {
    return Promise.reject(SkillErrEnum.unAuthSkill);
  }

  if (name !== undefined) {
    if (typeof name !== 'string' || name.trim().length === 0 || name.length > 50) {
      return Promise.reject(SkillErrEnum.invalidSkillName);
    }
  }

  if (description !== undefined && description.length > 500) {
    return Promise.reject(SkillErrEnum.invalidDescription);
  }

  if (category !== undefined) {
    const validCategories = Object.values(AgentSkillCategoryEnum) as string[];
    if (category.some((c) => !validCategories.includes(c))) {
      return Promise.reject(SkillErrEnum.invalidCategory);
    }
  }

  const updateData: UpdateSkillData = {};
  if (name !== undefined) updateData.name = name.trim();
  if (description !== undefined) updateData.description = description.trim();
  if (category !== undefined) updateData.category = category;
  if (avatar !== undefined) updateData.avatar = avatar;

  await runInTransaction(
    async (tx) => {
      const previousSkill = await updateSkill({
        skillId,
        data: updateData,
        tx
      });
      if (!previousSkill) {
        return Promise.reject(SkillErrEnum.unExist);
      }
      if (avatar !== undefined) {
        // 技能更新接口以空串表示显式清空头像，转换为 refreshAvatar 的 null 清空语义以回收旧头像；
        // 省略 avatar（undefined）则保留增量更新语义不触发清理；旧值取事务内实际命中的文档，防并发过期读。
        await getS3AvatarSource().refreshAvatar(
          avatar === '' ? null : avatar,
          previousSkill.avatar ?? undefined,
          tx
        );
      }
    },
    { repos: metadataRepos }
  );

  updateParentFoldersUpdateTime({ parentId: skill.parentId ?? null });

  (async () => {
    const newItemNames: string[] = [];
    const newItemValues: string[] = [];
    if (updateData.name !== undefined && updateData.name !== skill.name) {
      newItemNames.push(i18nT('common:name'));
      newItemValues.push(updateData.name);
    }
    if (
      updateData.description !== undefined &&
      updateData.description !== (skill.description ?? '')
    ) {
      newItemNames.push(i18nT('common:Intro'));
      newItemValues.push(updateData.description);
    }
    if (
      updateData.category !== undefined &&
      JSON.stringify(updateData.category) !== JSON.stringify(skill.category ?? [])
    ) {
      newItemNames.push(i18nT('common:classification'));
      newItemValues.push(updateData.category.join(' / '));
    }
    if (updateData.avatar !== undefined && updateData.avatar !== (skill.avatar ?? '')) {
      newItemNames.push(i18nT('account_team:dataset_config_item_avatar'));
      newItemValues.push('');
    }

    addAuditLog({
      tmbId,
      teamId,
      event: AuditEventEnum.UPDATE_SKILL,
      resources: [
        buildSkillAuditResource({
          _id: skill._id,
          name: updateData.name ?? skill.name,
          avatar: updateData.avatar ?? skill.avatar,
          type: skill.type
        })
      ],
      params: {
        skillName: skill.name,
        skillType: getI18nSkillType(skill.type),
        ...(newItemNames.length > 0 ? { newItemNames, newItemValues } : {})
      }
    });
  })();
}

export default NextAPI(handler);
