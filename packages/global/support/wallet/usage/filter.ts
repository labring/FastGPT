import z from 'zod';
import { ObjectIdSchema } from '../../../common/type/mongo';
import { BoolSchema, DateSchema } from '../../../common/zod';
import { fallbackEnum, strictEnum } from '../../../common/zod/enum';
import { SourceMemberSchema } from '../../user/type';
import {
  teamUsageCategories,
  teamUsageScenes,
  usageChannels,
  usageScenes,
  UsageSourceEnum
} from './constants';
import { UsageSourceWriteSchema } from './type';

const UsageIdsSchema = z.array(ObjectIdSchema).overwrite((ids) => [...new Set(ids)]);

export const UsageSubjectFilterSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('member').meta({ description: '按成员筛选' }),
    ids: UsageIdsSchema.meta({ description: '成员 ID，空数组表示全部' })
  }),
  z.strictObject({
    type: z.literal('department').meta({ description: '按部门筛选' }),
    ids: UsageIdsSchema.meta({
      description: '部门 ID（父子勾选独立，查询时包含所选部门及其下属子部门），空数组表示全部'
    })
  }),
  z.strictObject({
    type: z.literal('group').meta({ description: '按群组筛选' }),
    ids: UsageIdsSchema.meta({ description: '群组 ID，空数组表示全部' })
  })
]);
export type UsageSubjectFilter = z.infer<typeof UsageSubjectFilterSchema>;

export const UsageCommonFiltersSchema = z.object({
  sourceChannel: z
    .literal(usageChannels)
    .optional()
    .meta({ description: '发起使用的入口', example: 'web' }),
  usageCategory: strictEnum(teamUsageCategories, { reason: '仅允许团队可见的一级来源' })
    .optional()
    .meta({ description: '使用来源一级分类', example: 'debug' }),
  usageScenes: z
    .array(z.literal(teamUsageScenes))
    .overwrite((values) => [...new Set(values)])
    .optional()
    .meta({ description: '同一一级来源下的二级分类，空数组表示全部', example: ['app', 'node'] }),
  dateStart: DateSchema.optional().meta({
    example: '2026-01-01T00:00:00+08:00',
    description: '查询开始时间（包含），按自带偏移解释；无偏移时按服务器时区'
  }),
  dateEnd: DateSchema.optional().meta({
    example: '2026-01-08T00:00:00+08:00',
    description: '查询结束时间（包含），按自带偏移解释；无偏移时按服务器时区'
  }),
  sources: z
    .array(UsageSourceWriteSchema)
    .optional()
    .meta({
      example: [UsageSourceEnum.fastgpt, UsageSourceEnum.api],
      description: '使用来源筛选'
    }),
  projectName: z.string().optional().meta({ example: '客服助手', description: '应用名称筛选' })
});
export type UsageCommonFilters = z.infer<typeof UsageCommonFiltersSchema>;

export const validUsageCategories = ({ usageCategory, usageScenes: second }: UsageCommonFilters) =>
  !second?.length ||
  (usageCategory !== undefined &&
    second.every((value) => usageScenes[usageCategory].some((item) => item === value)));

export const UsageSourceMemberSchema = SourceMemberSchema.extend({
  unavailable: BoolSchema.optional().meta({ description: '成员记录物理缺失' })
});
export type UsageSourceMember = z.infer<typeof UsageSourceMemberSchema>;

export const UsageSelectedItemSchema = UsageSourceMemberSchema.extend({
  id: ObjectIdSchema.meta({ description: '筛选项 ID' }),
  isDefault: BoolSchema.optional().meta({ description: '默认群组，名称由客户端翻译' })
});
export type UsageSelectedItem = z.infer<typeof UsageSelectedItemSchema>;

export const USAGE_FILTER_NOTICES = [
  'ORG_PATH_RESET',
  'DEPARTMENT_INVALID',
  'GROUP_INVALID',
  'PERMISSION_CHANGED'
] as const;

/** 使用记录筛选上下文通知读契约：跨版本未知通知值回退为 `'unknown'`，消费方忽略未知通知避免弹出空白提示。 */
export const UsageFilterNoticeSchema = fallbackEnum(USAGE_FILTER_NOTICES);
export type UsageFilterNotice = z.infer<typeof UsageFilterNoticeSchema>;

export const USAGE_FILTER_SCOPES = ['team', 'self'] as const;

/** 权限范围变更检测写契约：入参强校验，拒绝非法范围值避免漏报权限变更。 */
export const UsageFilterScopeWriteSchema = strictEnum(USAGE_FILTER_SCOPES, {
  reason: '权限范围变更检测协议入参，拒绝非法范围值避免漏报权限变更'
});

/** 当前授权范围读契约：跨版本未知范围值安全收敛为最小权限 `'self'`。 */
export const UsageFilterScopeReadSchema = fallbackEnum(USAGE_FILTER_SCOPES, 'self');
export type UsageFilterScopeRead = z.infer<typeof UsageFilterScopeReadSchema>;

export const UsageFilterContextSchema = z.object({
  canManageMembers: BoolSchema.meta({ description: '当前是否拥有团队管理权限' }),
  scope: UsageFilterScopeReadSchema.meta({ description: '当前授权范围' }),
  subjectFilter: UsageSubjectFilterSchema.meta({ description: '服务端标准化后的选择' }),
  selectedItems: z.array(UsageSelectedItemSchema).meta({ description: '当前选中项资料' }),
  notices: z.array(UsageFilterNoticeSchema).meta({ description: '本次操作发现的业务变化' }),
  selectionChanged: BoolSchema.meta({ description: '校验导致选择改变' }),
  scopeChanged: BoolSchema.meta({ description: '当前授权范围与请求期望不同' }),
  resetPagination: BoolSchema.meta({ description: '本次结果从第一页开始' })
});
export type UsageFilterContext = z.infer<typeof UsageFilterContextSchema>;

export const UsageFilterOptionSchema = UsageSelectedItemSchema.extend({
  hasChildren: BoolSchema.optional().meta({ description: '部门是否有直接子部门' })
});
export type UsageFilterOption = z.infer<typeof UsageFilterOptionSchema>;
