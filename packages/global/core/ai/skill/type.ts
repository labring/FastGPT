import z from 'zod';
import { BoolSchema, IntSchema } from '../../../common/zod';
import { strictEnum } from '../../../common/zod/enum';
import {
  AgentSkillSourceEnum,
  AgentSkillCategoryEnum,
  AgentSkillTypeEnum,
  AgentSkillCreationStatusEnum
} from './constants';

export const AgentSkillSourceSchema = strictEnum(AgentSkillSourceEnum, {
  reason: '技能来源标识涉及系统/个人权限隔离，不可静默降级'
});
export const AgentSkillCategorySchema = strictEnum(AgentSkillCategoryEnum, {
  reason: '技能分类写接口与校验契约强校验'
});
export const AgentSkillTypeSchema = strictEnum(AgentSkillTypeEnum, {
  reason: '技能资源类型（folder/skill）涉及目录树路由，不可静默降级'
});
export const AgentSkillCreationStatusSchema = strictEnum(AgentSkillCreationStatusEnum, {
  reason: '技能异步创建状态机强校验'
});

export const RuntimeSkillMetadataSchema = z.object({
  name: z.string(),
  description: z.string(),
  path: z.string()
});
export type RuntimeSkillMetadataType = z.infer<typeof RuntimeSkillMetadataSchema>;

export const AgentSkillSchema = z.object({
  _id: z.string(),
  parentId: z.string().nullable().optional(),
  type: AgentSkillTypeSchema,
  inheritPermission: z.boolean().optional(),
  source: AgentSkillSourceSchema,
  name: z.string(),
  description: z.string(),
  category: z.array(AgentSkillCategorySchema),
  avatar: z.string().optional(),
  teamId: z.string(),
  tmbId: z.string(),
  createTime: z.coerce.date(),
  updateTime: z.coerce.date(),
  deleteTime: z.coerce.date().nullable().optional(),
  currentVersionId: z.string().optional(),
  currentRuntimeSkills: z.array(RuntimeSkillMetadataSchema).optional(),
  creationStatus: AgentSkillCreationStatusSchema.optional(),
  creationError: z.string().optional()
});
export type AgentSkillSchemaType = z.infer<typeof AgentSkillSchema>;

export const AgentSkillListItemSchema = z.object({
  _id: z.string(),
  source: AgentSkillSourceSchema,
  type: AgentSkillTypeSchema,
  parentId: z.string().nullable().optional(),
  inheritPermission: z.boolean().optional(),
  name: z.string(),
  description: z.string(),
  category: z.array(AgentSkillCategorySchema),
  avatar: z.string().optional(),
  currentVersionId: z.string().optional(),
  creationStatus: AgentSkillCreationStatusSchema.optional(),
  createTime: z.coerce.date(),
  updateTime: z.coerce.date(),
  appCount: IntSchema.optional().meta({
    description: '被正式应用引用的数量，开启引用统计时仅非文件夹资源的 Owner 返回',
    example: 0
  }),
  private: BoolSchema.optional().meta({ description: '是否私有' }),
  sourceMember: z
    .object({
      name: z.string(),
      avatar: z.string().nullable().optional(),
      status: z.string()
    })
    .optional()
});
export type AgentSkillListItemType = z.infer<typeof AgentSkillListItemSchema>;

export const AgentSkillDetailSchema = AgentSkillSchema.extend({
  appCount: IntSchema.optional().meta({
    description: '被正式应用引用的 Skill 数量',
    example: 0
  }),
  permission: z.any().optional()
});
export type AgentSkillDetailType = z.infer<typeof AgentSkillDetailSchema>;

export const SkillPackageSkillSchema = z.object({
  name: z.string(),
  description: z.string(),
  category: z.array(AgentSkillCategorySchema),
  avatar: z.string().optional()
});

export const SkillPackageSchema = z.object({
  skill: SkillPackageSkillSchema
});
export type SkillPackageType = z.infer<typeof SkillPackageSchema>;
