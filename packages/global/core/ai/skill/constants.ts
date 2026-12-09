import type { AppFileSelectConfigType } from '../../app/type/config.schema';

export enum AgentSkillSourceEnum {
  system = 'system',
  personal = 'personal'
}

export enum AgentSkillCategoryEnum {
  search = 'search',
  tool = 'tool',
  coding = 'coding',
  data = 'data',
  analysis = 'analysis',
  communication = 'communication',
  other = 'other'
}

export const agentSkillsCollectionName = 'agent_skills';

export const agentSkillsVersionCollectionName = 'agent_skills_versions';

export enum AgentSkillCreationStatusEnum {
  creating = 'creating',
  ready = 'ready',
  failed = 'failed'
}

// Agent Skill types
export enum AgentSkillTypeEnum {
  folder = 'folder',
  skill = 'skill'
}

/** Skill 调试对话共用的文件上传基础配置；具体上传放行规则与 skillEdit 来源能力绑定。 */
export const skillDebugFileSelectConfig: AppFileSelectConfigType = {
  maxFiles: 10,
  canSelectFile: true,
  canSelectImg: true,
  customPdfParse: false,
  canSelectVideo: true,
  canSelectAudio: true,
  canSelectCustomFileExtension: false,
  customFileExtensionList: []
};
