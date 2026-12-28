import { injectRepo } from '@fastgpt/dal/db/container';
import { TeamMemberLeaveTaskRepoToken } from '@fastgpt/dal/db/repos/teamMemberLeaveTask/repo';
import {
  teamMemberLeaveHandoverMQService,
  type TeamMemberLeaveHandoverJobData
} from '@fastgpt/dal/redis/bullmq/services/teamMemberLeaveHandover';
import { recoverJobs } from '../../../../common/system/mqRecovery';
import {
  LEAVE_HANDOVER_RECOVERY_MIN_AGE_MS,
  supportsTeamMemberLeaveTask,
  teamMemberLeaveHandoverProcessor
} from './processor';

/**
 * 初始化成员离职异步交接 BullMQ Worker：
 * OceanBase 过渡期（方言不支持 `team_member_leave_tasks`）不注册 Worker，避免跨方言共享 Redis 前缀时误消费 Mongo 任务。
 */
export const initTeamMemberLeaveHandoverWorker = () => {
  if (!supportsTeamMemberLeaveTask()) return undefined;
  return teamMemberLeaveHandoverMQService.getWorker(teamMemberLeaveHandoverProcessor);
};

/** 投递幂等的成员离职异步交接任务（以 `taskId` 为稳定 `jobId` 去重并重排失败任务）。 */
export const addTeamMemberLeaveHandoverJob = (data: TeamMemberLeaveHandoverJobData) =>
  teamMemberLeaveHandoverMQService.addJob(data);

/** 定时扫描创建超过 1 分钟且仍未完结的离职交接临时任务并补投到 BullMQ。 */
export const recoverTeamMemberLeaveHandoverJobs = async (assertValid: () => void) => {
  if (!supportsTeamMemberLeaveTask()) return;
  const taskRepo = injectRepo(TeamMemberLeaveTaskRepoToken);
  const serverNow = await taskRepo.getServerTime();
  const beforeCreateTime = new Date(serverNow.getTime() - LEAVE_HANDOVER_RECOVERY_MIN_AGE_MS);
  await recoverJobs({
    rows: taskRepo.iteratePendingTasks({ beforeCreateTime }),
    assertValid,
    enqueue: (task) =>
      addTeamMemberLeaveHandoverJob({
        taskId: task._id,
        teamId: task.teamId
      })
  });
};
