import type { Processor } from '@fastgpt/dal/redis/bullmq';
import { type TeamDeleteJobData } from './index';
import { imageService } from '../../../../common/file/image/service';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import {
  DatasetCollectionRepoToken,
  DatasetCollectionTrainingOrchestrationRepoToken
} from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { delUserAllSession } from '../../session';
import { injectRepo } from '@fastgpt/dal/db/container';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { GroupMemberRepoToken } from '@fastgpt/dal/db/repos/groupMember/repo';
import { McpKeyRepoToken } from '@fastgpt/dal/db/repos/mcpKey/repo';
import { MemberGroupRepoToken } from '@fastgpt/dal/db/repos/memberGroup/repo';
import { OpenApiRepoToken } from '@fastgpt/dal/db/repos/openApi/repo';
import { OrgRepoToken } from '@fastgpt/dal/db/repos/org/repo';
import { OrgMemberRepoToken } from '@fastgpt/dal/db/repos/orgMember/repo';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import { TeamAuditRepoToken } from '@fastgpt/dal/db/repos/teamAudit/repo';
import { TeamDiscountCouponRepoToken } from '@fastgpt/dal/db/repos/teamDiscountCoupon/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { TeamMemberLeaveTaskRepoToken } from '@fastgpt/dal/db/repos/teamMemberLeaveTask/repo';
import { UsageTaskRepoToken } from '@fastgpt/dal/db/repos/usageTask/repo';
import { TeamSubscriptionRepoToken } from '@fastgpt/dal/db/repos/teamSubscription/repo';
import { ChatFavouriteAppRepoToken } from '@fastgpt/dal/db/repos/chatFavouriteApp/repo';
import { ChatSettingRepoToken } from '@fastgpt/dal/db/repos/chatSetting/repo';
import { deleteTeamAllDatasets } from '../../../../core/dataset/delete/processor';
import { deleteTeamAllSkills } from '../../../../core/ai/skill/delete/processor';
import { onDelAllApp } from './utils';
import { deleteEvaluationsByTeamId } from '../../../../core/app/evaluation/delete';
import { getLogger, LogCategories } from '../../../../common/logger';
import { clearMemberModelsCache } from '../../../permission/model/cache';
import { withTeamLock } from '../../lock';
import { supportsTeamMemberLeaveTask } from '../leaveHandover/processor';

const logger = getLogger(LogCategories.MODULE.USER.TEAM);

