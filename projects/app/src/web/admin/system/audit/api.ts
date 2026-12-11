import { POST } from '@/web/admin/common/request';
import { normalizeListResponse } from '@/web/common/api/readBoundary';
import { normalizeSourceMember } from '@/web/support/user/team/readBoundary';
import type { PaginationProps, PaginationResponse } from '@fastgpt/global/openapi/api';
import type {
  AdminAuditFilterType,
  AdminAuditListItemType
} from '@fastgpt/global/openapi/admin/system/audit/api';
import {
  AdminAuditEventReadSchema,
  normalizeAuditListResources
} from '@fastgpt/global/support/user/audit/type';

/** 管理员审计列表与导出共用同一筛选合约，分页参数仅在列表请求中附加；读边界归一化跨版本枚举与资源。 */
export const getOperationLogs = async (
  props: PaginationProps<AdminAuditFilterType>
): Promise<PaginationResponse<AdminAuditListItemType>> => {
  const response = await POST<PaginationResponse<AdminAuditListItemType>>({
    url: '/proApi/admin/system/audit/list',
    data: props
  });

  // 通用 HTTP 客户端直接返回 JSON 业务体，在前端读边界运行共享读契约防止滚动升级期未知事件/资源类型击穿页面。
  return normalizeListResponse(response, (item) => {
    const { resources: rawResources, ...rest } = item;
    const resources = normalizeAuditListResources(rawResources);
    return {
      ...rest,
      sourceMember: normalizeSourceMember(item.sourceMember, 'admin audit sourceMember'),
      event: AdminAuditEventReadSchema.parse(item.event),
      ...(resources !== undefined ? { resources } : {})
    };
  });
};
