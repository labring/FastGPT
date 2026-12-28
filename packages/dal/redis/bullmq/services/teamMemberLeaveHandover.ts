import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { bullMQ, type BullMQBinding } from '../binding';
import { addOrRequeueFailedJob } from '../job-recovery';
import { QueueNames } from '../names';
import { defaultJobOptions, defaultWorkerOptions } from '../options';
import type { Processor, Queue, Worker } from '../types';

export type TeamMemberLeaveHandoverJobData = {
  taskId: string;
  teamId: string;
};

const teamMemberLeaveHandoverQueueOptions = {
  defaultJobOptions
};

/** 成员离职异步交接队列的业务合同与生命周期入口。 */
export class TeamMemberLeaveHandoverMQService {
  constructor(private readonly binding: BullMQBinding = bullMQ) {}

  /** 获取成员离职异步交接队列（由 binding 按名称懒加载并复用）。 */
  getQueue(): Queue<TeamMemberLeaveHandoverJobData> {
    return this.binding.getQueue<TeamMemberLeaveHandoverJobData>(
      QueueNames.teamMemberLeaveHandover,
      teamMemberLeaveHandoverQueueOptions
    );
  }

  /** 使用统一重试与失败保留策略创建成员离职异步交接 Worker。 */
  getWorker(
    processor: Processor<TeamMemberLeaveHandoverJobData>
  ): Worker<TeamMemberLeaveHandoverJobData> {
    return this.binding.getWorker<TeamMemberLeaveHandoverJobData>(
      QueueNames.teamMemberLeaveHandover,
      processor,
      {
        concurrency: 2,
        ...defaultWorkerOptions
      }
    );
  }

  /** 以任务主键 `taskId` 作为稳定 `jobId` 投递幂等任务，并复用失败重排守卫。 */
  addJob(data: TeamMemberLeaveHandoverJobData) {
    const taskId = normalizeEntityId(String(data.taskId));
    const teamId = normalizeEntityId(String(data.teamId));
    return addOrRequeueFailedJob({
      queue: this.getQueue(),
      name: 'team_member_leave_handover',
      data: { taskId, teamId },
      opts: {
        jobId: taskId
      }
    });
  }
}

export const teamMemberLeaveHandoverMQService = new TeamMemberLeaveHandoverMQService();
