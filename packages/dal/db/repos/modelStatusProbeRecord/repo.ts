import { defineRepoToken } from '../../container';
import type { ModelStatusProbeRecordRepository } from './repo.type';
import { MongoModelStatusProbeRecordRepository } from './mongo/repo';

/** ModelStatusProbeRecord 仓储 DI Token（Phase 1A 仅提供 MongoDB 实现；未挂载伴生 Mongo 的纯 OceanBase 模式 fail-closed）。 */
export const ModelStatusProbeRecordRepoToken = defineRepoToken<ModelStatusProbeRecordRepository>(
  'ModelStatusProbeRecordRepository',
  {
    mongo: (runtime) => new MongoModelStatusProbeRecordRepository(runtime)
  }
);
