import { POST } from '@/web/common/api/request';
import { normalizeListResponse } from '@/web/common/api/readBoundary';
import { normalizeSourceMember } from '../readBoundary';
import type { PaginationProps, PaginationResponse } from '@fastgpt/global/openapi/api';
import type {
  AuditFilterType,
  AuditListItemType
} from '@fastgpt/global/openapi/support/user/team/audit/api';
import {
  normalizeAuditListResources,
  TeamAuditEventReadSchema,
  TeamAuditScopeReadSchema
} from '@fastgpt/global/support/user/audit/type';

/** 列表与导出使用同一份筛选合约，分页只在列表请求中附加；读边界归一化跨版本枚举与资源。 */
export const getOperationLogs = async (
  props: PaginationProps<AuditFilterType>
): Promise<PaginationResponse<AuditListItemType>> => {
  const response = await POST<PaginationResponse<AuditListItemType>>({
    url: '/proApi/support/user/team/audit/list',
    data: props
  });

  // 通用 HTTP 客户端直接返回 JSON 业务体，在前端读边界运行共享读契约防止滚动升级期未知事件/作用域/资源类型击穿页面。
  return normalizeListResponse(response, (item) => {
    const { scope: rawScope, resources: rawResources, ...rest } = item;
    const scope =
      rawScope === undefined || rawScope === null
        ? undefined
        : TeamAuditScopeReadSchema.parse(rawScope);
    const resources = normalizeAuditListResources(rawResources);
    return {
      ...rest,
      sourceMember: normalizeSourceMember(item.sourceMember, 'audit sourceMember'),
      ...(item.transferTargetMember !== undefined
        ? {
            transferTargetMember: normalizeSourceMember(
              item.transferTargetMember,
              'audit transferTargetMember'
            )
          }
        : {}),
      ...(scope !== undefined ? { scope } : {}),
      event: TeamAuditEventReadSchema.parse(item.event),
      ...(resources !== undefined ? { resources } : {})
    };
  });
};
