import { assertOutLinkRateLimit } from '../../../common/rateLimit/interface/outLink';
import type {
  AuthOutLinkInitProps,
  AuthOutLinkLimitProps,
  AuthOutLinkResponse
} from '@fastgpt/global/support/outLink/api';
import { axios } from '../../../common/api/axios';
import { getSafeHttpErrorFields, getSafeHttpErrorLog } from '../../../common/api/httpError';
import { ApiHttpError } from '../../../common/http/apiError';
import { getLogger, LogCategories } from '../../../common/logger';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { OutLinkErrEnum } from '@fastgpt/global/common/error/code/outLink';
import { OutLinkQpmReadSchema, type OutLinkSchemaType } from '@fastgpt/global/support/outLink/type';
import { isServerConfigError, UserError } from '@fastgpt/global/common/error/utils';
import { OutLinkLimitError } from '@fastgpt/global/support/outLink/error';
import { S3_KEY_PATH_INVALID_CHARS } from '../../../common/s3/config/constants';

const logger = getLogger(LogCategories.MODULE.OUTLINK);

const SYSTEM_RESOURCE_ERROR_CODES = new Set(['EMFILE', 'ENFILE', 'ENOSPC', 'ENOMEM', 'ENOBUFS']);

/** 沿 error / cause / AggregateError.errors 链提取本机系统资源错误码，避免被 HTTP 日志白名单过滤后误归类为上游故障。 */
const getSystemResourceErrorCode = (error: unknown): string | undefined => {
  const visited = new Set<unknown>();
  const queue: unknown[] = [error];

  while (queue.length > 0 && visited.size < 32) {
    const current = queue.shift();
    if (typeof current !== 'object' || current === null || visited.has(current)) {
      continue;
    }
    visited.add(current);

    try {
      if (
        'code' in current &&
        typeof current.code === 'string' &&
        SYSTEM_RESOURCE_ERROR_CODES.has(current.code)
      ) {
        return current.code;
      }
      if ('cause' in current && current.cause !== undefined) {
        queue.push(current.cause);
      }
      if ('errors' in current && Array.isArray(current.errors)) {
        queue.push(...current.errors);
      }
    } catch {
      // 不可信错误对象的 getter 抛错时跳过当前节点，避免分类逻辑覆盖原异常。
    }
  }

  return undefined;
};

export type TokenAuthResponseType = {
  success: boolean;
  msg?: string;
  message?: string;
  data?: AuthOutLinkResponse;
};

