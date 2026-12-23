import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import type { AgentSkillDTO } from '@fastgpt/dal/db/repos/agentSkill/repo.type';
import { AgentSkillsVersionRepoToken } from '@fastgpt/dal/db/repos/agentSkillsVersion/repo';
import { ImageRepoToken } from '@fastgpt/dal/db/repos/image/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import type { Job } from '@fastgpt/dal/redis/bullmq';
import { batchRun } from '@fastgpt/global/common/system/utils';
import { isValidEntityId } from '@fastgpt/global/common/string/entityId';
import { AgentSkillTypeEnum } from '@fastgpt/global/core/ai/skill/constants';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import { removeImageByPath } from '../../../../common/file/image/controller';
import { getLogger, LogCategories } from '../../../../common/logger';
import { resolveTransactionDialect, runInTransaction } from '@fastgpt/dal/db/transaction';
import { getSkillPackagePrefix } from '../../../../common/s3/sources/skill';
import { scheduleS3Deletion } from '../../../../common/s3/utils';
import {
  CHAT_WHOLE_SOURCE_CLEANUP_TX_REPOS,
  deleteChatResourcesBySource
} from '../../../chat/delete';
import { deleteSkillEditSandboxes } from '../../sandbox/interface/resource/sourceCleanup';
import { addAgentSkillDeleteJob, type AgentSkillDeleteJobData } from './index';

const logger = getLogger(LogCategories.MODULE.AGENT_SKILLS.CREATION);

type DeleteTargetSkill = Pick<AgentSkillDTO, '_id' | 'type' | 'avatar'>;

const deleteSkillExternalData = async ({ skills }: { skills: DeleteTargetSkill[] }) => {
  const nonFolderSkillIds = skills
    .filter((skill) => skill.type !== AgentSkillTypeEnum.folder)
    .map((skill) => skill._id);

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
 * 按批软删除团队下全部 Skill，并在事务提交后按游标扫描删除根投递清理队列。
 * 事务提交后复用数据库 `markedDeletionRoots` 判断同团队父级，兼顾内存有界与跨批父子/孤儿/已软删根收敛。
 */
export const deleteTeamAllSkills = async (teamId: string): Promise<void> => {
  const skillRepo = injectRepo(AgentSkillRepoToken);
  const normalizedTeamId = String(teamId);

  await runInTransaction(
    async (tx) => {
      await skillRepo.markDeletedByTeam({
        teamId: normalizedTeamId,
        deleteTime: new Date(),
        tx
      });

      tx.afterCommit(async () => {
        for await (const skill of skillRepo.iterateDeletionRoots({ teamId: normalizedTeamId })) {
          try {
            await addAgentSkillDeleteJob({ teamId: normalizedTeamId, skillId: skill._id });
          } catch (error) {
            // 隔离单个删除根的投递失败，确保同轮其余删除根继续投递并在团队删停滞后重试失败项。
            logger.error('Failed to enqueue agent skill delete job for team deletion', {
              teamId: normalizedTeamId,
              skillId: skill._id,
              error
            });
          }
        }
      });
    },
    {
      repos: [AgentSkillRepoToken]
    }
  );
};

/**
 * 真正执行 Skill 删除清理。
 *
 * API 只负责把主记录标记为删除；这里再清理 S3、头像、沙箱、权限并硬删除主记录与版本记录。
 * 这样业务删除事务失败时不会提前删除外部资源，S3 失败时也可以由队列重试。
 */
export const agentSkillDeleteProcessor = async (
  job: Pick<Job<AgentSkillDeleteJobData>, 'data'>
): Promise<void> => {
  const { teamId, skillId } = job.data;
  const startTime = Date.now();

  logger.info('Agent skill delete started', { teamId, skillId });

  try {
    const skillRepo = injectRepo(AgentSkillRepoToken);
    // 后台清理仅消费 _id/type/avatar，隔离 name 等无关历史脏字段；
    // 显式传 maxDepth: null 以完整收敛存量超深树（仍保留按层批查与 visited 防环），避免误消费残缺子树或卡死重试；
    // 真实空结果才视为目标不存在并正常返回，读取/校验异常交回外层 catch 触发队列重试，避免误把损坏当完成。
    const skills = await skillRepo.findSubtree({
      teamId,
      skillId,
      fields: ['_id', 'type', 'avatar'],
      includeDeleted: true,
      maxDepth: null
    });

    if (skills.length === 0) {
      logger.warn('Agent skill not found for deletion', { teamId, skillId });
      return;
    }

    const skillIds = skills.map((skill) => skill._id);

    // 安全检查：后台任务只应该清理已经被 API 标记为 deleteTime 的记录。
    const markedForDeleteIds = await skillRepo.findDeletedIdsByIds({
      ids: skillIds,
      teamId
    });

    if (markedForDeleteIds.length !== skills.length) {
      logger.warn('Agent skill delete safety check mismatch', {
        teamId,
        skillId,
        markedCount: markedForDeleteIds.length,
        totalCount: skills.length,
        markedSkillIds: markedForDeleteIds,
        totalSkillIds: skillIds
      });
      throw new Error('Agent skill delete safety check mismatch');
    }

    // 与 removeImageByPath 的历史 Mongo 图片判定保持 1:1：仅文件名首段为 24-hex 实体 ID 时才访问 Mongo-only 的 ImageRepoToken。
    const hasLegacyMongoAvatar = skills.some((skill) => {
      if (!skill.avatar) return false;
      const segments = skill.avatar.split('/');
      const filename = segments[segments.length - 1];
      const imageId = filename?.split('.')[0];
      return Boolean(imageId && isValidEntityId(imageId));
    });
    const deleteRepos = [
      AgentSkillRepoToken,
      AgentSkillsVersionRepoToken,
      ResourcePermissionRepoToken,
      S3TtlRepoToken,
      ...(hasLegacyMongoAvatar ? [ImageRepoToken] : [])
    ] as const;
    const hasNonFolderSkill = skills.some((skill) => skill.type !== AgentSkillTypeEnum.folder);
    // 在销毁编辑沙箱与对话记录前先核验全部后续事务（非目录的聊天整源清理 + 最终硬删）的方言兼容性，避免混合模式下产生部分外围副作用。
    if (hasNonFolderSkill) {
      resolveTransactionDialect(CHAT_WHOLE_SOURCE_CLEANUP_TX_REPOS);
    }
    resolveTransactionDialect(deleteRepos);

    await deleteSkillExternalData({ skills });

    await runInTransaction(
      async (tx) => {
        // 头像删除（S3 写延迟 TTL / 历史 Mongo 图片删除）与 Skill 包前缀立即删除 Outbox 随最终硬删事务原子提交。
        const skillPackagePrefixes: string[] = [];
        for (const skill of skills) {
          await removeImageByPath(skill.avatar, tx);
          if (skill.type !== AgentSkillTypeEnum.folder) {
            skillPackagePrefixes.push(getSkillPackagePrefix({ teamId, skillId: skill._id }));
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
          resourceIds: skillIds,
          tx
        });

        await skillRepo.deleteByIds({
          ids: skillIds,
          teamId,
          tx
        });
      },
      {
        repos: deleteRepos
      }
    );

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
