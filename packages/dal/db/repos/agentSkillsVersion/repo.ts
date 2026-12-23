import { defineRepoToken } from '../../container';
import { MongoAgentSkillsVersionRepository } from './mongo/repo';
import { OceanBaseAgentSkillsVersionRepository } from './oceanbase/repo';
import type { AgentSkillsVersionRepository } from './repo.type';

/** AgentSkillsVersion 仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎）。 */
export const AgentSkillsVersionRepoToken = defineRepoToken<AgentSkillsVersionRepository>(
  'AgentSkillsVersionRepository',
  {
    mongo: (runtime) => new MongoAgentSkillsVersionRepository(runtime),
    oceanbase: (runtime) => new OceanBaseAgentSkillsVersionRepository(runtime)
  }
);
