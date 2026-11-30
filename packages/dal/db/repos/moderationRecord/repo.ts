import { defineRepoToken } from '../../container';
import type { ModerationRecordRepository } from './repo.type';
import { MongoModerationRecordRepository } from './mongo/repo';

/** ModerationRecord 仓储 DI Token（Phase 1A 仅提供 MongoDB 实现；未挂载伴生 Mongo 的纯 OceanBase 模式 fail-closed）。 */
export const ModerationRecordRepoToken = defineRepoToken<ModerationRecordRepository>(
  'ModerationRecordRepository',
  {
    mongo: (runtime) => new MongoModerationRecordRepository(runtime)
  }
);
