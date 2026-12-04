import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { AdminPluginDetailQuerySchema, AdminPluginDetailResponseSchema } from '@/global/admin/type';
import { getAdminPluginDetail } from '@/service/admin/data';
import { AdminHttpError, createAdminApiHandler } from '@/service/admin/handler';

/* ============================================================================
 * API: 获取 Marketplace 管理后台单个插件的详细内容与版本列表
 * Route: GET /api/admin/plugin/detail
 * Method: GET
 * Description: 需 official AUTH_TOKEN 鉴权，返回指定插件版本的完整 manifest 与下载趋势
 * ============================================================================ */

export default createAdminApiHandler({
  method: 'GET',
  invalidInputMessage: 'Invalid query parameters',
  handler: async (req) => {
    const { query } = parseApiInput({
      req,
      querySchema: AdminPluginDetailQuerySchema
    });

    const detail = await getAdminPluginDetail(query);
    if (!detail) {
      throw new AdminHttpError(404, 'Plugin not found');
    }

    return AdminPluginDetailResponseSchema.parse(detail);
  }
});
