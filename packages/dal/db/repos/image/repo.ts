import { defineRepoToken } from '../../container';
import type { ImageRepository } from './repo.type';
import { MongoImageRepository } from './mongo/repo';

/** Image 仓储 DI Token（Phase 1A 仅提供 MongoDB 实现；未挂载伴生 Mongo 的纯 OceanBase 模式 fail-closed）。 */
export const ImageRepoToken = defineRepoToken<ImageRepository>('ImageRepository', {
  mongo: (runtime) => new MongoImageRepository(runtime)
});
