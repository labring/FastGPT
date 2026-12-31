import fs from 'node:fs';
import { NextAPI } from '@/service/middleware/entry';
import {
  UploadModelPresetsResponseSchema,
  type UploadModelPresetsResponse
} from '@fastgpt/global/openapi/core/ai/model/preset';
import type { NextApiRequest } from 'next';
import { multer } from '@fastgpt/service/common/file/multer';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import { decodeMultipartFilename } from '@fastgpt/service/common/s3/filename';
import {
  MAX_MODEL_PRESET_UPLOAD_BYTES,
  uploadModelPresetPackages
} from '@fastgpt/service/core/ai/model/preset/service';
import { authSystemAdmin } from '@fastgpt/service/support/permission/user/auth';

/* ============================================================================
 * API: 离线上传模型预设包
 * Route: POST /api/core/ai/model/preset/upload
 * Method: POST
 * Description: 上传单个/多个提供商 .pkg 文件或聚合 .zip 预设包并原子热更新模型预设
 * Tags: ['Model', 'Admin', 'Write']
 * ============================================================================ */

export const config = {
  api: {
    bodyParser: false
  }
};

const MAX_MODEL_PRESET_UPLOAD_MB = Math.floor(MAX_MODEL_PRESET_UPLOAD_BYTES / (1024 * 1024));

async function handler(req: NextApiRequest): Promise<UploadModelPresetsResponse> {
  if (req.method !== 'POST') {
    throw new ApiHttpError(405, 'Method not allowed');
  }

  const auth = await authSystemAdmin({ req });

  const filepaths: string[] = [];
  try {
    let parsedFiles: Awaited<ReturnType<typeof multer.resolveMultipleFormData>>['fileMetadata'];
    try {
      const result = await multer.resolveMultipleFormData({
        request: req,
        maxFileSize: MAX_MODEL_PRESET_UPLOAD_MB,
        allowedExtensions: ['.pkg', '.zip']
      });
      parsedFiles = result.fileMetadata;
      filepaths.push(...parsedFiles.map((file) => file.path));
    } catch (error) {
      throw new ApiHttpError(
        400,
        error instanceof Error ? error.message : 'Invalid model preset upload request'
      );
    }

    const uploadFiles = parsedFiles.map((fileMetadata, index) => ({
      filename: decodeMultipartFilename(fileMetadata.originalname || `model-preset-${index}.pkg`),
      buffer: fs.readFileSync(fileMetadata.path),
      mimetype: fileMetadata.mimetype
    }));

    const result = await uploadModelPresetPackages({
      files: uploadFiles,
      audit: {
        userId: auth.userId,
        teamId: auth.teamId,
        tmbId: auth.tmbId
      }
    });

    return UploadModelPresetsResponseSchema.parse(result);
  } finally {
    multer.clearDiskTempFiles(filepaths);
  }
}

export default NextAPI(handler);
