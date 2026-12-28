import { NextAPI } from '@/service/middleware/entry';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { authSandboxRuntimeSession } from '@/service/core/sandbox/access';
import { getSandboxClient } from '@fastgpt/service/core/ai/sandbox/application/runtime/client';
import { buildSandboxClientQueryFromChatSource } from '@fastgpt/service/core/ai/sandbox/interface/runtime';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  SandboxGetHtmlPreviewLinkBodySchema,
  SandboxGetHtmlPreviewLinkResponseSchema,
  type SandboxGetHtmlPreviewLinkBody,
  type SandboxGetHtmlPreviewLinkResponse
} from '@fastgpt/global/openapi/core/ai/sandbox/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import {
  assertAuthorizedSandboxRequestPath,
  assertSandboxPathWithinWorkspaceRealpath
} from '@fastgpt/service/core/ai/sandbox/application/file';
import {
  createSandboxPreviewFileUrl,
  resolveSandboxPreviewPath,
  SandboxPreviewSessionLimitError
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

  // 1. 鉴权并在唤醒容器前前置校验静态路径边界，不把 sandbox 内容复制到主站或对象存储。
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
  assertAuthorizedSandboxRequestPath({ sourceType: session.sourceType, chatId, path: filePath });

  const parsePreviewPath = (targetPath: string) => {
    try {
      return resolveSandboxPreviewPath(targetPath);
    } catch (error) {
      throw new ApiHttpError(
        400,
        error instanceof Error ? error.message : 'Invalid sandbox preview path'
      );
    }
  };
  const sandboxQuery = buildSandboxClientQueryFromChatSource({
    sourceType: session.sourceType,
    sourceId: session.sourceId,
    userId: session.uid,
    chatId
  });
  const sandbox = await getSandboxClient(sandboxQuery);
  const runtimePath = sandbox.resolveRuntimePath(filePath, {
    allowAbsolutePath: session.sourceType !== ChatSourceTypeEnum.app
  });
  let { providerPath, relativePath } = parsePreviewPath(runtimePath);
  const fileInfo = (
    await sandbox.runWithRecovery(async () => {
      providerPath = await assertSandboxPathWithinWorkspaceRealpath({ sandbox, providerPath });
      ({ providerPath, relativePath } = parsePreviewPath(providerPath));
      return sandbox.opensandbox.getFileInfo([providerPath]);
    })
  ).get(providerPath);

  if (!fileInfo || fileInfo.isDirectory) {
    throw new ApiHttpError(400, 'HTML file does not exist');
  }
  if (mime.getType(providerPath) !== 'text/html') {
    throw new ApiHttpError(400, 'File is not an HTML file');
  }

  // 3. session 仅保存 sandbox 查询参数，provider endpoint 和内部口令由 proxy 按请求解析。
  const url = await createSandboxPreviewFileUrl({
    context: sandboxQuery,
    relativePath
  }).catch((error) => {
    if (error instanceof SandboxPreviewSessionLimitError) {
      throw new ApiHttpError(429, 'Too many active preview links for this sandbox');
    }
    throw error;
  });

  return SandboxGetHtmlPreviewLinkResponseSchema.parse(url);
}

export default NextAPI(handler);
