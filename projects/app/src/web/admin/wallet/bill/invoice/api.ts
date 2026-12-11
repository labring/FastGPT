import { POST } from '@/web/admin/common/request';
import { normalizeListResponse } from '@/web/common/api/readBoundary';
import { InvoiceStatusReadSchema } from '@fastgpt/global/support/wallet/bill/invoice/type';
import type {
  InvoiceListBodyType,
  InvoiceListResponseType
} from '@fastgpt/global/openapi/admin/wallet/bill/invoice/api';

export const getInvoiceList = async (
  data: Partial<InvoiceListBodyType>
): Promise<InvoiceListResponseType> => {
  const response = await POST<InvoiceListResponseType>({
    url: '/proApi/admin/wallet/bill/invoice/list',
    data,
    config: {
      maxQuantity: 1
    }
  });
  return normalizeListResponse(response, (item) => ({
    ...item,
    status: InvoiceStatusReadSchema.parse(item.status)
  }));
};

export const finishInvoice = (data: FormData) =>
  POST({
    url: '/proApi/admin/wallet/bill/invoice/finish',
    data,
    config: {
      timeout: 600000
    }
  });

export const getInvoiceDownloadUrl = (invoiceId: string) =>
  `/api/proApi/admin/wallet/bill/invoice/downloadFile?id=${encodeURIComponent(invoiceId)}`;
