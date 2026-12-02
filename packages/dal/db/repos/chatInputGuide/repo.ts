import { defineRepoToken } from '../../container';
import { MongoChatInputGuideRepository } from './mongo/repo';
import type { ChatInputGuideRepository } from './repo.type';

/** ChatInputGuide 仓储 DI Token（Phase 1A 仅提供 MongoDB 实现；未挂载伴生 Mongo 的纯 OceanBase 模式 fail-closed）。 */
export const ChatInputGuideRepoToken = defineRepoToken<ChatInputGuideRepository>(
  'ChatInputGuideRepository',
  {
    mongo: (runtime) => new MongoChatInputGuideRepository(runtime)
  }
);
