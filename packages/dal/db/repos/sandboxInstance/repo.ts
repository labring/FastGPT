import { defineRepoToken } from '../../container';
import { MongoSandboxInstanceRepository } from './mongo/repo';
import type { SandboxInstanceRepository } from './repo.type';

export const SandboxInstanceRepoToken = defineRepoToken<SandboxInstanceRepository>(
  'SandboxInstanceRepository',
  {
    mongo: (runtime) => new MongoSandboxInstanceRepository(runtime)
  }
);
