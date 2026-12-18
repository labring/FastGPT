import { defineRepoToken } from '../../container';
import type { AppTemplateRepository } from './repo.type';
import { MongoAppTemplateRepository } from './mongo/repo';
import { OceanBaseAppTemplateRepository } from './oceanbase/repo';

export const AppTemplateRepoToken = defineRepoToken<AppTemplateRepository>(
  'AppTemplateRepository',
  {
    mongo: (runtime) => new MongoAppTemplateRepository(runtime),
    oceanbase: (runtime) => new OceanBaseAppTemplateRepository(runtime)
  }
);