export const teamDeleteProcessor: Processor<TeamDeleteJobData> = async (job) =>
  withTeamLock(job.data.teamId, async () => {
    const { teamId } = job.data;
    const startTime = Date.now();

    // App/Dataset/Skill 使用独立队列删除，这类残留在 team-delete 重试耗尽前不应升级为 ERR。
    class TeamResourcesStillDeletingError extends Error {
      constructor(
        readonly remainingApps: number,
        readonly remainingDatasets: number,
        readonly remainingSkills: number
      ) {
        super('Team resources are still being deleted');
      }
    }

    if (job.attemptsMade === 0) {
      logger.info('Team delete started', { teamId });
    }

    try {
      const teamRepo = injectRepo(TeamRepoToken);
      // 1. 检查团队是否存在（仅按主键存在性校验，避免无关脏字段阻断已发起的团队清理）
      const teamExists = await teamRepo.existsById({ id: teamId });
      if (!teamExists) {
        logger.warn('Team not found for deletion', { teamId });
        return;
      }

      // 2. 先删除知识库、应用和 Skill（它们内部有自己的队列）
      await deleteTeamAllDatasets(teamId);
      await onDelAllApp(teamId);
      await deleteTeamAllSkills(teamId);
      await deleteEvaluationsByTeamId(teamId);

      // 删除图片(旧的了)
      await imageService.deleteImagesByTeam({ teamId });

      // 3. 删除门户
      await injectRepo(ChatSettingRepoToken).deleteByTeam({ teamId: String(teamId) });
      await injectRepo(ChatFavouriteAppRepoToken).deleteByTeam({ teamId: String(teamId) });

      // 4. 删除独立资源
      // 删除 API key
      await injectRepo(OpenApiRepoToken).deleteByTeam({ teamId });
      // 分享链接直接绑定团队；不能只依赖 app delete 队列清理，避免队列延迟期间继续可访问。
      await injectRepo(OutLinkRepoToken).deleteByTeam({ teamId: String(teamId) });
      // 删除 MCP
      await injectRepo(McpKeyRepoToken).deleteByTeam({ teamId });
      // 审计日志
      await injectRepo(TeamAuditRepoToken).deleteByTeam({ teamId });

      // 5. 删除财务相关
      // 删除优惠券
      await injectRepo(TeamDiscountCouponRepoToken).deleteByTeam({ teamId: String(teamId) });

      // 删除使用记录（不删除，等待自动过期）
      // 充值记录不删除

      const [remainingApps, remainingDatasets, remainingSkills] = await Promise.all([
        injectRepo(AppRepoToken).count({ teamId: String(teamId) }),
        injectRepo(DatasetRepoToken).count({ teamId: String(teamId) }),
        injectRepo(AgentSkillRepoToken).countByTeam({ teamId: String(teamId) })
      ]);
      if (remainingApps > 0 || remainingDatasets > 0 || remainingSkills > 0) {
        // App/Dataset/Skill worker 必须先完成，否则删除团队后 finalizer 无法再按 teamId 观察残留。
        throw new TeamResourcesStillDeletingError(
          remainingApps,
          remainingDatasets,
          remainingSkills
        );
      }

      // 6. 删除团队信息
      // 删除权限
      await injectRepo(ResourcePermissionRepoToken).deleteByTeam({ teamId: String(teamId) });

      // 删除群组：仅按 _id 窄投影提取全部权威群组 ID，避免历史坏字段跳过群组导致成员关系残留
      const normalizedTeamId = String(teamId);
      const memberGroupRepo = injectRepo(MemberGroupRepoToken);
      const groupIds = await memberGroupRepo.listIdsByTeam({ teamId: normalizedTeamId });
      if (groupIds.length > 0) {
        await injectRepo(GroupMemberRepoToken).deleteByGroupIds({
          groupIds
        });
      }
      await memberGroupRepo.deleteByTeam({ teamId: normalizedTeamId });

      // 删除组织
      await injectRepo(OrgRepoToken).deleteByTeam({ teamId: normalizedTeamId });
      await injectRepo(OrgMemberRepoToken).deleteByTeam({ teamId: normalizedTeamId });

      // 清理团队模型权限缓存
      await clearMemberModelsCache({ teamId: normalizedTeamId });

      // 清理该团队残余的成员离职异步交接任务（OceanBase 过渡期按方言能力短路）
      if (supportsTeamMemberLeaveTask()) {
        await injectRepo(TeamMemberLeaveTaskRepoToken).deleteByTeam({ teamId: normalizedTeamId });
      }

      // 7. 删除成员 session 和成员信息
      const teamMemberRepo = injectRepo(TeamMemberRepoToken);
      const memberUserIds = await teamMemberRepo.listUserIdsByTeam({ teamId: normalizedTeamId });

      // 删除所有成员的 session
      await Promise.all(memberUserIds.map((memberUserId) => delUserAllSession(memberUserId)));

      await teamMemberRepo.deleteByTeam({ teamId: normalizedTeamId });

      // 8. 清理团队敏感信息
      await teamRepo.clearSensitiveFieldsById({ id: teamId });

      // 以最终删除事务的快照为截止点。之前登记的先结清，之后晚到的由 Worker 按团队是否仍存在隔离。
      const collectionOrchestration = injectRepo(
        DatasetCollectionTrainingOrchestrationRepoToken
      ).bounded;
      const baseFinalTxRepos = [
        UsageTaskRepoToken,
        TeamSubscriptionRepoToken,
        TeamRepoToken
      ] as const;
      const shouldCleanPauseState = collectionOrchestration !== undefined;
      const finalTxRepos = shouldCleanPauseState
        ? ([...baseFinalTxRepos, DatasetCollectionRepoToken] as const)
        : baseFinalTxRepos;
      await runInTransaction(
        async (tx) => {
          if (await injectRepo(UsageTaskRepoToken).hasPending(normalizedTeamId, tx)) {
            throw new TeamResourcesStillDeletingError(0, 0, 0);
          }
          await injectRepo(TeamSubscriptionRepoToken).deleteByTeam({
            teamId: normalizedTeamId,
            tx
          });
          if (shouldCleanPauseState && collectionOrchestration) {
            // OceanBase 团队暂停决定（含仅保留版本的已清除记录）按团队主键幂等清理并核对无残留；失败随最终事务回滚保留重试。
            await collectionOrchestration.deleteTrainingPauseByTeam({
              teamId: normalizedTeamId,
              tx
            });
            if (
              await collectionOrchestration.findTeamTrainingPauseState({
                teamId: normalizedTeamId,
                tx
              })
            ) {
              throw new Error(`Failed to clean dataset training pause state for team ${teamId}`);
            }
          }
          await teamRepo.deleteById({ id: teamId, tx });
        },
        {
          repos: finalTxRepos
        }
      );

      logger.info('Team delete completed', {
        teamId,
        durationMs: Date.now() - startTime
      });
    } catch (error) {
      const maxAttempts = job.opts.attempts ?? 1;
      const isFinalAttempt = job.attemptsMade + 1 >= maxAttempts;
      if (error instanceof TeamResourcesStillDeletingError) {
        if (isFinalAttempt) {
          logger.error('Team delete failed after retries', {
            teamId,
            attempts: maxAttempts,
            remainingApps: error.remainingApps,
            remainingDatasets: error.remainingDatasets,
            remainingSkills: error.remainingSkills
          });
        }
        throw error;
      }

      logger.error('Team delete failed', { teamId, error });
      throw error;
    }
  });
