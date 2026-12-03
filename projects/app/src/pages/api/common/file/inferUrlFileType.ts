import path from 'node:path';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { ChatFileTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  InferUrlFileTypeBodySchema,
  InferUrlFileTypeResponseSchema,
  type InferUrlFileTypeBody,
  type InferUrlFileTypeResponse
} from '@fastgpt/global/openapi/common/file/api';
import { classifyUrlMediaType } from '@fastgpt/service/common/file/classification';
import {
  assertFileUrlInferRateLimit,
  type FileUrlInferRateLimitParams
} from '@fastgpt/service/common/rateLimit/interface/file';
import { getTrustedClientIpFromRequest } from '@fastgpt/service/common/security/clientIp';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { authCert } from '@fastgpt/service/support/permission/auth/common';
import { authOutLink } from '@fastgpt/service/support/permission/publish/authChat';
import { getUserIdByTmbId } from '@fastgpt/service/support/user/team/utils';

/**
 * 校验调用身份并执行用户级限流后，由服务端安全探测外部 HTTP(S) 链接的文件类型与文件名。
 * 复用 classifyUrlMediaType 的 SSRF、重定向与域名白名单校验，不向外暴露终端用户 IP。
 */
async function handler(
  req: ApiRequestProps<InferUrlFileTypeBody>
): Promise<InferUrlFileTypeResponse> {
  // 1. 校验请求入参（仅允许 http/https 绝对 URL）。
  const { url, outLinkAuthData } = parseApiInput({
    req,
    bodySchema: InferUrlFileTypeBodySchema
  }).body;

  // 2. 鉴权并解析用户级限流主体：登录用户和受保护外链按 userId，匿名外链按 outLinkId + 客户端 IP。
  const rateLimitParams = await (async (): Promise<FileUrlInferRateLimitParams> => {
    if (outLinkAuthData) {
      const { outLinkConfig, uid } = await authOutLink({ ...outLinkAuthData, req });
      if (!outLinkConfig.allowAnonymous) {
        const userId = await getUserIdByTmbId(uid);
        return { type: 'user', userId };
      }

      return {
        type: 'outLink',
        outLinkId: String(outLinkConfig._id),
        ip: getTrustedClientIpFromRequest(req) ?? 'unknown'
      };
    }

    const { userId, tmbId } = await authCert({ req, authToken: true });
    return { type: 'user', userId: String(userId || tmbId) };
  })();

  // 3. 在发起任何外部探测前执行 1 分钟 10 次的限流校验。
  await assertFileUrlInferRateLimit(rateLimitParams);

  // 4. 通过服务端安全分类探测类型；仅在识别出明确扩展名时返回 filename，避免用无后缀路径覆盖显示名。
  const classified = await classifyUrlMediaType({ url });
  const type =
    classified?.type && classified.type !== ChatFileTypeEnum.file
      ? classified.type
      : ChatFileTypeEnum.unknown;
  const candidateFilename =
    classified?.filename ||
    (classified?.name && classified.name !== url ? classified.name : undefined);
  const filename =
    candidateFilename && path.posix.extname(candidateFilename) ? candidateFilename : undefined;

  return InferUrlFileTypeResponseSchema.parse({
    type,
    ...(filename ? { filename } : {})
  });
}

export default NextAPI(handler);
