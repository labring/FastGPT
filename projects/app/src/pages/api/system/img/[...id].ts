import { NextAPI } from '@/service/middleware/entry';
import type { NextApiRequest, NextApiResponse } from 'next';
import path from 'path';

import { readMongoImg } from '@fastgpt/service/common/file/image/controller';
import { isValidEntityId } from '@fastgpt/global/common/string/entityId';
import { getS3AvatarSource } from '@fastgpt/service/common/s3/sources/avatar';
import { encodeS3ObjectKey } from '@fastgpt/service/common/s3/keySanitizer';
import { getStorageDownloadUrlMode } from '@fastgpt/service/common/s3/config/constants';
import { handleS3ProxyDownload, handleS3ProxyRouteError } from '@/service/common/s3/proxy';
import { getContentDisposition } from '@fastgpt/global/common/file/tools';
import { isActiveFilePreview, resolveFilePreviewHeaders } from '@fastgpt/service/common/s3/preview';

// get the models available to the system
async function handler(req: NextApiRequest, res: NextApiResponse) {
  try {
    const { id } = req.query as { id: string[] };

    const joined = id.join('/');
    const parsed = path.parse(joined);
    const keys = path.format({ dir: parsed.dir, name: parsed.name, ext: '' });

    if (isValidEntityId(keys)) {
      const { binary, mime } = await readMongoImg({ id: joined });
      const fallbackFilename = path.basename(joined) || 'image';
      const { isActive, disposition, securityHeaders } = resolveFilePreviewHeaders({
        req,
        contentType: mime,
        filename: fallbackFilename
      });
      res.setHeader('Content-Type', mime);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (isActive && disposition === 'attachment') {
        res.setHeader(
          'Content-Disposition',
          getContentDisposition({ filename: fallbackFilename, type: 'attachment' })
        );
      }
      for (const [name, value] of Object.entries(securityHeaders)) {
        res.setHeader(name, value);
      }
      res.send(binary);
      return;
    }

    const avatarSource = getS3AvatarSource();
    // Next.js 已将动态路由参数解码，重新编码后才能命中存储中的 canonical key。
    const canonicalKey = encodeS3ObjectKey(joined);

    if (getStorageDownloadUrlMode() === 'short-redirect') {
      const resolvedKey = await avatarSource.resolveExistingObjectKey(canonicalKey);
      if (!resolvedKey) {
        res.status(404).end();
        return;
      }

      const metadata = await avatarSource.getFileMetadata(resolvedKey);
      if (
        metadata?.contentType &&
        !isActiveFilePreview({
          contentType: metadata.contentType,
          filenames: [metadata.filename, joined]
        })
      ) {
        res.redirect(301, avatarSource.createPublicUrl(resolvedKey));
        return;
      }
    }

    return await handleS3ProxyDownload({
      req,
      res,
      payload: {
        bucketName: avatarSource.bucketName,
        objectKey: canonicalKey
      }
    });
  } catch (error) {
    return handleS3ProxyRouteError({ res, error });
  }
}

export default NextAPI(handler, {
  csrf: false
});
