import { defineRepoToken } from '../../container';
import { MongoChatItemRepository } from './mongo/repo';
import { OceanBaseChatItemRepository } from './oceanbase/repo';
import type { ChatItemRepository } from './repo.type';

/** ChatItem 仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎）。 */
export const ChatItemRepoToken = defineRepoToken<ChatItemRepository>('ChatItemRepository', {
  mongo: (runtime) => new MongoChatItemRepository(runtime),
  oceanbase: (runtime) => new OceanBaseChatItemRepository(runtime)
});
