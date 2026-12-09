import type { Processor } from '@fastgpt/dal/redis/bullmq';
import type { AgentSkillDeleteJobData } from './index';
import { batchRun } from '@fastgpt/global/common/system/utils';
import { AgentSkillTypeEnum } from '@fastgpt/global/core/ai/skill/constants';
import type { AgentSkillSchemaType } from '@fastgpt/global/core/ai/skill/type';
import { PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import { removeImageByPath } from '../../../../common/file/image/controller';
import { getLogger, LogCategories } from '../../../../common/logger';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillsVersionRepoToken } from '@fastgpt/dal/db/repos/agentSkillsVersion/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import {
  bridgeClientSessionToDbSession,
  mongoSessionRun
} from '../../../../common/mongo/sessionRun';
import { getSkillPackagePrefix } from '../../../../common/s3/sources/skill';
import { scheduleS3Deletion } from '../../../../common/s3/utils';
import { MongoAgentSkills } from '../model/schema';
import { findSkillAndAllChildren } from '../manage/folder';
import { deleteChatResourcesBySource } from '../../../chat/delete';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { deleteSkillEditSandboxes } from '../../sandbox/interface/resource/sourceCleanup';

const logger = getLogger(LogCategories.MODULE.AGENT_SKILLS.CREATION);

const deleteSkillExternalData = async ({ skills }: { skills: AgentSkillSchemaType[] }) => {
  const nonFolderSkillIds = skills
    .filter((skill) => skill.type !== AgentSkillTypeEnum.folder)
    .map((skill) => String(skill._id));

  if (nonFolderSkillIds.length > 0) {
    await deleteSkillEditSandboxes(nonFolderSkillIds);
    await batchRun({
      arr: nonFolderSkillIds,
      fn: async (skillId) => {
        await deleteChatResourcesBySource({
          sourceType: ChatSourceTypeEnum.skillEdit,
          sourceId: skillId
        });
      },
      batchSize: 3
    });
  }
};

/**
 * 真正执行 Skill 删除清理。
 *
 * API 只负责把 Mongo 主记录和版本记录标记为删除；这里再清理 S3、头像、沙箱、权限和硬删除
 * Mongo 记录。这样 Mongo 事务失败时不会提前删除外部资源，S3 失败时也可以由队列重试。
 */
export const agentSkillDeleteProcessor: Processor<AgentSkillDeleteJobData> = async (job) => {
  const { teamId, skillId } = job.data;
  const startTime = Date.now();

  logger.info('Agent skill delete started', { teamId, skillId });

  try {
    let skills: AgentSkillSchemaType[];
    try {
      skills = await findSkillAndAllChildren({
        teamId,
        skillId,
        includeDeleted: true
      });
    } catch (error) {
      logger.warn('Agent skill not found for deletion', { teamId, skillId, error });
      return;
    }

    if (skills.length === 0) {
      logger.warn('Agent skill not found for deletion', { teamId, skillId });
      return;
    }

    const skillIds = skills.map((skill) => String(skill._id));

    // 安全检查：后台任务只应该清理已经被 API 标记为 deleteTime 的记录。
    const markedForDelete = await MongoAgentSkills.find(
      {
        _id: { $in: skillIds },
        teamId,
        deleteTime: { $ne: null }
      },
      { _id: 1 }
    ).lean();

    if (markedForDelete.length !== skills.length) {
      logger.warn('Agent skill delete safety check mismatch', {
        teamId,
        skillId,
        markedCount: markedForDelete.length,
        totalCount: skills.length,
        markedSkillIds: markedForDelete.map((skill) => String(skill._id)),
        totalSkillIds: skillIds
      });
      throw new Error('Agent skill delete safety check mismatch');
    }

    await deleteSkillExternalData({ skills });

    await mongoSessionRun(async (session) => {
      const tx = bridgeClientSessionToDbSession(session, 'main');
      // 头像删除（S3 写延迟 TTL / 历史 Mongo 图片删除）与 Skill 包前缀立即删除 Outbox 随最终硬删事务原子提交。
      const skillPackagePrefixes: string[] = [];
      for (const skill of skills) {
        await removeImageByPath(skill.avatar, session);
        if (skill.type !== AgentSkillTypeEnum.folder) {
          skillPackagePrefixes.push(getSkillPackagePrefix({ teamId, skillId: String(skill._id) }));
        }
      }
      if (skillPackagePrefixes.length > 0) {
        await scheduleS3Deletion({
          bucketName: 'private',
          prefixes: skillPackagePrefixes,
          delayMs: 0,
          tx
        });
      }

      await injectRepo(AgentSkillsVersionRepoToken).deleteBySkillIds({
        skillIds,
        tx
      });

      await injectRepo(ResourcePermissionRepoToken).deleteByResources({
        teamId: String(teamId),
        resourceType: PerResourceTypeEnum.agentSkill,
        resourceIds: skillIds.map(String),
        tx
      });

      await MongoAgentSkills.deleteMany(
        {
          _id: { $in: skillIds },
          teamId
        },
        { session }
      );
    });

    logger.info('Agent skill delete completed', {
      teamId,
      skillId,
      totalSkills: skillIds.length,
      skillIds,
      durationMs: Date.now() - startTime
    });
  } catch (error) {
    logger.error('Agent skill delete failed', { teamId, skillId, error });
    throw error;
  }
};
