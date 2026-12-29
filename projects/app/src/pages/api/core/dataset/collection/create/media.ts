import { NextAPI } from '@/service/middleware/entry';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { S3ErrEnum } from '@fastgpt/global/common/error/code/s3';
import { getDatasetMediaUploadLimits } from '@fastgpt/global/common/file/limit';
import {
  DatasetCollectionDataProcessModeEnum,
  DatasetCollectionTypeEnum,
  DatasetTypeEnum
} from '@fastgpt/global/core/dataset/constants';
import {
  CreateCollectionWithResultResponseSchema,
  CreateMediaCollectionByFileIdBodySchema,
  type CreateCollectionWithResultResponseType
} from '@fastgpt/global/openapi/core/dataset/collection/createApi';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { getS3DatasetSource } from '@fastgpt/service/common/s3/sources/dataset';
import { isAuthorizedDatasetFileS3Key } from '@fastgpt/service/common/s3/sources/dataset/key';
import {
  datasetAudioAllowedExtensions,
  datasetVideoAllowedExtensions,
  normalizeFileExtension
} from '@fastgpt/service/common/s3/utils/uploadConstraints';
import { isProVersion } from '@fastgpt/service/common/system/constants';
import { isDatasetMediaParseInlineMode } from '@fastgpt/service/core/dataset/mediaParse';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { buildCollectionCreateAuditLog } from '@fastgpt/service/core/dataset/audit/collection';
import { createCollectionAndInsertData } from '@fastgpt/service/core/dataset/collection/controller';
import {
  assertDatasetMediaModelAvailable,
  getDatasetModelAuthContext
} from '@fastgpt/service/core/dataset/model';
import { authDatasetCollectionCreate } from '@fastgpt/service/support/permission/dataset/auth';
import { resolveMemberWriteCheckModeFromAuthType } from '@fastgpt/service/support/user/memberWriteBarrier';
import { checkDatasetIndexLimit } from '@fastgpt/service/support/permission/teamLimit';
import { addAuditLog } from '@fastgpt/service/support/user/audit/util';

async function handler(req: ApiRequestProps): Promise<CreateCollectionWithResultResponseType> {
  if (!isProVersion()) {
    return Promise.reject(CommonErrEnum.unAuthFile);
  }

  const { datasetId, parentId, fileId, type, tags } = parseApiInput({
    req,
    bodySchema: CreateMediaCollectionByFileIdBodySchema
  }).body;

  const { teamId, tmbId, isRoot, authType, dataset } = await authDatasetCollectionCreate({
    req,
    authToken: true,
    authApiKey: true,
    datasetId,
    parentId
  });

  if (dataset.type !== DatasetTypeEnum.dataset) {
    return Promise.reject(CommonErrEnum.invalidParams);
  }

  // fileId 由客户端传入，必须绑定到已鉴权的 datasetId，避免跨团队对象被导入。
  if (!isAuthorizedDatasetFileS3Key({ key: fileId, datasetId })) {
    return Promise.reject(CommonErrEnum.unAuthFileKey);
  }

  const modelAuthContext = await getDatasetModelAuthContext({
    dataset,
    teamId,
    tmbId,
    isRoot
  });

  const mediaType = type === DatasetCollectionTypeEnum.audio ? 'audio' : 'video';
  // 严格按文件类型一对一校验：音频只校验 audioModelId，视频只校验 videoModelId。
  await assertDatasetMediaModelAvailable({
    dataset,
    mediaType,
    modelHandle: modelAuthContext.modelHandle,
    authorizedIds: modelAuthContext.authorizedIds
  });

  const metadata = await getS3DatasetSource().getFileMetadata(fileId);
  if (!metadata) {
    return Promise.reject(CommonErrEnum.fileNotFound);
  }

  const normalizedExt = normalizeFileExtension(metadata.extension);
  const allowedExtensions =
    mediaType === 'audio' ? datasetAudioAllowedExtensions : datasetVideoAllowedExtensions;
  if (!normalizedExt || !allowedExtensions.includes(normalizedExt)) {
    return Promise.reject(S3ErrEnum.invalidUploadFileType);
  }

  // 防御性校验：即使绕过音视频 presign 上传了更大对象，建集阶段仍按当前解析模式下的单文件上限拦截。
  const mediaLimits = getDatasetMediaUploadLimits(mediaType, {
    inlineBase64: isDatasetMediaParseInlineMode()
  });
  if (
    typeof metadata.contentLength === 'number' &&
    metadata.contentLength > mediaLimits.maxUploadFileSize * 1024 * 1024
  ) {
    return Promise.reject(S3ErrEnum.entityTooLarge);
  }

  await checkDatasetIndexLimit({
    teamId,
    insertLen: 1
  });

  const result = await createCollectionAndInsertData({
    dataset,
    modelAuthContext,
    memberWriteCheckMode: resolveMemberWriteCheckModeFromAuthType(authType),
    createCollectionParams: {
      datasetId,
      parentId,
      tags,
      teamId,
      tmbId,
      type,
      name: metadata.filename,
      fileId,
      trainingType: DatasetCollectionDataProcessModeEnum.chunk,
      autoIndexes: false,
      imageIndex: false
    }
  });

  void addAuditLog(
    await buildCollectionCreateAuditLog({
      teamId,
      tmbId,
      dataset,
      collection: {
        _id: result.collectionId,
        name: metadata.filename,
        type,
        parentId
      }
    })
  );

  return CreateCollectionWithResultResponseSchema.parse(result);
}

export default NextAPI(handler);
