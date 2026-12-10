import type {
  AgentSkillCategoryEnum,
  AgentSkillCreationStatusEnum
} from '@fastgpt/global/core/ai/skill/constants';

export type CreateSkillData = {
  skillId?: string;
  parentId?: string | null;
  name: string;
  description: string;
  category: AgentSkillCategoryEnum[];
  avatar?: string;
  teamId: string;
  tmbId: string;
  inheritPermission?: boolean;
  creationStatus?: AgentSkillCreationStatusEnum;
};

// UpdateSkillData excludes markdown to ensure consistency with version management.
// Markdown updates must go through version workflow to keep version packages in sync.
export type UpdateSkillData = Partial<
  Pick<CreateSkillData, 'name' | 'description' | 'category' | 'avatar'>
>;
