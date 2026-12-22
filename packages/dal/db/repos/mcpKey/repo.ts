import { defineRepoToken } from '../../container';
import { MongoMcpKeyRepository } from './mongo/repo';
import { OceanBaseMcpKeyRepository } from './oceanbase/repo';
import type { McpKeyRepository } from './repo.type';

/** McpKey 仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎）。 */
export const McpKeyRepoToken = defineRepoToken<McpKeyRepository>('McpKeyRepository', {
  mongo: (runtime) => new MongoMcpKeyRepository(runtime),
  oceanbase: (runtime) => new OceanBaseMcpKeyRepository(runtime)
});
