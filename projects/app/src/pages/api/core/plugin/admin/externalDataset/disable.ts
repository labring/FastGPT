import { NextAPI } from '@/service/middleware/entry';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { i18nT, parseI18nString } from '@fastgpt/global/common/i18n/utils';
import {
  DisableExternalDatasetPluginBodySchema,
  DisableExternalDatasetPluginResponseSchema,
  type DisableExternalDatasetPluginResponseType
} from '@fastgpt/global/openapi/core/plugin/admin/externalDataset/api';
import { AdminAuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { getLocale } from '@fastgpt/service/common/middle/i18n';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { countExternalDatasetsByPluginId } from '@fastgpt/service/core/dataset/externalDataset/service';
import { addAuditLogs } from '@fastgpt/service/support/user/audit/util';
import { authSystemAdmin } from '@fastgpt/service/support/permission/user/auth';
import { listExternalDatasetPlugins } from '@fastgpt/service/thirdProvider/fastgptPlugin/externalDataset';
import { disableSystemPlugin } from '@fastgpt/service/thirdProvider/fastgptPlugin/lifecycle';

/**
 * 管理员停用/卸载第三方知识库插件：
 * - 先校验目标 pluginId 确属 externalDataset 类型，防止跨类型误停工具或内容审查插件；
 * - 绝不级联删除已存在的用户知识库，仅返回当前受影响的引用数量供管理侧提示。
 */
export async function handler(
  req: ApiRequestProps
): Promise<DisableExternalDatasetPluginResponseType> {
  const authResult = await authSystemAdmin({ req });
  const { pluginId } = parseApiInput({
    req,
    bodySchema: DisableExternalDatasetPluginBodySchema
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

  const referencedDatasetCount = await countExternalDatasetsByPluginId(pluginId);
  await disableSystemPlugin(pluginId);

  if (authResult.teamId && authResult.tmbId) {
    const pluginName = parseI18nString(targetPlugin.name as any, lang) || pluginId;
    void addAuditLogs([
      {
        teamId: authResult.teamId,
        tmbId: authResult.tmbId,
        event: AdminAuditEventEnum.ADMIN_DELETE_PLUGIN,
        params: { pluginName }
      }
    ]);
  }

  return DisableExternalDatasetPluginResponseSchema.parse({
    pluginId,
    referencedDatasetCount
  });
}

export default NextAPI(handler);
