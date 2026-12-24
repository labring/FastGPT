import type { PaginationProps } from '@fastgpt/global/openapi/api';

/** 页码控件仍传 pageNum，发送位置分页请求前保留筛选字段并移除页码。 */
export const toOffsetParams = <T extends PaginationProps>({
  pageNum = 1,
  offset,
  pageSize,
  ...filters
}: T) => ({ ...filters, offset: offset ?? (pageNum - 1) * pageSize, pageSize });
