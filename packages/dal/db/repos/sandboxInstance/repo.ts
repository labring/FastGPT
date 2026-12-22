import { defineRepoToken } from '../../container';
import { MongoSandboxInstanceRepository } from './mongo/repo';
import { OceanBaseSandboxInstanceRepository } from './oceanbase/repo';
import type { SandboxInstanceRepository } from './repo.type';

/** SandboxInstance 仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎）。 */
export const SandboxInstanceRepoToken = defineRepoToken<SandboxInstanceRepository>(
  'SandboxInstanceRepository',
  {
    mongo: (runtime) => new MongoSandboxInstanceRepository(runtime),
    oceanbase: (runtime) => new OceanBaseSandboxInstanceRepository(runtime)
  }
);
