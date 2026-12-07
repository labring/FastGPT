import { defineRepoToken } from '../../container';
import { MongoChatSettingRepository } from './mongo/repo';
import type { ChatSettingRepository } from './repo.type';

export const ChatSettingRepoToken = defineRepoToken<ChatSettingRepository>(
  'ChatSettingRepository',
  {
    mongo: (runtime) => new MongoChatSettingRepository(runtime)
  }
);
