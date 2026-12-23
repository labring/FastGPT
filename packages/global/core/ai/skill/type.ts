import z from 'zod';
import { BoolSchema, IntSchema } from '../../../common/zod';
import { fallbackEnum, strictEnum } from '../../../common/zod/enum';
import {
  AgentSkillSourceEnum,
  AgentSkillCategoryEnum,
  AgentSkillTypeEnum,
  AgentSkillCreationStatusEnum
} from './constants';

/** Skill 来源写契约：区分全局只读系统技能与团队个人技能，写入边界不可静默降级。 */
export const AgentSkillSourceWriteSchema = strictEnum(AgentSkillSourceEnum, {
  reason: 'Skill 来源决定系统只读与团队隔离域，写入边界不可静默降级'
});
/** Skill 来源读契约：未知跨版本来源回退为 `'unknown'`，由权限与业务入口 fail-closed 拦截。 */
export const AgentSkillSourceReadSchema = fallbackEnum(AgentSkillSourceEnum);
export type AgentSkillSourceRead = z.infer<typeof AgentSkillSourceReadSchema>;

/** Skill 分类写/筛选契约：创建、更新、包导入与列表筛选均须拒绝非法分类。 */
export const AgentSkillCategoryWriteSchema = strictEnum(AgentSkillCategoryEnum, {
  reason: 'Skill 分类写入、包元数据与筛选入参必须使用受支持分类，非法值需拒绝'
});
/** Skill 分类读契约：未知跨版本分类回退为 `'unknown'`，避免列表或详情读取崩溃。 */
export const AgentSkillCategoryReadSchema = fallbackEnum(AgentSkillCategoryEnum);
export type AgentSkillCategoryRead = z.infer<typeof AgentSkillCategoryReadSchema>;

/** Skill 节点类型写/筛选契约：决定目录树、权限继承与删除清理策略，写入与筛选边界不可静默降级。 */
export const AgentSkillTypeWriteSchema = strictEnum(AgentSkillTypeEnum, {
  reason: 'Skill 节点类型决定目录树、权限继承与删除清理行为，写入与筛选边界不可静默降级'
});
/** Skill 节点类型读契约：未知跨版本节点类型回退为 `'unknown'`，由业务与权限入口 fail-closed 拦截。 */
export const AgentSkillTypeReadSchema = fallbackEnum(AgentSkillTypeEnum);
export type AgentSkillTypeRead = z.infer<typeof AgentSkillTypeReadSchema>;

/** Skill 异步创建状态写契约：防止非法状态破坏创建生命周期状态机。 */
export const AgentSkillCreationStatusWriteSchema = strictEnum(AgentSkillCreationStatusEnum, {
  reason: 'Skill 异步创建状态写入契约强校验，防止非法状态破坏生命周期状态机'
});
/** Skill 异步创建状态读契约：未知跨版本状态回退为 `'unknown'`，业务入口仅在明确 ready 时放行写/运行操作。 */
export const AgentSkillCreationStatusReadSchema = fallbackEnum(AgentSkillCreationStatusEnum);
export type AgentSkillCreationStatusRead = z.infer<typeof AgentSkillCreationStatusReadSchema>;

export const RuntimeSkillMetadataSchema = z.object({
  name: z.string(),
  description: z.string(),
  path: z.string()
});
export type RuntimeSkillMetadataType = z.infer<typeof RuntimeSkillMetadataSchema>;

export const AgentSkillSchema = z.object({
  _id: z.string(),
  parentId: z.string().nullable().optional(),
  type: AgentSkillTypeReadSchema,
  inheritPermission: z.boolean().optional(),
  source: AgentSkillSourceReadSchema,
  name: z.string(),
  description: z.string(),
  category: z.array(AgentSkillCategoryReadSchema),
  avatar: z.string().optional(),
  teamId: z.string(),
  tmbId: z.string(),
  createTime: z.coerce.date(),
  updateTime: z.coerce.date(),
  deleteTime: z.coerce.date().nullable().optional(),
  currentVersionId: z.string().optional(),
  currentRuntimeSkills: z.array(RuntimeSkillMetadataSchema).optional(),
  creationStatus: AgentSkillCreationStatusReadSchema.optional(),
  creationError: z.string().optional()
});
export type AgentSkillSchemaType = z.infer<typeof AgentSkillSchema>;

export const AgentSkillListItemSchema = z.object({
  _id: z.string(),
  source: AgentSkillSourceReadSchema,
  type: AgentSkillTypeReadSchema,
  parentId: z.string().nullable().optional(),
  inheritPermission: z.boolean().optional(),
  name: z.string(),
  description: z.string(),
  category: z.array(AgentSkillCategoryReadSchema),
  avatar: z.string().optional(),
  currentVersionId: z.string().optional(),
  creationStatus: AgentSkillCreationStatusReadSchema.optional(),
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
  category: z.array(AgentSkillCategoryWriteSchema),
  avatar: z.string().optional()
});

export const SkillPackageSchema = z.object({
  skill: SkillPackageSkillSchema
});
export type SkillPackageType = z.infer<typeof SkillPackageSchema>;
