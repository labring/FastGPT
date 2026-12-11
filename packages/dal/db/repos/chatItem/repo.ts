import { defineRepoToken } from '../../container';
import { MongoChatItemRepository } from './mongo/repo';
import type { ChatItemRepository } from './repo.type';

/** ChatItem 仓储 DI Token（Phase 1A：MongoDB 实现，物理集合名保持 `chatitems`）。 */
export const ChatItemRepoToken = defineRepoToken<ChatItemRepository>('ChatItemRepository', {
  mongo: (runtime) => new MongoChatItemRepository(runtime)
});
