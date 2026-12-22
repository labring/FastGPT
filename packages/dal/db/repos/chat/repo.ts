import { defineRepoToken } from '../../container';
import { MongoChatRepository } from './mongo/repo';
import { OceanBaseChatRepository } from './oceanbase/repo';
import type { ChatRepository } from './repo.type';

/** Chat 仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎）。 */
export const ChatRepoToken = defineRepoToken<ChatRepository>('ChatRepository', {
  mongo: (runtime) => new MongoChatRepository(runtime),
  oceanbase: (runtime) => new OceanBaseChatRepository(runtime)
});
