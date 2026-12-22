import { defineRepoToken } from '../../container';
import { MongoChatCheckpointRepository } from './mongo/repo';
import { OceanBaseChatCheckpointRepository } from './oceanbase/repo';
import type { ChatCheckpointRepository } from './repo.type';

/** ChatCheckpoint 仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎）。 */
export const ChatCheckpointRepoToken = defineRepoToken<ChatCheckpointRepository>(
  'ChatCheckpointRepository',
  {
    mongo: (runtime) => new MongoChatCheckpointRepository(runtime),
    oceanbase: (runtime) => new OceanBaseChatCheckpointRepository(runtime)
  }
);
