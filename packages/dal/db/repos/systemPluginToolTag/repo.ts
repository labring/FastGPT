import { defineRepoToken } from '../../container';
import { MongoSystemPluginToolTagRepository } from './mongo/repo';
import { OceanBaseSystemPluginToolTagRepository } from './oceanbase/repo';
import type { SystemPluginToolTagRepository } from './repo.type';

export const SystemPluginToolTagRepoToken = defineRepoToken<SystemPluginToolTagRepository>(
  'SystemPluginToolTagRepository',
  {
    mongo: (runtime) => new MongoSystemPluginToolTagRepository(runtime),
    oceanbase: (runtime) => new OceanBaseSystemPluginToolTagRepository(runtime)
  }
);
