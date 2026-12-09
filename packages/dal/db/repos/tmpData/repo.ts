import { defineRepoToken } from '../../container';
import { MongoTmpDataRepository } from './mongo/repo';
import type { TmpDataRepository } from './repo.type';

/**
 * TmpData 仓储 DI Token
 * （Phase 1A 仅提供 MongoDB 实现；未挂载伴生 Mongo 的纯 OceanBase 模式 fail-closed）。
 */
export const TmpDataRepoToken = defineRepoToken<TmpDataRepository>('TmpDataRepository', {
  mongo: (runtime) => new MongoTmpDataRepository(runtime)
});
