import { defineRepoToken } from '../../container';
import { MongoChatRepository } from './mongo/repo';
import type { ChatRepository } from './repo.type';

/** Chat 仓储 DI Token（Phase 1A：MongoDB 实现，物理集合名保持 `chats`）。 */
export const ChatRepoToken = defineRepoToken<ChatRepository>('ChatRepository', {
  mongo: (runtime) => new MongoChatRepository(runtime)
});