export const authOutLinkInit = async ({
  tokenUrl,
  outLinkUid
}: AuthOutLinkInitProps): Promise<AuthOutLinkResponse> => {
  if (!tokenUrl) return { uid: outLinkUid };

  const getCustomAuthMessage = (payload: unknown): string | undefined => {
    if (typeof payload !== 'object' || payload === null) return undefined;
    if ('message' in payload && typeof payload.message === 'string' && payload.message.trim()) {
      return payload.message.trim();
    }
    if ('msg' in payload && typeof payload.msg === 'string' && payload.msg.trim()) {
      return payload.msg.trim();
    }
    return undefined;
  };

  /**
   * 外部鉴权 Hook 异常分类判定表：
   * 1. `ServerConfigError`（如实例级出站代理配置错误）→ 原样透传（500 / error）；
   * 2. `code` / `cause` 链命中本机系统资源耗尽（EMFILE/ENFILE/ENOSPC/ENOMEM/ENOBUFS）→
   *    返回仅保留结构化 `code` 的脱敏系统错误（500 / error，不泄露回调地址、访客 token 与上游载荷）；
   * 3. 上游 HTTP 4xx（response 优先，缺省回退 direct status）→ `OutLinkErrEnum.unAuthUser`（401 / 505003 / info）；
   * 4. 上游超时（504 / ECONNABORTED / ETIMEDOUT）→ `ApiHttpError(504)`（504 / warn）；
   * 5. 其余上游 5xx / 网络连通性故障（如 ECONNREFUSED）→ `ApiHttpError(502)`（502 / warn）。
   */
  const normalizeHookError = (error: unknown): unknown => {
    if (isServerConfigError(error)) {
      return error;
    }

    const systemResourceCode = getSystemResourceErrorCode(error);
    if (systemResourceCode) {
      return Object.assign(new Error(i18nT('common:api_error.request_failed')), {
        code: systemResourceCode
      });
    }

    const { status, code } = getSafeHttpErrorFields({
      error,
      statusSource: 'responseOrDirect'
    });
    if (status !== undefined && status >= 400 && status < 500) {
      return OutLinkErrEnum.unAuthUser;
    }

    // 原始 AxiosError 会携带回调地址、凭证 token 和上游头/正文，日志仅记录脱敏诊断摘要。
    logger.warn('OutLink init auth hook request failed', {
      error: getSafeHttpErrorLog(error)
    });

    const isTimeout = status === 504 || code === 'ECONNABORTED' || code === 'ETIMEDOUT';
    return isTimeout
      ? new ApiHttpError(504, i18nT('common:code_error.error_code.504'))
      : new ApiHttpError(502, i18nT('common:code_error.error_code.502'));
  };

  const data = await (async () => {
    try {
      const response = await axios<TokenAuthResponseType>({
        baseURL: tokenUrl,
        url: '/shareAuth/init',
        method: 'POST',
        data: {
          token: outLinkUid
        }
      });
      return response.data;
    } catch (error) {
      return Promise.reject(normalizeHookError(error));
    }
  })();

  if (data?.success !== true) {
    return Promise.reject(new UserError(OutLinkErrEnum.unAuthUser, getCustomAuthMessage(data)));
  }

  const uid = data?.data?.uid;
  if (
    !uid ||
    typeof uid !== 'string' ||
    Buffer.byteLength(uid) > 255 ||
    S3_KEY_PATH_INVALID_CHARS.test(uid)
  ) {
    return Promise.reject(new UserError('Invalid UID'));
  }

  return { uid };
};

const assertOutLinkQpmLimit = async (outLink: OutLinkSchemaType, uid: string) => {
  if (outLink.limit?.QPM === undefined) {
    return;
  }

  await assertOutLinkRateLimit({
    outLinkId: String(outLink._id),
    uid,
    limit: OutLinkQpmReadSchema.parse(outLink.limit.QPM)
  });
};

export async function authOutLinkLimit({
  outLink,
  outLinkUid,
  question,
  resolveQuestion
}: AuthOutLinkLimitProps & {
  resolveQuestion?: () => Promise<string>;
}): Promise<AuthOutLinkResponse> {
  if (!outLink.limit) {
    return { uid: outLinkUid };
  }

  //   expiredTime already to string
  if (outLink.limit.expiredTime && new Date(outLink.limit.expiredTime).getTime() < Date.now()) {
    return Promise.reject(new OutLinkLimitError('分享链接已过期'));
  }

  const maxUsagePoints = outLink.limit.maxUsagePoints ?? -1;
  if (maxUsagePoints > -1 && outLink.usagePoints >= maxUsagePoints) {
    return Promise.reject(new OutLinkLimitError('链接超出使用限制'));
  }

  await assertOutLinkQpmLimit(outLink, outLinkUid);

  // url auth. send request
  if (!outLink.limit.hookUrl) {
    return { uid: outLinkUid };
  }
  const effectiveQuestion = resolveQuestion ? await resolveQuestion() : question;
  try {
    const { data } = await axios<TokenAuthResponseType>({
      baseURL: outLink.limit.hookUrl,
      url: '/shareAuth/start',
      method: 'POST',
      data: {
        token: outLinkUid,
        question: effectiveQuestion
      }
    });

    if (data?.success !== true) {
      return Promise.reject(new UserError(data?.message || data?.msg || '身份校验失败'));
    }

    return { uid: data?.data?.uid || outLinkUid };
  } catch {
    return Promise.reject(new UserError('身份校验失败'));
  }
}
