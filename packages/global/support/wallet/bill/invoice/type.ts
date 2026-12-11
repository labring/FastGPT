import z from 'zod';
import { optionalFallbackEnum } from '../../../../common/zod/enum';
import { InvoiceStatusEnum } from './constants';

/** 发票状态读契约：合法数值原样保留，跨版本未知数值回退为 `undefined`，避免误判为申请中或已完成。 */
export const InvoiceStatusReadSchema = optionalFallbackEnum(InvoiceStatusEnum);

/** 团队发票抬头输入领域契约：供开票申请、抬头更新 OpenAPI 与 DAL 写契约共用单一事实源。 */
export const TeamInvoiceHeaderInputSchema = z.object({
  teamName: z.string().trim().min(1),
  unifiedCreditCode: z.string().trim().min(1),
  companyAddress: z.string().optional(),
  companyPhone: z.string().optional(),
  bankName: z.string().optional(),
  bankAccount: z.string().optional(),
  needSpecialInvoice: z.boolean(),
  contactPhone: z
    .string()
    .nullish()
    .transform((val) => (val?.trim() ? val.trim() : undefined)),
  emailAddress: z.string().email()
});

export type InvoiceFileInfo = {
  data: string; // base64 encoded file data
  mimeType: string;
  filename: string;
  size: number;
};
