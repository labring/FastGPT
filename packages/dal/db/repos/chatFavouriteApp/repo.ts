import { defineRepoToken } from '../../container';
import { MongoChatFavouriteAppRepository } from './mongo/repo';
import { OceanBaseChatFavouriteAppRepository } from './oceanbase/repo';
import type { ChatFavouriteAppRepository } from './repo.type';

/** ChatFavouriteApp 仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎）。 */
export const ChatFavouriteAppRepoToken = defineRepoToken<ChatFavouriteAppRepository>(
  'ChatFavouriteAppRepository',
  {
    mongo: (runtime) => new MongoChatFavouriteAppRepository(runtime),
    oceanbase: (runtime) => new OceanBaseChatFavouriteAppRepository(runtime)
  }
);
