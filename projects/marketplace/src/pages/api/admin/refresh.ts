import { AdminRefreshResponseSchema } from '@/global/admin/type';
import { createAdminApiHandler } from '@/service/admin/handler';
import { refreshToolList } from '@/service/tool/data';

/* ============================================================================
 * API: 刷新 Marketplace 插件列表缓存
 * Route: POST /api/admin/refresh
 * Method: POST
 * Description: 需 official AUTH_TOKEN 鉴权，立即清空前台工具缓存与仓储索引缓存
 * Tags: ['Plugin', 'Marketplace', 'Admin']
 * ============================================================================ */

export default createAdminApiHandler({
  method: 'POST',
  handler: async () => {
    await refreshToolList();
    return AdminRefreshResponseSchema.parse({
      message: 'ok'
    });
  }
});
