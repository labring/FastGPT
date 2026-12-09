import { getAdminPluginList } from '@/service/admin/data';
import { createAdminApiHandler } from '@/service/admin/handler';

/* ============================================================================
 * API: 获取 Marketplace 管理后台全量插件列表与下载概览
 * Route: GET /api/admin/plugins
 * Method: GET
 * Description: 需 official AUTH_TOKEN 鉴权，返回全类型插件、版本列表与下载统计
 * Tags: ['Plugin', 'Marketplace', 'Admin']
 * ============================================================================ */

export default createAdminApiHandler({
  method: 'GET',
  handler: async () => getAdminPluginList()
});
