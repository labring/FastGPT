import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { nullishToDefault, PersistedDateSchema } from '../../parse';
import type { DbReadOptions, DbWriteOptions } from '../../types';

/**
 * 团队成员分组领域读模型契约：
 * - 将 MongoDB `ObjectId` 归一化为小写 24-hex `EntityId`
 * - 可选 `avatar` 经 `optionalNullToUndefined` 归一为 `string | undefined`
 * - 历史文档若缺省 `updateTime` 或为 `null`，宽容归约为纪元零点而非阻断查询
 */
export const MemberGroupReadSchema = z.object({
  _id: EntityIdSchema,
  teamId: EntityIdSchema,
  name: z.string(),
  avatar: optionalNullToUndefined(z.string()),
  updateTime: nullishToDefault(PersistedDateSchema, () => new Date(0))
});
export type MemberGroupDTO = z.infer<typeof MemberGroupReadSchema>;

/** 成员分组存在性校验窄读模型。 */
export const MemberGroupIdReadSchema = MemberGroupReadSchema.pick({
  _id: true
});
export type MemberGroupIdDTO = z.infer<typeof MemberGroupIdReadSchema>;

/** 局部更新前窄读模型（仅提取 S3 头像生命周期同步所需的 `_id` 与旧 `avatar`）。 */
export const MemberGroupUpdateBeforeReadSchema = MemberGroupReadSchema.pick({
  _id: true,
  avatar: true
});
export type MemberGroupUpdateBeforeDTO = z.infer<typeof MemberGroupUpdateBeforeReadSchema>;

/** 新建成员分组严进写模型。 */
export const CreateMemberGroupWriteSchema = z.object({
  teamId: EntityIdStringSchema,
  name: z.string().min(1),
  avatar: z.string().optional()
});
export type CreateMemberGroupWriteInput = z.input<typeof CreateMemberGroupWriteSchema>;

/** 非默认成员分组局部更新严进写模型（仅写入显式传入字段，绝不抹除存量未传字段）。 */
export const UpdateMemberGroupWriteSchema = z.object({
  name: z.string().min(1).optional(),
  avatar: z.string().optional()
});
export type UpdateMemberGroupWriteInput = z.input<typeof UpdateMemberGroupWriteSchema>;

/** 团队成员分组公开仓储契约。 */
export type MemberGroupRepository = {
  /** 按主键查询成员分组（提供 `teamId` 时强制绑定租户隔离）。 */
  findById: (
    params: { id: string; teamId?: string } & DbReadOptions
  ) => Promise<MemberGroupDTO | null>;

  /** 按 `(teamId, name)` 业务唯一键纯只读查询成员分组（不触发任何补建写入）。 */
  findByTeamAndName: (
    params: { teamId: string; name: string } & DbReadOptions
  ) => Promise<MemberGroupDTO | null>;

  /**
   * 幂等获取或初始化团队默认全员组（快路径纯读，冷路径原子 upsert 后按 `(teamId, name)` 回读权威记录）。
   * 并发首访初始化在仓储层收敛，不依赖服务层捕获底层重复键异常；
   * 活跃事务内命中并发唯一冲突转抛 `DbTransactionConflictError` 交由外层重试。
   */
  ensureDefaultGroup: (params: { teamId: string } & DbWriteOptions) => Promise<MemberGroupDTO>;

  /** 校验并返回指定团队内存在的成员分组 ID 集合；非法 ID 自动忽略。 */
  findTeamMemberGroupIds: (
    params: { teamId: string; groupIds: readonly string[] } & DbReadOptions
  ) => Promise<Set<string>>;

  /** 按团队与分组 ID 列表分片回表成员分组（强制带 `teamId` 租户隔离）。 */
  listByIds: (
    params: { teamId: string; groupIds: readonly string[] } & DbReadOptions
  ) => Promise<MemberGroupDTO[]>;

  /** 按团队列举成员分组，支持名称子串检索与条数上限，按 `{ updateTime: -1, _id: -1 }` 稳定排序。 */
  listByTeam: (
    params: {
      teamId: string;
      searchKey?: string;
      limit?: number;
    } & DbReadOptions
  ) => Promise<MemberGroupDTO[]>;

  /** 按团队分页检索成员分组（支持将本地化默认组名附加精确名称匹配），按 `{ _id: 1 }` 稳定排序。 */
  findPageByTeam: (
    params: {
      teamId: string;
      searchKey?: string;
      includeExactNames?: readonly string[];
      offset?: number;
      limit?: number;
    } & DbReadOptions
  ) => Promise<{ total: number; list: MemberGroupDTO[] }>;

  /** 创建成员分组，违反 `(teamId, name)` 唯一约束时映射为 `DbUniqueConflictError`。 */
  create: (
    params: { data: CreateMemberGroupWriteInput } & DbWriteOptions
  ) => Promise<MemberGroupDTO>;

  /**
   * 局部更新非默认成员分组的名称与/或头像，返回更新前窄快照 `{ _id, avatar }` 供 S3 头像清理；
   * 若分组不存在、不属于该团队或为默认分组则返回 `null`。
   */
  updateNonDefaultById: (
    params: {
      id: string;
      teamId: string;
      data: UpdateMemberGroupWriteInput;
    } & DbWriteOptions
  ) => Promise<MemberGroupUpdateBeforeDTO | null>;

  /** 仅更新团队默认分组头像，不动名称与其他字段。 */
  updateDefaultGroupAvatar: (
    params: { teamId: string; avatar: string } & DbWriteOptions
  ) => Promise<boolean>;

  /** 按团队与主键删除单个成员分组，返回是否实际删除。 */
  deleteById: (params: { id: string; teamId: string } & DbWriteOptions) => Promise<boolean>;

  /** 按团队删除全部成员分组，返回删除条数。 */
  deleteByTeam: (params: { teamId: string } & DbWriteOptions) => Promise<number>;
};
