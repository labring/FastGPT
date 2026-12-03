import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { isOfficialToken } from '@/service/auth';
import { refreshToolList } from '@/service/tool/data';

export type AdminRefreshQuery = {};
export type AdminRefreshBody = {};
export type AdminRefreshResponse = {};

async function handler(
  req: ApiRequestProps<AdminRefreshBody, AdminRefreshQuery>,
  res: ApiResponseType<any>
): Promise<AdminRefreshResponse> {
  if (!isOfficialToken(req.headers['authorization'])) {
    res.status(401).json({
      code: 401,
      message: 'Unauthorized'
    });
    return {};
  }
  await refreshToolList();
  return {
    message: 'ok'
  };
}
export default NextAPI(handler);
