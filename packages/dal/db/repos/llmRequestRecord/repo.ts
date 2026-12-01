import { defineRepoToken } from '../../container';
import type { LLMRequestRecordRepository } from './repo.type';
import { MongoLLMRequestRecordRepository } from './mongo/repo';

/** LLMRequestRecord 仓储 DI Token（Phase 1A 仅提供 MongoDB 实现；未挂载伴生 Mongo 的纯 OceanBase 模式 fail-closed）。 */
export const LLMRequestRecordRepoToken = defineRepoToken<LLMRequestRecordRepository>(
  'LLMRequestRecordRepository',
  {
    mongo: (runtime) => new MongoLLMRequestRecordRepository(runtime)
  }
);
