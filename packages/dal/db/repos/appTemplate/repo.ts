import { defineRepoToken } from '../../container';
import type { AppTemplateRepository } from './repo.type';
import { MongoAppTemplateRepository } from './mongo/repo';

export const AppTemplateRepoToken = defineRepoToken<AppTemplateRepository>(
  'AppTemplateRepository',
  {
    mongo: (runtime) => new MongoAppTemplateRepository(runtime)
  }
);
