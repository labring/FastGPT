import z from 'zod';
import { EntityIdStringSchema } from '../../../common/string/entityId';
import { SystemToolSecretInputTypeEnum } from '../../app/tool/systemTool/constants';

export const PluginToolSecretNameSchema = z.string().trim().min(1).max(64).meta({
  example: '生产环境 Key',
  description: '密钥名称（1-64 字符，同一创建者在同工具下唯一）'
});

export const PluginToolSecretDescriptionSchema = z.string().trim().max(256).meta({
  example: '用于线上客服工作流',
  description: '密钥备注描述（最多 256 字符）'
});

export const PluginToolSecretValuesSchema = z.record(z.string(), z.unknown()).meta({
  description: '按工具 secretSchema 存储的密钥字段映射（服务端加密存储密文字段）'
});
export type PluginToolSecretValuesType = z.infer<typeof PluginToolSecretValuesSchema>;

/** 密钥分享目标（细粒度协作者：成员 / 群组 / 组织部门，三选一）。 */
export const PluginToolSecretCollaboratorTargetSchema = z
  .object({
    tmbId: EntityIdStringSchema.optional(),
    groupId: EntityIdStringSchema.optional(),
    orgId: EntityIdStringSchema.optional()
  })
  .refine(
    (val) => [val.tmbId, val.groupId, val.orgId].filter((item) => item !== undefined).length === 1,
    { message: 'Collaborator target must specify exactly one of tmbId, groupId, or orgId' }
  )
  .meta({
    description: '细粒度分享目标（成员 tmbId、群组 groupId 或组织部门 orgId 三选一）'
  });
export type PluginToolSecretCollaboratorTargetType = z.infer<
  typeof PluginToolSecretCollaboratorTargetSchema
>;

/** 节点 system_input_config 的结构化配置判别联合。 */
export const SystemToolSecretInputConfigSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal(SystemToolSecretInputTypeEnum.system)
  }),
  z.object({
    type: z.literal(SystemToolSecretInputTypeEnum.team),
    secretId: EntityIdStringSchema
  }),
  z.object({
    type: z.literal(SystemToolSecretInputTypeEnum.manual),
    value: z.record(z.string(), z.unknown()).optional()
  })
]);
export type SystemToolSecretInputConfigType = z.infer<typeof SystemToolSecretInputConfigSchema>;
