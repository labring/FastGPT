import { defineRepoToken } from '../../container';
import { MongoSystemPluginToolRepository } from './mongo/repo';
import { OceanBaseSystemPluginToolRepository } from './oceanbase/repo';
import type { SystemPluginToolRepository } from './repo.type';

export const SystemPluginToolRepoToken = defineRepoToken<SystemPluginToolRepository>(
  'SystemPluginToolRepository',
  {
    mongo: (runtime) => new MongoSystemPluginToolRepository(runtime),
    oceanbase: (runtime) => new OceanBaseSystemPluginToolRepository(runtime)
  }
);
