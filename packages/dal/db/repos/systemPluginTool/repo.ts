import { defineRepoToken } from '../../container';
import { MongoSystemPluginToolRepository } from './mongo/repo';
import type { SystemPluginToolRepository } from './repo.type';

export const SystemPluginToolRepoToken = defineRepoToken<SystemPluginToolRepository>(
  'SystemPluginToolRepository',
  {
    mongo: (runtime) => new MongoSystemPluginToolRepository(runtime)
  }
);
