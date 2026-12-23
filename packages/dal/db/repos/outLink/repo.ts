import { defineRepoToken } from '../../container';
import { MongoOutLinkRepository } from './mongo/repo';
import { OceanBaseOutLinkRepository } from './oceanbase/repo';
import type { OutLinkRepository } from './repo.type';

/** 发布渠道（`outlinks`）领域仓储 Token（支持 MongoDB 与 OceanBase 双引擎策略切换）。 */
export const OutLinkRepoToken = defineRepoToken<OutLinkRepository>('OutLinkRepository', {
  mongo: (runtime) => new MongoOutLinkRepository(runtime),
  oceanbase: (runtime) => new OceanBaseOutLinkRepository(runtime)
});
