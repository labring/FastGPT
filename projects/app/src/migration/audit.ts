import {
  type AdminAuditEventEnum,
  SYSTEM_ADMIN_AUDIT_TEAM_ID
} from '@fastgpt/global/support/user/audit/constants';
import {
  addAuditLog,
  resolvePersistentAdminAuditTmbId
} from '@fastgpt/service/support/user/audit/util';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';

/** 仅记录已入队的管理员操作；沿用系统审计隔离团队，审计异常不改变入队结果。 */
export async function auditMigrationRequest({
  actor,
  event,
  migrationId
}: {
  actor: { userId: string; tmbId: string };
  event:
    | AdminAuditEventEnum.ADMIN_START_SYSTEM_MIGRATION
    | AdminAuditEventEnum.ADMIN_RETRY_SYSTEM_MIGRATION;
  migrationId: string;
}) {
  try {
    const tmbId = await resolvePersistentAdminAuditTmbId({
      userId: actor.userId,
      fallbackTmbId: actor.tmbId
    });
    await addAuditLog({
      teamId: SYSTEM_ADMIN_AUDIT_TEAM_ID,
      tmbId,
      event,
      params: { migrationId }
    });
  } catch {
    getLogger(LogCategories.SYSTEM).error('Failed to audit migration request', {
      event,
      migrationId
    });
  }
}
