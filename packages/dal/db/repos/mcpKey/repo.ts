import { defineRepoToken } from '../../container';
import { MongoMcpKeyRepository } from './mongo/repo';
import type { McpKeyRepository } from './repo.type';

/** McpKey 仓储 DI Token（Phase 1A 仅提供 MongoDB 实现；未挂载伴生 Mongo 的纯 OceanBase 模式 fail-closed）。 */
export const McpKeyRepoToken = defineRepoToken<McpKeyRepository>('McpKeyRepository', {
  mongo: (runtime) => new MongoMcpKeyRepository(runtime)
});
