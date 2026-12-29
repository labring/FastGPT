import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { UserError } from '@fastgpt/global/common/error/utils';
import { jsonRes } from '../response';
import { getClientIpFromRequest } from '../security/clientIp';
import type { NodeApiResponse, NodeHttpRequest } from '../../types/http';
import {
  checkIPRateLimit,
  ipRateLimitConfig,
  type IpRateLimitPolicy
} from '../rateLimit/interface/ip';

/** 按注册策略限制客户端 IP，可信代理解析和 HTTP 429 响应留在中间件。 */
export function useIPFrequencyLimit({ policy }: { policy: IpRateLimitPolicy }) {
  return async (req: NodeHttpRequest, res: NodeApiResponse) => {
    const ip = getClientIpFromRequest(req) ?? 'unknown';
    if (!(await checkIPRateLimit({ policy, ip }))) {
      const { limit, seconds } = ipRateLimitConfig[policy];
      return jsonRes(res, {
        code: 429,
        error: new UserError(
          ERROR_ENUM.tooManyRequest,
          `Too many request, request ${limit} times every ${seconds} seconds`
        )
      });
    }
  };
}
