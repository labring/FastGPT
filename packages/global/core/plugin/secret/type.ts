import z from 'zod';
import { EntityIdStringSchema } from '../../../common/string/entityId';
import { strictEnum } from '../../../common/zod/enum';
import { SystemToolSecretInputTypeEnum } from '../../app/tool/systemTool/constants';

export const PluginToolSecretNameSchema = z.string().trim().min(1).max(64).meta({
  example: '生产环境 Key',
  description: '密钥名称（1-64 字符，同一创建者在同工具下唯一）'
});

export const PluginToolSecretDescriptionSchema = z.string().trim().max(256).meta({
  example: '用于线上客服工作流',
  description: '密钥备注描述（最多 256 字符）'
});

export const PluginToolSecretScalarValueSchema = z.union([z.string(), z.number(), z.boolean()]);

/** 持久化存储层密钥字段映射（包含加密后的 { secret } 对象与非密文标量）。 */
export const PluginToolSecretValuesSchema = z.record(z.string(), z.unknown()).meta({
  example: { apiKey: { secret: 'enc-v1-...' }, baseUrl: 'https://api.example.com' },
  description: '按工具 secretSchema 持久化的密钥字段映射（服务端加密存储密文字段）'
});

/** 写入接口提交的密钥字段映射（严格限定标量或 null 清空，防止非法对象落库或触发 500）。 */
export const PluginToolSecretWriteValuesSchema = z
  .record(z.string(), z.union([PluginToolSecretScalarValueSchema, z.null()]))
  .meta({
    example: { apiKey: 'sk-xxxx', baseUrl: 'https://api.example.com' },
    description: '按工具 secretSchema 提交的标量密钥字段映射（编辑清空时传 null 或空字符串）'
  });

/** 详情接口返回的脱敏密钥字段映射（仅返回掩码占位符或非密文标量，杜绝回显密文对象）。 */
export const PluginToolSecretMaskedValuesSchema = z
  .record(z.string(), PluginToolSecretScalarValueSchema)
  .meta({
    example: { apiKey: '******', baseUrl: 'https://api.example.com' },
    description:
      '脱敏后的密钥字段映射：密文字段返回 SystemToolSecretMaskedValue，非密文字段明文返回'
  });

/** 密钥分享目标（细粒度协作者：成员 / 群组 / 组织部门，三选一）。 */
export const PluginToolSecretCollaboratorTargetSchema = z
  .object({
    tmbId: EntityIdStringSchema.optional().meta({
      example: '68ad85a7463006c963799a01',
      description: '协作成员 ID（成员、群组、部门三选一）'
    }),
    groupId: EntityIdStringSchema.optional().meta({
      example: '68ad85a7463006c963799a02',
      description: '协作群组 ID（成员、群组、部门三选一）'
    }),
    orgId: EntityIdStringSchema.optional().meta({
      example: '68ad85a7463006c963799a03',
      description: '协作部门 ID（成员、群组、部门三选一）'
    })
  })
  .refine(
    (val) => [val.tmbId, val.groupId, val.orgId].filter((item) => item !== undefined).length === 1,
    { message: 'Collaborator target must specify exactly one of tmbId, groupId, or orgId' }
  )
  .meta({
    example: { tmbId: '68ad85a7463006c963799a01' },
    description: '细粒度分享目标（成员 tmbId、群组 groupId 或组织部门 orgId 三选一）'
  });
export type PluginToolSecretCollaboratorTargetType = z.infer<
  typeof PluginToolSecretCollaboratorTargetSchema
>;

/** 节点与运行时 system_input_config 参数结构（兼容历史缺省 type 的配置）。 */
export const SystemToolInputConfigParamSchema = z.object({
  type: strictEnum(SystemToolSecretInputTypeEnum, {
    reason: '工具凭据模式决定密钥解析与平台密钥计费边界，未知模式不可静默降级为缺省态'
  }).optional(),
  secretId: z.string().optional(),
  value: z.record(z.string(), z.unknown()).optional(),
  unconfigured: z.literal(true).optional()
});
export type SystemToolInputConfigParamType = z.infer<typeof SystemToolInputConfigParamSchema>;
