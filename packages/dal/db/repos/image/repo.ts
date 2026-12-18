import { defineRepoToken } from '../../container';
import type { ImageRepository } from './repo.type';
import { MongoImageRepository } from './mongo/repo';
import { OceanBaseImageRepository } from './oceanbase/repo';

/** Image 仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎运行）。 */
export const ImageRepoToken = defineRepoToken<ImageRepository>('ImageRepository', {
  mongo: (runtime) => new MongoImageRepository(runtime),
  oceanbase: (runtime) => new OceanBaseImageRepository(runtime)
});
