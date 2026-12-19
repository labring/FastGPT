import { defineRepoToken } from '../../container';
import { MongoChatItemResponseRepository } from './mongo/repo';
import { OceanBaseChatItemResponseRepository } from './oceanbase/repo';
import type { ChatItemResponseRepository } from './repo.type';

/** ChatItemResponse 仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎）。 */
export const ChatItemResponseRepoToken = defineRepoToken<ChatItemResponseRepository>(
  'ChatItemResponseRepository',
  {
    mongo: (runtime) => new MongoChatItemResponseRepository(runtime),
    oceanbase: (runtime) => new OceanBaseChatItemResponseRepository(runtime)
  }
);
