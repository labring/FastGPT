import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { defineRateLimitInterface } from '../core';
import { RateLimitSceneEnum } from '../type';

export type FileUrlInferRateLimitParams =
  | {
      type: 'user';
      userId: string;
    }
  | {
      type: 'outLink';
      outLinkId: string;
      ip: string;
    };

const FILE_URL_INFER_RATE_LIMIT = {
  limit: 10,
  windowSeconds: 60
} as const;

const fileUrlInferRateLimit = defineRateLimitInterface<FileUrlInferRateLimitParams>({
  scene: RateLimitSceneEnum.File,
  policy: 'infer-url',
  // 探测接口会触发服务端外网请求且前端可静默降级为通用图标，Redis 故障时必须 fail-closed。
  failureMode: 'closed',
  getKeySegments: (params) =>
    params.type === 'user'
      ? ['user', params.userId]
      : ['out-link', params.outLinkId, 'ip', params.ip],
  getLimit: () => FILE_URL_INFER_RATE_LIMIT.limit,
  getWindowSeconds: () => FILE_URL_INFER_RATE_LIMIT.windowSeconds,
  createError: () => ERROR_ENUM.tooManyRequest
});

/**
 * 限制单个用户或匿名外链访客探测外部文件 URL 元数据的频率（每分钟最多 10 次）。
 * 超限时抛出统一请求频繁错误。
 */
export const assertFileUrlInferRateLimit = fileUrlInferRateLimit.assert;
