import { NextAPI } from '@/service/middleware/entry';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { i18nT, parseI18nString } from '@fastgpt/global/common/i18n/utils';
import {
  RestoreExternalDatasetPluginBodySchema,
  RestoreExternalDatasetPluginResponseSchema,
  type RestoreExternalDatasetPluginResponseType
} from '@fastgpt/global/openapi/core/plugin/admin/externalDataset/api';
import {
  AdminAuditEventEnum,
  SYSTEM_ADMIN_AUDIT_TEAM_ID
} from '@fastgpt/global/support/user/audit/constants';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { getLocale } from '@fastgpt/service/common/middle/i18n';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  addAuditLog,
  resolvePersistentAdminAuditTmbId
} from '@fastgpt/service/support/user/audit/util';
import { authSystemAdmin } from '@fastgpt/service/support/permission/user/auth';
import { listExternalDatasetPlugins } from '@fastgpt/service/thirdProvider/fastgptPlugin/externalDataset';
import { restoreSystemPlugin } from '@fastgpt/service/thirdProvider/fastgptPlugin/lifecycle';

/** 管理员恢复已停用的第三方知识库插件（先校验类型归属），已有知识库自动恢复可用。 */
export async function handler(
  req: ApiRequestProps
): Promise<RestoreExternalDatasetPluginResponseType> {
  const authResult = await authSystemAdmin({ req });
  const { pluginId } = parseApiInput({
    req,
    bodySchema: RestoreExternalDatasetPluginBodySchema
  }).body;

  const lang = req.headers ? getLocale(req) : undefined;
  const installedPlugins = await listExternalDatasetPlugins({ lang, includeDisabled: true });
  const targetPlugin = installedPlugins.find((item) => item.pluginId === pluginId);
  if (!targetPlugin) {
    throw new UserConfigError(
      `External dataset plugin "${pluginId}" not found`,
      i18nT('dataset:external_dataset_plugin_unavailable')
    );
  }

  await restoreSystemPlugin(pluginId);

  if (authResult.tmbId) {
    const pluginName = parseI18nString(targetPlugin.name, lang) || pluginId;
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
        event: AdminAuditEventEnum.ADMIN_UPDATE_PLUGIN,
        params: { pluginName }
      });
    } catch (error) {
      getLogger(LogCategories.MODULE.PLUGIN.ADMIN).error(
        'Failed to audit external dataset plugin restore',
        { error, pluginId }
      );
    }
  }

  return RestoreExternalDatasetPluginResponseSchema.parse({ pluginId });
}

export default NextAPI(handler);
