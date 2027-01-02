import { getSystemInstanceConfig } from '@fastgpt/service/common/system/systemInstanceConfig/runtime';
import {
  assertAppDatasetIndexModelsAvailable,
  getAssertedDatasetEmbeddingModel,
  getDatasetModelReference
} from '@fastgpt/service/core/dataset/model';
import { getFileUploadLimits } from '@fastgpt/global/common/file/limit';
import { NextAPI } from '@/service/middleware/entry';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { getTeamModelHandle } from '@fastgpt/service/core/ai/model/catalog/service';
import { authDatasetCollection } from '@fastgpt/service/support/permission/dataset/auth';
import { getAuthorizedModelIds } from '@fastgpt/service/support/permission/model/auth';
import { addDays } from 'date-fns';

import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { datasetImageCollectionFileType } from '@fastgpt/global/common/file/constants';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { DatasetDataIndexStageEnum } from '@fastgpt/global/core/dataset/data/constants';
import { isMediaCollectionType } from '@fastgpt/global/core/dataset/utils';
import {
  InsertImagesBodySchema,
  InsertImagesResponseSchema,
  type InsertImagesResponse
} from '@fastgpt/global/openapi/core/dataset/data/api';
import { multer } from '@fastgpt/service/common/file/multer';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { parseHeaderCert } from '@fastgpt/service/support/permission/auth/common';
import { assertUploadRateLimit } from '@fastgpt/service/common/rateLimit/interface/upload';
import { decodeMultipartFilename } from '@fastgpt/service/common/s3/filename';
import { getFileS3Key, uploadImage2S3Bucket } from '@fastgpt/service/common/s3/utils';
import { parseAllowedExtensions } from '@fastgpt/service/common/s3/utils/uploadConstraints';
import { validateUploadFile } from '@fastgpt/service/common/s3/validation/upload';
import {
  appendDatasetIndexTraining,
  assertDatasetCollectionWritableDuringSync
} from '@fastgpt/service/core/dataset/training/orchestration';
import { enqueueDatasetTrainingBatch } from '@fastgpt/service/core/dataset/training/runtime';
import { getDatasetImageIndexCapability } from '@fastgpt/service/core/dataset/utils';
import { getTeamPlanStatus } from '@fastgpt/service/support/wallet/sub/utils';
import fs from 'node:fs';
import path from 'node:path';

async function handler(req: ApiRequestProps): Promise<InsertImagesResponse> {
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
    const { collectionId } = parseApiInput({
      req: { body: result.data },
      bodySchema: InsertImagesBodySchema
    }).body;

    const { collection, teamId, tmbId, isRoot } = await authDatasetCollection({
      collectionId,
      per: WritePermissionVal,
      req,
      authToken: true,
      authApiKey: true,
      cert
    });
    // 音视频集合分块严格来自多模态时间轴解析，不支持追加无时间轴图片分块。
    if (isMediaCollectionType(collection.type)) {
      return Promise.reject(CommonErrEnum.invalidParams);
    }
    const observedTrainingPause = await assertDatasetCollectionWritableDuringSync({
      teamId,
      datasetId: String(collection.datasetId),
      collectionId
    });
    const dataset = collection.dataset;
    const modelHandle = await getTeamModelHandle({ teamId });
    const authorizedIds = await getAuthorizedModelIds({
      actor: { teamId, tmbId, isRoot },
      handle: modelHandle
    });
    const embeddingModels = await assertAppDatasetIndexModelsAvailable({
      resources: [{ type: 'dataset', id: String(dataset._id) }],
      teamId,
      modelHandle,
      authorizedIds
    });
    const vectorModelData = getAssertedDatasetEmbeddingModel(embeddingModels, String(dataset._id));
    const agentModelData = modelHandle.getModelData(getDatasetModelReference(dataset, 'agent'), {
      type: 'llm'
    });
    const vlmModelData = modelHandle.getModelData(getDatasetModelReference(dataset, 'vlm'), {
      type: 'llm',
      vision: true,
      optional: true
    });
    const { availableVlmModel, supportVlm, supportImageEmbedding } = getDatasetImageIndexCapability(
      {
        vectorModel: vectorModelData,
        vlmModel: vlmModelData
      }
    );

    if (!supportVlm && !supportImageEmbedding) {
      return Promise.reject(i18nT('file:Image_dataset_requires_VLM_model_to_be_configured'));
    }

    const planStatus = await getTeamPlanStatus({ teamId });
    const uploadLimits = getFileUploadLimits({
      teamPlan: planStatus.standard,
      systemLimit: getSystemInstanceConfig().resource
    });
    await assertUploadRateLimit({
      identity: String(tmbId),
      limit: uploadLimits.maxUploadFileCount,
      increment: result.fileMetadata.length
    });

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
        return uploadImage2S3Bucket('private', {
          buffer,
          uploadKey: getFileS3Key.dataset({
            datasetId: dataset._id,
            filename: resolvedFilename
          }).fileKey,
          mimetype,
          filename: resolvedFilename,
          expiredTime: addDays(new Date(), 7)
        });
      })
    );

    const { insertLen } = await appendDatasetIndexTraining({
      teamId,
      tmbId,
      datasetId: String(dataset._id),
      collectionId,
      teamPoints: { totalPoints: planStatus.totalPoints, usedPoints: planStatus.usedPoints },
      ...(observedTrainingPause ? { observedTrainingPause } : {}),
      indexStatus: supportVlm
        ? DatasetDataIndexStageEnum.imageParse
        : DatasetDataIndexStageEnum.index,
      vectorModelId: vectorModelData.modelId!,
      agentModelId: agentModelData.modelId,
      vlmModelId: availableVlmModel?.modelId,
      vlmModel: vlmModelData,
      data: imageIds.map((imageId) => ({ imageId }))
    });
    if (insertLen > 0) {
      await enqueueDatasetTrainingBatch({ teamId, collectionIds: [collectionId] });
    }

    return InsertImagesResponseSchema.parse(undefined);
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
