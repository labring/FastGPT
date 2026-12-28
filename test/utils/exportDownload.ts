import type { NextApiHandler } from '@fastgpt/next/type';
import { GetDownloadTicketDatasetCollectionsResponseSchema } from '@fastgpt/global/openapi/core/dataset/collection/batchDownloadApi';
import { isApiHttpError } from '@fastgpt/service/common/http/apiError';

/** 走真实签票和消费，适配公共 NextAPI 测试入口和直接调用 handler 的套件。 */
export function withDownloadTicket(sign: NextApiHandler, download: NextApiHandler): NextApiHandler {
  return async (req, res) => {
    const result = await sign(
      { ...req, method: 'POST', query: {}, body: { ...req.query, ...req.body } },
      res
    );
    if (result && typeof result === 'object' && 'error' in result) {
      if (isApiHttpError(result.error)) {
        res
          .status(result.error.statusCode)
          .json({ code: result.error.statusCode, message: result.error.message });
      }
      return result;
    }
    const { ticket } = GetDownloadTicketDatasetCollectionsResponseSchema.parse(
      result && typeof result === 'object' && 'data' in result ? result.data : result
    );
    return download({ ...req, method: 'GET', query: { ticket }, body: undefined }, res);
  };
}
