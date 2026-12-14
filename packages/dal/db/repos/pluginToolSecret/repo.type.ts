import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import {
  PluginToolSecretDescriptionSchema,
  PluginToolSecretNameSchema,
  PluginToolSecretValuesSchema
} from '@fastgpt/global/core/plugin/secret/type';
import { PersistedDateSchema } from '../../parse';
import type { DbSession } from '../../types';

/**
 * PluginToolSecret 读路径归一化基准 Schema。
 * 细粒度分享范围由资源权限表（PerResourceTypeEnum.toolSecret）维护，本集合仅存储密钥本体与唯一归属人 tmbId。
 */
export const PluginToolSecretDomainReadSchema = z.object({
  _id: EntityIdSchema,
  teamId: EntityIdSchema,
  tmbId: EntityIdSchema,
  pluginId: z.string().min(1),
  source: z.string().min(1),
  name: z.string().min(1),
  description: optionalNullToUndefined(z.string()),
  secretsVal: z
    .record(z.string(), z.unknown())
    .nullish()
    .transform((val) => val ?? {}),
  createTime: PersistedDateSchema,
  updateTime: PersistedDateSchema
});
export type PluginToolSecretDomainDTO = z.infer<typeof PluginToolSecretDomainReadSchema>;

export const CreatePluginToolSecretWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  teamId: EntityIdStringSchema,
  tmbId: EntityIdStringSchema,
  pluginId: z.string().min(1),
  source: z.string().min(1),
  name: PluginToolSecretNameSchema,
  description: PluginToolSecretDescriptionSchema.optional(),
  secretsVal: PluginToolSecretValuesSchema.default({}),
  now: PersistedDateSchema.optional()
});
export type CreatePluginToolSecretWriteInput = z.input<typeof CreatePluginToolSecretWriteSchema>;

export const UpdatePluginToolSecretWriteSchema = z.object({
  name: PluginToolSecretNameSchema.optional(),
  description: PluginToolSecretDescriptionSchema.optional(),
  secretsVal: PluginToolSecretValuesSchema.optional(),
  now: PersistedDateSchema.optional()
});
export type UpdatePluginToolSecretWriteInput = z.input<typeof UpdatePluginToolSecretWriteSchema>;

export type PluginToolSecretRepository = {
  /** 按 ID + teamId 查询单条密钥（运行时解析或详情读取使用）。 */
  findById: (params: {
    id: string;
    teamId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<PluginToolSecretDomainDTO | null>;

  /** 批量按 ID + teamId 查询密钥（供应用复制权限过滤及批量状态校验使用）。 */
  findByIds: (params: {
    ids: readonly string[];
    teamId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<PluginToolSecretDomainDTO[]>;

  /**
   * 查询指定工具下当前成员可用的全部密钥：
   * 包含本人创建的全部密钥，以及由上层权限服务解析出的已授权 sharedSecretIds。
   */
  listAccessibleByTool: (params: {
    teamId: string;
    tmbId: string;
    sharedSecretIds?: readonly string[];
    source: string;
    pluginId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<PluginToolSecretDomainDTO[]>;

  /** 创建新密钥；同创建者在同工具下名称冲突时抛出 DbUniqueConflictError。 */
  create: (params: {
    data: CreatePluginToolSecretWriteInput;
    tx?: DbSession;
  }) => Promise<PluginToolSecretDomainDTO>;

  /**
   * 仅创建者本人可更新密钥；非创建者或记录不存在返回 null。
   * 名称冲突时抛出 DbUniqueConflictError。
   */
  updateByOwner: (params: {
    id: string;
    teamId: string;
    tmbId: string;
    data: UpdatePluginToolSecretWriteInput;
    tx?: DbSession;
  }) => Promise<PluginToolSecretDomainDTO | null>;

  /** 仅创建者本人可删除密钥；返回是否实际删除。 */
  deleteByOwner: (params: {
    id: string;
    teamId: string;
    tmbId: string;
    tx?: DbSession;
  }) => Promise<boolean>;
};
