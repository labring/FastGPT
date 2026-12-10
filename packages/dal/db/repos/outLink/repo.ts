import { defineRepoToken } from '../../container';
import { MongoOutLinkRepository } from './mongo/repo';
import type { OutLinkRepository } from './repo.type';

/** 发布渠道（`outlinks`）领域仓储 Token（Phase 1A 仅提供 Mongo 实现，纯 OceanBase 模式下 fail-closed）。 */
export const OutLinkRepoToken = defineRepoToken<OutLinkRepository>('OutLinkRepository', {
  mongo: (runtime) => new MongoOutLinkRepository(runtime)
});
