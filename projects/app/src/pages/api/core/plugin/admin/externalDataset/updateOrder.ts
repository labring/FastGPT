import { NextAPI } from '@/service/middleware/entry';
import {
  UpdateExternalDatasetPluginOrderBodySchema,
  type UpdateExternalDatasetPluginOrderBodyType
} from '@fastgpt/global/openapi/core/plugin/admin/externalDataset/api';
import {
  AdminAuditEventEnum,
  SYSTEM_ADMIN_AUDIT_TEAM_ID
} from '@fastgpt/global/support/user/audit/constants';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { saveExternalDatasetPluginOrder } from '@fastgpt/service/core/dataset/externalDataset/service';
import { authSystemAdmin } from '@fastgpt/service/support/permission/user/auth';
import {
  addAuditLog,
  resolvePersistentAdminAuditTmbId
} from '@fastgpt/service/support/user/audit/util';

/** 管理员保存第三方知识库插件拖拽排序结果，并在落库成功后写入系统管理员操作审计。 */
export async function handler(
  req: ApiRequestProps<UpdateExternalDatasetPluginOrderBodyType>
): Promise<void> {
  const authResult = await authSystemAdmin({ req });
  const { pluginIds } = parseApiInput({
    req,
    bodySchema: UpdateExternalDatasetPluginOrderBodySchema
  }).body;

  const savedOrder = await saveExternalDatasetPluginOrder({
    pluginIds
  });

  if (authResult.tmbId) {
    try {
      const tmbId = authResult.userId
        ? await resolvePersistentAdminAuditTmbId({
            userId: authResult.userId,
            fallbackTmbId: authResult.tmbId
          })
        : authResult.tmbId;
      await addAuditLog({
        teamId: SYSTEM_ADMIN_AUDIT_TEAM_ID,
        tmbId,
        event: AdminAuditEventEnum.ADMIN_UPDATE_EXTERNAL_DATASET_ORDER,
        params: {
          pluginIds: savedOrder
        }
      });
    } catch (error) {
      getLogger(LogCategories.MODULE.PLUGIN.ADMIN).error(
        'Failed to audit external dataset plugin order update',
        { error, pluginIds: savedOrder }
      );
    }
  }
}

export default NextAPI(handler);
