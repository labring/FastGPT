import { defineRepoToken } from '../../container';
import { MongoOpenApiRepository } from './mongo/repo';
import type { OpenApiRepository } from './repo.type';

export const OpenApiRepoToken = defineRepoToken<OpenApiRepository>('OpenApiRepository', {
  mongo: (runtime) => new MongoOpenApiRepository(runtime)
});
