import { defineRepoToken } from '../../container';
import { MongoChatItemResponseRepository } from './mongo/repo';
import type { ChatItemResponseRepository } from './repo.type';

export const ChatItemResponseRepoToken = defineRepoToken<ChatItemResponseRepository>(
  'ChatItemResponseRepository',
  {
    mongo: (runtime) => new MongoChatItemResponseRepository(runtime)
  }
);
