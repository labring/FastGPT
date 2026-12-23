import { defineRepoToken } from '../../container';
import { MongoChatSettingRepository } from './mongo/repo';
import { OceanBaseChatSettingRepository } from './oceanbase/repo';
import type { ChatSettingRepository } from './repo.type';

/** ChatSetting 仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎）。 */
export const ChatSettingRepoToken = defineRepoToken<ChatSettingRepository>(
  'ChatSettingRepository',
  {
    mongo: (runtime) => new MongoChatSettingRepository(runtime),
    oceanbase: (runtime) => new OceanBaseChatSettingRepository(runtime)
  }
);
