import { AdminPluginsListResponseSchema } from '@/global/admin/type';
import { getAdminPluginList } from '@/service/admin/data';
import { createAdminApiHandler } from '@/service/admin/handler';

/* ============================================================================
 * API: 获取 Marketplace 管理后台全量插件列表与下载概览
 * Route: GET /api/admin/plugins
 * Method: GET
 * Description: 需 official AUTH_TOKEN 鉴权，返回全类型插件、版本列表与下载统计
 * ============================================================================ */

export default createAdminApiHandler({
  method: 'GET',
  handler: async () => {
    const result = await getAdminPluginList();
    return AdminPluginsListResponseSchema.parse(result);
  }
});
