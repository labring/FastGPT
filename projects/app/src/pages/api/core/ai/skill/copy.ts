import { NextAPI } from '@/service/middleware/entry';
import {
  WritePermissionVal,
  PerResourceTypeEnum
} from '@fastgpt/global/support/permission/constant';
import { TeamSkillCreatePermissionVal } from '@fastgpt/global/support/permission/user/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import { AgentSkillsVersionRepoToken } from '@fastgpt/dal/db/repos/agentSkillsVersion/repo';
import { ImageRepoToken } from '@fastgpt/dal/db/repos/image/repo';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { createEntityId, isValidEntityId } from '@fastgpt/global/common/string/entityId';
import { authSkill, authSkillNode } from '@fastgpt/service/support/permission/skill/auth';
import { authUserPer } from '@fastgpt/service/support/permission/user/auth';
import { resolveTransactionDialect, runInTransaction } from '@fastgpt/dal/db/transaction';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import {
  createSkill,
  updateCurrentVersion,
  updateParentFoldersUpdateTime
} from '@fastgpt/service/core/ai/skill/manage';
import {
  copySkillPackage,
  removeSkillPackageTTL
} from '@fastgpt/service/core/ai/skill/package/storage';
import { resourcePermissionService } from '@fastgpt/service/support/permission/resourcePermissionService';
import {
  assertActiveMemberInTx,
  resolveMemberWriteCheckModeFromAuthType,
  withMemberResourceWriteBarrier
} from '@fastgpt/service/support/user/memberWriteBarrier';
import { addAuditLog, getI18nSkillType } from '@fastgpt/service/support/user/audit/util';
import { buildSkillAuditResource } from '@fastgpt/global/support/user/audit/type';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import {
  copyLegacyMongoAvatar,
  prepareS3AvatarCopy
} from '@fastgpt/service/common/file/image/controller';
import { getS3AvatarSource, S3AvatarSource } from '@fastgpt/service/common/s3/sources/avatar';
import type { ApiRequestProps } from '@fastgpt/next/type';
import {
  CopySkillBodySchema,
  CopySkillResponseSchema,
  type CopySkillBody,
  type CopySkillResponse
} from '@fastgpt/global/openapi/core/ai/skill/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { SkillErrEnum } from '@fastgpt/global/common/error/code/skill';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  AgentSkillTypeEnum,
  type AgentSkillCategoryEnum
} from '@fastgpt/global/core/ai/skill/constants';
import { isDeployableAgentSkill } from '@fastgpt/global/core/ai/skill/utils';

