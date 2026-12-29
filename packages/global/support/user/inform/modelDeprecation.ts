import { z } from 'zod';
import { EntityIdStringSchema } from '../../../common/string/entityId';
import { fallbackEnum, strictEnum } from '../../../common/zod/enum';
import {
  ModelDeprecationInformChannelEnum,
  ModelDeprecationInformFailureStatusEnum,
  ModelDeprecationInformRunKindEnum,
  ModelDeprecationInformRunStatusEnum
} from './constants';

/** 每日通知批次中每个模型的快照，剩余天数记录该模型命中的提醒节点。 */
export const ModelDeprecationScheduleSchema = z.object({
  modelId: EntityIdStringSchema.meta({
    description: '系统模型 ID',
    example: '68ad85a7463006c963799a05'
  }),
  name: z.string().meta({ description: '生成批次时的模型名称', example: 'GPT-5' }),
  plannedDeprecationAt: z.iso.datetime({ offset: true }).meta({
    description: '该模型本次提醒对应的下架时间',
    example: '2027-03-31T00:00:00+08:00'
  }),
  daysRemaining: z
    .number()
    .int()
    .positive()
    .meta({ description: '当轮距下架的日历天数', example: 30 })
});
export type ModelDeprecationSchedule = z.infer<typeof ModelDeprecationScheduleSchema>;

/** 模型下架通知渠道严格枚举：决定站内信/邮件/短信投递目标与幂等去重键，写路径及投递执行不可静默降级。 */
export const ModelDeprecationInformChannelWriteSchema = strictEnum(
  ModelDeprecationInformChannelEnum,
  {
    reason: '模型下架通知渠道决定投递网关与去重键，写入与投递执行路径不可静默降级'
  }
);
/** 模型下架通知渠道读契约：历史计划与失败明细展示容忍跨版本未知渠道并回退 `'unknown'`。 */
export const ModelDeprecationInformChannelReadSchema = fallbackEnum(
  ModelDeprecationInformChannelEnum
);

/** 外部通道（邮件/短信）严格枚举：用于外部投递回执落库与防重复发送。 */
export const ModelDeprecationExternalChannelWriteSchema = strictEnum(
  [ModelDeprecationInformChannelEnum.email, ModelDeprecationInformChannelEnum.sms] as const,
  {
    reason: '模型下架外部投递回执仅记录邮件或短信渠道，不可静默降级'
  }
);

/** 模型下架通知轮次类型严格枚举：区分计划投递与人工重发状态机分支。 */
export const ModelDeprecationInformRunKindWriteSchema = strictEnum(
  ModelDeprecationInformRunKindEnum,
  {
    reason: '通知轮次类型决定调度与人工重发状态机流转，写入与投递执行路径不可静默降级'
  }
);
/** 模型下架通知轮次类型读契约：历史列表展示容忍跨版本未知轮次类型并回退 `'unknown'`。 */
export const ModelDeprecationInformRunKindReadSchema = fallbackEnum(
  ModelDeprecationInformRunKindEnum
);

/** 模型下架通知轮次状态严格枚举：控制任务恢复与并发互斥，写入与执行门禁不可静默降级。 */
export const ModelDeprecationInformRunStatusWriteSchema = strictEnum(
  ModelDeprecationInformRunStatusEnum,
  {
    reason: '通知轮次状态决定启动恢复、终止与重发门禁，写入与执行恢复路径不可静默降级'
  }
);
/** 模型下架通知轮次状态读契约：历史列表展示容忍跨版本未知状态并回退 `'unknown'`。 */
export const ModelDeprecationInformRunStatusReadSchema = fallbackEnum(
  ModelDeprecationInformRunStatusEnum
);

/** 模型下架投递失败记录状态严格枚举：控制重发游标与终态收口，写入与重试流转不可静默降级。 */
export const ModelDeprecationInformFailureStatusWriteSchema = strictEnum(
  ModelDeprecationInformFailureStatusEnum,
  {
    reason: '失败记录状态决定重发筛选与终态流转，写入与重试流转路径不可静默降级'
  }
);
/** 模型下架投递失败记录状态读契约：失败明细展示容忍跨版本未知状态并回退 `'unknown'`。 */
export const ModelDeprecationInformFailureStatusReadSchema = fallbackEnum(
  ModelDeprecationInformFailureStatusEnum
);
