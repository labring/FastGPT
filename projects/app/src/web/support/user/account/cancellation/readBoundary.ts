import { assertResponseObject } from '@/web/common/api/readBoundary';
import { TeamAccountCancellationStatusReadSchema } from '@fastgpt/global/support/user/account/cancellation/type';

/**
 * 归一化账号/团队注销公开摘要：校验对象结构，保留其余字段并将跨版本未知状态安全降级为 `'unknown'`。
 */
export const normalizeAccountCancellationSummary = <T extends { status: unknown }>(
  summary: T,
  label: string
) => {
  const validSummary = assertResponseObject(summary, label);
  return {
    ...validSummary,
    status: TeamAccountCancellationStatusReadSchema.parse(validSummary.status)
  };
};
