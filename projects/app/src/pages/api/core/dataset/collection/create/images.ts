import { getSystemInstanceConfig } from '@fastgpt/service/common/system/systemInstanceConfig/runtime';
import {
  assertAppDatasetIndexModelsAvailable,
  getAssertedDatasetEmbeddingModel,
  getDatasetModelReference
} from '@fastgpt/service/core/dataset/model';
import { NextAPI } from '@/service/middleware/entry';
import { datasetImageCollectionFileType } from '@fastgpt/global/common/file/constants';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import {
  DatasetCollectionDataProcessModeEnum,
  DatasetCollectionTypeEnum
} from '@fastgpt/global/core/dataset/constants';
import {
  CreateImageCollectionFormSchema,
  type CreateCollectionWithResultResponseType
} from '@fastgpt/global/openapi/core/dataset/collection/createApi';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { multer } from '@fastgpt/service/common/file/multer';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { parseHeaderCert } from '@fastgpt/service/support/permission/auth/common';
import { decodeMultipartFilename } from '@fastgpt/service/common/s3/filename';
import { getFileS3Key, uploadImage2S3Bucket } from '@fastgpt/service/common/s3/utils';
import { parseAllowedExtensions } from '@fastgpt/service/common/s3/utils/uploadConstraints';
import { validateUploadFile } from '@fastgpt/service/common/s3/validation/upload';
import { getTeamModelHandle } from '@fastgpt/service/core/ai/model/catalog/service';
import { createCollectionAndInsertData } from '@fastgpt/service/core/dataset/collection/controller';
import { authDatasetCollectionCreate } from '@fastgpt/service/support/permission/dataset/auth';
import { resolveMemberWriteCheckModeFromAuthType } from '@fastgpt/service/support/user/memberWriteBarrier';
import { getAuthorizedModelIds } from '@fastgpt/service/support/permission/model/auth';
import { checkDatasetIndexLimit } from '@fastgpt/service/support/permission/teamLimit';
import { addDays } from 'date-fns';
import fs from 'node:fs';
import path from 'node:path';

import { assertUploadRateLimit } from '@fastgpt/service/common/rateLimit/interface/upload';
import { getDatasetImageIndexCapability } from '@fastgpt/service/core/dataset/utils';
import { getTeamFileUploadLimits } from '@fastgpt/service/support/wallet/sub/service';
import { addAuditLog } from '@fastgpt/service/support/user/audit/util';
import { buildCollectionCreateAuditLog } from '@fastgpt/service/core/dataset/audit/collection';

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
    const result = await multer.resolveMultipleFormData({
      request: req,
      maxFileSize: getSystemInstanceConfig().resource.uploadFileMaxSize,
      allowedExtensions: parseAllowedExtensions(datasetImageCollectionFileType)
    });
    filepaths.push(...result.fileMetadata.map((item) => item.path));
    const { parentId, datasetId, collectionName, tags } = parseApiInput({
      req: { body: result.data },
      bodySchema: CreateImageCollectionFormSchema
    }).body;

    const { dataset, teamId, tmbId, isRoot, authType } = await authDatasetCollectionCreate({
      datasetId,
      parentId,
      req,
      authToken: true,
      authApiKey: true,
      cert
    });

    // Check dataset limit
    await checkDatasetIndexLimit({
      teamId,
      insertLen: 1
    });

    const uploadLimits = await getTeamFileUploadLimits(teamId);
    await assertUploadRateLimit({
      identity: String(tmbId),
      limit: uploadLimits.maxUploadFileCount,
      increment: result.fileMetadata.length
    });
    const modelHandle = await getTeamModelHandle({ teamId });
    const authorizedIds = await getAuthorizedModelIds({
      actor: { teamId, tmbId, isRoot },
      handle: modelHandle
    });
    const embeddingModels = await assertAppDatasetIndexModelsAvailable({
      resources: [{ type: 'dataset', id: String(datasetId) }],
      teamId,
      modelHandle,
      authorizedIds
    });
    const { supportVlm, supportImageEmbedding } = getDatasetImageIndexCapability({
      vectorModel: getAssertedDatasetEmbeddingModel(embeddingModels, String(datasetId)),
      vlmModel: modelHandle.getModelData(getDatasetModelReference(dataset, 'vlm'), {
        type: 'llm',
        vision: true,
        optional: true
      })
    });

    if (!supportVlm && !supportImageEmbedding) {
      return Promise.reject(i18nT('file:Image_dataset_requires_VLM_model_to_be_configured'));
    }

    const imageIds = await Promise.all(
      result.fileMetadata.map(async (file) => {
        const buffer = await fs.promises.readFile(file.path);
        const filename = path.basename(decodeMultipartFilename(file.originalname || file.filename));
        const { contentType: mimetype, filename: resolvedFilename } = await validateUploadFile({
          buffer,
          filename,
          uploadConstraints: {
            allowedExtensions: parseAllowedExtensions(datasetImageCollectionFileType)
          }
        });
        const { fileKey } = getFileS3Key.dataset({ datasetId, filename: resolvedFilename });
        return uploadImage2S3Bucket('private', {
          buffer,
          uploadKey: fileKey,
          mimetype,
          filename: resolvedFilename,
          expiredTime: addDays(new Date(), 7)
        });
      })
    );

    const collectionType = DatasetCollectionTypeEnum.images;
    const collectionResult = await createCollectionAndInsertData({
      dataset,
      imageIds,
      modelAuthContext: { modelHandle, authorizedIds },
      memberWriteCheckMode: resolveMemberWriteCheckModeFromAuthType(authType),
      createCollectionParams: {
        parentId,
        teamId,
        tmbId,
        datasetId,
        type: collectionType,
        name: collectionName,
        tags,
        trainingType: supportVlm
          ? DatasetCollectionDataProcessModeEnum.imageParse
          : DatasetCollectionDataProcessModeEnum.chunk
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
          parentId
        }
      })
    );

    return collectionResult;
  } catch (error) {
    return Promise.reject(error);
  } finally {
    multer.clearDiskTempFiles(filepaths);
  }
}

export default NextAPI(handler);

export const config = {
  api: {
    bodyParser: false
  }
};
