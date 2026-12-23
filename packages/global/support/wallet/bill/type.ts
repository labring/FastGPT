import type { UsageItemTypeEnum } from '../usage/constants';
import { StandardSubLevelEnum, SubModeEnum } from '../sub/constants';
import { BillPayWayEnum, BillStatusEnum, BillTypeEnum } from './constants';
import type { TeamInvoiceHeaderType } from '../../user/team/type';
import z from 'zod';
import { ObjectIdSchema } from '../../../common/type/mongo';
import { NumSchema, optionalEmptyToUndefined, optionalNullToUndefined } from '../../../common/zod';
import { fallbackEnum, optionalFallbackEnum, strictEnum } from '../../../common/zod/enum';

/** 账单类型读契约：合法值原样保留，跨版本未知类型回退为 `'unknown'`，供待开票与列表读路径共用。 */
export const BillTypeReadSchema = fallbackEnum(BillTypeEnum);
export type BillTypeRead = z.infer<typeof BillTypeReadSchema>;

export const BillTypeWriteSchema = strictEnum(BillTypeEnum, {
  reason: '订单类型决定支付结算路由与列表筛选语义，不可静默降级'
});

/** 订单状态读契约：合法值原样保留，跨版本未知状态回退为 `'unknown'`。 */
export const BillStatusReadSchema = fallbackEnum(BillStatusEnum);
export type BillStatusRead = z.infer<typeof BillStatusReadSchema>;

export const BillStatusWriteSchema = strictEnum(BillStatusEnum, {
  reason: '订单状态决定支付流转与管理端筛选语义，不可静默降级'
});

/** 支付方式读契约：合法值原样保留，跨版本未知支付方式回退为 `'unknown'`。 */
export const BillPayWayReadSchema = fallbackEnum(BillPayWayEnum);
export type BillPayWayRead = z.infer<typeof BillPayWayReadSchema>;

export const BillPayWayWriteSchema = strictEnum(BillPayWayEnum, {
  reason: '支付方式决定下单与切换支付渠道调用，非法值须返回 400'
});

export const BillSchema = z.object({
  _id: ObjectIdSchema.meta({ description: '订单 ID' }),
  teamId: ObjectIdSchema.meta({ description: '团队 ID' }),
  tmbId: ObjectIdSchema.meta({ description: '团队成员 ID' }),
  createTime: z.coerce.date().meta({ description: '创建时间' }),
  orderId: z.string().meta({ description: '订单 ID' }),
  status: BillStatusReadSchema.meta({ description: '订单状态' }),
  type: BillTypeReadSchema.meta({ description: '订单类型' }),
  price: z.number().meta({ description: '价格' }),
  couponId: ObjectIdSchema.optional().meta({
    description: '优惠券 ID'
  }),
  hasInvoice: z.boolean().optional().meta({ description: '是否已开发票' }),
  paidAmount: optionalEmptyToUndefined(NumSchema).meta({ description: '实际支付金额' }),
  metadata: z
    .object({
      payWay: optionalFallbackEnum(BillPayWayEnum).meta({ description: '支付方式' }),
      subMode: optionalFallbackEnum(SubModeEnum).meta({ description: '订阅周期' }),
      standSubLevel: optionalFallbackEnum(StandardSubLevelEnum).meta({ description: '订阅等级' }),
      month: optionalEmptyToUndefined(NumSchema.nonnegative()).meta({ description: '月数' }),
      datasetSize: z.number().optional().meta({ description: '数据集大小' }),
      extraPoints: z.number().optional().meta({ description: '额外积分' }),
      activitySource: z.literal('enterpriseAuth').optional().meta({ description: '活动赠送来源' }),
      taskId: z.string().optional().meta({ description: '企业认证任务 ID' }),
      durationDay: z.number().optional().meta({ description: '权益发放天数' }),
      totalPoints: z.number().optional().meta({ description: '权益发放积分数' }),
      grantedPlanCount: z.number().optional().meta({ description: '权益发放套餐数' })
    })
    .meta({ description: '元数据' }),
  refundData: z
    .object({
      amount: z.number().meta({ description: '退款金额' }),
      refundId: z.string().meta({ description: '退款 ID' }),
      refundTime: z.coerce.date().meta({ description: '退款时间' })
    })
    .optional()
    .meta({ description: '退款数据' })
});
export type BillSchemaType = z.infer<typeof BillSchema>;

/** 管理端支付订单读契约领域基准：附带支付成员用户名并兼容历史稀疏元数据，供 DAL 与管理端 OpenAPI 共用。 */
export const AdminPayBillItemSchema = BillSchema.extend({
  username: z.string(),
  metadata: BillSchema.shape.metadata
    .extend({
      activitySource: optionalNullToUndefined(z.string()).meta({
        description: '活动赠送来源'
      })
    })
    .partial()
    .passthrough(),
  refundData: optionalNullToUndefined(z.record(z.string(), z.unknown())).meta({
    description: '退款数据'
  })
});
export type AdminPayBillItemType = z.infer<typeof AdminPayBillItemSchema>;

export type ModelCallUsage = {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
};

export type ChatNodeUsageType = ModelCallUsage & {
  /** 单次模型调用明细。仅用于内部传递，结算前展开。 */
  calls?: (ModelCallUsage & { totalPoints: number })[];
  itemType?: UsageItemTypeEnum;
  multipleModels?: true;
  summaryId?: string;
  appId?: string;
  toolId?: string;
  datasetId?: string;
  totalPoints: number;
  moduleName: string;
  modelId?: string;
  pages?: number;
};

export type InvoiceType = {
  amount: number;
  billIdList: string[];
} & TeamInvoiceHeaderType;

export type InvoiceSchemaType = {
  _id: string;
  teamId: string;
  status: 1 | 2;
  createTime: Date;
  finishTime?: Date;
  file?: Buffer;
} & InvoiceType;

export type AIPointsPriceOption = {
  type: 'points';
  points: number;
};

export type DatasetPriceOption = {
  type: 'dataset';
  size: number;
  month: number;
};

export type PriceOption = AIPointsPriceOption | DatasetPriceOption;
