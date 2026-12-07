import { defineRepoToken } from '../../container';
import { MongoAgentSkillsVersionRepository } from './mongo/repo';
import type { AgentSkillsVersionRepository } from './repo.type';

/** AgentSkillsVersion 仓储 DI Token（Phase 1A 仅提供 MongoDB 实现；未挂载伴生 Mongo 的纯 OceanBase 模式 fail-closed）。 */
export const AgentSkillsVersionRepoToken = defineRepoToken<AgentSkillsVersionRepository>(
  'AgentSkillsVersionRepository',
  {
    mongo: (runtime) => new MongoAgentSkillsVersionRepository(runtime)
  }
);
