import { defineRepoToken } from '../../container';
import { MongoTmpDataRepository } from './mongo/repo';
import { OceanBaseTmpDataRepository } from './oceanbase/repo';
import type { TmpDataRepository } from './repo.type';

/**
 * TmpData 仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎运行）。
 */
export const TmpDataRepoToken = defineRepoToken<TmpDataRepository>('TmpDataRepository', {
  mongo: (runtime) => new MongoTmpDataRepository(runtime),
  oceanbase: (runtime) => new OceanBaseTmpDataRepository(runtime)
});
