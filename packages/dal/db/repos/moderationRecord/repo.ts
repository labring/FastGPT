import { defineRepoToken } from '../../container';
import type { ModerationRecordRepository } from './repo.type';
import { MongoModerationRecordRepository } from './mongo/repo';
import { OceanBaseModerationRecordRepository } from './oceanbase/repo';

/** ModerationRecord 仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎策略）。 */
export const ModerationRecordRepoToken = defineRepoToken<ModerationRecordRepository>(
  'ModerationRecordRepository',
  {
    mongo: (runtime) => new MongoModerationRecordRepository(runtime),
    oceanbase: (runtime) => new OceanBaseModerationRecordRepository(runtime)
  }
);
