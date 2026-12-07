import { defineRepoToken } from '../../container';
import { MongoChatFavouriteAppRepository } from './mongo/repo';
import type { ChatFavouriteAppRepository } from './repo.type';

export const ChatFavouriteAppRepoToken = defineRepoToken<ChatFavouriteAppRepository>(
  'ChatFavouriteAppRepository',
  {
    mongo: (runtime) => new MongoChatFavouriteAppRepository(runtime)
  }
);
