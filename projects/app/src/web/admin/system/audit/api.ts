import { POST } from '@/web/admin/common/request';
import type { PaginationProps, PaginationResponse } from '@fastgpt/global/openapi/api';
import type {
  AdminAuditFilterType,
  AdminAuditListItemType
} from '@fastgpt/global/openapi/admin/system/audit/api';

/** 管理员审计列表与导出共用同一筛选合约，分页参数仅在列表请求中附加。 */
export const getOperationLogs = (props: PaginationProps<AdminAuditFilterType>) =>
  POST<PaginationResponse<AdminAuditListItemType>>({
    url: '/proApi/admin/system/audit/list',
    data: props
  });
