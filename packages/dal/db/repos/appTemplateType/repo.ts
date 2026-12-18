import { defineRepoToken } from '../../container';
import type { AppTemplateTypeRepository } from './repo.type';
import { MongoAppTemplateTypeRepository } from './mongo/repo';
import { OceanBaseAppTemplateTypeRepository } from './oceanbase/repo';

export const AppTemplateTypeRepoToken = defineRepoToken<AppTemplateTypeRepository>(
  'AppTemplateTypeRepository',
  {
    mongo: (runtime) => new MongoAppTemplateTypeRepository(runtime),
    oceanbase: (runtime) => new OceanBaseAppTemplateTypeRepository(runtime)
  }
);
