import { NextAPI } from '@/service/middleware/entry';
import {
  GetAdminExternalDatasetPluginListResponseSchema,
  type GetAdminExternalDatasetPluginListResponseType
} from '@fastgpt/global/openapi/core/plugin/admin/externalDataset/api';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { getLocale } from '@fastgpt/service/common/middle/i18n';
import { countExternalDatasetsByPluginIds } from '@fastgpt/service/core/dataset/externalDataset/service';
import {
  getExternalDatasetPluginOrder,
  sortExternalDatasetPlugins
} from '@fastgpt/service/core/dataset/externalDataset/plugins';
import { listExternalDatasetPlugins } from '@fastgpt/service/thirdProvider/fastgptPlugin/externalDataset';
import { authSystemAdmin } from '@fastgpt/service/support/permission/user/auth';

/** 管理员查看全部已安装（含已停用）第三方知识库插件及当前被引用的知识库数量。 */
export async function handler(
  req: ApiRequestProps
): Promise<GetAdminExternalDatasetPluginListResponseType> {
  await authSystemAdmin({ req });
  const lang = req.headers ? getLocale(req) : undefined;
  const [plugins, pluginOrder] = await Promise.all([
    listExternalDatasetPlugins({ lang, includeDisabled: true }),
    getExternalDatasetPluginOrder()
  ]);
  const orderedPlugins = sortExternalDatasetPlugins(plugins, pluginOrder);

  const counts = await countExternalDatasetsByPluginIds(
    orderedPlugins.map((plugin) => plugin.pluginId)
  );
  const list = orderedPlugins.map((plugin) => ({
    pluginId: plugin.pluginId,
    version: plugin.version,
    etag: plugin.etag,
    name: plugin.name,
    description: plugin.description,
    avatar: 'icon' in plugin ? (plugin as { icon?: string }).icon : undefined,
    installationStatus: plugin.installationStatus,
    referencedDatasetCount: counts.get(plugin.pluginId) ?? 0
  }));

  return GetAdminExternalDatasetPluginListResponseSchema.parse(list);
}

export default NextAPI(handler);
