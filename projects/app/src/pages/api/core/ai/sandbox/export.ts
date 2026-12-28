import {
  assertExportScope,
  createExportTicket,
  nativeDownloadOptions
} from '@fastgpt/service/common/http/exportTicket';
import { exportPaths } from '@fastgpt/global/openapi/download';
import { z } from 'zod';
import type { NextApiResponse } from 'next';
import { finished } from 'node:stream/promises';

import { NextAPI } from '@/service/middleware/entry';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { getAuthorizedSandboxClient } from '@/service/core/sandbox/runtime';
import type { SandboxClient } from '@fastgpt/service/core/ai/sandbox/application/runtime/client';
import { ZipArchive, type Archiver } from 'archiver';
import { SandboxDownloadBodySchema } from '@fastgpt/global/openapi/core/ai/sandbox/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  addDirectoryToArchive,
  resolveSandboxDownloadTarget
} from '@fastgpt/service/core/ai/sandbox/application/file';

import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';

import { ExportChatTargetSchema, getExportSessionScope } from '@/service/core/chat/export';
import type { SandboxDownloadRuntimeBody } from '@fastgpt/global/openapi/core/ai/sandbox/api';
import { getContentDisposition } from '@fastgpt/global/common/file/tools';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
const schema = ExportChatTargetSchema.extend({ path: z.string() });
const ticket = createExportTicket({ path: exportPaths.sandbox, schema });
async function authorize(
  req: ApiRequestProps,
  body: SandboxDownloadRuntimeBody | z.output<typeof schema>
) {
  const { session, sandbox } = await getAuthorizedSandboxClient({
    ...body,
    req,
    per: ReadPermissionVal,
    exportDirectory: true
  });
  const { isDirectory, providerPath } = await resolveSandboxDownloadTarget(sandbox, body.path);
  if (!isDirectory) throw new ApiHttpError(400, 'common:api_error.validation_error');
  const share =
    'outLinkAuthData' in body && body.outLinkAuthData
      ? { shareId: body.outLinkAuthData.shareId, uid: session.uid }
      : 'verifiedShare' in body
        ? body.verifiedShare
        : undefined;
  const scope = [
    session.teamId,
    session.tmbId ?? session.uid,
    session.uid,
    session.sourceId,
    sandbox.getSandboxId(),
    providerPath,
    ...(session.shareId ? [session.shareId] : []),
    ...(share ? await getExportSessionScope(req) : [])
  ];
  return {
    scope,
    sandbox,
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
async function handler(
  req: ApiRequestProps,
  res: NextApiResponse,
  { scope, data }: { scope: string[]; data: z.output<typeof schema> }
) {
  const current = await authorize(req, data);
  assertExportScope(scope, current.scope);
  const { path } = data;
  const name =
    path === '.' || !path ? 'workspace' : path.split('/').filter(Boolean).pop() || 'workspace';
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader(
    'Content-Disposition',
    getContentDisposition({ filename: `${name}-${Date.now()}.zip`, type: 'attachment' })
  );
  await writeDirectoryArchiveResponse({
    sandbox: current.sandbox,
    archive: new ZipArchive({ highWaterMark: 64 * 1024, zlib: { level: 9 } }),
    res,
    path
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
  archive.on('error', stop);
  archive.pipe(res);
  try {
    if (res.destroyed) closed();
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
    archive.off('error', stop);
  }
};
