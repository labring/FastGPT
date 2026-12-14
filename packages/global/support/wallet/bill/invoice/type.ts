import { optionalFallbackEnum } from '../../../../common/zod/enum';
import { InvoiceStatusEnum } from './constants';

/** 发票状态读契约：合法数值原样保留，跨版本未知数值回退为 `undefined`，避免误判为申请中或已完成。 */
export const InvoiceStatusReadSchema = optionalFallbackEnum(InvoiceStatusEnum);

export type InvoiceFileInfo = {
  data: string; // base64 encoded file data
  mimeType: string;
  filename: string;
  size: number;
};
