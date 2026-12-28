import type { Readable } from 'node:stream';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import { AgentSkillsVersionRepoToken } from '@fastgpt/dal/db/repos/agentSkillsVersion/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { AgentSkillSourceEnum, AgentSkillTypeEnum } from '@fastgpt/global/core/ai/skill/constants';
import type {
  RuntimeSkillMetadataType,
  SkillPackageType
} from '@fastgpt/global/core/ai/skill/type';
import { PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { checkCreateResourceParent } from '../../../../common/parentFolder/depth';
import { getS3AvatarSource } from '../../../../common/s3/sources/avatar';
import { resourcePermissionService } from '../../../../support/permission/resourcePermissionService';
import {
  assertActiveMemberInTx,
  withMemberResourceWriteBarrier,
  type MemberWriteBarrierCheckMode
} from '../../../../support/user/memberWriteBarrier';
import { removeSkillPackageTTL, uploadSkillPackageStream } from '../package/storage';
import { updateCurrentVersion } from './update';

type ImportSkillParams = {
  skill: SkillPackageType['skill'];
  teamId: string;
  tmbId: string;
  packageStream: Readable;
  contentLength?: number;
  parentId?: string | null;
  memberWriteCheckMode?: MemberWriteBarrierCheckMode;
};

/**
 * 校验父级文件夹链后，将上传的不透明 `.zip` 包流直接存入 S3 并导入为 Skill 初始版本。
 *
 * 导入阶段不拆包或校验 ZIP 内部结构（在后续沙盒加载解压时校验），
 * 仅在流式上传 S3（写入临时 TTL）后进入成员写屏障并开启事务创建权限、绑定版本并移除 TTL；
 * 事务或上传失败时未入库对象保留 TTL，由 S3 清理任务自动回收。
 */
export async function importSkill({
  skill,
  teamId,
  tmbId,
  packageStream,
  contentLength,
  parentId,
  memberWriteCheckMode = 'active'
}: ImportSkillParams): Promise<string> {
  const skillRepo = injectRepo(AgentSkillRepoToken);

  await checkCreateResourceParent({
    parentId,
    findResource: (id) =>
      skillRepo.findTreeLinkById({
        id,
        teamId,
        includeDeleted: true
      }),
    isFolder: false,
    isFolderType: (type) => type === AgentSkillTypeEnum.folder
  });

  const runtimeSkills: RuntimeSkillMetadataType[] = [];

  // 预先生成实体 ID 供 S3 对象 key 使用；写入操作放入事务回调内执行，确保事务重试安全。
  const newSkillId = createEntityId();
  const versionId = createEntityId();

  const storageInfo = await uploadSkillPackageStream({
    teamId,
    skillId: newSkillId,
    packageObjectId: versionId,
    packageStream,
    contentLength,
    extension: 'zip'
  });

  // 写屏障仅包裹落库事务，不包住上方慢速 ZIP 流式上传，避免长占位拖慢成员离职排空。
  return withMemberResourceWriteBarrier({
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

          const now = new Date();
          await skillRepo.create({
            data: {
              id: newSkillId,
              parentId: parentId || null,
              type: AgentSkillTypeEnum.skill,
              source: AgentSkillSourceEnum.personal,
              name: skill.name,
              description: skill.description,
              category: skill.category,
              ...(skill.avatar !== undefined ? { avatar: skill.avatar } : {}),
              teamId,
              tmbId,
              createTime: now,
              updateTime: now
            },
            tx
          });

          await resourcePermissionService.createResourcePermissions({
            resource: {
              _id: newSkillId,
              type: AgentSkillTypeEnum.skill,
              teamId,
              ...(parentId ? { parentId } : {})
            },
            tmbId,
            resourceType: PerResourceTypeEnum.agentSkill,
            tx
          });

          await updateCurrentVersion({
            skillId: newSkillId,
            currentVersionId: versionId,
            runtimeSkills,
            tx
          });

          await injectRepo(AgentSkillsVersionRepoToken).create({
            data: {
              id: versionId,
              skillId: newSkillId,
              tmbId,
              versionName: 'Initial import',
              storageKey: storageInfo.key,
              runtimeSkills
            },
            tx
          });
          await removeSkillPackageTTL(storageInfo.key, tx);
          await getS3AvatarSource().refreshAvatar(skill.avatar, undefined, tx);
          await barrier.verifyValid();

          return newSkillId;
        },
        {
          repos: [
            TeamMemberRepoToken,
            AgentSkillRepoToken,
            AgentSkillsVersionRepoToken,
            ResourcePermissionRepoToken,
            S3TtlRepoToken
          ]
        }
      )
  });
}
