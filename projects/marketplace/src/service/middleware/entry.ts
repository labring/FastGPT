import type { NextApiResponse } from 'next';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { getZodParseErrorInputSource } from '@fastgpt/service/common/zod/requestParseError';
import { getLogger, LogCategories } from '../logger';

const logger = getLogger(LogCategories.MODULE.API);

export type NextApiHandler<T = any> = (
  req: ApiRequestProps,
  res: NextApiResponse<T>
) => unknown | Promise<unknown>;

const getErrorStatusCode = (error: unknown): number => {
  if (
    typeof error === 'object' &&
    error !== null &&
    'status' in error &&
    typeof error.status === 'number' &&
    Number.isInteger(error.status) &&
    error.status >= 400 &&
    error.status < 600
  ) {
    return error.status;
  }
  return 500;
};

const canWriteJsonResponse = (res: NextApiResponse) =>
  !res.headersSent && !res.writableFinished && !res.destroyed;

/**
 * Marketplace 专用的轻量级 API 包装器
 * 避免引入主应用中的 MongoDB 和认证相关依赖
 */
export const NextAPI = (...handlers: NextApiHandler[]): NextApiHandler => {
  return async function api(req: ApiRequestProps, res: NextApiResponse) {
    try {
      // 设置 CORS 头
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

      if (req.method === 'OPTIONS') {
        res.status(200).end();
        return;
      }

      let response = null;
      for await (const handler of handlers) {
        response = await handler(req, res);
        if (res.headersSent || res.writableFinished || res.destroyed) {
          break;
        }
      }

      // 如果响应还未结束且尚未发送流式响应头，返回 JSON 格式
      if (canWriteJsonResponse(res)) {
        res.status(200).json({
          code: 200,
          data: response
        });
      }
    } catch (error) {
      if (getZodParseErrorInputSource(error)) {
        if (canWriteJsonResponse(res)) {
          res.status(400).json({
            code: 400,
            message: error instanceof Error ? error.message : 'Invalid request parameters'
          });
        }
        return;
      }

      const statusCode = getErrorStatusCode(error);
      if (statusCode >= 500) {
        logger.error('Marketplace API Error', { error });
      }

      if (canWriteJsonResponse(res)) {
        res.status(statusCode).json({
          code: statusCode,
          message: error instanceof Error ? error.message : 'Internal Server Error'
        });
      }
    }
  };
};
