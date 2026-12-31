import { NextAPI } from '@/service/middleware/entry';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { authSandboxRuntimeSession } from '@/service/core/sandbox/access';
import { buildSandboxClientQueryFromChatSource } from '@fastgpt/service/core/ai/sandbox/interface/runtime';
import { getSandboxClient } from '@fastgpt/service/core/ai/sandbox/application/runtime/client';
import {
  SandboxGetHtmlPreviewLinkBodySchema,
  SandboxGetHtmlPreviewLinkResponseSchema,
  type SandboxGetHtmlPreviewLinkBody,
  type SandboxGetHtmlPreviewLinkResponse
} from '@fastgpt/global/openapi/core/ai/sandbox/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import {
  createSandboxPreviewFileUrl,
  getCurrentSandboxPreviewMode,
  isSandboxPreviewUnavailableError,
  resolveSandboxPreviewPath,
  SandboxPreviewSessionLimitError,
  SandboxPreviewUnavailableError
} from '@fastgpt/service/core/ai/sandbox/application/preview';
import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import mime from 'mime';

async function handler(
  req: ApiRequestProps<SandboxGetHtmlPreviewLinkBody>
): Promise<SandboxGetHtmlPreviewLinkResponse> {
  const { customUid, authProxy, sourceType, sourceId, chatId, filePath, outLinkAuthData } =
    parseApiInput({
      req,
      bodySchema: SandboxGetHtmlPreviewLinkBodySchema
    }).body;

  // 1. 先鉴权，再在唤醒沙盒和写 Redis 前校验独立跨源预览模式。
  const session = await authSandboxRuntimeSession({
    customUid,
    authProxy,
    req,
    sourceType,
    sourceId,
    chatId,
    outLinkAuthData,
    per: ReadPermissionVal
  });
  const previewMode = getCurrentSandboxPreviewMode();
  if (previewMode !== 'preview') {
    throw new ApiHttpError(400, new SandboxPreviewUnavailableError(previewMode).message);
  }

  const sandboxQuery = buildSandboxClientQueryFromChatSource({
    sourceType: session.sourceType,
    sourceId: session.sourceId,
    userId: session.uid,
    chatId
  });
  const sandbox = await getSandboxClient(sandboxQuery);
  const runtimePath = sandbox.resolveRuntimePath(filePath, { allowAbsolutePath: true });
  const { providerPath, relativePath } = resolveSandboxPreviewPath(runtimePath);
  const fileInfo = (
    await sandbox.runWithRecovery(() => sandbox.opensandbox.getFileInfo([providerPath]))
  ).get(providerPath);

  if (!fileInfo || fileInfo.isDirectory) {
    throw new ApiHttpError(400, 'HTML file does not exist');
  }
  if (mime.getType(providerPath) !== 'text/html') {
    throw new ApiHttpError(400, 'File is not an HTML file');
  }

  // 3. session 仅保存 sandbox 查询参数，provider endpoint 和内部口令由 proxy 按请求解析。
  const url = await createSandboxPreviewFileUrl({ context: sandboxQuery, relativePath }).catch(
    (error) => {
      if (isSandboxPreviewUnavailableError(error)) {
        throw new ApiHttpError(400, error.message);
      }
      if (error instanceof SandboxPreviewSessionLimitError) {
        throw new ApiHttpError(429, 'Too many active preview links for this sandbox');
      }
      throw error;
    }
  );

  return SandboxGetHtmlPreviewLinkResponseSchema.parse(url);
}

export default NextAPI(handler);
