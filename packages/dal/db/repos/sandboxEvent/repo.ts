import { defineRepoToken } from '../../container';
import { MongoSandboxEventRepository } from './mongo/repo';
import type { SandboxEventRepository } from './repo.type';

/** SandboxEvent 仓储 DI Token（Phase 1A 仅提供 MongoDB 实现，路由至 `log` 数据源；纯 OceanBase 无伴生 Mongo 模式 fail-closed）。 */
export const SandboxEventRepoToken = defineRepoToken<SandboxEventRepository>(
  'SandboxEventRepository',
  {
    mongo: (runtime) => new MongoSandboxEventRepository(runtime)
  }
);
