import { defineRepoToken } from '../../container';
import { MongoAgentSkillRepository } from './mongo/repo';
import { OceanBaseAgentSkillRepository } from './oceanbase/repo';
import type { AgentSkillRepository } from './repo.type';

/** AgentSkill 领域仓储注入令牌（支持 MongoDB 与 OceanBase 双引擎）。 */
export const AgentSkillRepoToken = defineRepoToken<AgentSkillRepository>('AgentSkillRepository', {
  mongo: (runtime) => new MongoAgentSkillRepository(runtime),
  oceanbase: (runtime) => new OceanBaseAgentSkillRepository(runtime)
});
