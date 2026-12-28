import type { NextApiResponse } from 'next';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { NextAPI } from '@/service/middleware/entry';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { authSandboxRuntimeSession } from '@/service/core/sandbox/access';
import {
  getSandboxClient,
  type SandboxClient
} from '@fastgpt/service/core/ai/sandbox/application/runtime/client';
import { buildSandboxClientQueryFromChatSource } from '@fastgpt/service/core/ai/sandbox/interface/runtime';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import { SandboxDownloadBodySchema } from '@fastgpt/global/openapi/core/ai/sandbox/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  assertAuthorizedSandboxRequestPath,
  resolveSandboxDownloadTarget
} from '@fastgpt/service/core/ai/sandbox/application/file';

import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';

const writeFileStreamResponse = async ({
  sandbox,
  res,
  providerPath,
  fileSize
}: {
  sandbox: SandboxClient;
  res: NextApiResponse;
  providerPath: string;
  fileSize?: number;
}) => {
  const fileName = providerPath.split('/').pop() || 'file';
  const encodedFileName = encodeURIComponent(fileName);

  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${encodedFileName}"; filename*=UTF-8''${encodedFileName}`
  );
  if (typeof fileSize === 'number') {
    res.setHeader('Content-Length', String(fileSize));
  }

  await pipeline(Readable.from(sandbox.opensandbox.readFileStream(providerPath)), res);
};

async function handler(req: ApiRequestProps, res: NextApiResponse): Promise<void> {
  if (req.method !== 'POST') throw new ApiHttpError(405, 'Method not allowed');
  const { customUid, authProxy, sourceType, sourceId, chatId, path, outLinkAuthData } =
    parseApiInput({
      req,
      bodySchema: SandboxDownloadBodySchema
    }).body;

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
  assertAuthorizedSandboxRequestPath({ sourceType: session.sourceType, chatId, path });
  const sandbox = await getSandboxClient(
    buildSandboxClientQueryFromChatSource({
      sourceType: session.sourceType,
      sourceId: session.sourceId,
      userId: session.uid,
      chatId
    })
  );

  const { providerPath, isDirectory, size } = await resolveSandboxDownloadTarget(sandbox, path);

  if (isDirectory === undefined) throw new ApiHttpError(404, 'common:data_not_found');
  if (isDirectory) throw new ApiHttpError(400, 'common:api_error.validation_error');
  await writeFileStreamResponse({ sandbox, res, providerPath, fileSize: size });
}
export default NextAPI(handler);
