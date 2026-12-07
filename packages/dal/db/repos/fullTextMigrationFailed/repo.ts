import { defineRepoToken } from '../../container';
import type { FullTextMigrationFailedRepository } from './repo.type';
import { MongoFullTextMigrationFailedRepository } from './mongo/repo';

/** FullTextMigrationFailed 仓储 DI Token（Phase 1A 仅提供 MongoDB 实现；未挂载伴生 Mongo 的纯 OceanBase 模式 fail-closed）。 */
export const FullTextMigrationFailedRepoToken = defineRepoToken<FullTextMigrationFailedRepository>(
  'FullTextMigrationFailedRepository',
  {
    mongo: (runtime) => new MongoFullTextMigrationFailedRepository(runtime)
  }
);
