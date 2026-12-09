import { defineRepoToken } from '../../container';
import type { FullTextMigrationLogRepository } from './repo.type';
import { MongoFullTextMigrationLogRepository } from './mongo/repo';

/** FullTextMigrationLog 仓储 DI Token（Phase 1A 仅提供 MongoDB 实现；未挂载伴生 Mongo 的纯 OceanBase 模式 fail-closed）。 */
export const FullTextMigrationLogRepoToken = defineRepoToken<FullTextMigrationLogRepository>(
  'FullTextMigrationLogRepository',
  {
    mongo: (runtime) => new MongoFullTextMigrationLogRepository(runtime)
  }
);
