import z from 'zod';
import { fallbackEnum, optionalFallbackEnum, strictEnum } from '../zod/enum';
import {
  OpsQueueDeliverySemanticsValues,
  OpsQueueDomainValues,
  OpsQueueEditionValues,
  OpsQueueErrorCategoryValues,
  OpsQueueEventOperationValues,
  OpsQueueJobStateValues,
  OpsQueueNameValues,
  OpsQueueRefTypeValues
} from './constants';

/* ==================== 队列标识与分组枚举契约 ==================== */

export const OpsQueueNameWriteSchema = strictEnum(OpsQueueNameValues, {
  reason: '后台任务运维查询的队列名称强校验，拒绝未注册队列名避免探测任意 Redis key'
}).meta({
  description: '受管 BullMQ 队列名称',
  example: 'datasetTraining'
});

export const OpsQueueNameReadSchema = fallbackEnum(OpsQueueNameValues).meta({
  description: '受管 BullMQ 队列名称（跨版本未知队列名降级为 unknown）',
  example: 'datasetTraining'
});
export type OpsQueueNameRead = z.infer<typeof OpsQueueNameReadSchema>;

export const OpsQueueDomainWriteSchema = strictEnum(OpsQueueDomainValues, {
  reason: '后台任务业务域筛选强校验，拒绝非法业务域值'
}).meta({
  description: '队列所属业务域',
  example: 'dataset'
});

export const OpsQueueDomainReadSchema = fallbackEnum(OpsQueueDomainValues).meta({
  description: '队列所属业务域（跨版本未知域降级为 unknown）',
  example: 'dataset'
});
export type OpsQueueDomainRead = z.infer<typeof OpsQueueDomainReadSchema>;

export const OpsQueueEditionReadSchema = fallbackEnum(OpsQueueEditionValues).meta({
  description: '队列所属部署版本边界',
  example: 'community'
});
export type OpsQueueEditionRead = z.infer<typeof OpsQueueEditionReadSchema>;

export const OpsQueueDeliverySemanticsReadSchema = fallbackEnum(
  OpsQueueDeliverySemanticsValues
).meta({
  description: '队列投递语义',
  example: 'at_least_once'
});
export type OpsQueueDeliverySemanticsRead = z.infer<typeof OpsQueueDeliverySemanticsReadSchema>;

export const OpsQueueJobStateWriteSchema = strictEnum(OpsQueueJobStateValues, {
  reason: '后台任务实时状态列表入参强校验，拒绝非法状态避免误读 Redis 键'
}).meta({
  description: '队列任务实时状态',
  example: 'failed'
});

export const OpsQueueJobStateReadSchema = fallbackEnum(OpsQueueJobStateValues).meta({
  description: '队列任务实时状态（跨版本未知状态降级为 unknown）',
  example: 'failed'
});
export type OpsQueueJobStateRead = z.infer<typeof OpsQueueJobStateReadSchema>;

/* ==================== 队列异常事件（ops_events, domain: 'queue'）枚举契约 ==================== */

export const OpsQueueEventOperationWriteSchema = strictEnum(OpsQueueEventOperationValues, {
  reason: '队列异常事件写入与查询筛选操作类型强校验，拒绝非法操作名'
}).meta({
  description: '触发队列异常事件的操作类型',
  example: 'job_failed'
});

export const OpsQueueEventOperationReadSchema = fallbackEnum(OpsQueueEventOperationValues).meta({
  description: '触发队列异常事件的操作类型（未知跨版本操作降级为 unknown）',
  example: 'job_failed'
});
export type OpsQueueEventOperationRead = z.infer<typeof OpsQueueEventOperationReadSchema>;

export const OpsQueueErrorCategoryWriteSchema = strictEnum(OpsQueueErrorCategoryValues, {
  reason: '队列异常事件写入与查询筛选错误分类强校验，拒绝非法分类'
}).meta({
  description: '队列异常低基数错误分类',
  example: 'job_transient_failed'
});

export const OpsQueueErrorCategoryReadSchema = fallbackEnum(OpsQueueErrorCategoryValues).meta({
  description: '队列异常低基数错误分类（未知跨版本分类降级为 unknown）',
  example: 'job_transient_failed'
});
export type OpsQueueErrorCategoryRead = z.infer<typeof OpsQueueErrorCategoryReadSchema>;

export const OpsQueueRefTypeWriteSchema = strictEnum(OpsQueueRefTypeValues, {
  reason: '队列关联实体类型写边界强校验，确保回表映射严格受控'
}).meta({
  description: '关联业务实体类型',
  example: 'dataset'
});

export const OpsQueueRefTypeReadSchema = fallbackEnum(OpsQueueRefTypeValues).meta({
  description: '关联业务实体类型（未知跨版本类型降级为 unknown）',
  example: 'dataset'
});
export type OpsQueueRefTypeRead = z.infer<typeof OpsQueueRefTypeReadSchema>;

export const OpsQueueRefTypeOptionalReadSchema = optionalFallbackEnum(OpsQueueRefTypeValues).meta({
  description: '可选关联业务实体类型（缺失或未知跨版本类型归约为 undefined）',
  example: 'dataset'
});
export type OpsQueueRefTypeOptionalRead = z.infer<typeof OpsQueueRefTypeOptionalReadSchema>;

/* ==================== 白名单脱敏任务定位结构 ==================== */

export const OpsQueueJobTargetRefSchema = z.object({
  type: OpsQueueRefTypeReadSchema,
  id: z.string().meta({
    description: '白名单定位资源 ID',
    example: '68ad85a7463006c963799a05'
  }),
  name: z.string().nullable().meta({
    description: '回表补充的资源名称（缺失或已删除时为 null）',
    example: '产品知识库'
  }),
  deleted: z.boolean().meta({
    description: '该关联资源是否已从主库删除（不可查表类型固定为 false）',
    example: false
  })
});
export type OpsQueueJobTargetRef = z.infer<typeof OpsQueueJobTargetRefSchema>;

export const OpsQueueJobMetaFieldSchema = z.object({
  key: z.string().meta({
    description: '白名单非敏感标量字段名',
    example: 'channel'
  }),
  value: z.string().meta({
    description: '白名单非敏感标量展示值',
    example: 'external'
  })
});
export type OpsQueueJobMetaField = z.infer<typeof OpsQueueJobMetaFieldSchema>;
