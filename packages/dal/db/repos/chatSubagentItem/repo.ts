import { defineRepoToken } from '../../container';
import { MongoChatSubagentItemRepository } from './mongo/repo';
import { OceanBaseChatSubagentItemRepository } from './oceanbase/repo';
import type { ChatSubagentItemRepository } from './repo.type';

/** ChatSubagentItem 仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎）。 */
export const ChatSubagentItemRepoToken = defineRepoToken<ChatSubagentItemRepository>(
  'ChatSubagentItemRepository',
  {
    mongo: (runtime) => new MongoChatSubagentItemRepository(runtime),
    oceanbase: (runtime) => new OceanBaseChatSubagentItemRepository(runtime)
  }
);
