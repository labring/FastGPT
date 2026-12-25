import z from 'zod';
import { fallbackEnum, strictEnum } from '../../../../common/zod/enum';
import { CouponTypeEnum } from './constants';

/** 兑换码类型写契约：兑换入口严格校验已知券类型后再生成支付渠道和订单前缀，拒绝未知券类型。 */
export const CouponTypeWriteSchema = strictEnum(CouponTypeEnum, {
  reason: '兑换入口必须识别兑换码类型后再生成对应支付渠道和订单前缀，拒绝未知券类型并返回业务无效码'
});

/** 兑换码类型读契约：订单详情等展示入口遇跨版本未知券类型时统一回退为 `'unknown'`。 */
export const CouponTypeReadSchema = fallbackEnum(CouponTypeEnum);

export const CustomSubConfigSchema = z.object({
  requestsPerMinute: z.number(),
  teamModelRequestsPerMinute: z.number().int().min(0).optional(),
  maxTeamMember: z.number(),
  maxAppAmount: z.number(),
  maxDatasetAmount: z.number(),
  chatHistoryStoreDuration: z.number(),
  maxDatasetSize: z.number(),
  websiteSyncPerDataset: z.number(),
  appRegistrationCount: z.number(),
  auditLogStoreDuration: z.number(),
  ticketResponseTime: z.number(),
  customDomain: z.number(),
  enableSandbox: z.boolean().optional()
});
export type CustomSubConfig = z.infer<typeof CustomSubConfigSchema>;

const PartialCustomSubConfigObjectSchema = CustomSubConfigSchema.partial();

/**
 * 标准套餐部分自定义配额契约（签发与兑换共享单一事实源）：
 * - 接受完整或部分配额对象，兼容表单或历史文档中的 `null`/`undefined` 缺省项
 * - 剔除 `null`/`undefined` 项并保留有效 `0`/`false`，若无剩余有效项则归约为 `undefined`
 * - 对已提供字段按 `CustomSubConfigSchema.partial()` 严格校验，拒绝非数值/非布尔等非法类型
 */
export const PartialCustomSubConfigSchema = z
  .object({
    requestsPerMinute: CustomSubConfigSchema.shape.requestsPerMinute.nullish(),
    teamModelRequestsPerMinute: CustomSubConfigSchema.shape.teamModelRequestsPerMinute.nullish(),
    maxTeamMember: CustomSubConfigSchema.shape.maxTeamMember.nullish(),
    maxAppAmount: CustomSubConfigSchema.shape.maxAppAmount.nullish(),
    maxDatasetAmount: CustomSubConfigSchema.shape.maxDatasetAmount.nullish(),
    chatHistoryStoreDuration: CustomSubConfigSchema.shape.chatHistoryStoreDuration.nullish(),
    maxDatasetSize: CustomSubConfigSchema.shape.maxDatasetSize.nullish(),
    websiteSyncPerDataset: CustomSubConfigSchema.shape.websiteSyncPerDataset.nullish(),
    appRegistrationCount: CustomSubConfigSchema.shape.appRegistrationCount.nullish(),
    auditLogStoreDuration: CustomSubConfigSchema.shape.auditLogStoreDuration.nullish(),
    ticketResponseTime: CustomSubConfigSchema.shape.ticketResponseTime.nullish(),
    customDomain: CustomSubConfigSchema.shape.customDomain.nullish(),
    enableSandbox: CustomSubConfigSchema.shape.enableSandbox.nullish()
  })
  .nullish()
  .transform((value): Partial<CustomSubConfig> | undefined => {
    if (!value) {
      return undefined;
    }
    const definedEntries = Object.entries(value).filter(
      ([, fieldValue]) => fieldValue !== null && fieldValue !== undefined
    );
    if (definedEntries.length === 0) {
      return undefined;
    }
    return PartialCustomSubConfigObjectSchema.parse(Object.fromEntries(definedEntries));
  });
export type PartialCustomSubConfigInput = z.input<typeof PartialCustomSubConfigSchema>;
export type PartialCustomSubConfig = z.output<typeof PartialCustomSubConfigSchema>;
