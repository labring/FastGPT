import { defineRepoToken } from '../../container';
import type { ChatCheckpointRepository } from './repo.type';
import { MongoChatCheckpointRepository } from './mongo/repo';

/** ChatCheckpoint 仓储 DI Token（Phase 1A：MongoDB 实现，与未迁出的 chats/chatitems 保持同事务方言一致）。 */
export const ChatCheckpointRepoToken = defineRepoToken<ChatCheckpointRepository>(
  'ChatCheckpointRepository',
  {
    mongo: (runtime) => new MongoChatCheckpointRepository(runtime)
  }
);
