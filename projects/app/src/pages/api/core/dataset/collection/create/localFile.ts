import { getSystemInstanceConfig } from '@fastgpt/service/common/system/systemInstanceConfig/runtime';
import { authDatasetCollectionCreate } from '@fastgpt/service/support/permission/dataset/auth';
import { resolveMemberWriteCheckModeFromAuthType } from '@fastgpt/service/support/user/memberWriteBarrier';
import {
  CreateCollectionByLocalFileBodySchema,
  type CreateCollectionWithResultResponseType
} from '@fastgpt/global/openapi/core/dataset/collection/createApi';
import { createCollectionAndInsertData } from '@fastgpt/service/core/dataset/collection/controller';
import { getDatasetModelAuthContext } from '@fastgpt/service/core/dataset/model';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { NextAPI } from '@/service/middleware/entry';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { multer } from '@fastgpt/service/common/file/multer';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import { parseHeaderCert } from '@fastgpt/service/support/permission/auth/common';
import { getS3DatasetSource } from '@fastgpt/service/common/s3/sources/dataset';
import { documentFileType } from '@fastgpt/global/common/file/constants';
import { parseAllowedExtensions } from '@fastgpt/service/common/s3/utils/uploadConstraints';
import { checkDatasetIndexLimit } from '@fastgpt/service/support/permission/teamLimit';
import { decodeMultipartFilename } from '@fastgpt/service/common/s3/filename';
import { addAuditLog } from '@fastgpt/service/support/user/audit/util';
import { buildCollectionCreateAuditLog } from '@fastgpt/service/core/dataset/audit/collection';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';

async function handler(req: ApiRequestProps): Promise<CreateCollectionWithResultResponseType> {
  if (req.method !== 'POST') {
    throw new ApiHttpError(405, 'Method not allowed');
  }
  const cert = await parseHeaderCert({
    req,
    authToken: true,
    authApiKey: true
  });

  const filepaths: string[] = [];

  try {
    const formData = await multer.resolveFormData({
      request: req,
      maxFileSize: getSystemInstanceConfig().resource.uploadFileMaxSize,
      allowedExtensions: parseAllowedExtensions(documentFileType)
    });
    filepaths.push(formData.fileMetadata.path);

    const { body: collectionData } = parseApiInput({
      req: { body: formData.data },
      bodySchema: CreateCollectionByLocalFileBodySchema
    });
    const { teamId, tmbId, isRoot, authType, dataset } = await authDatasetCollectionCreate({
      req,
      authToken: true,
      authApiKey: true,
      cert,
      datasetId: collectionData.datasetId,
      parentId: collectionData.parentId
    });
    const modelAuthContext = await getDatasetModelAuthContext({
      dataset,
      teamId,
      tmbId,
      isRoot
    });

    // Check dataset limit
    await checkDatasetIndexLimit({
      teamId,
      insertLen: 1
    });

    const collectionName = decodeMultipartFilename(formData.fileMetadata.originalname);

    // 上传已写入 3h 兜底 TTL，仅在集合创建事务内移除；失败或提交异常时不主动删 S3，避免误删已提交文件。
    const fileId = await getS3DatasetSource().upload({
      datasetId: dataset._id,
      stream: formData.getReadStream(),
      size: formData.fileMetadata.size,
      filename: collectionName
    });

    const collectionType = DatasetCollectionTypeEnum.file;
    const collectionResult = await createCollectionAndInsertData({
      dataset,
      modelAuthContext,
      memberWriteCheckMode: resolveMemberWriteCheckModeFromAuthType(authType),
      createCollectionParams: {
        ...collectionData,
        datasetId: dataset._id,
        name: collectionName,
        teamId,
        tmbId,
        type: collectionType,
        fileId,
        metadata: {
          ...collectionData.metadata,
          relatedImgId: fileId
        }
      }
    });

    void addAuditLog(
      await buildCollectionCreateAuditLog({
        teamId,
        tmbId,
        dataset,
        collection: {
          _id: collectionResult.collectionId,
          name: collectionName,
          type: collectionType,
          parentId: collectionData.parentId
        }
      })
    );

    return collectionResult;
  } finally {
    multer.clearDiskTempFiles(filepaths);
  }
}

export const config = {
  api: {
    bodyParser: false
  }
};

export default NextAPI(handler);
