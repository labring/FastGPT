import { GET, POST } from '@/web/common/api/request';
import { InvoiceStatusReadSchema } from '@fastgpt/global/support/wallet/bill/invoice/type';
import type { InvoiceType } from '@fastgpt/global/support/wallet/bill/type';
import type { PaginationProps } from '@fastgpt/global/openapi/api';
import {
  UnInvoiceListItemSchema,
  type InvoiceRecordsResponseType,
  type UnInvoiceListItemType,
  type UnInvoiceListResponseType
} from '@fastgpt/global/openapi/support/wallet/bill/invoice/api';

export type invoiceBillDataType = UnInvoiceListItemType;

export const getInvoiceBillsList = async (): Promise<UnInvoiceListResponseType> => {
  const response = await GET<UnInvoiceListResponseType>({
    url: `/proApi/support/wallet/bill/invoice/unInvoiceList`
  });
  return response.map((item) => ({
    ...item,
    type: UnInvoiceListItemSchema.shape.type.parse(item.type)
  }));
};

export const submitInvoice = (data: InvoiceType) =>
  POST({ url: `/proApi/support/wallet/bill/invoice/submit`, data });

export const getInvoiceRecords = async (
  data: PaginationProps
): Promise<InvoiceRecordsResponseType> => {
  const response = await POST<InvoiceRecordsResponseType>({
    url: `/proApi/support/wallet/bill/invoice/records`,
    data
  });
  return {
    ...response,
    list: response.list.map((item) => ({
      ...item,
      status: InvoiceStatusReadSchema.parse(item.status)
    }))
  };
};
