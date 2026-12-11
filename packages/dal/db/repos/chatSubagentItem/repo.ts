import { defineRepoToken } from '../../container';
import type { ChatSubagentItemRepository } from './repo.type';
import { MongoChatSubagentItemRepository } from './mongo/repo';

/** ChatSubagentItem 仓储 DI Token（Phase 1A：MongoDB 实现，与未迁出的 chats/chatitems 保持同事务方言一致）。 */
export const ChatSubagentItemRepoToken = defineRepoToken<ChatSubagentItemRepository>(
  'ChatSubagentItemRepository',
  {
    mongo: (runtime) => new MongoChatSubagentItemRepository(runtime)
  }
);
