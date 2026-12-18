import { defineRepoToken } from '../../container';
import type { TTSBufferRepository } from './repo.type';
import { MongoTTSBufferRepository } from './mongo/repo';
import { OceanBaseTTSBufferRepository } from './oceanbase/repo';

/** TTSBuffer 仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎运行）。 */
export const TTSBufferRepoToken = defineRepoToken<TTSBufferRepository>('TTSBufferRepository', {
  mongo: (runtime) => new MongoTTSBufferRepository(runtime),
  oceanbase: (runtime) => new OceanBaseTTSBufferRepository(runtime)
});
