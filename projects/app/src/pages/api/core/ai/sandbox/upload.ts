import { NextAPI } from '@/service/middleware/entry';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { authSandboxRuntimeSession } from '@/service/core/sandbox/access';
import { assertAuthorizedSandboxRequestPath } from '@/service/core/sandbox/runtime';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import {
  SandboxUploadQuerySchema,
  SandboxUploadResponseSchema,
  type SandboxUploadQuery,
  type SandboxUploadResponse
} from '@fastgpt/global/openapi/core/ai/sandbox/api';
import { getAgentSandboxDiskBytes } from '@fastgpt/service/core/ai/sandbox/config';
import {
  assertDockerSandboxWorkspaceWritable,
  rethrowSandboxDiskQuotaExceededError
} from '@fastgpt/service/core/ai/sandbox/application/quota';
import { enqueueSandboxDiskCheck } from '@fastgpt/service/core/ai/sandbox/application/diskCheck';
import { prepareSandboxFileParentDirectories } from '@fastgpt/service/core/ai/sandbox/application/file';
import { getSandboxClient } from '@fastgpt/service/core/ai/sandbox/application/runtime/client';
import { buildSandboxClientQueryFromChatSource } from '@fastgpt/service/core/ai/sandbox/interface/runtime';
import { Readable } from 'node:stream';
import { createSizeLimitedStream } from '@fastgpt/service/common/file/stream';

async function handler(
  req: ApiRequestProps<unknown, SandboxUploadQuery>
): Promise<SandboxUploadResponse> {
  const { customUid, authProxy, sourceType, sourceId, chatId, path, outLinkAuthData } =
    parseApiInput({
      req,
      querySchema: SandboxUploadQuerySchema
    }).query;

  const session = await authSandboxRuntimeSession({
    customUid,
    authProxy,
    req,
    sourceType,
    sourceId,
    chatId,
    outLinkAuthData,
    per: WritePermissionVal
  });
  assertAuthorizedSandboxRequestPath({
    sourceType: session.sourceType,
    chatId,
    path
  });

  const maxFileBytes = getAgentSandboxDiskBytes(session.sourceType);
  const contentLengthHeader = req.headers['content-length'];
  const parsedContentLength = contentLengthHeader ? Number(contentLengthHeader) : undefined;
  const contentLength =
    parsedContentLength !== undefined &&
    Number.isFinite(parsedContentLength) &&
    parsedContentLength > 0
      ? parsedContentLength
      : undefined;
  const createFileTooLargeError = () => new ApiHttpError(413, 'File exceeds maximum allowed size');

  if (contentLength !== undefined && contentLength > maxFileBytes) {
    throw createFileTooLargeError();
  }

  const sandbox = await getSandboxClient(
    buildSandboxClientQueryFromChatSource({
      sourceType: session.sourceType,
      sourceId: session.sourceId,
      userId: session.uid,
      chatId
    })
  );

  const providerPath = sandbox.resolveRuntimePath(path, {
    allowAbsolutePath: session.sourceType !== ChatSourceTypeEnum.app
  });
  await sandbox.runWithRecovery(async () => {
    await assertDockerSandboxWorkspaceWritable(sandbox.opensandbox, sandbox.getEventContext());
    await prepareSandboxFileParentDirectories(sandbox.opensandbox, [providerPath]).catch((error) =>
      rethrowSandboxDiskQuotaExceededError(error, sandbox.getEventContext())
    );
  });

  const boundedStream = createSizeLimitedStream({
    stream: req,
    maxBytes: maxFileBytes,
    createExceededError: createFileTooLargeError
  });
  try {
    const [writeResult] = await sandbox.opensandbox.writeFiles([
      {
        path: providerPath,
        data: Readable.toWeb(boundedStream) as ReadableStream<Uint8Array>
      }
    ]);
    if (!writeResult || writeResult.error) {
      rethrowSandboxDiskQuotaExceededError(
        writeResult?.error ?? new Error('Sandbox did not return a file write result'),
        sandbox.getEventContext()
      );
    }

    return SandboxUploadResponseSchema.parse({
      path,
      bytesWritten: writeResult.bytesWritten
    });
  } finally {
    enqueueSandboxDiskCheck(sandbox.opensandbox);
  }
}

export default NextAPI(handler);

export const config = {
  api: {
    bodyParser: false
  }
};
