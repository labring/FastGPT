import type { NextApiRequest, NextApiResponse } from 'next';
import { getZodParseErrorInputSource } from '@fastgpt/service/common/zod/requestParseError';
import { isOfficialToken } from '../auth';
import { getLogger, LogCategories } from '../logger';

const logger = getLogger(LogCategories.MODULE.API);

export class AdminHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'AdminHttpError';
    this.status = status;
  }
}

const sendJson = (res: NextApiResponse, code: number, data: unknown, message?: string) => {
  res.status(code).json(
    message
      ? {
          code,
          message
        }
      : {
          code,
          data
        }
  );
};

/**
 * Marketplace 管理端 API 统一包装器：
 * - 强制校验 HTTP Method 与 Official AUTH_TOKEN（fail-closed）
 * - 禁止响应缓存（Cache-Control: no-store），不对外设置通配 CORS
 * - 统一处理 Zod 入参错误（400）、业务状态码错误与 500 结构化错误日志（不记录请求头敏感信息）
 */
export const createAdminApiHandler = ({
  method,
  invalidInputMessage = 'Invalid request parameters',
  handler
}: {
  method: 'GET' | 'POST';
  invalidInputMessage?: string;
  handler: (req: NextApiRequest, res: NextApiResponse) => Promise<unknown>;
}) => {
  return async function adminApiHandler(req: NextApiRequest, res: NextApiResponse) {
    try {
      res.setHeader('Cache-Control', 'no-store');

      if (req.method !== method) {
        res.setHeader('Allow', method);
        return sendJson(res, 405, null, 'Method not allowed');
      }

      if (!isOfficialToken(req.headers['authorization'])) {
        return sendJson(res, 401, null, 'Unauthorized');
      }

      const data = await handler(req, res);
      if (res.writableFinished) return;

      return sendJson(res, 200, data);
    } catch (error) {
      if (error instanceof AdminHttpError) {
        return sendJson(res, error.status, null, error.message);
      }

      if (getZodParseErrorInputSource(error)) {
        return sendJson(res, 400, null, invalidInputMessage);
      }

      logger.error('Marketplace admin API error', {
        method: req.method,
        url: req.url,
        error
      });

      // 详细错误已写入服务端日志，响应体统一返回通用提示，避免向调用方泄露数据库或对象存储内部细节。
      return sendJson(res, 500, null, 'Internal Server Error');
    }
  };
};
