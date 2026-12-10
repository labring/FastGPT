import { GET, POST } from '@/web/common/api/request';
import { normalizeArrayResponse, normalizeListResponse } from '@/web/common/api/readBoundary';
import { InvoiceStatusReadSchema } from '@fastgpt/global/support/wallet/bill/invoice/type';
import { BillTypeReadSchema, type InvoiceType } from '@fastgpt/global/support/wallet/bill/type';
import type { PaginationProps } from '@fastgpt/global/openapi/api';
import type {
  InvoiceRecordsResponseType,
  UnInvoiceListItemType,
  UnInvoiceListResponseType
} from '@fastgpt/global/openapi/support/wallet/bill/invoice/api';

export type invoiceBillDataType = UnInvoiceListItemType;

export const getInvoiceBillsList = async (): Promise<UnInvoiceListResponseType> => {
  const response = await GET<UnInvoiceListResponseType>({
    url: `/proApi/support/wallet/bill/invoice/unInvoiceList`
  });
  return normalizeArrayResponse(response, (item) => ({
    ...item,
    type: BillTypeReadSchema.parse(item.type)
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
  return normalizeListResponse(response, (item) => ({
    ...item,
    status: InvoiceStatusReadSchema.parse(item.status)
  }));
};
