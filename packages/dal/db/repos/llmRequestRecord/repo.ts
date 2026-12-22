import { defineRepoToken } from '../../container';
import { MongoLLMRequestRecordRepository } from './mongo/repo';
import { OceanBaseLLMRequestRecordRepository } from './oceanbase/repo';
import type { LLMRequestRecordRepository } from './repo.type';

/** LLMRequestRecord 仓储 DI Token（支持 MongoDB / OceanBase 双引擎路由至 `log` 数据源）。 */
export const LLMRequestRecordRepoToken = defineRepoToken<LLMRequestRecordRepository>(
  'LLMRequestRecordRepository',
  {
    mongo: (runtime) => new MongoLLMRequestRecordRepository(runtime),
    oceanbase: (runtime) => new OceanBaseLLMRequestRecordRepository(runtime)
  }
);
