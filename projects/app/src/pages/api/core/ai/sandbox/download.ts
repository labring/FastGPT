import type { NextApiResponse } from 'next';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { NextAPI } from '@/service/middleware/entry';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { authSandboxRuntimeSession } from '@/service/core/sandbox/access';
import { assertAuthorizedSandboxRequestPath } from '@/service/core/sandbox/runtime';
import {
  getSandboxClient,
  type SandboxClient
} from '@fastgpt/service/core/ai/sandbox/application/runtime/client';
import { buildSandboxClientQueryFromChatSource } from '@fastgpt/service/core/ai/sandbox/interface/runtime';
import { ZipArchive, type Archiver } from 'archiver';
import { SandboxDownloadBodySchema } from '@fastgpt/global/openapi/core/ai/sandbox/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  addDirectoryToArchive,
  resolveSandboxDownloadTarget
} from '@fastgpt/service/core/ai/sandbox/application/file';

import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';

export const writeDirectoryArchiveResponse = async ({
  sandbox,
  archive,
  res,
  path,
  allowAbsolutePath
}: {
  sandbox: SandboxClient;
  archive: Archiver;
  res: NextApiResponse;
  path: string;
  allowAbsolutePath?: boolean;
}) => {
  let onArchiveError: ((err: Error) => void) | undefined;
  let archiveError: Error | undefined;
  const archiveErrorPromise = new Promise<never>((_, reject) => {
    onArchiveError = (err: Error) => {
      archiveError = err;
      reject(err);
    };
    archive.once('error', onArchiveError);
  });
  void archiveErrorPromise.catch(() => undefined);

  archive.pipe(res);
  try {
    await addDirectoryToArchive({
      sandbox,
      archive,
      dirPath: path,
      archivePath: '',
      ...(allowAbsolutePath !== undefined ? { allowAbsolutePath } : {})
    });
    if (archiveError) {
      throw archiveError;
    }
    await Promise.race([Promise.resolve(archive.finalize()), archiveErrorPromise]);
  } catch (error) {
    archive.destroy();
    throw error;
  } finally {
    if (onArchiveError) {
      archive.off('error', onArchiveError);
    }
  }
};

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
  assertAuthorizedSandboxRequestPath({
    sourceType: session.sourceType,
    chatId,
    path
  });
  const sandbox = await getSandboxClient(
    buildSandboxClientQueryFromChatSource({
      sourceType: session.sourceType,
      sourceId: session.sourceId,
      userId: session.uid,
      chatId
    })
  );
  const allowAbsolutePath = session.sourceType !== ChatSourceTypeEnum.app;

  const { providerPath, isDirectory, size } = await resolveSandboxDownloadTarget({
    sandbox,
    path,
    allowAbsolutePath
  });

  if (isDirectory) {
    const isRoot = path === '.' || path === '';
    const rawFileName = isRoot ? 'workspace' : path.split('/').filter(Boolean).pop() || 'workspace';
    const fileName = encodeURIComponent(`${rawFileName}-${Date.now()}.zip`);

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${fileName}"; filename*=UTF-8''${fileName}`
    );

    await writeDirectoryArchiveResponse({
      sandbox,
      archive: new ZipArchive({ zlib: { level: 9 } }),
      res,
      path,
      allowAbsolutePath
    });
  } else {
    await writeFileStreamResponse({ sandbox, res, providerPath, fileSize: size });
  }
}

export default NextAPI(handler);
