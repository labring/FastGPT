import { defineRepoToken } from '../../container';
import type { AppTemplateTypeRepository } from './repo.type';
import { MongoAppTemplateTypeRepository } from './mongo/repo';

export const AppTemplateTypeRepoToken = defineRepoToken<AppTemplateTypeRepository>(
  'AppTemplateTypeRepository',
  {
    mongo: (runtime) => new MongoAppTemplateTypeRepository(runtime)
  }
);
