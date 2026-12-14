import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import { AdminAuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { auditMigrationRequest } from '@/migration/audit';
import { respondSystemMigrationDependencyError } from '@/migration/error';
import {
  StartSystemMigrationBodySchema,
  type StartSystemMigrationBody
} from '@fastgpt/global/migration/schema';
import { startManualSystemMigration } from '@/migration/service';
import { wakeSystemMigrationRunner } from '@/migration/runner';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { authSystemAdmin } from '@fastgpt/service/support/permission/user/auth';
import { NextAPI } from '@/service/middleware/entry';

/** Root 管理员确认执行条件后，将 waiting 手动任务放入串行队列。 */
async function handler(
  req: ApiRequestProps<StartSystemMigrationBody>,
  res: ApiResponseType
): Promise<void> {
  const actor = await authSystemAdmin({ req });
  const { migrationId } = parseApiInput({
    req,
    bodySchema: StartSystemMigrationBodySchema
  }).body;

  try {
    await startManualSystemMigration(migrationId);
  } catch (error) {
    respondSystemMigrationDependencyError(res, error);
    return;
  }
  // waiting 不保留后台扫描器；入队成功后立即唤醒本节点 runner。
  wakeSystemMigrationRunner();
  await auditMigrationRequest({
    actor,
    migrationId,
    event: AdminAuditEventEnum.ADMIN_START_SYSTEM_MIGRATION
  });
}

export default NextAPI(handler);
