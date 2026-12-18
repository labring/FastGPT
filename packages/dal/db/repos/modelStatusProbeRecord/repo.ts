import { defineRepoToken } from '../../container';
import { MongoModelStatusProbeRecordRepository } from './mongo/repo';
import { OceanBaseModelStatusProbeRecordRepository } from './oceanbase/repo';
import type { ModelStatusProbeRecordRepository } from './repo.type';

/** ModelStatusProbeRecord 仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎）。 */
export const ModelStatusProbeRecordRepoToken = defineRepoToken<ModelStatusProbeRecordRepository>(
  'ModelStatusProbeRecordRepository',
  {
    mongo: (runtime) => new MongoModelStatusProbeRecordRepository(runtime),
    oceanbase: (runtime) => new OceanBaseModelStatusProbeRecordRepository(runtime)
  }
);
