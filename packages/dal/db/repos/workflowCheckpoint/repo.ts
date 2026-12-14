import { defineRepoToken } from '../../container';
import type { WorkflowCheckpointRepository } from './repo.type';
import { MongoWorkflowCheckpointRepository } from './mongo/repo';

/** WorkflowCheckpoint 仓储 DI Token（Phase 1A：MongoDB 实现，与未迁出的 chats/chatitems 保持同事务方言一致）。 */
export const WorkflowCheckpointRepoToken = defineRepoToken<WorkflowCheckpointRepository>(
  'WorkflowCheckpointRepository',
  {
    mongo: (runtime) => new MongoWorkflowCheckpointRepository(runtime)
  }
);
