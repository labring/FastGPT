import {
  assertExportScope,
  createExportTicket,
  type ExportDownloadContext,
  nativeDownloadOptions
} from '@fastgpt/service/common/http/exportTicket';
import { exportPaths } from '@fastgpt/global/openapi/download';
import type { z } from 'zod';
import type { NextApiResponse } from 'next';
import { posix } from 'node:path';
import { finished } from 'node:stream/promises';

import { NextAPI } from '@/service/middleware/entry';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { authSandboxRuntimeSession } from '@/service/core/sandbox/access';
import {
  getSandboxClient,
  type SandboxClient
} from '@fastgpt/service/core/ai/sandbox/application/runtime/client';
import { buildSandboxClientQueryFromChatSource } from '@fastgpt/service/core/ai/sandbox/interface/runtime';
import { ZipArchive, type Archiver } from 'archiver';
import {
  SandboxDownloadBodySchema,
  SandboxRequestPathSchema,
  type SandboxDownloadRuntimeBody
} from '@fastgpt/global/openapi/core/ai/sandbox/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  addDirectoryToArchive,
  assertAuthorizedSandboxRequestPath,
  resolveSandboxDownloadTarget
} from '@fastgpt/service/core/ai/sandbox/application/file';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import { ExportChatTargetSchema } from '@/service/core/chat/export';
import { getContentDisposition } from '@fastgpt/global/common/file/tools';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
const schema = ExportChatTargetSchema.extend({ path: SandboxRequestPathSchema });
const ticket = createExportTicket({ path: exportPaths.sandbox, schema });
async function authorize(
  req: ApiRequestProps,
  body: SandboxDownloadRuntimeBody | z.output<typeof schema>
) {
  const session = await authSandboxRuntimeSession({
    ...body,
    req,
    per: ReadPermissionVal,
    exportDirectory: true
  });
  assertAuthorizedSandboxRequestPath({
    sourceType: session.sourceType,
    chatId: body.chatId,
    path: body.path
  });
  const sandbox = await getSandboxClient(
    buildSandboxClientQueryFromChatSource({
      sourceType: session.sourceType,
      sourceId: session.sourceId,
      userId: session.uid,
      chatId: body.chatId
    })
  );
  const { isDirectory, providerPath } = await resolveSandboxDownloadTarget(sandbox, body.path);
  if (isDirectory === undefined) throw new ApiHttpError(404, 'common:data_not_found');
  if (!isDirectory) throw new ApiHttpError(400, 'common:api_error.validation_error');
  const outLink = 'outLinkAuthData' in body ? body.outLinkAuthData : undefined;
  let share: { shareId: string; uid: string } | undefined;
  if (outLink?.shareId && outLink.outLinkUid) {
    if (!session.shareUid) throw AppErrEnum.unAuthApp;
    share = { shareId: outLink.shareId, uid: session.shareUid };
  } else if ('verifiedShare' in body) {
    share = body.verifiedShare;
  }
  const scope = [
    session.teamId,
    session.tmbId ?? session.uid,
    session.uid,
    session.sourceId,
    sandbox.getSandboxId(),
    providerPath,
    ...(session.shareId ? [session.shareId] : [])
  ];
  return {
    scope,
    sandbox,
    providerPath,
    data: {
      path: body.path,
      chatId: body.chatId,
      sourceType: session.sourceType,
      sourceId: session.sourceId,
      customUid: body.customUid,
      authProxy: body.authProxy,
      verifiedShare: share
    }
  };
}
export const getDownloadTicket = ticket.sign(async (req: ApiRequestProps) => {
  const { body } = parseApiInput({ req, bodySchema: SandboxDownloadBodySchema });
  const { scope, data } = await authorize(req, body);
  return { scope, data };
});
async function handler({
  req,
  res,
  scope,
  data
}: ExportDownloadContext<ApiRequestProps, NextApiResponse, z.output<typeof schema>>) {
  const current = await authorize(req, data);
  assertExportScope(scope, current.scope);
  const { sandbox, providerPath } = current;
  const { sessionWorkDirectory, workspaceRoot } = sandbox.getRuntimePaths();
  const name =
    providerPath === sessionWorkDirectory || providerPath === workspaceRoot
      ? 'workspace'
      : posix.basename(providerPath);
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader(
    'Content-Disposition',
    getContentDisposition({ filename: `${name}-${Date.now()}.zip`, type: 'attachment' })
  );
  await writeDirectoryArchiveResponse({
    sandbox,
    archive: new ZipArchive({ highWaterMark: 64 * 1024, zlib: { level: 9 } }),
    res,
    path: providerPath
  });
}
export const config = { api: { responseLimit: false } };
export default NextAPI(ticket.download(handler), nativeDownloadOptions);

export const writeDirectoryArchiveResponse = async ({
  sandbox,
  archive,
  res,
  path
}: {
  sandbox: SandboxClient;
  archive: Archiver;
  res: NextApiResponse;
  path: string;
}) => {
  const controller = new AbortController();
  const stop = (error: Error) => controller.abort(error);
  const closed = () => {
    if (!res.writableFinished) controller.abort();
  };
  res.once('close', closed);
  res.on('error', stop);
  archive.on('error', stop);
  try {
    if (res.destroyed) closed();
    controller.signal.throwIfAborted();
    archive.pipe(res);
    await addDirectoryToArchive({
      sandbox,
      archive,
      dirPath: path,
      archivePath: '',
      signal: controller.signal
    });
    controller.signal.throwIfAborted();
    await Promise.all([
      archive.finalize(),
      finished(res, { cleanup: true, signal: controller.signal })
    ]);
  } catch (error) {
    archive.unpipe(res);
    archive.destroy();
    throw error;
  } finally {
    res.off('close', closed);
    res.off('error', stop);
    archive.off('error', stop);
  }
};
