import { defineRepoToken } from '../../container';
import type { ChatStepMemoRepository } from './repo.type';
import { MongoChatStepMemoRepository } from './mongo/repo';

/** ChatStepMemo 仓储 DI Token（普通 PR 仅接入 MongoDB，OceanBase 适配按过渡期规范另开独立 PR）。 */
export const ChatStepMemoRepoToken = defineRepoToken<ChatStepMemoRepository>(
  'ChatStepMemoRepository',
  {
    mongo: (runtime) => new MongoChatStepMemoRepository(runtime)
  }
);
