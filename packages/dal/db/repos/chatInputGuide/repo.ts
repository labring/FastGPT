import { defineRepoToken } from '../../container';
import { MongoChatInputGuideRepository } from './mongo/repo';
import { OceanBaseChatInputGuideRepository } from './oceanbase/repo';
import type { ChatInputGuideRepository } from './repo.type';

/** ChatInputGuide 仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎策略切换）。 */
export const ChatInputGuideRepoToken = defineRepoToken<ChatInputGuideRepository>(
  'ChatInputGuideRepository',
  {
    mongo: (runtime) => new MongoChatInputGuideRepository(runtime),
    oceanbase: (runtime) => new OceanBaseChatInputGuideRepository(runtime)
  }
);
