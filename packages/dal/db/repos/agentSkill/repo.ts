import { defineRepoToken } from '../../container';
import { MongoAgentSkillRepository } from './mongo/repo';
import type { AgentSkillRepository } from './repo.type';

/** AgentSkill 领域仓储注入令牌（模块导入期零副作用；Phase 1A Mongo 先行收口）。 */
export const AgentSkillRepoToken = defineRepoToken<AgentSkillRepository>('AgentSkillRepository', {
  mongo: (runtime) => new MongoAgentSkillRepository(runtime)
});