async function handler(req: ApiRequestProps<CopySkillBody>): Promise<CopySkillResponse> {
  const { skillId } = parseApiInput({ req, bodySchema: CopySkillBodySchema }).body;

  // 1. Auth: require write permission on the source skill
  const { skill, teamId } = await authSkill({
    req,
    skillId,
    per: WritePermissionVal,
    authToken: true,
    authApiKey: true
  });

  // Fail-closed: 仅允许复制明确为 ready 的 skill 类型且所有分类均受支持的记录，避免未知跨版本枚举写回数据库或触发无效 S3 拷贝。
  if (skill.type !== AgentSkillTypeEnum.skill) {
    return Promise.reject(SkillErrEnum.invalidConfig);
  }
  if (!isDeployableAgentSkill(skill)) {
    return Promise.reject(skill.creationError || SkillErrEnum.noStorage);
  }
  const validCategories: AgentSkillCategoryEnum[] = [];
  for (const category of skill.category) {
    if (category === UNKNOWN_ENUM_VALUE) {
      return Promise.reject(SkillErrEnum.invalidCategory);
    }
    validCategories.push(category);
  }

  // 2. Auth: require write permission on the parent folder, or team-level create permission for root
  const { tmbId, authType } = skill.parentId
    ? await authSkillNode({
        req,
        skillId: String(skill.parentId),
        per: WritePermissionVal,
        authToken: true,
        authApiKey: true
      })
    : await authUserPer({
        req,
        authToken: true,
        authApiKey: true,
        per: TeamSkillCreatePermissionVal
      });

  // 3. Append " Copy" suffix to the name; duplicate conflicts are handled by E11000 (see app/copy.ts)
  const copyName = `${skill.name} Copy`;

  if (!skill.currentVersionId) {
    return Promise.reject(SkillErrEnum.noStorage);
  }

  const sourceVersion = await injectRepo(AgentSkillsVersionRepoToken).findByIdAndSkillId({
    id: String(skill.currentVersionId),
    skillId
  });
  if (!sourceVersion?.storageKey) {
    return Promise.reject(SkillErrEnum.noStorage);
  }

  // `AgentSkillsVersionReadSchema` 将历史缺省 `runtimeSkills` 归一为空数组，仅在该历史回退分支按需读取源 Skill 的运行时缓存快照。
  const runtimeSkills =
    sourceVersion.runtimeSkills.length > 0
      ? sourceVersion.runtimeSkills
      : ((
          await injectRepo(AgentSkillRepoToken).findActiveById({
            id: skillId,
            includeRuntimeSkills: true
          })
        )?.currentRuntimeSkills ?? []);

  const preassignedSkillId = createEntityId();
  const versionId = createEntityId();

  // 与 copyLegacyMongoAvatar（及 app/create.ts）判定保持 1:1：仅非 S3 托管的 24-hex 历史图片才纳入 Mongo-only 的 ImageRepoToken。
  const isManagedS3Avatar = Boolean(S3AvatarSource.extractManagedKey(skill.avatar));
  const hasLegacyMongoAvatar = (() => {
    if (!skill.avatar || isManagedS3Avatar) return false;
    const segments = skill.avatar.split('/');
    const filename = segments[segments.length - 1];
    const imageId = filename?.split('.')[0];
    return Boolean(imageId && isValidEntityId(imageId));
  })();
  const copyRepos = [
    TeamMemberRepoToken,
    AgentSkillRepoToken,
    AgentSkillsVersionRepoToken,
    ResourcePermissionRepoToken,
    S3TtlRepoToken,
    ...(hasLegacyMongoAvatar ? [ImageRepoToken] : [])
  ] as const;
  // 在写入 S3 技能包与临时头像副本前先核验复制事务方言兼容性，避免混合模式下泄漏孤儿 S3 对象。
  resolveTransactionDialect(copyRepos);

  // Copy the ZIP package and S3 avatar before opening the transaction. If the transaction fails,
  // temporary S3 TTLs remain and the shared S3 cleanup flow removes the orphan objects.
  // Legacy Mongo binary avatars are copied inside the transaction so aborts roll them back cleanly.
  const storageInfo = await copySkillPackage(sourceVersion.storageKey, {
    teamId,
    skillId: preassignedSkillId,
    packageObjectId: versionId
  });
  const preparedAvatar = await prepareS3AvatarCopy({
    teamId,
    imageUrl: skill.avatar
  });

  const memberWriteCheckMode = resolveMemberWriteCheckModeFromAuthType(authType);
  // 4. Transaction: create skill record → create version → write owner record → remove temporary TTLs
  // 写屏障仅包裹落库事务，不包住上方 S3 技能包与头像拷贝。
  const newSkillId = await withMemberResourceWriteBarrier({
    teamId,
    tmbId,
    fn: (barrier) =>
      runInTransaction(
        async (tx) => {
          await assertActiveMemberInTx({
            teamId,
            tmbId,
            tx,
            mode: memberWriteCheckMode
          });

          const avatar = await copyLegacyMongoAvatar({
            teamId,
            imageUrl: preparedAvatar,
            tx
          });

          // Create the new skill record
          const newId = await createSkill(
            {
              skillId: preassignedSkillId,
              parentId: skill.parentId ?? null,
              name: copyName,
              description: skill.description,
              category: validCategories,
              avatar,
              teamId,
              tmbId
            },
            tx
          );

          // Point the copied skill to the copied package version.
          await updateCurrentVersion({
            skillId: newId,
            currentVersionId: versionId,
            runtimeSkills,
            tx
          });

          // Create the initial v0 version record
          await injectRepo(AgentSkillsVersionRepoToken).create({
            data: {
              id: versionId,
              skillId: newId,
              tmbId,
              versionName: 'Copied from ' + skill.name,
              storageKey: storageInfo.key,
              runtimeSkills
            },
            tx
          });
          await removeSkillPackageTTL(storageInfo.key, tx);

          await resourcePermissionService.createResourcePermissions({
            resource: {
              _id: newId,
              type: skill.type,
              teamId,
              ...(skill.parentId ? { parentId: skill.parentId } : {})
            },
            tmbId,
            resourceType: PerResourceTypeEnum.agentSkill,
            tx
          });

          // Promote temporary avatar to permanent (remove TTL)
          await getS3AvatarSource().refreshAvatar(avatar, undefined, tx);
          await barrier.verifyValid();

          return newId;
        },
        {
          repos: copyRepos
        }
      )
  });

  updateParentFoldersUpdateTime({ parentId: skill.parentId ?? null });

  // 5. Audit log
  (async () => {
    addAuditLog({
      tmbId,
      teamId,
      event: AuditEventEnum.COPY_SKILL,
      resources: [
        buildSkillAuditResource({
          _id: skillId,
          name: skill.name,
          avatar: skill.avatar,
          type: skill.type
        }),
        buildSkillAuditResource({
          _id: newSkillId,
          name: copyName,
          avatar: skill.avatar,
          type: skill.type
        })
      ],
      params: { skillName: skill.name, skillType: getI18nSkillType(skill.type) }
    });
  })();

  return CopySkillResponseSchema.parse({ skillId: newSkillId });
}

export default NextAPI(handler);
