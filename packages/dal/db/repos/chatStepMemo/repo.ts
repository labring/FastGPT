import { defineRepoToken } from '../../container';
import type { ChatStepMemoRepository } from './repo.type';
import { MongoChatStepMemoRepository } from './mongo/repo';

/** ChatStepMemo 仓储 DI Token（Phase 1A：MongoDB 实现，与 chats/chat_checkpoints 保持同事务方言一致）。 */
export const ChatStepMemoRepoToken = defineRepoToken<ChatStepMemoRepository>(
  'ChatStepMemoRepository',
  {
    mongo: (runtime) => new MongoChatStepMemoRepository(runtime)
  }
);
