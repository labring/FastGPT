import { StandardSubLevelEnum, SubModeEnum, SubTypeEnum } from '../sub/constants';
import { BillPayWayEnum, BillStatusEnum, BillTypeEnum } from './constants';
import type { TeamInvoiceHeaderType } from '../../user/team/type';
import z from 'zod';
import { ObjectIdSchema } from '../../../common/type/mongo';
import { NumSchema } from '../../../common/zod';
import { fallbackEnum } from '../../../common/zod/enum';

/** 账单类型读契约：合法值原样保留，跨版本未知类型回退为 `'unknown'`，供待开票与列表读路径共用。 */
export const BillTypeReadSchema = fallbackEnum(BillTypeEnum);
export type BillTypeRead = z.infer<typeof BillTypeReadSchema>;

export const BillSchema = z.object({
  _id: ObjectIdSchema.meta({ description: '订单 ID' }),
  teamId: ObjectIdSchema.meta({ description: '团队 ID' }),
  tmbId: ObjectIdSchema.meta({ description: '团队成员 ID' }),
  createTime: z.coerce.date().meta({ description: '创建时间' }),
  orderId: z.string().meta({ description: '订单 ID' }),
  status: z.enum(BillStatusEnum).meta({ description: '订单状态' }),
  type: z.enum(BillTypeEnum).meta({ description: '订单类型' }),
  price: z.number().meta({ description: '价格' }),
  couponId: ObjectIdSchema.optional().meta({
    description: '优惠券 ID'
  }),
  hasInvoice: z.boolean().optional().meta({ description: '是否已开发票' }),
  paidAmount: NumSchema.optional().meta({ description: '实际支付金额' }),
  metadata: z
    .object({
      payWay: z.enum(BillPayWayEnum).meta({ description: '支付方式' }),
      subMode: z.enum(SubModeEnum).optional().meta({ description: '订阅周期' }),
      standSubLevel: z.enum(StandardSubLevelEnum).optional().meta({ description: '订阅等级' }),
      month: NumSchema.nonnegative().optional().meta({ description: '月数' }),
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
  metadata: BillSchema.shape.metadata.partial().passthrough()
});
export type AdminPayBillItemType = z.infer<typeof AdminPayBillItemSchema>;

export type ChatNodeUsageType = {
  inputTokens?: number;
  outputTokens?: number;
  /** 包含在 inputTokens 中的缓存读取量。 */
  cacheReadTokens?: number;
  /** 包含在 inputTokens 中的缓存创建量。 */
  cacheCreationTokens?: number;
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
