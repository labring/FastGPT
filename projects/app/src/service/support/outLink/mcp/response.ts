import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { ERROR_RESPONSE } from '@fastgpt/global/common/error/errorCode';
import { OutLinkLimitError } from '@fastgpt/global/support/outLink/error';
import { getSafeHttpErrorLog } from '@fastgpt/service/common/api/httpError';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { getZodParseErrorInputSource } from '@fastgpt/service/common/zod/requestParseError';

const logger = getLogger(LogCategories.MODULE.MCP.APP);

const getRegisteredError = (error: unknown) => {
  const code = getZodParseErrorInputSource(error)
    ? CommonErrEnum.invalidParams
    : error instanceof Error
      ? error.message
      : error;
  return typeof code === 'string' && Object.hasOwn(ERROR_RESPONSE, code)
    ? ERROR_RESPONSE[code]
    : undefined;
};

/** 公开端点只展示登记过的业务文案与渠道限额拒绝。 */
export const getMcpOutLinkPublicError = (error: unknown) =>
  error instanceof OutLinkLimitError ? error.message : getRegisteredError(error)?.message;

/** SSE 转发接口使用统一 HTTP 错误信封，内部异常原文留在服务端边界。 */
export const withMcpOutLinkApiErrors = async <T>(run: () => Promise<T>): Promise<T> => {
  try {
    return await run();
  } catch (error) {
    if (error instanceof OutLinkLimitError) throw error;
    const registeredError = getRegisteredError(error);
    if (registeredError) throw registeredError.statusText;

    logger.error('OutLink MCP operation failed', { error: getSafeHttpErrorLog(error) });
    throw new Error('Internal server error');
  }
};
