import { defineRepoToken } from '../../container';
import type { TTSBufferRepository } from './repo.type';
import { MongoTTSBufferRepository } from './mongo/repo';

/** TTSBuffer 仓储 DI Token（Phase 1A 仅提供 MongoDB 实现；未挂载伴生 Mongo 的纯 OceanBase 模式 fail-closed）。 */
export const TTSBufferRepoToken = defineRepoToken<TTSBufferRepository>('TTSBufferRepository', {
  mongo: (runtime) => new MongoTTSBufferRepository(runtime)
});
